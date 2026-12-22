import type { ExecutionJob, ExecutionJobStatus } from '../../execution/jobs/types';
import { TERMINAL_JOB_STATUSES } from '../../execution/jobs/types';
import {
  childReferenceFromJob,
  hasDurableChildReference,
  isAgentDelegationOperation,
  type ExecutionChildReference,
} from '../../execution/jobs/child-reference';
import type { SuggestedNextAction } from './types';
import {
  classifyFailureCode,
  classifyLegacyFailureMessage,
  type FailureClass,
} from '../../../../packages/protocols/failure';

export type UserFacingErrorClass = FailureClass;

export type UserFacingPhase =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'blocked'
  | 'needs_attention'
  | 'cancelled';

export type OperationDigestSummaryCode =
  | 'delegation_accepted'
  | 'completed_with_files'
  | 'completed'
  | 'failed_with_error'
  | 'timed_out_with_error'
  | 'needs_attention_with_error'
  | 'cancelled_with_error'
  | 'terminal_without_error'
  | 'still_in_phase'
  | 'in_phase';

interface OperationDigest {
  schemaVersion: 1;
  operationId?: string;
  operationType?: string;
  phase: UserFacingPhase;
  status?: string;
  statusLabel: string;
  summaryCode?: OperationDigestSummaryCode;
  summaryParams?: Record<string, string | number>;
  summary: string;
  terminal: boolean;
  /** @deprecated Ambiguous legacy field. Prefer requestAccepted/resultAccepted. */
  accepted?: boolean;
  requestAccepted?: boolean;
  resultAccepted?: boolean | null;
  operation?: string;
  jobId?: string;
  requestId?: string;
  semanticKey?: string;
  createdAt?: string;
  queuedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  timeout?: {
    admissionTimeoutMs?: number;
    queueTimeoutMs?: number;
    executionTimeoutMs?: number;
    interactiveWaitMs?: number;
    admissionDeadlineAt?: string;
    queueDeadlineAt?: string;
    executionDeadlineAt?: string;
    effectiveDeadlineAt?: string;
  };
  resultRef?: string;
  logRefs?: Array<{ title: string; path: string }>;
  changedFiles?: string[];
  evidenceRefs?: Array<{ title: string; summary?: string }>;
  errorClass?: UserFacingErrorClass;
  errorMessage?: string;
  suggestedNextActions: SuggestedNextAction[];
  nextActions?: SuggestedNextAction[];
  rawAvailable: false;
  /** Present when the parent Job only accepted an Agent Run and is not the authority for run progress. */
  childReference?: ExecutionChildReference;
  childRunStatus?: string;
  childLocalJobStatus?: string;
  delegationAccepted?: boolean;
}

function bound(text: string, max = 400): string {
  const value = text.trim();
  return value.length <= max ? value : `${value.slice(0, max)}...`;
}

export function classifyUserFacingError(input: {
  code?: string;
  message?: string;
  status?: string;
  infrastructure?: boolean;
  acceptance?: boolean;
}): UserFacingErrorClass {
  if (input.infrastructure && !input.acceptance) return 'infrastructure_failure';
  if (input.acceptance) return 'acceptance_failure';

  const structured = classifyFailureCode(input.code);
  if (structured !== 'unknown_failure') return structured;

  switch ((input.status ?? '').trim().toLowerCase()) {
    case 'waiting_for_approval':
      return 'approval_required';
    case 'human_attention_required':
    case 'needs_review':
      return 'handoff_required';
    case 'timed_out':
      return 'timeout';
    default:
      break;
  }

  // Compatibility-only fallback for legacy producers that still emit prose
  // without a stable failure code. Machine retry/authorization decisions never
  // consume this presentation classifier.
  return classifyLegacyFailureMessage(input.message);
}

function phaseFromJobStatus(status: ExecutionJobStatus | string): UserFacingPhase {
  switch (status) {
    case 'queued':
    case 'dispatched':
      return 'queued';
    case 'running':
      return 'running';
    case 'waiting_for_dependency':
    case 'waiting_for_workspace':
    case 'waiting_for_heavy_check':
    case 'waiting_for_integration':
    case 'waiting_for_release_barrier':
    case 'waiting_for_approval':
      return 'waiting';
    case 'succeeded':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'timed_out':
      return 'timed_out';
    case 'human_attention_required':
      return 'needs_attention';
    case 'cancelled':
    case 'orphaned':
    case 'stale':
      return 'cancelled';
    default:
      return 'running';
  }
}

