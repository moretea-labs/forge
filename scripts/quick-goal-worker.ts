#!/usr/bin/env bun
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { ensureControllerHome } from '../src/effects/controller-home';
import { readRequirement, requirementSemanticView } from '../src/runtime/control-plane/persistence/requirement-store';

export type QuickWorkerDecision = 'continue' | 'complete' | 'blocked' | 'cancelled';

export interface QuickWorkerRequirementState {
  requirementId: string;
  repoId?: string;
  revision: number;
  status: string;
  state: string;
  title: string;
  outcomeStatement: string;
  acceptanceCriteria: string[];
  progressSummary: string;
  remainingWork: string[];
  acceptedEvidenceRefs: string[];
  needsAttention: boolean;
  attentionSummary?: string;
  decision: QuickWorkerDecision;
}

interface QuickWorkerOptions {
  repoId: string;
  requirementId: string;
  goal?: string;
  controllerHome?: string;
  quickControlPath?: string;
  maxRounds: number;
  maxTransportFailures: number;
  goalProgressTimeoutMs: number;
  model: 'Smart' | 'Balanced' | 'Fast';
  effort: 'High' | 'Med' | 'Low';
  keepChat: boolean;
  dryRun: boolean;
  prepareOnly: boolean;
}

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function boundedText(value: string, max = 2_000): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

export function classifyQuickWorkerRequirement(input: {
  status: string;
  state: string;
  remainingWork: string[];
  acceptedEvidenceRefs: string[];
  needsAttention?: boolean;
}): QuickWorkerDecision {
  if (input.status === 'cancelled' || input.state === 'cancelled') return 'cancelled';
  if (input.status === 'waiting_for_user' || input.needsAttention === true) return 'blocked';
  if (
    input.status === 'done' &&
    input.state === 'completed' &&
    input.remainingWork.length === 0 &&
    input.acceptedEvidenceRefs.length > 0
  ) {
    return 'complete';
  }
  return 'continue';
}

export function readQuickWorkerRequirementState(
  controllerHome: string,
  repoId: string,
  requirementId: string,
): QuickWorkerRequirementState {
  const record = readRequirement({ controllerHome }, requirementId);
  if (!record) throw new Error(`QUICK_WORKER_REQUIREMENT_NOT_FOUND:${requirementId}`);
  const semantic = requirementSemanticView(record.value);
  if (semantic.repoId && semantic.repoId !== repoId) {
    throw new Error(`QUICK_WORKER_REQUIREMENT_REPOSITORY_MISMATCH:${semantic.repoId}:${repoId}`);
  }
  const decision = classifyQuickWorkerRequirement({
    status: semantic.status,
    state: semantic.state,
    remainingWork: semantic.remainingWork,
    acceptedEvidenceRefs: semantic.acceptedEvidenceRefs,
    needsAttention: record.value.needsAttention,
  });
  return {
    requirementId: semantic.requirementId,
    ...(semantic.repoId ? { repoId: semantic.repoId } : {}),
    revision: semantic.revision,
    status: semantic.status,
    state: semantic.state,
    title: semantic.title,
    outcomeStatement: semantic.outcomeStatement,
    acceptanceCriteria: semantic.acceptanceCriteria,
    progressSummary: semantic.progressSummary,
    remainingWork: semantic.remainingWork,
    acceptedEvidenceRefs: semantic.acceptedEvidenceRefs,
    needsAttention: record.value.needsAttention,
    ...(record.value.attentionSummary ? { attentionSummary: record.value.attentionSummary } : {}),
    decision,
  };
}

export function stateDigest(state: QuickWorkerRequirementState): string {
  return JSON.stringify({
    revision: state.revision,
    status: state.status,
    state: state.state,
    remainingWork: state.remainingWork,
    acceptedEvidenceRefs: state.acceptedEvidenceRefs,
    needsAttention: state.needsAttention,
  });
}

export function quickGoalStarted(output: string): boolean {
  return output.includes('Goal underway:');
}

async function waitForForgeGoalProgress(
  controllerHome: string,
  options: QuickWorkerOptions,
  round: number,
  baseline: QuickWorkerRequirementState,
): Promise<QuickWorkerRequirementState> {
  const baselineDigest = stateDigest(baseline);
  const deadline = Date.now() + options.goalProgressTimeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const current = readQuickWorkerRequirementState(controllerHome, options.repoId, options.requirementId);
    if (terminalDecisionCode(current.decision) !== undefined || stateDigest(current) !== baselineDigest) {
      logState(round, current);
      return current;
    }
  }
  throw new Error(`QUICK_WORKER_GOAL_PROGRESS_TIMEOUT:${options.goalProgressTimeoutMs}`);
}

