import { listAllProjectIdentities } from '../control-plane/workspace/workspace-store';
import { listRepositories } from '../repositories/registry';
import {
  canonicalizeProjectCatalog,
  discoverStandaloneAssistantProjects,
  type DispatchProject,
} from './executor-dispatch-lanes';

export const DEFAULT_MAX_CONCURRENT_PER_ACCOUNT = 2;
export const DEFAULT_MAX_ACCOUNTS_PER_PROJECT = 2;

export function normalizeMaxConcurrentPerAccount(
  value: unknown,
  fallback = DEFAULT_MAX_CONCURRENT_PER_ACCOUNT,
): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= 5 ? Math.floor(parsed) : fallback;
}

export function normalizeMaxAccountsPerProject(value: unknown, fallback = DEFAULT_MAX_ACCOUNTS_PER_PROJECT): number {
  const parsed = Number(value);
  if (parsed === 0) return 0;
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= 10 ? Math.floor(parsed) : fallback;
}

export function normalizeProjectKey(value: string): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function normalizeStringList(values?: string[]): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function isAccountExcluded(accountId: string, excludedPatterns: string[]): boolean {
  if (!Array.isArray(excludedPatterns) || excludedPatterns.length === 0) return false;
  const normId = String(accountId || '')
    .trim()
    .toLowerCase();
  if (!normId) return false;
  const email = normId.replace(/^google:/, '');
  const localPart = email.includes('@') ? email.split('@')[0]! : email;
  for (const rawPattern of excludedPatterns) {
    const pattern = String(rawPattern || '')
      .trim()
      .toLowerCase();
    if (!pattern) continue;
    if (pattern === normId || pattern === email || pattern === localPart) return true;
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      if (prefix && (normId.startsWith(prefix) || email.startsWith(prefix) || localPart.startsWith(prefix))) {
        return true;
      }
      continue;
    }
    if (!pattern.includes('@') && !pattern.startsWith('google:') && localPart.startsWith(pattern)) {
      return true;
    }
  }
  return false;
}

export function defaultLoadForgeProjects(controllerHome?: string): DispatchProject[] {
  const discovered: DispatchProject[] = [];
  if (controllerHome) {
    try {
      const identities = listAllProjectIdentities(controllerHome);
      for (const record of identities) {
        const val = record?.value;
        const name = String(val?.displayName || val?.projectId || '').trim();
        const id = normalizeProjectKey(val?.projectId || name);
        if (!id) continue;
        const aliases = normalizeStringList([...(Array.isArray(val?.aliases) ? val.aliases : []), val?.projectId]);
        discovered.push({
          id,
          name: name || id,
          ...(aliases.length > 0 ? { aliases } : {}),
          connectorName: 'Forge MCP',
          status: 'ready',
          priority: 10,
        });
      }
    } catch {
      // Fall back to repository registry if workspace store is uninitialized
    }
  }

  try {
    const repos = listRepositories(controllerHome);
    for (const repo of repos) {
      if (repo?.enabled === false) continue;
      const rawName = String(repo?.displayName || repo?.repoId || '').trim();
      const id = normalizeProjectKey(rawName || repo?.repoId || '');
      if (!id) continue;
      const rootPath = String(repo?.localRoot || repo?.canonicalRoot || '');
      discovered.push({
        id,
        name: rawName || id,
        connectorName: 'Forge MCP',
        status: 'ready',
        priority: 10,
        repositoryId: String(repo?.repoId || ''),
        rootPath,
      });
    }
  } catch {
    // Graceful degradation when no Forge repository registry exists yet
  }

  return canonicalizeProjectCatalog(
    controllerHome ? [...discovered, ...discoverStandaloneAssistantProjects(controllerHome)] : discovered,
  );
}

export function buildAssignmentPrompt(
  project: DispatchProject,
  checkpoint?: { summary?: string; releaseReason?: string },
  activeAccountCount = 0,
): string {
  const projectLabel = project.name || project.id;
  const repoHint = project.rootPath ? `（本地目录：${project.rootPath}）` : '';
  const concurrencyHint =
    activeAccountCount > 0
      ? `并发协同提示：当前已有 ${activeAccountCount} 个其他账号正在推进本项目，请先检查最新状态并避免重复修改同一文件。`
      : '';
  if (checkpoint?.summary) {
    const reasonHint =
      checkpoint.releaseReason === 'quota_exhausted'
        ? '上一账号因额度耗尽自动交接'
        : checkpoint.releaseReason === 'security_stop'
          ? '上一账号因触发安全校验自动隔离交接'
          : '由上一执行槽位交接';
    return [
      `继续自动推进 Forge 项目「${projectLabel}」${repoHint}。`,
      `交接说明：${reasonHint}。`,
      `上次进度检查点：${checkpoint.summary}`,
      ...(concurrencyHint ? [concurrencyHint] : []),
      '请先通过 Forge 调 bot.control(orchestration_snapshot) 检查最新态势与 Conductor 计划；在授权边界内自主选择或切换工作模式并继续推进，完成验证后回报最新进度。',
    ].join('\n');
  }
  return [
    `开始自动推进 Forge 项目「${projectLabel}」${repoHint}。`,
    ...(concurrencyHint ? [concurrencyHint] : []),
    '请先通过 Forge 调 bot.control(orchestration_snapshot) 读取项目世界状态、授权边界与待办需求；自主调用 conductor_decide 选择最佳工作模式（设计/实现/验收/发布/推广或并行）并持续推进。',
  ].join('\n');
}