export function statusLabelForPhase(phase: UserFacingPhase): string {
  switch (phase) {
    case 'queued':
      return '已排队';
    case 'running':
      return '执行中';
    case 'waiting':
      return '等待中';
    case 'succeeded':
      return '已完成';
    case 'failed':
      return '失败';
    case 'timed_out':
      return '超时';
    case 'blocked':
      return '已阻塞';
    case 'needs_attention':
      return '需要你处理';
    case 'cancelled':
      return '已取消';
    default:
      return '处理中';
  }
}

function defaultNextActions(
  phase: UserFacingPhase,
  jobId?: string,
  errorClass?: UserFacingErrorClass,
): SuggestedNextAction[] {
  if (phase === 'queued' || phase === 'running' || phase === 'waiting') {
    return [
      {
        label: '查看运行状态',
        tool: 'rh_status',
        operation: 'get',
        risk: 'readonly',
        confidence: 'high',
        reason: '读取当前运行事实，不通过 Work lifecycle 操作轮询执行。',
      },
    ];
  }
  if (phase === 'failed' || phase === 'timed_out') {
    if (errorClass === 'acceptance_failure' || errorClass === 'invalid_check_id' || errorClass === 'policy_denied') {
      return [
        {
          label: errorClass === 'policy_denied' ? '检查策略限制' : '修复代码或检查契约',
          tool: 'rh_context',
          operation: 'get',
          risk: 'readonly',
          confidence: 'high',
        },
      ];
    }
    return [
      {
        label: '诊断环境（dry-run）',
        tool: 'rh_project',
        operation: 'repair',
        payload: { repair_operation: 'diagnose', dry_run: true },
        risk: 'readonly',
        confidence: 'high',
      },
    ];
  }
  if (phase === 'needs_attention') {
    return [
      {
        label: '查看待决定事项',
        tool: 'rh_inbox',
        operation: 'list',
        risk: 'readonly',
        confidence: 'high',
      },
    ];
  }
  return [
    {
      label: '查看控制器状态',
      tool: 'rh_status',
      operation: 'get',
      risk: 'readonly',
      confidence: 'medium',
    },
  ];
}

function extractChangedFiles(job: ExecutionJob): string[] {
  const result = job.result && typeof job.result === 'object' ? (job.result as Record<string, unknown>) : {};
  const candidates: string[] = [];
  const pushList = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const entry of value) {
      if (typeof entry === 'string' && entry.trim()) candidates.push(entry.trim());
      else if (entry && typeof entry === 'object' && typeof (entry as { path?: unknown }).path === 'string') {
        candidates.push(String((entry as { path: string }).path));
      }
    }
  };
  pushList(result.changedFiles);
  pushList(result.changed_files);
  pushList(result.paths);
  if (result.session && typeof result.session === 'object') {
    const session = result.session as Record<string, unknown>;
    pushList(session.changedFiles);
    if (Array.isArray(session.operations)) {
      for (const op of session.operations) {
        if (op && typeof op === 'object' && typeof (op as { path?: unknown }).path === 'string') {
          candidates.push(String((op as { path: string }).path));
        }
      }
    }
  }
  if (result.appliedChunks && Array.isArray(result.appliedChunks)) {
    for (const chunk of result.appliedChunks) {
      if (chunk && typeof chunk === 'object') pushList((chunk as { paths?: unknown }).paths);
    }
  }
  return [...new Set(candidates)].slice(0, 30);
}

function readableErrorMessage(job: ExecutionJob): string | undefined {
  const code = job.error?.code?.trim();
  const message = job.error?.message?.trim();
  // Never embed a full JSON response dump into errorMessage.
  if (message) {
    const trimmed = message.trim();
    if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && trimmed.length > 240) {
      return bound(
        `${code || 'STRUCTURED_ERROR'}: see artifactRefs / get_artifact (message ${trimmed.length} chars suppressed)`,
      );
    }
    return bound(message);
  }
  if (code) return bound(code);
  if (job.outcome?.infrastructureError?.message) return bound(job.outcome.infrastructureError.message);
  if (job.status === 'failed') return '任务失败，但未提供详细错误信息。请查看证据或运行诊断。';
  if (job.status === 'timed_out') return '任务超时。';
  if (job.status === 'waiting_for_approval') {
    const approval =
      job.result?.authorization && typeof job.result.authorization === 'object'
        ? (job.result.authorization as Record<string, unknown>)
        : undefined;
    return typeof approval?.humanSummary === 'string' ? approval.humanSummary : '任务正在等待当前对话确认后继续。';
  }
  if (job.status === 'human_attention_required') return '任务需要你的判断后才能继续。';
  return undefined;
}

