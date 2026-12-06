import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { homedir } from 'os';
import { join } from 'path';
import { classifyRepositoryCommand } from '../../core/repository-command/classification';
import { readRequirement, requirementSemanticView } from '../control-plane/persistence/requirement-store';
import { listPlanContracts, planSemanticView } from '../control-plane/facade/plan-contract-store';
import {
  resolveRepositoryCommandProcessIdByRequestId,
  waitRepositoryCommandProcess,
} from '../execution/process-runtime/command-facade';
import type { ProcessHandle } from '../execution/process-runtime/types';
import { readAutopilotRun, updateAutopilotRun } from './store';
import type { AutopilotDecision, AutopilotModelUsage, AutopilotRun } from './types';
import { readAutopilotProviderApiKey } from './provider-config';

const ALLOWED_REPOSITORY_TOOLS = new Set([
  'read_repository_file',
  'repository_git_status',
  'repository_git_diff',
  'repository_safe_patch_apply',
  'repository_git_commit',
  'execute_command',
]);
const RISK_RANK = { readonly: 0, workspace_write: 1, remote_write: 2, destructive: 3 } as const;
const TOOL_RESULT_MAX_CHARS = 6_000;
const RECENT_ASSISTANT_ROUNDS = 2;
const MAX_INSPECTION_STREAK = 6;
const RECENT_TOOL_TRACE_LIMIT = 12;

type DeepSeekToolCall = {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
};
type DeepSeekMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: DeepSeekToolCall[];
  tool_call_id?: string;
};
type DeepSeekResponse = {
  choices?: Array<{ message?: DeepSeekMessage }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
};

export interface AutopilotToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface AutopilotModelRoundInput {
  provider: 'joycode';
  body: Record<string, unknown>;
}

export interface AutopilotRunnerDependencies {
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  apiKey?: string;
  helperPath?: string;
  modelRound?: (input: AutopilotModelRoundInput, signal: AbortSignal) => Promise<unknown>;
  executeTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  toolDefinitions?: AutopilotToolDefinition[];
  validateAuthorization?: () => { ok: boolean; reason?: string };
}

function toolManifest(dependencies: AutopilotRunnerDependencies) {
  const definitions = dependencies.toolDefinitions;
  if (!definitions) throw new Error('AUTOPILOT_TOOL_DEFINITIONS_REQUIRED');
  const tools = definitions
    .filter((definition) => ALLOWED_REPOSITORY_TOOLS.has(definition.name))
    .map((definition) => ({
      type: 'function',
      function: {
        name: definition.name,
        description: definition.description,
        parameters: definition.inputSchema,
      },
    }));
  tools.push({
    type: 'function',
    function: {
      name: 'forge_autopilot_decision',
      description:
        'Record the current autonomous-run decision. This never changes Requirement or Plan lifecycle state.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'summary'],
        properties: {
          action: { type: 'string', enum: ['continue', 'pause', 'complete', 'blocked'] },
          summary: { type: 'string', maxLength: 2000 },
          current_plan_id: { type: 'string' },
          next_objective: { type: 'string', maxLength: 1000 },
          evidence_refs: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
        },
      },
    },
  });
  return tools;
}

export function autopilotPlanTree(requirementId: string, plans: ReturnType<typeof listPlanContracts>) {
  const ownedPlans = plans.filter((plan) => plan.requirementId === requirementId);
  return ownedPlans.slice(0, 32).map((plan) => {
    const semantic = planSemanticView(plan);
    return {
      planId: plan.planId,
      parentPlanId: plan.parentPlanId,
      goal: semantic.goal,
      items: semantic.items.slice(0, 12).map((item) => ({
        id: item.id,
        objective: item.objective,
        dependencies: item.dependencies,
      })),
      itemsTruncated: semantic.items.length > 12,
    };
  });
}

