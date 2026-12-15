/**
 * Protocol-neutral Repository tool dispatch authority.
 *
 * One dispatcher below every transport: the MCP tool-mapping surface and the
 * desktop native Agent local harness both call this module, so tool semantics,
 * permission checks and receipts cannot fork between surfaces. The MCP adapter
 * keeps only its tool schema definitions and depends one-way on this module.
 */
import { bindRepositoryEntities } from '../../repositories/entity-migration';
import { buildIncrementalWriteFeedbackField } from './architecture-write-feedback';
import { bootstrapLocalProject, diagnoseLatestLocalProjectSource } from '../../repositories/local-project-onboarding';
import { resolveEphemeralWorkspaceTarget } from '../../repositories/ephemeral-workspace';
import { commandExecutionScopeKey, type RepositoryCommandScopeTarget } from '../../repositories/command-scope';
import type { ResolvedExecutionIdentity } from '../execution/execution-identity';
import {
  auditRepositoryCommand,
  executeRepositoryCommand,
  previewRepositoryCommandExecutionAsync,
} from '../../repositories/command-executor';
import { withRepositoryMutationExclusion } from '../../resources/leases/store';
import {
  disableRepository,
  findIdenticalRepositoryRegistration,
  getRepository,
  listRepositories,
  reconcileRepositoryCheckouts,
  refreshRepository,
  registerRepository,
  removeRepository,
  repositorySummary,
  resolveRepositorySelection,
  selectRepositoryCheckout,
  updateRepository,
  validateRepository,
} from '../../repositories/registry';
import { repositoryGitRemoveWorktree } from '../../repositories/structured-worktree-cleanup';
import { buildControllerWorkbench } from '../../repositories/workbench';
import {
  effectiveRepositorySourcePolicy,
  isRepositoryManagedIsolation,
  repositorySourceGroups,
  repositorySourcePolicySummary,
  resolveRepositorySourcePinnedTarget,
  writeRepositorySourcePolicy,
  type RepositoryCheckoutPolicyMode,
} from '../../repositories/source-policy';
import {
  applySessionlessMutationBatch,
  buildSafePatchPlan,
  isSessionlessTextEditBatch,
} from '../../repositories/safe-patch';
import { buildSyncOperationDigest, classifyUserFacingError } from './operation-digest';
import {
  repositoryGitCommit,
  repositoryGitCreateBranch,
  repositoryGitDeleteBranch,
  repositoryGitDiff,
  repositoryGitFinishWorkflow,
  repositoryGitMergeBranch,
  repositoryGitStatus,
  repositoryGitSwitchBranch,
} from '../../repositories/structured-git';
import { readRepositoryGitStatusSample, writeRepositoryGitStatusSample } from '../../projections/git-status-sampler';
import {
  executeLightweightLanes,
  executeRepositoryBatch,
  integratePatchProposals,
  routeExecution,
  extractPatchPaths,
} from '../../execution/thin-harness';
import {
  classifyRepositoryCommandRoute,
  executeRepositoryCommandViaProcessRuntime,
} from '../../execution/process-runtime/command-facade';
import { ensureManagedWorkspace } from '../../execution/managed-workspace';
import { classifyRepositoryCommand } from '../../../core/repository-command/classification';
import { claimPathWrites } from '../../execution/process-runtime/resource-claims';
import { normalizeRepositoryCommand } from '../../../core/repository-command/normalization';
import { readRepositoryRange } from '../../repositories/inspector';
import { getToolPolicy } from '../tool-policy';
import { redactSensitiveText } from '../../evidence/sensitive-output';
import type { ToolDispatchResult } from '../../shared/tool-dispatch-result';
import {
  compactCommandOutput,
  compactErrorMessage,
  leadingErrorCode,
  compactRoutingSummary,
  RESPONSE_BUDGET,
} from '../../shared/response-budget';

export type RepositoryToolResult = ToolDispatchResult;