function childStatusFromResult(job: ExecutionJob): {
  childReference?: ExecutionChildReference;
  childRunStatus?: string;
  childLocalJobStatus?: string;
  delegationAccepted?: boolean;
} {
  const childReference = childReferenceFromJob(job);
  const result = job.result && typeof job.result === 'object' ? (job.result as Record<string, unknown>) : {};
  const localJob =
    result.localJob && typeof result.localJob === 'object'
      ? (result.localJob as Record<string, unknown>)
      : result.job && typeof result.job === 'object'
        ? (result.job as Record<string, unknown>)
        : undefined;
  const childRunStatus =
    typeof result.childRunStatus === 'string'
      ? result.childRunStatus
      : typeof result.runStatus === 'string'
        ? result.runStatus
        : undefined;
  const childLocalJobStatus =
    typeof result.childLocalJobStatus === 'string'
      ? result.childLocalJobStatus
      : typeof localJob?.status === 'string'
        ? localJob.status
        : typeof result.status === 'string' && result.delegated === true
          ? result.status
          : undefined;
  const delegationAccepted =
    result.delegationAccepted === true ||
    result.delegated === true ||
    (TERMINAL_JOB_STATUSES.has(job.status) &&
      job.status === 'succeeded' &&
      hasDurableChildReference(childReference) &&
      isAgentDelegationOperation(job.payload.operation));
  return {
    ...(childReference ? { childReference } : {}),
    ...(childRunStatus ? { childRunStatus } : {}),
    ...(childLocalJobStatus ? { childLocalJobStatus } : {}),
    ...(delegationAccepted ? { delegationAccepted: true } : {}),
  };
}