function systemPrompt(
  run: AutopilotRun,
  requirement: ReturnType<typeof requirementSemanticView>,
  plans: ReturnType<typeof listPlanContracts>,
): string {
  const requirementContext = {
    requirementId: requirement.requirementId,
    revision: requirement.revision,
    title: requirement.title,
    outcomeStatement: requirement.outcomeStatement,
    acceptanceCriteria: requirement.acceptanceCriteria,
    requiredDeliveryReferences: requirement.requiredDeliveryReferences,
    remainingWork: requirement.remainingWork,
    state: requirement.state,
  };
  const tree = autopilotPlanTree(run.requirementId, plans);
  const ownedPlanCount = plans.filter((plan) => plan.requirementId === run.requirementId).length;
  return [
    'You are Forge Autopilot, an autonomous implementation agent operating inside one explicitly authorized repository checkout.',
    'Requirement and Plan are semantic context only. Never invent or mutate their completion/progress state through repository tools.',
    'Git/Process/Repository owners remain authoritative for concrete execution facts.',
    'Use repository tools to inspect, edit, validate, and make local commits when justified.',
    'Never perform remote-write or destructive actions. Never push, publish, delete remotes, deploy, release, install, activate, rollback, or change Runtime.',
    'Prefer coherent small batches and focused validation. Do not create a second task/progress ledger.',
    'When you need a terminal/build/test command, execute_command is allowed only when Forge classifies it readonly or workspace_write.',
    'Use at most 6 consecutive read-only discovery calls. Inspect only the files needed for one concrete remaining-work slice; do not repeat broad find/grep/git-history scans.',
    'After that bounded inspection, either make a workspace change, run a targeted workspace-write validation, or call forge_autopilot_decision with complete/blocked/pause.',
    'For execute_command, pass command as a shell string or an actual string array; never JSON-encode an argv array inside a string.',
    'After meaningful progress or when a stop condition is reached, call forge_autopilot_decision.',
    'action=complete means this autonomous run believes the authorized implementation slice is complete; it does NOT complete the Requirement.',
    JSON.stringify({
      repository: { repoId: run.repoId, checkoutId: run.checkoutId },
      requirement: requirementContext,
      planTree: tree,
      planTreeTruncated: ownedPlanCount > tree.length,
      checkpointPlanIds: run.policy.checkpointPlanIds,
      budgets: {
        maxTotalTokens: run.policy.maxTotalTokens,
        maxTurns: run.policy.maxTurns,
        maxToolCalls: run.policy.maxToolCalls,
      },
    }),
  ].join('\n\n');
}

function budgetUsage(run: AutopilotRun): { totalTokens: number; turns: number; toolCalls: number } {
  const baseline = run.budgetBaseline ?? { totalTokens: 0, turns: 0, toolCalls: 0 };
  return {
    totalTokens: Math.max(0, run.usage.totalTokens - baseline.totalTokens),
    turns: Math.max(0, run.usage.turns - baseline.turns),
    toolCalls: Math.max(0, run.usage.toolCalls - baseline.toolCalls),
  };
}

function usageOf(response: DeepSeekResponse): AutopilotModelUsage {
  return {
    promptTokens: Math.max(0, Math.trunc(response.usage?.prompt_tokens ?? 0)),
    completionTokens: Math.max(0, Math.trunc(response.usage?.completion_tokens ?? 0)),
    totalTokens: Math.max(0, Math.trunc(response.usage?.total_tokens ?? 0)),
  };
}

function decisionFrom(args: Record<string, unknown>): AutopilotDecision {
  const action = String(args.action ?? '').trim();
  if (!['continue', 'pause', 'complete', 'blocked'].includes(action)) {
    throw new Error('AUTOPILOT_DECISION_ACTION_INVALID');
  }
  const summary = String(args.summary ?? '')
    .trim()
    .slice(0, 2_000);
  if (!summary) throw new Error('AUTOPILOT_DECISION_SUMMARY_REQUIRED');
  return {
    action: action as AutopilotDecision['action'],
    summary,
    ...(typeof args.current_plan_id === 'string' && args.current_plan_id.trim()
      ? { currentPlanId: args.current_plan_id.trim().slice(0, 160) }
      : {}),
    ...(typeof args.next_objective === 'string' && args.next_objective.trim()
      ? { nextObjective: args.next_objective.trim().slice(0, 1_000) }
      : {}),
    evidenceRefs: Array.isArray(args.evidence_refs)
      ? args.evidence_refs
          .map(String)
          .map((value) => value.trim())
          .filter(Boolean)
          .slice(0, 32)
      : [],
  };
}

function responsesToolManifest(dependencies: AutopilotRunnerDependencies) {
  return toolManifest(dependencies).map((tool) => ({
    type: 'function',
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters,
  }));
}

function responsesInput(messages: DeepSeekMessage[]): { instructions?: string; input: Array<Record<string, unknown>> } {
  const instructions = messages
    .filter((message) => message.role === 'system' && message.content)
    .map((message) => message.content as string)
    .join('\n\n');
  const input: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    if ((message.role === 'user' || message.role === 'assistant') && message.content?.trim()) {
      input.push({ role: message.role, content: message.content });
    }
    if (message.role === 'assistant') {
      for (const call of message.tool_calls ?? []) {
        input.push({
          type: 'function_call',
          call_id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
      }
    } else if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: message.tool_call_id ?? '',
        output: message.content ?? '',
      });
    }
  }
  return { ...(instructions ? { instructions } : {}), input };
}

