import { readRequirement, currentRequirementSemanticRevision } from '../control-plane/persistence/requirement-store';
import { getBotProfile, getBotRepoPolicy, listBotProfiles, setBotRepoPolicy, upsertBotProfile } from './store';
import type { BotRepoPolicy } from './types';

import { resolveRepoRootForBotRun, verifyEvidenceRefs } from './gate-telemetry';
import { getExecutionJob } from '../execution/jobs/store';
import { getProcessRecord } from '../execution/process-runtime/store';
import { getLightweightProcessHandle, isLightweightProcessId } from '../execution/process-runtime/lightweight-managed';

export function observed(home: string, repo: string, ref: string) {
  const match = /^(commit|job|process):([a-zA-Z0-9_:-]+)$/.exec(ref);
  if (!match) return false;
  const [, kind, id] = match;
  try {
    if (kind === 'job') return getExecutionJob(home, repo, id!).status === 'succeeded';
    if (kind === 'process') {
      if (isLightweightProcessId(id!)) return getLightweightProcessHandle(home, repo, id!)?.status === 'succeeded';
      return getProcessRecord(home, repo, id!)?.status === 'succeeded';
    }
    const root = resolveRepoRootForBotRun(home, repo);
    return !!root && /^[a-f0-9]{7,40}$/i.test(id!) && verifyEvidenceRefs([ref], root).verifiedRefs.length > 0;
  } catch {
    return false;
  }
}

export const RELEASE_MANAGER = 'release-manager';
const phases = [
  ['freeze', '冻结范围', '读取本版验收条件、候选版本与实际提交，停止新增功能。', 'candidate', 'readonly'],
  ['inventory', '核对证据', '复用有效证据，列出未覆盖的验收项。', 'gaps', 'readonly'],
  ['acceptance', '实际验收', '运行核心流程，分别记录设备、构建、结果和阻塞。', 'results', 'readonly'],
  ['regression', '缺陷修复与复测', '直接修复已复现的发布阻塞并跑回归验证，完成后返回实际验收；非阻塞缺陷留作补丁，禁止借修复扩项。', 'blockers', 'open'],
  ['package', '发布准备', '核验同一候选的签名归档、隐私与商店材料，必要时直接修正构建/元数据配置。', 'package', 'open'],
  ['ready', '发布判定', '按验收条件逐项在原需求记录证据，全部通过才完成原需求。不得自动上传、送审或发布。', 'verdict', 'readonly'],
] as const;

function ensureManager(home: string, policy: BotRepoPolicy | null) {
  const existing = getBotProfile(home, RELEASE_MANAGER);
  if (existing) {
    if (
      existing.lifecycle === 'archived' ||
      existing.tier !== 'specialist' ||
      existing.metadata?.releaseWorkflow !== true
    )
      throw new Error('BOT_RELEASE_PROFILE_CONFLICT');
    return;
  }
  const preferred = policy?.defaultBotId ? getBotProfile(home, policy.defaultBotId) : null;
  const activePreferred = preferred && preferred.lifecycle !== 'archived' ? preferred : null;
  const preferredParent = activePreferred?.parentBotId
    ? getBotProfile(home, activePreferred.parentBotId)
    : null;
  const resolvedPreferredParentId =
    activePreferred &&
    (preferredParent && preferredParent.lifecycle !== 'archived'
      ? preferredParent.botId
      : activePreferred.tier === 'assistant'
        ? activePreferred.botId
        : undefined);
  const parentBotId =
    resolvedPreferredParentId ||
    listBotProfiles(home, { includeArchived: false }).find((p) => p.tier === 'assistant')?.botId;
  if (!parentBotId) throw new Error('BOT_RELEASE_ASSISTANT_REQUIRED');
  upsertBotProfile(home, {
    botId: RELEASE_MANAGER,
    expectedRevision: 0,
    tier: 'specialist',
    parentBotId,
    lifecycle: 'pinned',
    name: '发布验收专员',
    metadata: { releaseWorkflow: true },
    roleSummary: '冻结本版范围，直接修复已复现的发布阻塞并完成回归验收，核验可发布证据。',
    systemInstructions:
      '读取项目发布需求。冻结、盘点、验收与最终判定阶段保持只读；在缺陷修复与复测（regression）及发布准备（package）阶段为 open，允许直接修复已复现的发布阻塞、补充回归测试并修正构建/元数据配置，避免无意义的只读交接卡死。仍严禁新增功能/扩项、严禁以轮次或静态检查代替真机验收。达到可发布即停，不自动上传、送审或发布。',
    cadencePolicy: {
      schemaVersion: 2,
      phases: phases.map(([id, title, objective, key, writePolicy]) => ({
        id,
        title,
        objective,
        writePolicy,
        exitGate: {
          requireSelectedRequirement: true,
          requiredArtifactKeys: [key],
          requireEvidenceRefs: true,
          requireVerifiedEvidence: true,
        },
      })),
    },
  });
}

