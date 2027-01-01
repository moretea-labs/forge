import type { bindRepositoryEntities } from '../../../repositories/entity-migration';
import { resolveEphemeralWorkspaceTarget } from '../../../repositories/ephemeral-workspace';
import type { RepositoryCommandScopeTarget } from '../../../repositories/command-scope';
import type { ResolvedExecutionIdentity } from '../../execution/execution-identity';
import {
  type findIdenticalRepositoryRegistration,
  getRepository,
  type registerRepository,
  repositorySummary,
  resolveRepositorySelection,
  selectRepositoryCheckout,
} from '../../../repositories/registry';
import {
  effectiveRepositorySourcePolicy,
  isRepositoryManagedIsolation,
  resolveRepositorySourcePinnedTarget,
} from '../../../repositories/source-policy';
import { ensureManagedWorkspace } from '../../../execution/managed-workspace';
import { classifyRepositoryCommand } from '../../../../core/repository-command/classification';
import { normalizeRepositoryCommand } from '../../../../core/repository-command/normalization';
import type { ToolDispatchResult } from '../../../shared/tool-dispatch-result';
import {
  compactCommandOutput,
  compactErrorMessage,
  leadingErrorCode,
  compactRoutingSummary,
  RESPONSE_BUDGET,
} from '../../../shared/response-budget';

export type RepositoryToolResult = ToolDispatchResult;