function normalizeResponsesResponse(value: unknown): DeepSeekResponse {
  if (!value || typeof value !== 'object') throw new Error('AUTOPILOT_MODEL_RESPONSE_INVALID');
  const response = value as Record<string, unknown>;
  const output = Array.isArray(response.output) ? response.output : [];
  const text: string[] = [];
  const toolCalls: DeepSeekToolCall[] = [];
  for (const raw of output) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const rawBlock of item.content) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === 'output_text' && typeof block.text === 'string' && block.text.trim()) {
          text.push(block.text);
        }
      }
    } else if (item.type === 'function_call') {
      const id = typeof item.call_id === 'string' ? item.call_id : typeof item.id === 'string' ? item.id : '';
      const name = typeof item.name === 'string' ? item.name : '';
      const args = typeof item.arguments === 'string' ? item.arguments : '{}';
      if (id && name) {
        toolCalls.push({ id, type: 'function', function: { name, arguments: args } });
      }
    }
  }
  const usage = response.usage && typeof response.usage === 'object' ? (response.usage as Record<string, unknown>) : {};
  return {
    choices: [
      {
        message: {
          role: 'assistant',
          content: text.length > 0 ? text.join('\n') : null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
      },
    ],
    usage: {
      prompt_tokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
      completion_tokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
      total_tokens: typeof usage.total_tokens === 'number' ? usage.total_tokens : 0,
    },
  };
}