export function buildJobOperationDigest(
  job: ExecutionJob,
  options: {
    waited?: boolean;
    stillRunning?: boolean;
  } = {},
): OperationDigest {
  const phase = phaseFromJobStatus(job.status);
  const terminal = TERMINAL_JOB_STATUSES.has(job.status);
  const operation = typeof job.payload.operation === 'string' ? job.payload.operation : job.type;
  const errorMessage = readableErrorMessage(job);
  const errorClass =
    errorMessage || job.status === 'failed' || job.status === 'timed_out'
      ? classifyUserFacingError({
          code: job.error?.code,
          message: errorMessage,
          status: job.status,
          infrastructure:
            job.outcome?.failureClass === 'infrastructure_failure' ||
            Boolean(job.outcome?.infrastructureError) ||
            job.status === 'orphaned' ||
            job.status === 'stale',
          acceptance: job.outcome?.failureClass === 'acceptance_failure' || Boolean(job.outcome?.acceptanceFailure),
        })
      : undefined;
  const child = childStatusFromResult(job);
  const logRefs = [
    job.outcome?.process?.stdoutPath ? { title: 'stdout', path: job.outcome.process.stdoutPath } : undefined,
    job.outcome?.process?.stderrPath ? { title: 'stderr', path: job.outcome.process.stderrPath } : undefined,
    job.workerLifecycle?.stderrPath ? { title: 'worker-stderr', path: job.workerLifecycle.stderrPath } : undefined,
  ].filter((entry): entry is { title: string; path: string } => Boolean(entry?.path));
  const resultRef =
    typeof job.result?.resultRef === 'string'
      ? job.result.resultRef
      : typeof job.result?.result_ref === 'string'
        ? job.result.result_ref
        : undefined;

  let summary: string;
  let summaryCode: OperationDigestSummaryCode;
  let summaryParams: Record<string, string | number> = { operation };
  if (child.delegationAccepted && phase === 'succeeded') {
    const runLabel = child.childRunStatus ? `，子 Run 状态 ${child.childRunStatus}` : '';
    const localLabel =
      !child.childRunStatus && child.childLocalJobStatus ? `，Local Job 状态 ${child.childLocalJobStatus}` : '';
    summaryCode = 'delegation_accepted';
    if (child.childRunStatus) summaryParams.childRunStatus = child.childRunStatus;
    if (child.childLocalJobStatus) summaryParams.childLocalJobStatus = child.childLocalJobStatus;
    summary = `已接受 ${operation} 委派${runLabel}${localLabel}。父 Job 完成不代表 Task 验收通过。`;
  } else if (phase === 'succeeded') {
    const files = extractChangedFiles(job);
    if (files.length) {
      summaryCode = 'completed_with_files';
      summaryParams.fileCount = files.length;
      summary = `已完成 ${operation}，涉及 ${files.length} 个文件。`;
    } else {
      summaryCode = 'completed';
      summary = `已完成 ${operation}。`;
    }
  } else if (phase === 'failed' || phase === 'timed_out' || phase === 'needs_attention' || phase === 'cancelled') {
    if (errorMessage) {
      summaryCode =
        phase === 'failed'
          ? 'failed_with_error'
          : phase === 'timed_out'
            ? 'timed_out_with_error'
            : phase === 'needs_attention'
              ? 'needs_attention_with_error'
              : 'cancelled_with_error';
      summaryParams.errorMessage = errorMessage;
      summary = `${statusLabelForPhase(phase)}：${errorMessage}`;
    } else {
      summaryCode = 'terminal_without_error';
      summaryParams.phase = phase;
      summary = `${statusLabelForPhase(phase)}：${operation}`;
    }
  } else if (options.waited && !terminal) {
    summaryCode = 'still_in_phase';
    summaryParams.phase = phase;
    summary = `${operation} 仍在${statusLabelForPhase(phase)}，尚未到终态。`;
  } else {
    summaryCode = 'in_phase';
    summaryParams.phase = phase;
    summary = `${operation} ${statusLabelForPhase(phase)}。`;
  }

  return {
    schemaVersion: 1,
    operationId: job.jobId,
    operationType: job.type,
    phase,
    status: job.status,
    statusLabel: statusLabelForPhase(phase),
    summaryCode,
    summaryParams,
    summary: bound(summary, 500),
    terminal,
    // Keep the legacy field for compatibility; callers must use resultAccepted
    // to decide whether execution/verification succeeded.
    accepted: true,
    requestAccepted: true,
    // Delegation-accepted parent success is not Task/Run result success.
    resultAccepted: terminal ? (child.delegationAccepted ? false : phase === 'succeeded') : null,
    operation,
    jobId: job.jobId,
    requestId: job.requestId,
    semanticKey: job.semanticKey,
    createdAt: job.createdAt,
    queuedAt: job.queuedAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    timeout: {
      admissionTimeoutMs: job.timeoutPolicy?.admissionTimeoutMs ?? job.operationMetadata?.admissionTimeoutMs,
      queueTimeoutMs: job.timeoutPolicy?.queueTimeoutMs ?? job.operationMetadata?.queueTimeoutMs,
      executionTimeoutMs:
        job.timeoutPolicy?.executionTimeoutMs ??
        job.operationMetadata?.executionTimeoutMs ??
        job.operationMetadata?.timeoutMs,
      interactiveWaitMs: job.timeoutPolicy?.interactiveWaitMs ?? job.operationMetadata?.interactiveWaitMs,
      admissionDeadlineAt: job.admissionDeadlineAt,
      queueDeadlineAt: job.queueDeadlineAt,
      executionDeadlineAt: job.executionDeadlineAt,
      effectiveDeadlineAt: job.deadlineAt,
    },
    resultRef,
    logRefs,
    changedFiles: extractChangedFiles(job),
    errorClass,
    errorMessage,
    suggestedNextActions: defaultNextActions(phase, job.jobId, errorClass),
    nextActions: defaultNextActions(phase, job.jobId, errorClass),
    rawAvailable: false,
    ...child,
  };
}

export function buildSyncOperationDigest(input: {
  ok: boolean;
  operation: string;
  summary: string;
  changedFiles?: string[];
  errorClass?: UserFacingErrorClass;
  errorMessage?: string;
  suggestedNextActions?: SuggestedNextAction[];
}): OperationDigest {
  const phase: UserFacingPhase = input.ok ? 'succeeded' : 'failed';
  return {
    schemaVersion: 1,
    operationId: input.operation,
    operationType: input.operation,
    phase,
    status: phase,
    statusLabel: statusLabelForPhase(phase),
    summary: bound(input.summary, 500),
    terminal: true,
    accepted: input.ok,
    requestAccepted: true,
    resultAccepted: input.ok,
    operation: input.operation,
    changedFiles: (input.changedFiles ?? []).slice(0, 30),
    errorClass: input.errorClass,
    errorMessage: input.errorMessage ? bound(input.errorMessage) : undefined,
    suggestedNextActions: input.suggestedNextActions ?? defaultNextActions(phase),
    nextActions: input.suggestedNextActions ?? defaultNextActions(phase),
    rawAvailable: false,
  };
}