function requirementSnapshot(state: QuickWorkerRequirementState): string {
  return JSON.stringify(
    {
      requirementId: state.requirementId,
      repoId: state.repoId,
      revision: state.revision,
      status: state.status,
      title: state.title,
      outcomeStatement: state.outcomeStatement,
      acceptanceCriteria: state.acceptanceCriteria,
      progressSummary: state.progressSummary,
      remainingWork: state.remainingWork,
      acceptedEvidenceRefs: state.acceptedEvidenceRefs,
    },
    null,
    2,
  );
}

export function buildQuickInitialGoalPrompt(input: {
  repoId: string;
  requirementId: string;
  userGoal?: string;
  state: QuickWorkerRequirementState;
}): string {
  const userGoal = input.userGoal?.trim();
  return [
    '/goal',
    '持续推进下面这个 Forge Requirement，直到 Forge 的权威状态真正达到完成条件。',
    userGoal ? `用户补充目标：${boundedText(userGoal)}` : '',
    `Forge repoId: ${input.repoId}`,
    `Forge Requirement: ${input.requirementId}`,
    '',
    '执行规则：',
    '1. 你是外部执行 worker，不是进度权威。开始时先通过 Forge MCP 重新读取该 Requirement 的当前状态/remainingWork；下面快照仅用于启动上下文。',
    '2. 所有仓库读写、命令、测试、Git、权限与证据都通过 Forge MCP 的现有工具执行；不要绕开 Forge，也不要建立第二套任务/进度记录。',
    '3. 不要因为一次聊天回复结束、Quick 变为 idle、工具调用暂时停止、或你自己觉得 done 就收尾。完成判断只能依据 Forge Requirement 的 canonical 状态。',
    '4. 每完成一个有意义的实现/验证批次后，重新读取 Forge Requirement，并按实际证据更新其 progress/remainingWork；只有满足验收、remainingWork 为空且有 accepted evidence 时才能进入 done。',
    '5. 若 Requirement 仍未完成，继续下一个剩余项；若 waiting_for_user / needsAttention / 明确授权阻塞，则说明 blocker 并停止产生副作用。',
    '6. 保持单 Writer、同一任务范围；遇到工具/网络瞬时失败时先重新读取 Forge 当前状态，避免盲目重放未知副作用。',
    '',
    '启动快照：',
    requirementSnapshot(input.state),
  ]
    .filter((line) => line !== '')
    .join('\n');
}

export function buildQuickContinuationPrompt(input: {
  repoId: string;
  requirementId: string;
  state: QuickWorkerRequirementState;
  previousState?: QuickWorkerRequirementState;
  transportRecovered?: boolean;
}): string {
  const noCanonicalChange = input.previousState && stateDigest(input.previousState) === stateDigest(input.state);
  return [
    '/goal',
    `继续 Forge Requirement ${input.requirementId}（repoId=${input.repoId}）。上一轮 Quick 变为 idle 只代表一轮结束，不代表任务完成。`,
    input.transportRecovered
      ? '上一轮 Quick 控制通道异常后已恢复。不要重放上一轮未知副作用；先通过 Forge MCP 读取当前仓库/Requirement 状态，再从实际 remainingWork 继续。'
      : '',
    noCanonicalChange
      ? 'Forge canonical 状态与上一轮相比没有变化。先检查真实源码/Git/测试/Issue 证据，选择一个尚未完成的具体项推进；不要只重复分析或总结。'
      : 'Forge canonical 状态已有变化；以最新状态为准继续剩余项。',
    '必须先通过 Forge MCP 重新读取 Requirement，再执行。不要根据本条消息中的快照直接假设状态仍然有效。',
    '如果仍是 active/planned，就继续实现、验证和交付；只有 Forge canonical done/cancelled/waiting_for_user 才停止。',
    '当前只读快照：',
    requirementSnapshot(input.state),
  ]
    .filter((line) => line !== '')
    .join('\n');
}