async function requestDeepSeek(
  run: AutopilotRun,
  messages: DeepSeekMessage[],
  signal: AbortSignal,
  dependencies: AutopilotRunnerDependencies,
): Promise<DeepSeekResponse> {
  const apiKey = dependencies.apiKey ?? readAutopilotProviderApiKey(run.policy.endpoint);
  if (!apiKey?.trim()) throw new Error('AUTOPILOT_DEEPSEEK_API_KEY_MISSING');
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const requestController = new AbortController();
  const forwardAbort = () => requestController.abort();
  signal.addEventListener('abort', forwardAbort, { once: true });
  const timeout = setTimeout(() => requestController.abort(), 90_000);
  const remaining = Math.max(1, run.policy.maxTotalTokens - budgetUsage(run).totalTokens);
  try {
    const endpoint = run.policy.endpoint.replace(/\/$/, '');
    const responses = run.policy.protocol === 'responses';
    const responseInput = responsesInput(messages);
    const response = await fetchImpl(`${endpoint}/${responses ? 'responses' : 'chat/completions'}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(
        responses
          ? {
              model: run.policy.model,
              ...responseInput,
              tools: responsesToolManifest(dependencies),
              tool_choice: 'auto',
              max_output_tokens: Math.min(65_536, remaining),
            }
          : {
              model: run.policy.model,
              messages,
              tools: toolManifest(dependencies),
              tool_choice: 'auto',
              temperature: 0.1,
              max_tokens: Math.min(8_192, remaining),
            },
      ),
      signal: requestController.signal,
    });
    if (!response.ok) {
      const body = (await response.text()).slice(0, 500);
      throw new Error(`AUTOPILOT_MODEL_HTTP_${response.status}: ${body}`);
    }
    const payload = await response.json();
    return responses ? normalizeResponsesResponse(payload) : (payload as DeepSeekResponse);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', forwardAbort);
  }
}

function forgeDesktopHelperPath(dependencies: AutopilotRunnerDependencies): string {
  return (
    dependencies.helperPath?.trim() ||
    process.env.FORGE_DESKTOP_HELPER_PATH?.trim() ||
    join(homedir(), 'Applications', 'Forge.app', 'Contents', 'MacOS', 'forge-desktop')
  );
}

async function requestJoyCode(
  run: AutopilotRun,
  messages: DeepSeekMessage[],
  signal: AbortSignal,
  dependencies: AutopilotRunnerDependencies,
): Promise<DeepSeekResponse> {
  const remaining = Math.max(1, run.policy.maxTotalTokens - budgetUsage(run).totalTokens);
  const body: Record<string, unknown> = {
    model: run.policy.model,
    messages,
    tools: toolManifest(dependencies),
    tool_choice: 'auto',
    temperature: 0.1,
    max_tokens: Math.min(16_384, remaining),
  };
  if (dependencies.modelRound) {
    return (await dependencies.modelRound({ provider: 'joycode', body }, signal)) as DeepSeekResponse;
  }
  if (signal.aborted) throw new Error('AUTOPILOT_MODEL_ABORTED');
  const helper = forgeDesktopHelperPath(dependencies);
  return await new Promise<DeepSeekResponse>((resolve, reject) => {
    const child = spawn(helper, ['--native-model-round'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (error?: Error, value?: DeepSeekResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(value as DeepSeekResponse);
    };
    const abort = () => {
      child.kill('SIGTERM');
      finish(new Error('AUTOPILOT_MODEL_ABORTED'));
    };
    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new Error('AUTOPILOT_JOYCODE_MODEL_TIMEOUT'));
    }, 180_000);
    signal.addEventListener('abort', abort, { once: true });
    child.on('error', (error) => finish(new Error('AUTOPILOT_JOYCODE_HELPER_FAILED: ' + error.message)));
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 8 * 1024 * 1024) {
        child.kill('SIGTERM');
        finish(new Error('AUTOPILOT_JOYCODE_RESPONSE_TOO_LARGE'));
      }
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error('AUTOPILOT_JOYCODE_HELPER_FAILED: ' + stderr.slice(-500)));
        return;
      }
      try {
        const envelope = JSON.parse(stdout) as { ok?: boolean; data?: unknown; error?: string };
        if (envelope.ok !== true || !envelope.data) {
          finish(new Error(envelope.error || 'AUTOPILOT_JOYCODE_MODEL_FAILED'));
          return;
        }
        finish(undefined, envelope.data as DeepSeekResponse);
      } catch {
        finish(new Error('AUTOPILOT_JOYCODE_RESPONSE_INVALID'));
      }
    });
    child.stdin.on('error', (error) => finish(new Error('AUTOPILOT_JOYCODE_HELPER_FAILED: ' + error.message)));
    child.stdin.end(JSON.stringify({ provider: 'joycode', body }));
  });
}

async function requestModel(
  run: AutopilotRun,
  messages: DeepSeekMessage[],
  signal: AbortSignal,
  dependencies: AutopilotRunnerDependencies,
): Promise<DeepSeekResponse> {
  return run.policy.provider === 'joycode'
    ? requestJoyCode(run, messages, signal, dependencies)
    : requestDeepSeek(run, messages, signal, dependencies);
}

function normalizeAutopilotCommand(value: unknown): string | string[] | undefined {
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string')) {
    return value as string[];
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((item) => typeof item === 'string')) {
        return parsed as string[];
      }
    } catch {
      // Preserve ordinary shell strings even when they begin with '['.
    }
  }
  return value;
}

function appendRecentToolName(current: string[] | undefined, name: string): string[] {
  return [...(current ?? []), name].slice(-RECENT_TOOL_TRACE_LIMIT);
}

// A Process acceptance receipt is not evidence that a command has finished.
// Reuse the canonical Process owner; never reissue the accepted command.
export function autopilotPendingProcess(value: unknown): { pending: boolean; processId?: string; timeoutMs?: number } {
  const envelope = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const receipt =
    envelope.structuredContent && typeof envelope.structuredContent === 'object'
      ? (envelope.structuredContent as Record<string, unknown>)
      : envelope;
  const pending =
    receipt.accepted === true && ['starting', 'running', 'running_recovered'].includes(String(receipt.status ?? ''));
  if (!pending) return { pending: false };
  const id = receipt.processId;
  const validId =
    typeof id === 'string' &&
    (/^proc_[A-Za-z0-9_]{1,123}$/.test(id) ||
      /^lightweight:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id));
  const timeout = receipt.timeoutMs;
  return {
    pending: true,
    ...(validId ? { processId: id as string } : {}),
    ...(typeof timeout === 'number' && Number.isSafeInteger(timeout) && timeout > 0 ? { timeoutMs: timeout } : {}),
  };
}

export function autopilotTerminalProcessEvidence(handle: ProcessHandle): Record<string, unknown> | undefined {
  if (!handle.completed || !['succeeded', 'failed', 'timed_out', 'cancelled', 'orphaned'].includes(handle.status))
    return undefined;
  return {
    processId: handle.processId,
    completed: true,
    status: handle.status,
    ok: handle.ok === true && handle.status === 'succeeded' && handle.exitCode === 0 && !handle.timedOut,
    exitCode: handle.exitCode ?? null,
    timedOut: handle.timedOut ?? false,
    stdoutTail: handle.stdoutTail ?? handle.stdout ?? '',
    stderrTail: handle.stderrTail ?? handle.stderr ?? '',
  };
}

async function joinAutopilotProcess(
  controllerHome: string,
  repoId: string,
  processId: string,
  timeoutMs: number | undefined,
  signal: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  const deadline = Date.now() + Math.min(600_000, timeoutMs ?? 60_000) + 15_000;
  // Read only the authoritative Process; do not pass cancellation to it,
  // because pausing the Agent must not kill an already accepted command.
  while (!signal.aborted && Date.now() < deadline) {
    try {
      const handle = await waitRepositoryCommandProcess(controllerHome, repoId, processId, {
        timeoutMs: Math.min(2_000, Math.max(1, deadline - Date.now())),
      });
      const terminal = autopilotTerminalProcessEvidence(handle);
      if (terminal) return terminal;
      if (handle.completed) break;
    } catch {
      break;
    }
  }
  return undefined;
}

function boundedToolResult(value: unknown): string {
  const text = JSON.stringify(value);
  return text.length <= TOOL_RESULT_MAX_CHARS ? text : text.slice(0, TOOL_RESULT_MAX_CHARS - 100) + '...<truncated>';
}

function recentModelMessages(messages: DeepSeekMessage[]): DeepSeekMessage[] {
  if (messages.length <= 2) return messages;
  const assistantIndexes = messages
    .map((message, index) => (message.role === 'assistant' ? index : -1))
    .filter((index) => index >= 2);
  if (assistantIndexes.length <= RECENT_ASSISTANT_ROUNDS) return messages;
  const start = assistantIndexes[assistantIndexes.length - RECENT_ASSISTANT_ROUNDS];
  return [
    messages[0],
    messages[1],
    {
      role: 'user',
      content:
        'Earlier repository exploration was compacted to control context growth. Re-read any repository fact you still need; do not assume omitted tool output remains current.',
    },
    ...messages.slice(start),
  ];
}

export async function runAutopilotLoop(
  controllerHome: string,
  repoId: string,
  requirementId: string,
  signal: AbortSignal,
  dependencies: AutopilotRunnerDependencies = {},
): Promise<void> {
  const requirementRecord = readRequirement({ controllerHome }, requirementId);
  if (!requirementRecord) throw new Error(`AUTOPILOT_REQUIREMENT_NOT_FOUND: ${requirementId}`);
  const requirement = requirementSemanticView(requirementRecord.value);
  const initialRecord = readAutopilotRun(controllerHome, repoId, requirementId);
  if (!initialRecord) throw new Error(`AUTOPILOT_RUN_NOT_FOUND: ${requirementId}`);
  if (signal.aborted || initialRecord.value.status !== 'running') return;
  if (requirement.revision !== initialRecord.value.requirementRevision) {
    throw new Error(
      `AUTOPILOT_REQUIREMENT_REVISION_CHANGED: approved=${initialRecord.value.requirementRevision},current=${requirement.revision}`,
    );
  }
  const plans = listPlanContracts({ controllerHome, repoId, status: 'active', limit: 100 });
  const messages: DeepSeekMessage[] = [
    { role: 'system', content: systemPrompt(initialRecord.value, requirement, plans) },
    {
      role: 'user',
      content:
        'Continue the approved Requirement autonomously. Choose one concrete highest-value remaining-work slice. Use no more than six consecutive read-only inspections, then implement or validate that slice and record a structured decision. Do not spend the run rediscovering the whole repository.',
    },
  ];

  // Run persistence stores only the correlation ID, not Process truth.
  // After a Runtime restart, reconcile it before another model/tool round.
  let pendingProcessId = initialRecord.value.pendingProcessId;
  if (initialRecord.value.pendingCommandRequestId && !pendingProcessId) {
    const requestId = initialRecord.value.pendingCommandRequestId;
    let resolvedProcessId: string | undefined;
    try {
      resolvedProcessId = resolveRepositoryCommandProcessIdByRequestId(
        controllerHome,
        repoId,
        initialRecord.value.checkoutId,
        requestId,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      updateAutopilotRun(
        controllerHome,
        repoId,
        requirementId,
        (run) => ({
          ...run,
          status: 'paused',
          stopReason: 'process_admission_unconfirmed:' + requestId,
          lastSummary:
            'The original Process request identity could not be safely read. Its outcome remains unknown; do not replay it. ' +
            detail.slice(0, 500),
        }),
        'autopilot_process_admission_unconfirmed',
      );
      return;
    }
    if (!resolvedProcessId) {
      updateAutopilotRun(
        controllerHome,
        repoId,
        requirementId,
        (run) => ({
          ...run,
          status: 'paused',
          stopReason: 'process_admission_unconfirmed:' + requestId,
          lastSummary:
            'No canonical Process request binding or lightweight handle is visible for this request ID. Its outcome remains unknown; do not replay it.',
        }),
        'autopilot_process_admission_unconfirmed',
      );
      return;
    }
    pendingProcessId = resolvedProcessId;
    updateAutopilotRun(
      controllerHome,
      repoId,
      requirementId,
      (run) => {
        const next = { ...run, pendingProcessId: resolvedProcessId };
        delete next.pendingCommandRequestId;
        next.lastSummary =
          'Recovered the original Process ID from its canonical request binding; joining the existing command without replay.';
        return next;
      },
      'autopilot_process_request_reconciled',
    );
  }
  if (pendingProcessId) {
    const processId = pendingProcessId;
    const valid = autopilotPendingProcess({ accepted: true, status: 'running', processId }).processId === processId;
    const terminal = valid
      ? await joinAutopilotProcess(controllerHome, repoId, processId, undefined, signal)
      : undefined;
    if (signal.aborted) return;
    if (!terminal) {
      const current = readAutopilotRun(controllerHome, repoId, requirementId)?.value;
      if (current?.status === 'running') {
        updateAutopilotRun(
          controllerHome,
          repoId,
          requirementId,
          (run) => ({
            ...run,
            status: 'paused',
            stopReason: 'process_terminal_unconfirmed:' + processId,
            lastSummary:
              'Reconcile the persisted Process ID with Forge Process Runtime before resuming. Never replay the command.',
          }),
          'autopilot_process_reconciliation_required',
        );
      }
      return;
    }
    messages.push({
      role: 'user',
      content:
        'Recovered terminal receipt for the previously accepted execute_command from Forge Process Runtime (not a new command): ' +
        boundedToolResult(terminal) +
        '. Use this evidence; do not reissue that command.',
    });
  }

  while (!signal.aborted) {
    const currentRecord = readAutopilotRun(controllerHome, repoId, requirementId);
    if (!currentRecord || currentRecord.value.status !== 'running') return;
    const current = currentRecord.value;
    const latestRequirementRecord = readRequirement({ controllerHome }, requirementId);
    if (!latestRequirementRecord) {
      updateAutopilotRun(
        controllerHome,
        repoId,
        requirementId,
        (run) => ({ ...run, status: 'blocked', stopReason: 'requirement_missing' }),
        'autopilot_requirement_blocked',
      );
      return;
    }
    const latestRequirement = requirementSemanticView(latestRequirementRecord.value);
    if (latestRequirement.revision !== current.requirementRevision) {
      updateAutopilotRun(
        controllerHome,
        repoId,
        requirementId,
        (run) => ({
          ...run,
          status: 'paused',
          stopReason: `requirement_revision_changed:approved=${run.requirementRevision},current=${latestRequirement.revision}`,
        }),
        'autopilot_reapproval_required',
      );
      return;
    }
    const authorization = dependencies.validateAuthorization?.() ?? { ok: true };
    if (!authorization.ok) {
      updateAutopilotRun(
        controllerHome,
        repoId,
        requirementId,
        (run) => ({
          ...run,
          status: 'paused',
          stopReason: authorization.reason?.slice(0, 1000) || 'authorization_invalid',
        }),
        'autopilot_authorization_paused',
      );
      return;
    }
    const windowUsage = budgetUsage(current);
    if (windowUsage.turns >= current.policy.maxTurns) {
      updateAutopilotRun(
        controllerHome,
        repoId,
        requirementId,
        (run) => ({ ...run, status: 'paused', stopReason: 'max_turns_reached' }),
        'autopilot_budget_paused',
      );
      return;
    }
    if (windowUsage.toolCalls >= current.policy.maxToolCalls) {
      updateAutopilotRun(
        controllerHome,
        repoId,
        requirementId,
        (run) => ({ ...run, status: 'paused', stopReason: 'max_tool_calls_reached' }),
        'autopilot_budget_paused',
      );
      return;
    }
    if (windowUsage.totalTokens >= current.policy.maxTotalTokens) {
      updateAutopilotRun(
        controllerHome,
        repoId,
        requirementId,
        (run) => ({ ...run, status: 'paused', stopReason: 'max_total_tokens_reached' }),
        'autopilot_budget_paused',
      );
      return;
    }

    const response = await requestModel(current, recentModelMessages(messages), signal, dependencies);
    const assistant = response.choices?.[0]?.message;
    if (!assistant) throw new Error('AUTOPILOT_MODEL_RESPONSE_INVALID');
    const usage = usageOf(response);
    updateAutopilotRun(
      controllerHome,
      repoId,
      requirementId,
      (run) => ({
        ...run,
        // The next model response has now consumed the prior Process receipt.
        pendingProcessId: undefined,
        pendingCommandRequestId: undefined,
        usage: {
          promptTokens: run.usage.promptTokens + usage.promptTokens,
          completionTokens: run.usage.completionTokens + usage.completionTokens,
          totalTokens: run.usage.totalTokens + usage.totalTokens,
          turns: run.usage.turns + 1,
          toolCalls: run.usage.toolCalls,
        },
      }),
      'autopilot_model_turn_recorded',
    );
    messages.push({ role: 'assistant', content: assistant.content ?? null, tool_calls: assistant.tool_calls });

    const toolCalls = assistant.tool_calls ?? [];
    if (toolCalls.length === 0) {
      messages.push({
        role: 'user',
        content: 'Use repository tools or call forge_autopilot_decision. Do not end with unstructured prose.',
      });
      continue;
    }

    let needsNextModelRound = false;
    for (const toolCall of toolCalls) {
      if (signal.aborted) return;
      const latest = readAutopilotRun(controllerHome, repoId, requirementId)?.value;
      if (!latest || latest.status !== 'running') return;
      // A long command's terminal result must be consumed by the model before
      // another tool from the same response can perform a second effect.
      if (needsNextModelRound) {
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify({
            error: 'AUTOPILOT_PROCESS_RESULT_REQUIRES_NEXT_MODEL_ROUND',
            message: 'This tool was not executed. Inspect the preceding Process terminal receipt, then decide again.',
          }),
        });
        continue;
      }
      if (budgetUsage(latest).toolCalls >= latest.policy.maxToolCalls) {
        updateAutopilotRun(
          controllerHome,
          repoId,
          requirementId,
          (run) => ({ ...run, status: 'paused', stopReason: 'max_tool_calls_reached' }),
          'autopilot_budget_paused',
        );
        return;
      }

      let args: Record<string, unknown>;
      try {
        args = JSON.parse(toolCall.function.arguments || '{}') as Record<string, unknown>;
      } catch {
        args = {};
      }

      if (toolCall.function.name === 'forge_autopilot_decision') {
        const decision = decisionFrom(args);
        const checkpoint = decision.currentPlanId && latest.policy.checkpointPlanIds.includes(decision.currentPlanId);
        const status =
          checkpoint || decision.action === 'pause'
            ? 'paused'
            : decision.action === 'complete'
              ? 'completed'
              : decision.action === 'blocked'
                ? 'blocked'
                : 'running';
        updateAutopilotRun(
          controllerHome,
          repoId,
          requirementId,
          (run) => ({
            ...run,
            status,
            currentPlanId: decision.currentPlanId,
            lastSummary: decision.summary,
            stopReason: checkpoint
              ? `human_checkpoint:${decision.currentPlanId}`
              : status === 'running'
                ? undefined
                : decision.action,
            evidenceRefs: [...new Set([...run.evidenceRefs, ...(decision.evidenceRefs ?? [])])].slice(-100),
            inspectionStreak: 0,
            recentToolNames: appendRecentToolName(run.recentToolNames, 'forge_autopilot_decision'),
            usage: { ...run.usage, toolCalls: run.usage.toolCalls + 1 },
          }),
          'autopilot_decision_recorded',
        );
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify({ accepted: true, status, checkpoint: Boolean(checkpoint) }),
        });
        if (status !== 'running') return;
        continue;
      }

      if (!ALLOWED_REPOSITORY_TOOLS.has(toolCall.function.name)) {
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify({ error: 'AUTOPILOT_TOOL_NOT_ALLOWED' }),
        });
        continue;
      }
      args.repo_id = repoId;
      args.checkout_id = latest.checkoutId;
      let inspection =
        toolCall.function.name === 'read_repository_file' ||
        toolCall.function.name === 'repository_git_status' ||
        toolCall.function.name === 'repository_git_diff';
      if (toolCall.function.name === 'execute_command') {
        args.scope = 'repository';
        const normalizedCommand = normalizeAutopilotCommand(args.command);
        if (!normalizedCommand) {
          updateAutopilotRun(
            controllerHome,
            repoId,
            requirementId,
            (run) => ({
              ...run,
              recentToolNames: appendRecentToolName(run.recentToolNames, 'execute_command:invalid'),
              usage: { ...run.usage, toolCalls: run.usage.toolCalls + 1 },
            }),
            'autopilot_tool_call_rejected',
          );
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: JSON.stringify({ error: 'AUTOPILOT_COMMAND_INVALID' }),
          });
          continue;
        }
        args.command = normalizedCommand;
        const classification = classifyRepositoryCommand(normalizedCommand);
        if ((RISK_RANK[classification.risk] ?? 99) > RISK_RANK.workspace_write) {
          updateAutopilotRun(
            controllerHome,
            repoId,
            requirementId,
            (run) => ({
              ...run,
              recentToolNames: appendRecentToolName(run.recentToolNames, 'execute_command:risk_denied'),
              usage: { ...run.usage, toolCalls: run.usage.toolCalls + 1 },
            }),
            'autopilot_tool_call_rejected',
          );
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: JSON.stringify({ error: 'AUTOPILOT_COMMAND_RISK_DENIED', classification }),
          });
          continue;
        }
        inspection = classification.risk === 'readonly';
      }

      if (inspection && (latest.inspectionStreak ?? 0) >= MAX_INSPECTION_STREAK) {
        updateAutopilotRun(
          controllerHome,
          repoId,
          requirementId,
          (run) => ({
            ...run,
            inspectionStreak: MAX_INSPECTION_STREAK,
            recentToolNames: appendRecentToolName(run.recentToolNames, toolCall.function.name + ':inspection_blocked'),
            usage: { ...run.usage, toolCalls: run.usage.toolCalls + 1 },
          }),
          'autopilot_inspection_guard_rejected',
        );
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify({
            error: 'AUTOPILOT_INSPECTION_BUDGET_EXHAUSTED',
            message:
              'Six consecutive read-only inspections are enough. Make a workspace change, run a targeted workspace-write validation, or record a structured blocked/complete/pause decision.',
          }),
        });
        continue;
      }

      if (!dependencies.executeTool) throw new Error('AUTOPILOT_TOOL_EXECUTOR_REQUIRED');
      if (toolCall.function.name === 'execute_command' && !inspection) {
        // The Run records the request before external admission. The existing
        // Process Runtime owns dedupe and command effects; the Run owns only a
        // recovery pointer if an accepted handle never reaches this caller.
        const requestId = 'autopilot_' + randomUUID().replaceAll('-', '');
        updateAutopilotRun(
          controllerHome,
          repoId,
          requirementId,
          (run) => ({
            ...run,
            pendingCommandRequestId: requestId,
          }),
          'autopilot_command_request_recorded',
        );
        args.request_id = requestId;
      }
      let toolResult = await dependencies.executeTool(toolCall.function.name, args);
      const commandReceipt = (
        toolResult && typeof toolResult === 'object'
          ? ((toolResult as Record<string, unknown>).structuredContent ?? toolResult)
          : {}
      ) as Record<string, unknown>;
      const receiptProcessId = typeof commandReceipt.processId === 'string' ? commandReceipt.processId : undefined;
      if (
        toolCall.function.name === 'execute_command' &&
        commandReceipt.accepted === true &&
        receiptProcessId &&
        autopilotPendingProcess({ accepted: true, status: 'running', processId: receiptProcessId }).processId
      ) {
        updateAutopilotRun(
          controllerHome,
          repoId,
          requirementId,
          (run) => ({
            ...run,
            pendingProcessId: receiptProcessId,
          }),
          'autopilot_process_handle_recorded',
        );
      }
      const pending =
        toolCall.function.name === 'execute_command' ? autopilotPendingProcess(toolResult) : { pending: false };
      if (pending.pending) {
        // Persist the correlation before joining. The same Run can reconcile
        // this Process after the Runtime or model transport is restarted.
        if (pending.processId) {
          updateAutopilotRun(
            controllerHome,
            repoId,
            requirementId,
            (run) => ({
              ...run,
              pendingProcessId: pending.processId,
            }),
            'autopilot_process_accepted',
          );
        }
        const terminal = pending.processId
          ? await joinAutopilotProcess(controllerHome, repoId, pending.processId, pending.timeoutMs, signal)
          : undefined;
        if (signal.aborted) return;
        if (!terminal) {
          const current = readAutopilotRun(controllerHome, repoId, requirementId)?.value;
          if (current?.status === 'running') {
            updateAutopilotRun(
              controllerHome,
              repoId,
              requirementId,
              (run) => ({
                ...run,
                status: 'paused',
                stopReason: pending.processId
                  ? 'process_terminal_unconfirmed:' + pending.processId
                  : 'process_identity_missing',
                lastSummary:
                  'Accepted command has no confirmed terminal Process receipt. Inspect the canonical Process ID before resuming; never replay this command.',
              }),
              'autopilot_process_reconciliation_required',
            );
          }
          return;
        }
        toolResult = terminal;
        needsNextModelRound = true;
      }
      if (signal.aborted) return;
      if (toolCall.function.name === 'execute_command' && !inspection) {
        needsNextModelRound = true;
      }
      updateAutopilotRun(
        controllerHome,
        repoId,
        requirementId,
        (run) => ({
          ...run,
          inspectionStreak: inspection ? Math.min(MAX_INSPECTION_STREAK, (run.inspectionStreak ?? 0) + 1) : 0,
          recentToolNames: appendRecentToolName(run.recentToolNames, toolCall.function.name),
          usage: { ...run.usage, toolCalls: run.usage.toolCalls + 1 },
        }),
        'autopilot_tool_call_recorded',
      );
      messages.push({ role: 'tool', tool_call_id: toolCall.id, content: boundedToolResult(toolResult) });
    }
  }
}