export function result(value: Record<string, unknown>): RepositoryToolResult {
  // Compact text channel by default; structuredContent remains the machine view.
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

export const DEFAULT_MIGRATION_SAMPLE_LIMIT = 3;

export function withResponseMeta(payload: Record<string, unknown>, startedAt: number): Record<string, unknown> {
  const response = {
    ...payload,
    responseMeta: {
      serverDurationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      structuredPayloadBytes: 0,
    },
  };
  response.responseMeta.structuredPayloadBytes = Buffer.byteLength(JSON.stringify(response), 'utf8');
  return response;
}

export interface RepositoryToolCallerContext {
  sessionId?: string;
  principalId?: string;
  controllerInstanceId?: string;
  /**
   * Trusted in-process worker boundary passed exclusively by the durable worker
   * executor. Public MCP/tool arguments must never populate this field.
   */
  durableWorker?: {
    executionJobId: string;
  };
}

export function resolveRepositorySelectionForTool(
  controllerHome: string,
  args: Record<string, unknown>,
  repoIdValue: string,
): ReturnType<typeof resolveRepositorySelection> {
  const checkoutId = typeof args.checkout_id === 'string' ? args.checkout_id.trim() : '';
  return resolveRepositorySelection({
    repoId: repoIdValue || undefined,
    checkoutId: checkoutId || undefined,
    controllerHome,
    allowSoleRepository: true,
  });
}

export function rawDefaultBranchMergeCommand(
  repository: ReturnType<typeof resolveRepositorySelection>,
  command: unknown,
): boolean {
  if (!repository.defaultBranch) return false;
  const checkout = repository.checkouts.find((entry) => entry.checkoutId === repository.activeCheckoutId);
  if (checkout?.branch !== repository.defaultBranch) return false;
  const normalized = normalizeRepositoryCommand(command);
  if (normalized.kind === 'argv') {
    const executable = normalized.executable?.split('/').pop();
    return executable === 'git' && normalized.args?.[0] === 'merge';
  }
  return /(?:^|[;&|]\s*)git\s+merge\b/.test(normalized.shellCommand ?? '');
}

export function resolveRepositoryCommandTarget(
  controllerHome: string,
  args: Record<string, unknown>,
  repoIdValue: string,
  callerSessionId?: string,
): {
  /** Present only for a repository target; absent for an arbitrary workspace. */
  repository?: ReturnType<typeof resolveRepositorySelection>;
  /** Typed command target used for scope, cwd, policy, audit and approval storage. */
  commandTarget: RepositoryCommandScopeTarget;
  executionIdentity: ResolvedExecutionIdentity;
  workspace?: { workspaceId: string; root: string; registered: false };
} {
  const workspaceRoot = typeof args.workspace_root === 'string' ? args.workspace_root.trim() : '';
  const checkoutId = typeof args.checkout_id === 'string' ? args.checkout_id.trim() : '';
  if (workspaceRoot) {
    if (repoIdValue || checkoutId) {
      throw new Error(
        'EPHEMERAL_WORKSPACE_TARGET_CONFLICT: workspace_root cannot be combined with repo_id or checkout_id',
      );
    }
    const target = resolveEphemeralWorkspaceTarget(workspaceRoot, controllerHome);
    return {
      commandTarget: target.commandTarget,
      executionIdentity: {
        schemaVersion: 1,
        authority: 'ephemeral_workspace',
        repositoryId: target.workspaceId,
        checkoutId: target.checkoutId,
        canonicalRoot: target.canonicalRoot,
      },
      workspace: { workspaceId: target.workspaceId, root: target.canonicalRoot, registered: false },
    };
  }

  let repository = resolveRepositorySelectionForTool(controllerHome, args, repoIdValue);
  const sourcePolicy = effectiveRepositorySourcePolicy(controllerHome, repository);
  const command = args.command as string | string[] | undefined;
  const mutationPaths = Array.isArray(args.mutation_paths)
    ? args.mutation_paths
        .map(String)
        .map((value) => value.trim())
        .filter(Boolean)
    : [];
  const writeIntent =
    command !== undefined &&
    (classifyRepositoryCommand(command, sourcePolicy.developmentBranch ?? repository.defaultBranch).risk !==
      'readonly' ||
      mutationPaths.length > 0);
  const isolationRequested = args.isolate === true;
  // A one-time isolation grant lets a caller escalate for exactly this call,
  // on a 'current' (or unpersisted-default) source, without writing to the
  // persisted SourcePolicy. It reuses the same ensureManagedWorkspace path as
  // 'adaptive'/'isolated' below -- that path was already non-persistent by
  // construction (it never calls writeRepositorySourcePolicy) -- so the only
  // thing this adds is an explicit, named escape hatch instead of forcing
  // every one-off escalation through a permanent policy rewrite. The next
  // call without this flag is rejected again, exactly like before.
  const oneTimeIsolationConfirmed = args.confirm_one_time_isolation === true;

  if (writeIntent && sourcePolicy.persisted) {
    if (sourcePolicy.mode === 'canonical' && isolationRequested) {
      throw new Error('SOURCE_POLICY_ISOLATION_FORBIDDEN:' + repository.sourceId);
    }
    if (sourcePolicy.mode === 'current' && isolationRequested && !oneTimeIsolationConfirmed) {
      throw new Error(
        'SOURCE_POLICY_ISOLATION_REQUIRES_EXPLICIT_MODE:' +
          repository.sourceId +
          ': current-checkout policy forbids isolate=true; ask the user, then either (a) retry this call with ' +
          'confirm_one_time_isolation=true for a one-time escalation that does not change the persisted policy, or ' +
          '(b) call repository_manage with checkout_policy="adaptive" or "isolated" (plus a target checkout) to ' +
          'allow it for this source going forward',
      );
    }
    const selectedIsManaged = isRepositoryManagedIsolation(controllerHome, repository);
    const shouldIsolate =
      sourcePolicy.mode === 'isolated' ||
      (sourcePolicy.mode === 'adaptive' && isolationRequested) ||
      (sourcePolicy.mode === 'current' && isolationRequested && oneTimeIsolationConfirmed);
    if (shouldIsolate && !selectedIsManaged) {
      if (args.dry_run === true) {
        throw new Error(
          'SOURCE_POLICY_ISOLATION_PREVIEW_REQUIRES_PREPARED_CHECKOUT: run the isolated command with a stable request_id first or target an existing managed checkout',
        );
      }
      const isolationIdentity =
        callerSessionId?.trim() || (typeof args.request_id === 'string' ? args.request_id.trim() : '') || '';
      if (!isolationIdentity) {
        throw new Error(
          'SOURCE_POLICY_ISOLATION_IDENTITY_REQUIRED: provide request_id for deterministic managed-workspace reuse',
        );
      }
      const canonical = resolveRepositorySourcePinnedTarget(controllerHome, repository);
      if (!canonical) throw new Error('SOURCE_POLICY_PIN_REQUIRED:' + repository.sourceId);
      const managed = ensureManagedWorkspace(controllerHome, canonical, {
        requestId: 'source-policy:' + isolationIdentity,
        title: 'source-policy-isolation',
      });
      if (!managed.checkoutId) throw new Error('SOURCE_POLICY_MANAGED_CHECKOUT_MISSING');
      repository = selectRepositoryCheckout(getRepository(canonical.repoId, controllerHome), managed.checkoutId);
    }
  } else if (writeIntent && isolationRequested) {
    if (!oneTimeIsolationConfirmed) {
      throw new Error(
        'SOURCE_POLICY_ISOLATION_REQUIRES_PERSISTED_POLICY:' +
          (repository.sourceId ?? '') +
          ': this source has no persisted checkout policy and defaults to current-checkout-only; ask the user, ' +
          'then either (a) retry this call with confirm_one_time_isolation=true for a one-time escalation that ' +
          'does not change the persisted policy, or (b) call repository_manage with checkout_policy="adaptive" ' +
          'or "isolated" (plus a target checkout) to allow isolate=true for this source going forward',
      );
    }
    if (args.dry_run === true) {
      throw new Error(
        'SOURCE_POLICY_ISOLATION_PREVIEW_REQUIRES_PREPARED_CHECKOUT: run the isolated command with a stable request_id first or target an existing managed checkout',
      );
    }
    const isolationIdentity =
      callerSessionId?.trim() || (typeof args.request_id === 'string' ? args.request_id.trim() : '') || '';
    if (!isolationIdentity) {
      throw new Error(
        'SOURCE_POLICY_ISOLATION_IDENTITY_REQUIRED: provide request_id for deterministic managed-workspace reuse',
      );
    }
    // No persisted SourcePolicy exists yet, so there is no pinned canonical
    // target to clone the managed workspace from. One-time isolation on an
    // unpersisted source instead isolates from the repository's own current
    // checkout -- the caller's starting point -- exactly as an explicit
    // pinned target would if one existed.
    const managed = ensureManagedWorkspace(controllerHome, repository, {
      requestId: 'source-policy:' + isolationIdentity,
      title: 'source-policy-isolation-one-time',
    });
    if (!managed.checkoutId) throw new Error('SOURCE_POLICY_MANAGED_CHECKOUT_MISSING');
    repository = selectRepositoryCheckout(getRepository(repository.repoId, controllerHome), managed.checkoutId);
  }

  return {
    repository,
    commandTarget: repository,
    executionIdentity: {
      schemaVersion: 1,
      authority: 'repository',
      repositoryId: repository.repoId,
      checkoutId: repository.activeCheckoutId,
      canonicalRoot: repository.canonicalRoot,
    },
  };
}

export function summarizeEntityMigrationReport(
  report: ReturnType<typeof bindRepositoryEntities>,
  detail = false,
): ReturnType<typeof bindRepositoryEntities> | Record<string, unknown> {
  if (detail) return report;
  const files = report.files.slice(0, DEFAULT_MIGRATION_SAMPLE_LIMIT);
  const errors = report.errors.slice(0, DEFAULT_MIGRATION_SAMPLE_LIMIT);
  return {
    repoId: report.repoId,
    checkoutId: report.checkoutId,
    scanned: report.scanned,
    updated: report.updated,
    unresolved: report.unresolved,
    fileCount: report.files.length,
    errorCount: report.errors.length,
    files,
    errors,
    truncated: report.files.length > files.length || report.errors.length > errors.length,
    omittedFileCount: Math.max(0, report.files.length - files.length),
    omittedErrorCount: Math.max(0, report.errors.length - errors.length),
  };
}

export function summarizeRepositoryRegistration(
  repository: ReturnType<typeof registerRepository>,
  migration: ReturnType<typeof bindRepositoryEntities>,
  detail = false,
  fastPath = false,
): Record<string, unknown> {
  if (detail) {
    return { detailLevel: 'detail', repository, migration, fastPath };
  }
  const checkoutCounts = repository.checkouts.reduce<Record<string, number>>((counts, checkout) => {
    const lifecycle = checkout.lifecycle ?? 'active';
    counts[lifecycle] = (counts[lifecycle] ?? 0) + 1;
    return counts;
  }, {});
  return {
    detailLevel: 'summary',
    repository: {
      ...repositorySummary(repository),
      activeCheckoutId: repository.activeCheckoutId,
      checkoutCount: repository.checkouts.length,
      checkoutCounts,
    },
    migration: summarizeEntityMigrationReport(migration),
    fastPath,
    next: 'Re-call with detail_level=detail only when full checkout or migration evidence is required.',
  };
}

export function summarizeRepositoryInspection(
  repository: ReturnType<typeof getRepository>,
  detail = false,
  includeRemovedCheckouts = true,
): Record<string, unknown> {
  if (detail) {
    const checkouts = includeRemovedCheckouts
      ? repository.checkouts
      : repository.checkouts.filter((checkout) => checkout.lifecycle !== 'removed');
    const omittedRemovedCheckoutCount = repository.checkouts.length - checkouts.length;
    return {
      detailLevel: 'detail',
      repository: {
        ...repository,
        checkouts,
      },
      checkoutCount: repository.checkouts.length,
      returnedCheckoutCount: checkouts.length,
      omittedRemovedCheckoutCount,
      ...(omittedRemovedCheckoutCount > 0
        ? {
            next: 'Set include_removed=true only when removed checkout tombstones are required for repository history audit.',
          }
        : {}),
    };
  }
  const checkoutCounts = repository.checkouts.reduce<Record<string, number>>((counts, checkout) => {
    const lifecycle = checkout.lifecycle ?? 'active';
    counts[lifecycle] = (counts[lifecycle] ?? 0) + 1;
    return counts;
  }, {});
  const activeCheckout = repository.checkouts.find((checkout) => checkout.checkoutId === repository.activeCheckoutId);
  return {
    detailLevel: 'summary',
    repository: {
      ...repositorySummary(repository),
      activeCheckoutId: repository.activeCheckoutId,
      ...(activeCheckout ? { activeCheckout } : {}),
      checkoutCount: repository.checkouts.length,
      checkoutCounts,
    },
    omittedCheckoutCount: Math.max(0, repository.checkouts.length - (activeCheckout ? 1 : 0)),
    next: 'Re-call with detail_level=detail for current checkout history; add include_removed=true only when removed checkout tombstones are required.',
  };
}

export function failure(error: unknown): RepositoryToolResult {
  const message = compactErrorMessage(error);
  const code = leadingErrorCode(message, 'REPOSITORY_TOOL_FAILED');
  const details =
    typeof error === 'object' && error !== null && 'details' in error
      ? (error as { details?: unknown }).details
      : undefined;
  const compactDetails =
    details !== undefined && Buffer.byteLength(JSON.stringify(details) ?? '', 'utf8') > RESPONSE_BUDGET.previewBytes
      ? { omitted: true, message: 'Error details exceeded budget; inspect job/artifact/result refs.' }
      : details;
  return {
    ...result({ error: { code, message, ...(compactDetails !== undefined ? { details: compactDetails } : {}) } }),
    isError: true,
  };
}

export function compactProcessCommandPayload(input: {
  accepted?: boolean;
  mode: string;
  path: string;
  route?: string;
  reasons: string[];
  decision?: unknown;
  /** Repository id for a repository target; absent for an arbitrary workspace target. */
  repoId?: string;
  /** Workspace scope id when the target is an arbitrary workspace. */
  scopeId?: string;
  checkoutId?: string;
  workspace?: { workspaceId: string; root: string; registered: false };
  processId?: string;
  process?: unknown;
  completed?: boolean;
  ok?: boolean;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  durableSideEffects?: Record<string, number>;
  next: string;
  /** summary (default) omits nested process / routing dumps; detail restores diagnostics. */
  detailLevel?: 'summary' | 'detail';
  includeFullProcess?: boolean;
}): Record<string, unknown> {
  const output = compactCommandOutput(input.stdout, input.stderr, { ok: input.ok === true });
  const detail = input.detailLevel === 'detail' || input.includeFullProcess === true;
  const effects = input.durableSideEffects ?? {
    executionJobCount: 0,
    localJobCount: 0,
    workerSpawnCount: 0,
    projectionUpdateCount: 0,
  };
  const reason = input.reasons[0] ?? 'readonly_fast_path';

  // Default success/failure: one authoritative stdout/stderr pair, no nested process dump.
  if (!detail) {
    const completed = input.completed !== false;
    const ok = input.ok === true;
    const payload: Record<string, unknown> = {
      ...(completed ? { ok } : {}),
      accepted: input.accepted ?? true,
      mode: input.mode,
      path: input.path,
      route: input.route ?? input.path,
      reason,
      repoId: input.repoId,
      ...(input.checkoutId ? { checkoutId: input.checkoutId } : {}),
      ...(input.workspace ? { workspace: input.workspace } : {}),
      ...(input.processId ? { processId: input.processId } : {}),
      ...(completed ? { exitCode: input.exitCode ?? (ok ? 0 : 1) } : {}),
      // A running default response otherwise loses its only dependency-bound
      // continuation advice when the detailed Process record is omitted.
      ...(!completed ? { next: input.next } : {}),
      stdout: output.stdout ?? '',
      stderr: output.stderr ?? '',
      ...(output.stdoutTruncated ? { stdoutTruncated: true, stdoutBytes: output.stdoutBytes } : {}),
      ...(output.stderrTruncated ? { stderrTruncated: true, stderrBytes: output.stderrBytes } : {}),
    };
    if (completed && !ok) {
      payload.error = {
        code: 'PROCESS_COMMAND_FAILED',
        message: (output.stderr || 'process_direct command failed').slice(0, 800),
        retryable: false,
        exitCode: input.exitCode ?? 1,
      };
    }
    // Zero side-effects are implicit for process_direct summary; only surface non-zero.
    const nonZeroEffects = Object.fromEntries(
      Object.entries(effects).filter(([, value]) => typeof value === 'number' && value > 0),
    );
    if (Object.keys(nonZeroEffects).length > 0) payload.durableSideEffects = nonZeroEffects;
    return payload;
  }

  return {
    accepted: input.accepted ?? true,
    mode: input.mode,
    path: input.path,
    route: input.route ?? input.path,
    routing: {
      ...compactRoutingSummary({ path: input.path, mode: input.mode, reasons: input.reasons }),
      ...(input.decision ? { decision: input.decision } : {}),
    },
    reason,
    repoId: input.repoId,
    ...(input.checkoutId ? { checkoutId: input.checkoutId } : {}),
    ...(input.workspace ? { workspace: input.workspace } : {}),
    ...(input.processId ? { processId: input.processId } : {}),
    ok: input.ok,
    exitCode: input.exitCode,
    ...output,
    // Nested process only in detail mode; never duplicate stdout/stderr there.
    ...(input.process && typeof input.process === 'object'
      ? {
          process: (() => {
            const record = { ...(input.process as Record<string, unknown>) };
            delete record.stdout;
            delete record.stderr;
            delete record.durableSideEffects;
            return record;
          })(),
        }
      : {}),
    durableSideEffects: effects,
    next: input.next,
    detailLevel: 'detail',
  };
}

export function emptyRepositoryMigration(repository: ReturnType<typeof registerRepository>) {
  return {
    repoId: repository.repoId,
    checkoutId: repository.activeCheckoutId,
    scanned: 0,
    updated: 0,
    unresolved: 0,
    files: [] as string[],
    errors: [] as Array<{ path: string; error: string }>,
  };
}

export function registrationOnlyMetadataRefresh(
  match: ReturnType<typeof findIdenticalRepositoryRegistration>,
): boolean {
  if (!match || match.identical || match.reasons.length === 0) return false;
  const metadataReasons = new Set(['remote_identity_changed', 'default_branch_changed', 'display_name_changed']);
  return match.reasons.every((reason) => metadataReasons.has(reason));
}

export function registrationOnlyAttachedExistingWorktree(repository: ReturnType<typeof registerRepository>): boolean {
  const selected = repository.checkouts.find((checkout) => checkout.checkoutId === repository.activeCheckoutId);
  return (
    selected?.worktree === true && repository.checkouts.some((checkout) => checkout.checkoutId !== selected.checkoutId)
  );
}

export interface RepositoryToolHandlerContext {
  controllerHome: string;
  name: string;
  args: Record<string, unknown>;
  caller?: RepositoryToolCallerContext;
  repoIdValue: string;
  callRepositoryTool: (
    controllerHome: string,
    name: string,
    args: Record<string, unknown>,
    caller?: RepositoryToolCallerContext,
  ) => Promise<RepositoryToolResult | undefined>;
}