function result(value: Record<string, unknown>): RepositoryToolResult {
  // Compact text channel by default; structuredContent remains the machine view.
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

const DEFAULT_MIGRATION_SAMPLE_LIMIT = 3;

function withResponseMeta(payload: Record<string, unknown>, startedAt: number): Record<string, unknown> {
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
}

function resolveRepositorySelectionForTool(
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

function rawDefaultBranchMergeCommand(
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

function resolveRepositoryCommandTarget(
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

function failure(error: unknown): RepositoryToolResult {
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

function compactProcessCommandPayload(input: {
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

function emptyRepositoryMigration(repository: ReturnType<typeof registerRepository>) {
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

function registrationOnlyMetadataRefresh(match: ReturnType<typeof findIdenticalRepositoryRegistration>): boolean {
  if (!match || match.identical || match.reasons.length === 0) return false;
  const metadataReasons = new Set(['remote_identity_changed', 'default_branch_changed', 'display_name_changed']);
  return match.reasons.every((reason) => metadataReasons.has(reason));
}

function registrationOnlyAttachedExistingWorktree(repository: ReturnType<typeof registerRepository>): boolean {
  const selected = repository.checkouts.find((checkout) => checkout.checkoutId === repository.activeCheckoutId);
  return (
    selected?.worktree === true && repository.checkouts.some((checkout) => checkout.checkoutId !== selected.checkoutId)
  );
}

export async function callRepositoryTool(
  controllerHome: string,
  name: string,
  args: Record<string, unknown>,
  caller?: RepositoryToolCallerContext,
): Promise<RepositoryToolResult | undefined> {
  if (!name.startsWith('repository_') && name !== 'read_repository_file' && name !== 'execute_command')
    return undefined;
  try {
    const repoIdValue = typeof args.repo_id === 'string' ? args.repo_id.trim() : '';
    switch (name) {
      case 'read_repository_file': {
        const startedAt = performance.now();
        const repository = resolveRepositorySelection({
          repoId: typeof args.repo_id === 'string' ? args.repo_id : undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        const path = String(args.path ?? '').trim();
        if (!path) throw new Error('REPOSITORY_PATH_REQUIRED: path is required');
        const session = caller?.sessionId
          ? { sessionId: caller.sessionId, repoId: repository.repoId, checkoutId: repository.activeCheckoutId }
          : undefined;
        const range = readRepositoryRange(
          repository.canonicalRoot,
          getToolPolicy('controller', { repoRoot: repository.canonicalRoot }),
          path,
          typeof args.start_line === 'number' ? args.start_line : 1,
          typeof args.end_line === 'number' ? args.end_line : 200,
          session,
        );
        const redacted = redactSensitiveText(range.content);
        return result(
          withResponseMeta({ ...range, content: redacted.text, redactions: redacted.redactions }, startedAt),
        );
      }
      case 'repository_register': {
        const startedAt = performance.now();
        const registerInput = {
          path: String(args.path ?? ''),
          controllerHome,
          displayName: typeof args.display_name === 'string' ? args.display_name : undefined,
          remoteUrl: typeof args.remote_url === 'string' ? args.remote_url : undefined,
          defaultBranch: typeof args.default_branch === 'string' ? args.default_branch : undefined,
          allowNonGit: args.allow_non_git === undefined ? true : Boolean(args.allow_non_git),
          workspaceId: typeof args.workspace_id === 'string' ? args.workspace_id : undefined,
          tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
          aliases: Array.isArray(args.aliases) ? args.aliases.map(String) : undefined,
        };
        const identical = findIdenticalRepositoryRegistration(registerInput);
        if (identical?.identical) {
          const repository = identical.repository;
          // Repeat registration with identical identity returns immediately.
          // No legacy migration / edit-session migration / historical issue
          // scan / old issue rebinding runs on this hot path.
          const migration = emptyRepositoryMigration(repository);
          return result(
            withResponseMeta(
              summarizeRepositoryRegistration(repository, migration, args.detail_level === 'detail', true),
              startedAt,
            ),
          );
        }
        const metadataRefresh = registrationOnlyMetadataRefresh(identical);
        const repository = registerRepository(registerInput);
        // Adding a worktree checkout or changing only display/remote/default-branch
        // metadata preserves repository + checkout authority. Existing entities
        // are already bound to the stable repoId, so a historical migration scan
        // would only add latency and stale unresolved diagnostics.
        const migration =
          registrationOnlyAttachedExistingWorktree(repository) || metadataRefresh
            ? emptyRepositoryMigration(repository)
            : bindRepositoryEntities(repository);
        return result(
          withResponseMeta(
            summarizeRepositoryRegistration(repository, migration, args.detail_level === 'detail', metadataRefresh),
            startedAt,
          ),
        );
      }
      case 'repository_latest_source_diagnose':
        return result({
          diagnosis: diagnoseLatestLocalProjectSource({
            path: typeof args.path === 'string' ? args.path : undefined,
            repoId: typeof args.repo_id === 'string' ? args.repo_id : undefined,
            controllerHome,
          }),
        });
      case 'repository_bootstrap_local_project':
        return result({
          bootstrap: bootstrapLocalProject({
            path: String(args.path ?? ''),
            controllerHome,
            displayName: typeof args.display_name === 'string' ? args.display_name : undefined,
            defaultBranch: typeof args.default_branch === 'string' ? args.default_branch : undefined,
            mode:
              typeof args.mode === 'string'
                ? (args.mode as 'init_git_only' | 'init_git_and_register' | 'replace_registration')
                : undefined,
            replaceRegisteredRepoId:
              typeof args.replace_registered_repo_id === 'string' ? args.replace_registered_repo_id : undefined,
            confirmAuthorization: args.confirm_authorization === true,
          }),
        });
      case 'repository_list': {
        const repositories = listRepositories(controllerHome, { includeRemoved: args.include_removed === true });
        const sources = repositorySourceGroups(controllerHome);
        return result({
          sources,
          sourceCount: sources.length,
          repositoryCount: repositories.length,
          repositoriesOmitted: true,
          next: 'Repository list is source-first. Select an installation repoId from sources[].installations and call repository_get only when physical checkout detail is needed.',
        });
      }
      case 'repository_manage':
      case 'repository_get':
      case 'repository_validate':
      case 'repository_refresh':
      case 'repository_update':
      case 'repository_disable':
      case 'repository_remove': {
        const op =
          name === 'repository_manage'
            ? typeof args.operation === 'string' && args.operation.trim()
              ? args.operation.trim()
              : 'inspect'
            : name === 'repository_get'
              ? 'inspect'
              : name.replace('repository_', '');
        if (op === 'inspect') {
          // Repository inspection is also the bounded reconciliation point for
          // checkout lifecycle drift caused by worktrees being removed outside
          // Forge. Reuse the existing registry reconciler so stale worktrees are
          // not exposed as lifecycle=active to automation callers.
          const { repository } = reconcileRepositoryCheckouts(repoIdValue, controllerHome);
          if (repository.removedAt && args.include_removed !== true) {
            throw new Error(`repository not found: ${repoIdValue}`);
          }
          return result({
            ...summarizeRepositoryInspection(
              repository,
              args.detail_level === 'detail',
              name === 'repository_get' ? args.include_removed === true : true,
            ),
            sourcePolicy: repositorySourcePolicySummary(controllerHome, repository),
          });
        }
        if (op === 'validate') {
          const startedAt = performance.now();
          const repository = getRepository(repoIdValue, controllerHome, { includeRemoved: true });
          const payload = {
            detailLevel: args.detail_level === 'detail' ? 'detail' : 'summary',
            validation: validateRepository(repoIdValue, controllerHome),
            migration: summarizeEntityMigrationReport(
              bindRepositoryEntities(repository),
              args.detail_level === 'detail',
            ),
          };
          return result(withResponseMeta(payload, startedAt));
        }
        if (op === 'refresh') {
          const startedAt = performance.now();
          const repository = refreshRepository(repoIdValue, controllerHome);
          const migration = bindRepositoryEntities(repository);
          return result(
            withResponseMeta(
              summarizeRepositoryRegistration(repository, migration, args.detail_level === 'detail'),
              startedAt,
            ),
          );
        }
        if (op === 'update') {
          const repository = updateRepository(
            repoIdValue,
            {
              displayName: typeof args.display_name === 'string' ? args.display_name : undefined,
              defaultBranch: typeof args.default_branch === 'string' ? args.default_branch : undefined,
              enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
            },
            controllerHome,
          );
          const requestedMode = typeof args.checkout_policy === 'string' ? args.checkout_policy.trim() : '';
          let sourcePolicy;
          if (requestedMode) {
            if (!['canonical', 'adaptive', 'isolated', 'current'].includes(requestedMode)) {
              throw new Error('SOURCE_POLICY_MODE_INVALID:' + requestedMode);
            }
            const checkoutId = typeof args.checkout_id === 'string' ? args.checkout_id.trim() : '';
            if (args.canonical_targets !== undefined && !Array.isArray(args.canonical_targets)) {
              throw new Error('SOURCE_POLICY_CANONICAL_TARGETS_INVALID');
            }
            const canonicalTargets = (Array.isArray(args.canonical_targets) ? args.canonical_targets : []).map(
              (value, index) => {
                if (!value || typeof value !== 'object' || Array.isArray(value)) {
                  throw new Error('SOURCE_POLICY_CANONICAL_TARGET_INVALID:' + index);
                }
                const row = value as Record<string, unknown>;
                const targetRepoId = typeof row.repo_id === 'string' ? row.repo_id.trim() : '';
                const targetCheckoutId = typeof row.checkout_id === 'string' ? row.checkout_id.trim() : '';
                const branch = typeof row.branch === 'string' ? row.branch.trim() : '';
                if (!targetRepoId || !targetCheckoutId) {
                  throw new Error('SOURCE_POLICY_CANONICAL_TARGET_INVALID:' + index);
                }
                return {
                  repoId: targetRepoId,
                  checkoutId: targetCheckoutId,
                  ...(branch ? { branch } : {}),
                };
              },
            );
            if (checkoutId && canonicalTargets.length > 0) {
              throw new Error('SOURCE_POLICY_TARGET_INPUT_CONFLICT');
            }
            if (!checkoutId && canonicalTargets.length === 0) {
              throw new Error('SOURCE_POLICY_TARGET_REQUIRED');
            }
            sourcePolicy = writeRepositorySourcePolicy({
              controllerHome,
              repository,
              ...(checkoutId ? { checkoutId } : {}),
              ...(canonicalTargets.length > 0 ? { targets: canonicalTargets } : {}),
              mode: requestedMode as RepositoryCheckoutPolicyMode,
              developmentBranch: typeof args.development_branch === 'string' ? args.development_branch : undefined,
              expectedRevision:
                typeof args.expected_policy_revision === 'number' ? args.expected_policy_revision : undefined,
            });
          }
          return result({
            repository,
            sourcePolicy: sourcePolicy ?? repositorySourcePolicySummary(controllerHome, repository),
          });
        }
        if (op === 'disable') {
          return result({ repository: disableRepository(repoIdValue, controllerHome) });
        }
        if (op === 'remove') {
          return result({ repository: removeRepository(repoIdValue, controllerHome) });
        }
        return failure(new Error(`REPOSITORY_MANAGE_OPERATION_INVALID: ${op}`));
      }
      case 'repository_workbench': {
        const operation = typeof args.operation === 'string' ? args.operation : 'summary';
        if (operation === 'summary') {
          const workbench = buildControllerWorkbench(controllerHome, {
            repoId: repoIdValue || undefined,
            includeRemoved: args.include_removed === true,
          });
          const checkoutId = typeof args.checkout_id === 'string' ? args.checkout_id.trim() : '';
          if (!checkoutId) return result({ workbench });
          const selected = resolveRepositorySelection({
            repoId: repoIdValue || undefined,
            checkoutId,
            controllerHome,
            allowSoleRepository: true,
          });
          return result({
            workbench: {
              ...workbench,
              selectedCheckout: {
                repoId: selected.repoId,
                checkoutId: selected.activeCheckoutId,
                canonicalRoot: selected.canonicalRoot,
                gitStatus: repositoryGitStatus(selected),
              },
            },
          });
        }
        const payload =
          typeof args.payload === 'object' && args.payload !== null ? (args.payload as Record<string, unknown>) : {};
        const internalTool = {
          batch_execute: 'repository_batch_execute',
          lanes_execute: 'repository_lanes_execute',
          lanes_integrate: 'repository_lanes_integrate',
          execution_route: 'repository_execution_route',
        }[operation];
        if (!internalTool) {
          return failure(new Error(`REPOSITORY_WORKBENCH_OPERATION_INVALID: ${operation}`));
        }
        return callRepositoryTool(controllerHome, internalTool, {
          ...payload,
          repo_id: repoIdValue || payload.repo_id,
          checkout_id: typeof args.checkout_id === 'string' ? args.checkout_id : payload.checkout_id,
        });
      }
      case 'repository_git_status': {
        const startedAt = performance.now();
        const repository = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        const status =
          args.refresh !== false
            ? await writeRepositoryGitStatusSample(controllerHome, repository)
            : readRepositoryGitStatusSample(controllerHome, repository.repoId, repository.activeCheckoutId);
        return result(
          withResponseMeta(
            {
              status: status ?? {
                repoId: repository.repoId,
                checkoutId: repository.activeCheckoutId,
                sampleSource: 'daemon-sample',
                sampled: false,
                observedAt: null,
                staleAgeMs: null,
                message: 'No cached Git status snapshot exists. Omit refresh=false to read the current Git status.',
              },
            },
            startedAt,
          ),
        );
      }

      case 'repository_git_diff': {
        const startedAt = performance.now();
        const repository = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        return result(
          withResponseMeta(
            {
              diff: repositoryGitDiff(repository, { staged: args.staged, paths: args.paths, maxBytes: args.max_bytes }),
            },
            startedAt,
          ),
        );
      }
      case 'repository_git_manage':
      case 'repository_git_create_branch':
      case 'repository_git_switch_branch':
      case 'repository_git_merge_branch':
      case 'repository_git_delete_branch':
      case 'repository_git_remove_worktree': {
        const op =
          name === 'repository_git_manage'
            ? typeof args.operation === 'string'
              ? args.operation.trim()
              : ''
            : name.replace('repository_git_', '');
        if (op === 'create_branch') {
          const repository = resolveRepositorySelection({
            repoId: repoIdValue || undefined,
            checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
            controllerHome,
            allowSoleRepository: true,
          });
          return result({
            repoId: repository.repoId,
            checkoutId: repository.activeCheckoutId,
            ...(repositoryGitCreateBranch(controllerHome, repository, {
              branch: args.branch,
              startPoint: args.start_point,
              switchTo: args.switch_to,
            }) as unknown as Record<string, unknown>),
          });
        }
        if (op === 'switch_branch') {
          const repository = resolveRepositorySelection({
            repoId: repoIdValue || undefined,
            checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
            controllerHome,
            allowSoleRepository: true,
          });
          return result({
            repoId: repository.repoId,
            checkoutId: repository.activeCheckoutId,
            ...(repositoryGitSwitchBranch(controllerHome, repository, { branch: args.branch }) as unknown as Record<
              string,
              unknown
            >),
          });
        }
        if (op === 'merge_branch') {
          const repository = resolveRepositorySelection({
            repoId: repoIdValue || undefined,
            checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
            controllerHome,
            allowSoleRepository: true,
          });
          return result({
            repoId: repository.repoId,
            checkoutId: repository.activeCheckoutId,
            ...(repositoryGitMergeBranch(controllerHome, repository, {
              branch: args.branch,
              noFf: args.no_ff,
            }) as unknown as Record<string, unknown>),
          });
        }
        if (op === 'delete_branch') {
          const repository = resolveRepositorySelection({
            repoId: repoIdValue || undefined,
            checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
            controllerHome,
            allowSoleRepository: true,
          });
          return result({
            repoId: repository.repoId,
            checkoutId: repository.activeCheckoutId,
            ...(repositoryGitDeleteBranch(controllerHome, repository, {
              branch: args.branch,
              force: args.force,
              remote: args.remote,
              expectedRemoteSha: args.expected_remote_sha,
              approvalRequestId: typeof args.approval_request_id === 'string' ? args.approval_request_id : undefined,
            }) as unknown as Record<string, unknown>),
          });
        }
        if (op === 'remove_worktree') {
          if (!repoIdValue) throw new Error('REPOSITORY_ID_REQUIRED');
          const repository = getRepository(repoIdValue, controllerHome);
          if (!repository) throw new Error('REPOSITORY_NOT_FOUND');
          return result({
            cleanup: repositoryGitRemoveWorktree(controllerHome, repository, {
              checkoutId: String(args.checkout_id ?? '').trim(),
              expectedHead: typeof args.expected_head === 'string' ? args.expected_head : undefined,
              expectedIdentity: typeof args.expected_identity === 'string' ? args.expected_identity : undefined,
              previewToken: typeof args.preview_token === 'string' ? args.preview_token : undefined,
              confirmCleanup: args.confirm_cleanup === true,
            }),
          });
        }
        return failure(new Error(`REPOSITORY_GIT_MANAGE_OPERATION_INVALID: ${op}`));
      }
      case 'repository_git_commit': {
        const startedAt = performance.now();
        const repository = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        return result(
          withResponseMeta(
            {
              commit: repositoryGitCommit(controllerHome, repository, {
                message: args.message,
                paths: args.paths,
                allowEmpty: args.allow_empty,
              }),
            },
            startedAt,
          ),
        );
      }
      case 'repository_git_finish_workflow': {
        const repository = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        return result({
          finish: repositoryGitFinishWorkflow(controllerHome, repository, {
            featureBranch: args.feature_branch,
            targetBranch: args.target_branch,
            deleteBranch: args.delete_branch,
            noFf: args.no_ff,
          }),
        });
      }
      case 'repository_safe_patch_plan': {
        const startedAt = performance.now();
        const repository = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        return result(
          withResponseMeta(
            {
              repoId: repository.repoId,
              checkoutId: repository.activeCheckoutId,
              plan: buildSafePatchPlan(repository, { operations: args.operations, chunkSize: args.chunk_size }),
            },
            startedAt,
          ),
        );
      }
      case 'repository_safe_patch_apply': {
        const startedAt = performance.now();
        const repository = resolveRepositorySelectionForTool(controllerHome, args, repoIdValue);
        const patchPaths = extractPatchPaths(args.operations);
        if (
          args.validation_only === true ||
          args.check_ids ||
          args.validation_request_id ||
          args.continue_on_error === true
        ) {
          throw new Error('SAFE_PATCH_LEGACY_SESSION_RETIRED');
        }
        if (!isSessionlessTextEditBatch(args.operations)) {
          throw new Error('SAFE_PATCH_MUTATION_NOT_SUPPORTED_BY_SESSIONLESS_PLANNER');
        }
        const atomicClaims =
          patchPaths.length > 0 ? claimPathWrites(patchPaths, repository.activeCheckoutId, repository.repoId) : [];
        const atomic = withRepositoryMutationExclusion(
          controllerHome,
          repository.repoId,
          'mcp:repository_safe_patch_atomic',
          () =>
            applySessionlessMutationBatch(repository, {
              operations: args.operations,
              allowedPaths: args.allowed_paths,
              refreshFingerprints: args.refresh_fingerprints,
            }),
          60_000,
          atomicClaims,
        );
        const firstFailure = atomic.failures[0];
        const digest = buildSyncOperationDigest({
          ok: atomic.status === 'applied',
          operation: 'repository_safe_patch_apply',
          summary:
            atomic.status === 'applied'
              ? `原子补丁已应用：${atomic.changedFiles.join(', ')}（无持久编辑生命周期）。`
              : atomic.status === 'partial'
                ? `原子补丁已局部应用：${atomic.changedFiles.join(', ')}；冲突语义组未落地：${firstFailure?.message ?? '需要局部合并'}`
                : `原子补丁未应用：${firstFailure?.message ?? '请刷新源码后重试'}`,
          changedFiles: atomic.changedFiles,
          errorClass:
            atomic.status === 'applied'
              ? undefined
              : classifyUserFacingError({ code: firstFailure?.code, message: firstFailure?.message }),
          errorMessage: firstFailure?.message,
        });
        const payload = {
          repoId: repository.repoId,
          checkoutId: repository.activeCheckoutId,
          ...atomic,
          terminal: true,
          phase: digest.phase,
          statusLabel: digest.statusLabel,
          summary: digest.summary,
          digest,
          ...buildIncrementalWriteFeedbackField(repository.canonicalRoot, atomic.status, atomic.changedFiles),
          reviewEvidence:
            atomic.receipts?.length || atomic.receipt
              ? {
                  source: 'atomic_patch',
                  receipts: atomic.receipts ?? (atomic.receipt ? [atomic.receipt] : []),
                  semanticReviewAuthority: 'chatgpt',
                  next: 'Use repository.git diff_paths for the exact reviewable diff; no persistent edit lifecycle was created.',
                }
              : undefined,
          suggestedNextActions: digest.suggestedNextActions,
        };
        const response = result(withResponseMeta(payload, startedAt));
        return atomic.status === 'applied' ? response : { ...response, isError: true };
      }
      case 'execute_command': {
        if (args.scope !== undefined && args.scope !== 'repository')
          throw new Error('COMMAND_SCOPE_INVALID: host scope uses the authorized host command lane');
        if (args.shell_command !== undefined)
          throw new Error('COMMAND_SCOPE_INVALID: shell_command requires scope=host');
        if (args.command === undefined) throw new Error('COMMAND_REQUIRED: repository commands require command');
        if (args.dry_run === true) {
          const target = resolveRepositoryCommandTarget(controllerHome, args, repoIdValue, caller?.sessionId);
          const { commandTarget } = target;
          const { execution } = await previewRepositoryCommandExecutionAsync(
            commandTarget,
            {
              command: args.command as string | string[],
              mutationPaths: Array.isArray(args.mutation_paths)
                ? args.mutation_paths
                    .map(String)
                    .map((path) => path.trim())
                    .filter(Boolean)
                : undefined,
              cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
              dryRun: true,
              allowNonGitWorkspace: target.workspace !== undefined,
            },
            controllerHome,
          );
          auditRepositoryCommand(controllerHome, commandTarget, execution);
          const {
            repoId: _previewRepoId,
            checkoutId: _previewCheckoutId,
            ...workspacePreviewFields
          } = execution as unknown as Record<string, unknown>;
          return result({
            ...(commandTarget.repoId ? (execution as unknown as Record<string, unknown>) : workspacePreviewFields),
            ...(commandTarget.repoId ? {} : { scopeId: commandExecutionScopeKey(commandTarget) }),
            ...(target.workspace ? { workspace: target.workspace } : {}),
          });
        }
        const target = resolveRepositoryCommandTarget(controllerHome, args, repoIdValue, caller?.sessionId);
        const { repository, commandTarget, executionIdentity } = target;
        // Repository targets keep their established identity fields. An arbitrary
        // workspace target reports a workspace scope id and never a repository id.
        const commandScopeKey = commandExecutionScopeKey(commandTarget);
        const scopeFields: Record<string, unknown> = repository
          ? { repoId: commandScopeKey, checkoutId: commandTarget.activeCheckoutId }
          : { scopeId: commandScopeKey };
        const mutationPaths = Array.isArray(args.mutation_paths)
          ? args.mutation_paths
              .map(String)
              .map((path) => path.trim())
              .filter(Boolean)
          : undefined;
        if (args.mutation_paths !== undefined && (!mutationPaths || mutationPaths.length === 0)) {
          throw new Error(
            'COMMAND_MUTATION_PATHS_INVALID: mutation_paths must contain at least one repository-relative path',
          );
        }
        // Repository mutation safety is decided by Git/Process/Lease and
        // physical-checkout fences, never by a semantic task record.
        // Git integration owns its repository, scope and concurrency checks;
        // semantic task completion never admits or denies this operation.
        const timeoutMs =
          typeof args.timeout_ms === 'number'
            ? args.timeout_ms
            : typeof args.timeout_ms === 'string'
              ? Number(args.timeout_ms)
              : undefined;
        const maxOutputBytes =
          typeof args.max_output_bytes === 'number'
            ? args.max_output_bytes
            : typeof args.max_output_bytes === 'string'
              ? Number(args.max_output_bytes)
              : undefined;
        // Worker-owned durable executions must not re-enter Fast Path or create a
        // nested ExecutionJob. Local Job remains the worker settlement surface.
        const fromDurableWorker = args.__from_durable_worker === true || typeof args.__execution_job_id === 'string';
        // Process Runtime owns local async execution. apply_mode=async means
        // return its Process handle immediately; it must not promote a local
        // command into the retired ExecutionJob path. Explicit mode=durable
        // remains a separate external-Controller boundary.
        const returnHandleImmediately =
          args.apply_mode === 'async' || args.mode === 'async' || args.async === true || args.background === true;
        const forceDurable = fromDurableWorker || args.mode === 'durable' || args.force_durable === true;
        const routeClass = classifyRepositoryCommandRoute(args.command as string | string[], {
          forceDurable,
          defaultBranch: commandTarget.defaultBranch,
          timeoutMs,
          mutationPaths,
        });
        const processRequestId = typeof args.request_id === 'string' ? args.request_id.trim() : '';
        // Compatibility boundary only: this facade owns repository-domain
        // context (target resolution, Git/source mutation fencing and legacy
        // response translation), while Unified Process Runtime owns execution,
        // handles, cancellation and persistence. Do not create another generic
        // command executor here. Thin Harness is consulted only for an explicit
        // external durable boundary, not as a second command classifier.
        const routingDecision = forceDurable
          ? routeExecution({
              operation: 'execute_command',
              mode: 'durable',
              timeoutMs,
              background: args.background === true || args.async === true,
            })
          : {
              mode: 'fast' as const,
              reasons: ['repository_command_process_runtime_authoritative'],
              risk: 'unknown' as const,
              estimatedClass: 'unknown' as const,
              requiresIsolation: false,
              requiresRecovery: false,
              suggestedOperation: undefined,
              effects: {
                readsWorkspace: true,
                mutatesWorkspace: true,
                mutatesGitRefs: false,
                remoteWrite: false,
              },
            };
        // Unified Process Runtime for local commands (Direct/Managed) when not forced durable.
        // Ephemeral workspaces cannot persist a recoverable async Process handle,
        // so their async requests remain promotion-required below.
        if (!forceDurable && !fromDurableWorker && !(target.workspace && returnHandleImmediately)) {
          try {
            if (routeClass.route === 'reject') {
              return result({
                accepted: false,
                mode: 'reject',
                path: routeClass.reason,
                route: 'reject',
                status: 'rejected',
                ...scopeFields,
                workspace: target.workspace,
                message:
                  routeClass.reason === 'standalone_recovery_lifecycle_required'
                    ? 'Canonical Runtime and connector lifecycle operations must be submitted to the standalone Forge Recovery owner, not executed as a child of repository Process Runtime.'
                    : 'Repository command execution was rejected by Process Runtime routing policy.',
                suggestedOperation:
                  routeClass.reason === 'standalone_recovery_lifecycle_required'
                    ? 'Use the standalone Forge Recovery connector.'
                    : routingDecision.suggestedOperation,
                durableSideEffects: {
                  executionJobCount: 0,
                  localJobCount: 0,
                  workerSpawnCount: 0,
                  projectionUpdateCount: 0,
                },
              });
            }
            if (routeClass.route === 'durable' && target.workspace) {
              return result({
                accepted: false,
                mode: 'durable',
                path: 'ephemeral_workspace_promotion_required',
                ...scopeFields,
                workspace: target.workspace,
                message:
                  'Ephemeral workspaces must be registered before durable remote effects so Process identity and reconciliation have a stable repository authority.',
                suggestedOperation: 'repository_register',
              });
            }
            if (
              routeClass.route === 'process_direct' ||
              routeClass.route === 'process_managed' ||
              routeClass.route === 'durable'
            ) {
              const processResult = await executeRepositoryCommandViaProcessRuntime({
                controllerHome,
                repository: commandTarget,
                command: args.command as string | string[],
                mutationPaths,
                cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
                timeoutMs,
                interactiveWaitMs: returnHandleImmediately
                  ? 0
                  : typeof args.interactive_wait_ms === 'number'
                    ? args.interactive_wait_ms
                    : undefined,
                maxOutputBytes,
                returnHandleImmediately,
                requestId: processRequestId || undefined,
                executionIdentity,
                allowNonGitWorkspace: target.workspace !== undefined,
                principalId: caller?.principalId ?? undefined,
              });
              if (processResult.route === 'process_direct' || processResult.route === 'process_managed') {
                const handle = processResult.process;
                const detailLevel = args.detail_level === 'detail' || args.detail === true ? 'detail' : 'summary';
                const directWithoutHandle = processResult.route === 'process_direct' && !handle;
                const directNotExecuted =
                  directWithoutHandle &&
                  processResult.executionStatus !== undefined &&
                  processResult.executionStatus !== 'executed';
                if (directNotExecuted) {
                  const authorization = processResult.authorizationDecision ?? {
                    decision: 'deny' as const,
                    reason: 'Command was not executed because the required authorization was not satisfied.',
                  };
                  return result({
                    accepted: false,
                    mode: processResult.route,
                    path: processResult.reason ?? routeClass.reason,
                    route: processResult.route,
                    ...scopeFields,
                    workspace: target.workspace,
                    status: processResult.executionStatus,
                    policyDecision: processResult.policyDecision ?? 'approval_required',
                    authorization,
                    ...(processResult.approvalRequestId ? { approvalRequestId: processResult.approvalRequestId } : {}),
                    message:
                      authorization.decision === 'user_confirmation_required'
                        ? authorization.humanSummary
                        : authorization.reason,
                    suggestedOperation: 'execute_command(dry_run=true)',
                  });
                }
                const completed = directWithoutHandle || handle?.completed === true;
                const status = directWithoutHandle
                  ? processResult.ok === true
                    ? 'succeeded'
                    : 'failed'
                  : !handle
                    ? 'rejected'
                    : completed
                      ? handle.cancelled
                        ? 'cancelled'
                        : handle.timedOut
                          ? 'timed_out'
                          : processResult.ok === true
                            ? 'succeeded'
                            : 'failed'
                      : 'running';
                const payload = compactProcessCommandPayload({
                  accepted: true,
                  mode: processResult.route,
                  path: processResult.route,
                  route: processResult.route,
                  reasons: [processResult.reason ?? routeClass.reason, ...routingDecision.reasons],
                  decision: detailLevel === 'detail' ? routingDecision : undefined,
                  ...scopeFields,
                  workspace: target.workspace,
                  processId: handle?.processId,
                  process: detailLevel === 'detail' ? handle : undefined,
                  completed,
                  ok: completed ? processResult.ok : undefined,
                  exitCode: completed ? processResult.exitCode : undefined,
                  stdout: processResult.stdout,
                  stderr: processResult.stderr,
                  durableSideEffects: processResult.durableSideEffects,
                  next: directWithoutHandle
                    ? processResult.reason === 'readonly_fast_path'
                      ? 'Bounded readonly execution completed without Process record / Lease / Local Job / ExecutionJob / Worker.'
                      : 'Bounded ephemeral workspace execution completed without Process record / Lease / Local Job / ExecutionJob / Worker.'
                    : processResult.route === 'process_direct' || completed
                      ? 'Process Runtime completed without Local Job / ExecutionJob / Worker.'
                      : `Process Runtime is managing ${handle?.processId}. Continue independent work; use process_get only if an observation can change the next decision, then join with process_wait when this result becomes a dependency. Do not re-run or periodically poll.`,
                  detailLevel,
                });
                payload.status = status;
                payload.processId = handle?.processId;
                payload.authorization = {
                  decision: 'allow',
                  source: directWithoutHandle ? 'bounded_read_direct' : 'process_runtime',
                  reason: directWithoutHandle
                    ? 'Readonly repository command executed through the bounded non-persistent direct path.'
                    : 'Repository command executed through Unified Process Runtime.',
                };
                if (directWithoutHandle && processResult.reason !== 'readonly_fast_path') {
                  payload.authorization =
                    processResult.authorizationDecision?.decision === 'allow'
                      ? processResult.authorizationDecision
                      : {
                          decision: 'allow',
                          source: 'ephemeral_workspace_direct',
                          reason:
                            'Bounded ephemeral workspace command executed through the non-persistent direct path.',
                        };
                }
                if (handle?.processId) {
                  payload.resultRef = { kind: 'process_logs', processId: handle.processId };
                }
                // Keep accepted true once the command was admitted to Process Runtime.
                payload.accepted = true;
                return processResult.ok === true || !completed
                  ? result(payload)
                  : { ...result(payload), isError: true };
              }
            }
          } catch (error) {
            // Process Runtime is authoritative. Falling through could spawn the
            // same command again through the legacy Fast/Local Job path.
            if (process.env.FORGE_DEBUG_PROCESS_RUNTIME === '1') {
              console.error('[execute_command] process runtime error', error);
            }
            return failure(error);
          }
        }
        if (target.workspace && (forceDurable || returnHandleImmediately)) {
          return result({
            accepted: false,
            mode: 'durable',
            path: 'ephemeral_workspace_promotion_required',
            ...scopeFields,
            workspace: target.workspace,
            message:
              'Ephemeral workspaces support bounded local Direct/Managed execution only. Register the directory before durable, remote, release, or resumable Work.',
            suggestedOperation: 'repository_register',
          });
        }
        // Durable Worker calls skip Process/Fast above, then use the Local Bridge
        // compatibility projection below for writes/long commands so the worker
        // can settle the legacy child without creating a nested ExecutionJob.
        // Short readonly commands keep the zero-Local-Job direct path.
        if (fromDurableWorker) {
          try {
            const routeClass = classifyRepositoryCommandRoute(args.command as string | string[], {
              forceDurable: false,
              defaultBranch: commandTarget.defaultBranch,
              timeoutMs,
            });
            if (routeClass.route === 'process_direct') {
              const processResult = await executeRepositoryCommandViaProcessRuntime({
                controllerHome,
                repository: commandTarget,
                command: args.command as string | string[],
                cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
                timeoutMs,
                maxOutputBytes,
                requestId: typeof args.request_id === 'string' ? args.request_id : undefined,
                executionIdentity,
                principalId: caller?.principalId ?? undefined,
              });
              if (processResult.route === 'process_direct') {
                const execRecord = processResult.process as unknown as Record<string, unknown> | undefined;
                const ok = processResult.ok === true;
                const inlinePayload = {
                  accepted: ok,
                  mode: 'durable',
                  path: 'durable_worker_inline',
                  routing: compactRoutingSummary({
                    path: 'durable',
                    mode: 'durable',
                    reasons: ['durable_worker_inline_process_direct', routeClass.reason, ...routingDecision.reasons],
                  }),
                  ...scopeFields,
                  ok,
                  processId: typeof execRecord?.processId === 'string' ? execRecord.processId : undefined,
                  status: typeof execRecord?.status === 'string' ? execRecord.status : undefined,
                  exitCode: typeof processResult.exitCode === 'number' ? processResult.exitCode : undefined,
                  ...compactCommandOutput(
                    typeof processResult.stdout === 'string' ? processResult.stdout : undefined,
                    typeof processResult.stderr === 'string' ? processResult.stderr : undefined,
                    { ok },
                  ),
                  durableSideEffects: processResult.durableSideEffects,
                  next: 'Durable Worker executed a short readonly repository command inline without a Local Job.',
                };
                return ok ? result(inlinePayload) : { ...result(inlinePayload), isError: true };
              }
            }
          } catch (error) {
            if (process.env.FORGE_DEBUG_PROCESS_RUNTIME === '1') {
              console.error('[execute_command] durable worker inline process runtime error', error);
            }
          }
        }
        return result({
          accepted: false,
          mode: 'durable',
          path: 'external_controller_required',
          routing: compactRoutingSummary({
            path: 'durable',
            mode: 'durable',
            reasons: [routingDecision.reasons.join(','), 'local_bridge_execution_retired'],
          }),
          message:
            'This command requires explicit external Controller handling; Local Bridge Jobs are retired for repository commands.',
          next: 'This execution boundary requires separate external authority; the model chooses an authorized domain capability or alternative command based on the task.',
          externalEffect: {
            outcome: 'not_started',
            ambiguousFailureOutcome: 'outcome_unknown',
            replayPolicy: 'never_auto_retry',
            reconciliation:
              'After an ambiguous dispatch failure, inspect the remote ref/registry/release state before deciding whether to retry.',
          },
        });
      }
      case 'repository_batch_execute': {
        const repository = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        const steps = Array.isArray(args.steps)
          ? args.steps
              .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
              .map((entry) => ({
                id: typeof entry.id === 'string' ? entry.id : undefined,
                kind: String(entry.kind ?? '') as
                  | 'read_file'
                  | 'search'
                  | 'git_status'
                  | 'git_diff'
                  | 'apply_patch'
                  | 'run_short_command'
                  | 'run_focused_check'
                  | 'stage_paths'
                  | 'commit_paths',
                input: (typeof entry.input === 'object' && entry.input !== null ? entry.input : {}) as Record<
                  string,
                  unknown
                >,
              }))
          : [];
        const batch = await executeRepositoryBatch(
          { controllerHome, repository },
          {
            repoId: repository.repoId,
            checkoutId: repository.activeCheckoutId,
            mode: args.mode === 'fast' || args.mode === 'durable' || args.mode === 'auto' ? args.mode : 'auto',
            steps,
            stopOnError: args.stop_on_error !== false,
            allowedPaths: Array.isArray(args.allowed_paths) ? args.allowed_paths.map(String) : undefined,
            timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
            includeLatencyBreakdown: args.include_latency_breakdown === true,
            purpose: typeof args.purpose === 'string' ? args.purpose : undefined,
            requestId: typeof args.request_id === 'string' ? args.request_id.trim() || undefined : undefined,
          },
        );
        const payload = batch as unknown as Record<string, unknown>;
        return batch.ok ? result(payload) : { ...result(payload), isError: true };
      }
      case 'repository_lanes_execute': {
        const repository = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        const lanes = await executeLightweightLanes(
          { controllerHome, repository },
          {
            repoId: repository.repoId,
            checkoutId: repository.activeCheckoutId,
            readLanes: Array.isArray(args.read_lanes)
              ? args.read_lanes
                  .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
                  .map((entry) => ({
                    id: typeof entry.id === 'string' ? entry.id : undefined,
                    kind: String(entry.kind ?? 'search') as
                      | 'search'
                      | 'read_file'
                      | 'git_status'
                      | 'git_diff'
                      | 'run_short_command',
                    input: (typeof entry.input === 'object' && entry.input !== null ? entry.input : {}) as Record<
                      string,
                      unknown
                    >,
                  }))
              : undefined,
            patchProposalLanes: Array.isArray(args.patch_proposal_lanes)
              ? args.patch_proposal_lanes
                  .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
                  .map((entry) => ({
                    id: typeof entry.id === 'string' ? entry.id : undefined,
                    readPaths: Array.isArray(entry.read_paths) ? entry.read_paths.map(String) : [],
                    writePaths: Array.isArray(entry.write_paths) ? entry.write_paths.map(String) : [],
                    proposedOperations: Array.isArray(entry.proposed_operations) ? entry.proposed_operations : [],
                    assumptions: Array.isArray(entry.assumptions) ? entry.assumptions.map(String) : undefined,
                    riskNotes: Array.isArray(entry.risk_notes) ? entry.risk_notes.map(String) : undefined,
                    suggestedFocusedCheck: entry.suggested_focused_check as string | string[] | undefined,
                  }))
              : undefined,
            failFast: args.fail_fast === true,
            maxConcurrency: typeof args.max_concurrency === 'number' ? args.max_concurrency : undefined,
            includeLatencyBreakdown: args.include_latency_breakdown === true,
          },
        );
        const payload = lanes as unknown as Record<string, unknown>;
        return lanes.ok ? result(payload) : { ...result(payload), isError: true };
      }
      case 'repository_lanes_integrate': {
        const repository = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        const proposals = Array.isArray(args.proposals)
          ? args.proposals
              .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
              .map((entry) => ({
                id: String(entry.id ?? 'proposal'),
                ok: entry.ok !== false,
                durationMs: 0,
                readPaths: Array.isArray(entry.read_paths) ? entry.read_paths.map(String) : [],
                writePaths: Array.isArray(entry.write_paths) ? entry.write_paths.map(String) : [],
                proposedOperations: Array.isArray(entry.proposed_operations) ? entry.proposed_operations : [],
                analysisOnly: entry.analysis_only === true,
                proposalId:
                  typeof entry.proposal_id === 'string'
                    ? entry.proposal_id
                    : typeof entry.proposalId === 'string'
                      ? entry.proposalId
                      : undefined,
              }))
          : [];
        const integrated = await integratePatchProposals({ controllerHome, repository }, proposals, {
          sessionId: typeof args.session_id === 'string' ? args.session_id : undefined,
          allowedPaths: Array.isArray(args.allowed_paths) ? args.allowed_paths.map(String) : undefined,
          purpose: typeof args.purpose === 'string' ? args.purpose : undefined,
          requestId: typeof args.request_id === 'string' ? args.request_id.trim() || undefined : undefined,
          continueOnError: args.continue_on_error === true,
        });
        const payload = integrated as unknown as Record<string, unknown>;
        return integrated.ok ? result(payload) : { ...result(payload), isError: true };
      }
      case 'repository_execution_route': {
        const repository = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        const decision = routeExecution({
          operation: String(args.operation ?? ''),
          mode: args.mode === 'fast' || args.mode === 'durable' || args.mode === 'auto' ? args.mode : 'auto',
          command: args.command as string | string[] | undefined,
          timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
          background: args.background === true,
          paths: Array.isArray(args.paths) ? args.paths.map(String) : undefined,
          allowedPaths: Array.isArray(args.allowed_paths) ? args.allowed_paths.map(String) : undefined,
          defaultBranch: repository.defaultBranch,
        });
        return result({ decision, repoId: repository.repoId, checkoutId: repository.activeCheckoutId });
      }
      default:
        return failure(new Error(`UNKNOWN_REPOSITORY_TOOL: ${name}`));
    }
  } catch (error) {
    return failure(error);
  }
}