export function configureRelease(home: string, input: Parameters<typeof setBotRepoPolicy>[1]) {
  const previous = getBotRepoPolicy(home, input.repoId);
  const id = input.releaseRequirementId === undefined ? previous?.releaseRequirementId : input.releaseRequirementId;
  if (id) {
    const r = readRequirement({ controllerHome: home }, id)?.value;
    if (
      !r ||
      r.repoId !== input.repoId ||
      r.archivedAt ||
      !r.acceptanceCriteria.length ||
      (id !== previous?.releaseRequirementId && r.state !== 'active')
    )
      throw new Error('BOT_RELEASE_TARGET_INVALID');
    if (previous?.releaseRequirementId && previous.releaseRequirementId !== id)
      throw new Error('BOT_RELEASE_ALREADY_BOUND');
    for (const taskId of input.releaseTaskIds ?? []) {
      const task = readRequirement({ controllerHome: home }, taskId)?.value;
      if (
        !task ||
        task.repoId !== input.repoId ||
        taskId === id ||
        task.archivedAt ||
        !task.acceptanceCriteria.length ||
        !['active', 'done', 'waiting_for_user'].includes(task.state)
      )
        throw new Error('BOT_RELEASE_TASK_INVALID');
    }
    for (const bugId of input.releaseBugIds ?? []) {
      const bug = readRequirement({ controllerHome: home }, bugId)?.value;
      if (!bug || bug.repoId !== input.repoId || bugId === id || bug.archivedAt)
        throw new Error('BOT_RELEASE_BUG_INVALID');
    }
    ensureManager(home, previous);
  } else if (input.releaseBugIds?.length || input.releaseTaskIds?.length)
    throw new Error('BOT_RELEASE_TARGET_REQUIRED');
  return setBotRepoPolicy(home, {
    ...input,
    expectedReleaseRequirementId:
      input.expectedReleaseRequirementId === undefined
        ? (previous?.releaseRequirementId ?? null)
        : input.expectedReleaseRequirementId,
  });
}

export function releaseScope(home: string, repoId?: string) {
  const policy = repoId ? getBotRepoPolicy(home, repoId) : null;
  if (!policy?.releaseRequirementId) return;
  const targets = [policy.releaseRequirementId, ...(policy.releaseTaskIds ?? [])];
  const tasks = targets.map((id) => readRequirement({ controllerHome: home }, id)?.value);
  const active = tasks
    .filter(
      (t) =>
        t && t.repoId === repoId && !t.archivedAt && !t.reconcileRequired && !t.needsAttention && t.state === 'active',
    )
    .map((t) => t!.requirementId);
  const id = active[0] ?? policy.releaseRequirementId;
  const r = tasks[targets.indexOf(id)];
  const mode = active.length
    ? 'release'
    : tasks.every((t) => t && t.repoId === repoId && t.state === 'done')
      ? 'maintenance'
      : 'blocked';
  const revision = r ? currentRequirementSemanticRevision(r) : 0;
  const submitPolicy = policy.releaseSubmitPolicy ?? 'manual_only';
  const releaseDirective =
    submitPolicy === 'auto_submit_patch'
      ? '只推进本版验收、发布准备和已有缺陷修复，记录真实产物或阻塞。禁止扩项；补丁/小版本在构建、测试、核心验收与 ASC 元数据均具备可验证证据且无新增敏感权限或内购价格变更时，允许自动上传 TestFlight 并提交 App Store 审核（大版本或高风险变更仍需人工确认）。'
      : submitPolicy === 'auto_testflight'
        ? '只推进本版验收、发布准备和已有缺陷修复，记录真实产物或阻塞。禁止扩项；验收证据全绿后允许自动归档并上传 TestFlight，正式提审前需人工确认。'
        : '只推进本版验收、发布准备和已有缺陷修复，记录真实产物或阻塞。禁止扩项和自动发布。';
  const instruction =
    mode === 'release'
      ? releaseDirective
      : mode === 'maintenance'
        ? '版本已就绪，停止主动开发，仅修复已登记缺陷。'
        : '发布目标待核实或受阻，保留现场，不另选功能。';
  return {
    id,
    mode,
    submitPolicy,
    revision,
    active,
    targets,
    bugIds: policy.releaseBugIds ?? [],
    guidance: `发布目标 ${id} r${revision}。${instruction}`,
  };
}

export function releaseEvidence(
  home: string,
  repo: string | undefined,
  target: string | null | undefined,
  phase: string | null | undefined,
  refs: string[],
) {
  if (!repo || !target) return [];
  const r = readRequirement({ controllerHome: home }, target)?.value;
  if (!r || r.repoId !== repo) return [];
  return refs.filter((ref) => {
    if ((phase === 'freeze' || phase === 'inventory') && ref === `requirement:${target}`) return true;
    if (r.acceptedEvidenceRefs?.includes(ref) && !ref.startsWith('bot-checkpoint:')) return true;
    return !ref.startsWith('commit:') && observed(home, repo, ref);
  });
}

export function releaseAllows(home: string, repoId: string | undefined, taskId?: string | null) {
  const scope = releaseScope(home, repoId);
  if (!scope) return true;
  if (!taskId) return false;
  if (scope.active.includes(taskId)) return true;
  const task = readRequirement({ controllerHome: home }, taskId)?.value;
  if (
    !task ||
    task.repoId !== repoId ||
    task.archivedAt ||
    task.needsAttention ||
    task.reconcileRequired ||
    !['planned', 'active'].includes(task.state)
  )
    return false;
  return (
    scope.bugIds.includes(taskId) ||
    (scope.mode === 'release' && !!task.parentRequirementId && scope.active.includes(task.parentRequirementId))
  );
}