export function resolveQuickControlPath(explicit?: string): string {
  const builtIn = join(import.meta.dir, 'quick-control.ts');
  const candidates = [explicit, process.env.FORGE_QUICK_CONTROL, process.env.QUICK_CTL, builtIn]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  const found = candidates.find((candidate) => existsSync(resolve(candidate)));
  if (!found) throw new Error('QUICK_WORKER_CONTROL_NOT_FOUND');
  return resolve(found);
}

const BOOLEAN_FLAGS = new Set(['--keep-chat', '--dry-run', '--prepare-only']);

function collectCliArgs(argv: string[]): { values: Map<string, string>; flags: Set<string> } {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) throw new Error(`QUICK_WORKER_ARGUMENT_INVALID:${arg}`);
    if (BOOLEAN_FLAGS.has(arg)) {
      flags.add(arg);
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`QUICK_WORKER_ARGUMENT_VALUE_REQUIRED:${arg}`);
    values.set(arg, value);
    index += 1;
  }
  return { values, flags };
}

function boundedIntegerOption(
  values: Map<string, string>,
  key: string,
  fallback: number,
  min: number,
  max: number,
  errorCode: string,
): number {
  const value = Number(values.get(key) ?? String(fallback));
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(errorCode);
  return value;
}

function enumOption<T extends string>(
  values: Map<string, string>,
  key: string,
  fallback: T,
  allowed: readonly T[],
  errorCode: string,
): T {
  const value = (values.get(key) ?? fallback) as T;
  if (!allowed.includes(value)) throw new Error(errorCode);
  return value;
}

function processArgs(argv: string[]): QuickWorkerOptions {
  const { values, flags } = collectCliArgs(argv);
  const repoId = values.get('--repo-id')?.trim() ?? '';
  const requirementId = values.get('--requirement-id')?.trim() ?? '';
  if (!repoId) throw new Error('QUICK_WORKER_REPO_ID_REQUIRED');
  if (!requirementId && !flags.has('--prepare-only')) throw new Error('QUICK_WORKER_REQUIREMENT_ID_REQUIRED');
  return {
    repoId,
    requirementId,
    goal: values.get('--goal'),
    controllerHome: values.get('--controller-home'),
    quickControlPath: values.get('--quick-control'),
    maxRounds: boundedIntegerOption(values, '--max-rounds', 50, 1, 500, 'QUICK_WORKER_MAX_ROUNDS_INVALID'),
    maxTransportFailures: boundedIntegerOption(
      values,
      '--max-transport-failures',
      3,
      0,
      20,
      'QUICK_WORKER_MAX_TRANSPORT_FAILURES_INVALID',
    ),
    goalProgressTimeoutMs:
      boundedIntegerOption(
        values,
        '--goal-progress-timeout-minutes',
        30,
        1,
        240,
        'QUICK_WORKER_GOAL_PROGRESS_TIMEOUT_INVALID',
      ) * 60_000,
    model: enumOption(values, '--model', 'Smart', ['Smart', 'Balanced', 'Fast'] as const, 'QUICK_WORKER_MODEL_INVALID'),
    effort: enumOption(values, '--effort', 'High', ['High', 'Med', 'Low'] as const, 'QUICK_WORKER_EFFORT_INVALID'),
    keepChat: flags.has('--keep-chat'),
    dryRun: flags.has('--dry-run'),
    prepareOnly: flags.has('--prepare-only'),
  };
}

function runCommand(command: string, args: string[], timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolveResult) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(result);
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < 2 * 1024 * 1024) stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 512 * 1024) stderr += chunk;
    });
    child.on('error', (error) =>
      finish({ exitCode: -1, stdout, stderr: `${stderr}${error.message}`, timedOut: false }),
    );
    child.on('close', (code) => finish({ exitCode: code ?? -1, stdout, stderr, timedOut: false }));
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({ exitCode: -1, stdout, stderr: `${stderr}\nQUICK_WORKER_COMMAND_TIMEOUT`, timedOut: true });
    }, timeoutMs);
  });
}

function quickCommand(quickControlPath: string, args: string[]): { command: string; args: string[] } {
  if (quickControlPath.endsWith('.ts')) return { command: process.execPath, args: [quickControlPath, ...args] };
  const uv = process.env.FORGE_UV?.trim() || 'uv';
  return { command: uv, args: ['run', '--with', 'playwright', 'python', quickControlPath, ...args] };
}

async function runQuick(quickControlPath: string, args: string[], timeoutMs: number): Promise<CommandResult> {
  const invocation = quickCommand(quickControlPath, args);
  return runCommand(invocation.command, invocation.args, timeoutMs);
}

function commandFailed(label: string, result: CommandResult): Error {
  const detail = boundedText(result.stderr || result.stdout || `exit=${result.exitCode}`, 1_000);
  return new Error(`QUICK_WORKER_${label}_FAILED:${detail}`);
}

async function prepareQuick(quickControlPath: string, options: QuickWorkerOptions): Promise<void> {
  const ensure = await runQuick(quickControlPath, ['ensure'], 90_000);
  if (ensure.exitCode !== 0) throw commandFailed('ENSURE', ensure);
  if (!options.keepChat) {
    const newChat = await runQuick(quickControlPath, ['new-chat'], 60_000);
    if (newChat.exitCode !== 0) throw commandFailed('NEW_CHAT', newChat);
  }
  const model = await runQuick(quickControlPath, ['set-model', options.model], 60_000);
  if (model.exitCode !== 0) throw commandFailed('MODEL', model);
  const effort = await runQuick(quickControlPath, ['set-effort', options.effort], 60_000);
  if (effort.exitCode !== 0) throw commandFailed('EFFORT', effort);
}

function acquireLock(controllerHome: string, repoId: string, requirementId: string): () => void {
  const key = createHash('sha256').update(`${repoId}\n${requirementId}`).digest('hex').slice(0, 16);
  const lock = join(controllerHome, 'locks', `quick-goal-worker-${key}.lock`);
  const owner = join(lock, 'owner.json');
  try {
    mkdirSync(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    try {
      const current = JSON.parse(readFileSync(owner, 'utf8')) as { pid?: number };
      if (typeof current.pid === 'number') {
        try {
          process.kill(current.pid, 0);
          throw new Error(`QUICK_WORKER_ALREADY_RUNNING:${current.pid}`);
        } catch (probe) {
          if (probe instanceof Error && probe.message.startsWith('QUICK_WORKER_ALREADY_RUNNING:')) throw probe;
        }
      }
    } catch (readError) {
      if (readError instanceof Error && readError.message.startsWith('QUICK_WORKER_ALREADY_RUNNING:')) throw readError;
    }
    rmSync(lock, { recursive: true, force: true });
    mkdirSync(lock);
  }
  writeFileSync(
    owner,
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), repoId, requirementId }),
  );
  return () => rmSync(lock, { recursive: true, force: true });
}

function logState(round: number, state: QuickWorkerRequirementState): void {
  process.stdout.write(
    `${JSON.stringify({
      type: 'forge_state',
      round,
      requirementId: state.requirementId,
      revision: state.revision,
      status: state.status,
      decision: state.decision,
      remainingWork: state.remainingWork,
      acceptedEvidenceRefs: state.acceptedEvidenceRefs,
    })}\n`,
  );
}

function terminalDecisionCode(decision: QuickWorkerDecision): number | undefined {
  if (decision === 'complete') return 0;
  if (decision === 'cancelled') return 2;
  if (decision === 'blocked') return 3;
  return undefined;
}

function logQuickPrompt(prompt: string): void {
  process.stdout.write(`${JSON.stringify({ type: 'quick_prompt', prompt })}\n`);
}

async function runDryRun(options: QuickWorkerOptions, controllerHome: string): Promise<number | undefined> {
  if (!options.dryRun) return undefined;
  if (!options.prepareOnly) {
    const state = readQuickWorkerRequirementState(controllerHome, options.repoId, options.requirementId);
    logState(0, state);
    logQuickPrompt(
      buildQuickInitialGoalPrompt({
        repoId: options.repoId,
        requirementId: options.requirementId,
        userGoal: options.goal,
        state,
      }),
    );
    return 0;
  }
  const quickControlPath = resolveQuickControlPath(options.quickControlPath);
  process.stdout.write(
    `${JSON.stringify({ type: 'quick_prepare', quickControlPath, model: options.model, effort: options.effort })}\n`,
  );
  return 0;
}

async function runPrepareOnly(quickControlPath: string): Promise<number> {
  const status = await runQuick(quickControlPath, ['status'], 60_000);
  if (status.exitCode !== 0) throw commandFailed('STATUS', status);
  process.stdout.write(status.stdout);
  return 0;
}

function roundPrompt(
  round: number,
  options: QuickWorkerOptions,
  state: QuickWorkerRequirementState,
  previousState: QuickWorkerRequirementState | undefined,
  transportRecovered: boolean,
): string {
  if (round === 1) {
    return buildQuickInitialGoalPrompt({
      repoId: options.repoId,
      requirementId: options.requirementId,
      userGoal: options.goal,
      state,
    });
  }
  return buildQuickContinuationPrompt({
    repoId: options.repoId,
    requirementId: options.requirementId,
    state,
    previousState,
    transportRecovered,
  });
}

function logQuickRound(round: number, result: CommandResult): void {
  process.stdout.write(
    `${JSON.stringify({
      type: 'quick_round',
      round,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      output: boundedText(result.stdout, 8_000),
    })}\n`,
  );
}

async function recoverQuickTransport(
  quickControlPath: string,
  options: QuickWorkerOptions,
  round: number,
  ask: CommandResult,
  transportFailures: number,
): Promise<{ state: QuickWorkerRequirementState; transportFailures: number }> {
  const failures = transportFailures + 1;
  const state = readQuickWorkerRequirementState(
    options.controllerHome ?? ensureControllerHome(),
    options.repoId,
    options.requirementId,
  );
  logState(round, state);
  const terminalCode = terminalDecisionCode(state.decision);
  if (terminalCode !== undefined) return { state, transportFailures: failures };
  if (failures > options.maxTransportFailures) throw commandFailed('ASK', ask);
  const ensure = await runQuick(quickControlPath, ['ensure'], 90_000);
  if (ensure.exitCode !== 0) throw commandFailed('RECOVERY_ENSURE', ensure);
  return { state, transportFailures: failures };
}

async function runWorkerLoop(
  quickControlPath: string,
  controllerHome: string,
  options: QuickWorkerOptions,
): Promise<number> {
  let previousState: QuickWorkerRequirementState | undefined;
  let transportFailures = 0;
  let transportRecovered = false;
  const loopOptions = { ...options, controllerHome };
  for (let round = 1; round <= options.maxRounds; round += 1) {
    const state = readQuickWorkerRequirementState(controllerHome, options.repoId, options.requirementId);
    logState(round, state);
    const beforeCode = terminalDecisionCode(state.decision);
    if (beforeCode !== undefined) return beforeCode;

    const prompt = roundPrompt(round, options, state, previousState, transportRecovered);
    previousState = state;
    transportRecovered = false;
    const ask = await runQuick(quickControlPath, ['ask', prompt], 45 * 60_000);
    logQuickRound(round, ask);

    if (ask.exitCode !== 0) {
      const recovery = await recoverQuickTransport(quickControlPath, loopOptions, round, ask, transportFailures);
      transportFailures = recovery.transportFailures;
      const recoveredCode = terminalDecisionCode(recovery.state.decision);
      if (recoveredCode !== undefined) return recoveredCode;
      transportRecovered = true;
      previousState = recovery.state;
      continue;
    }

    transportFailures = 0;
    const backgroundGoal = quickGoalStarted(ask.stdout);
    const after = backgroundGoal
      ? await waitForForgeGoalProgress(controllerHome, options, round, state)
      : readQuickWorkerRequirementState(controllerHome, options.repoId, options.requirementId);
    if (!backgroundGoal) logState(round, after);
    const afterCode = terminalDecisionCode(after.decision);
    if (afterCode !== undefined) return afterCode;
    previousState = after;
  }
  throw new Error(`QUICK_WORKER_MAX_ROUNDS_REACHED:${options.maxRounds}`);
}

async function runLiveWorker(options: QuickWorkerOptions, controllerHome: string): Promise<number> {
  const quickControlPath = resolveQuickControlPath(options.quickControlPath);
  const release = acquireLock(controllerHome, options.repoId, options.requirementId || 'prepare-only');
  try {
    await prepareQuick(quickControlPath, options);
    if (options.prepareOnly) return runPrepareOnly(quickControlPath);
    return runWorkerLoop(quickControlPath, controllerHome, options);
  } finally {
    release();
  }
}

async function main(): Promise<number> {
  const options = processArgs(process.argv.slice(2));
  const controllerHome = ensureControllerHome(options.controllerHome);
  const dryRunCode = await runDryRun(options, controllerHome);
  return dryRunCode ?? runLiveWorker(options, controllerHome);
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    });
}
