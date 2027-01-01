import { commandExecutionScopeKey } from '../../../repositories/command-scope';
import { auditRepositoryCommand, previewRepositoryCommandExecutionAsync } from '../../../repositories/command-executor';
import { resolveRepositorySelection } from '../../../repositories/registry';
import {
  executeLightweightLanes,
  executeRepositoryBatch,
  integratePatchProposals,
  routeExecution,
} from '../../../execution/thin-harness';
import {
  classifyRepositoryCommandRoute,
  executeRepositoryCommandViaProcessRuntime,
} from '../../../execution/process-runtime/command-facade';
import { compactCommandOutput, compactRoutingSummary } from '../../../shared/response-budget';
import {
  type RepositoryToolResult,
  type RepositoryToolHandlerContext,
  result,
  resolveRepositoryCommandTarget,
  failure,
  compactProcessCommandPayload,
} from './shared';

export async function handleRepositoryExecutionAndLanesTool(
  ctx: RepositoryToolHandlerContext,
): Promise<RepositoryToolResult | undefined> {
  const { controllerHome, name, args, caller, repoIdValue } = ctx;
  switch (name) {
    case 'execute_command': {
      if (args.scope !== undefined && args.scope !== 'repository')
        throw new Error('COMMAND_SCOPE_INVALID: host scope uses the authorized host command lane');
      if (args.shell_command !== undefined) throw new Error('COMMAND_SCOPE_INVALID: shell_command requires scope=host');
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
      // nested ExecutionJob. Derive worker identity strictly from the trusted
      // in-process caller context—never from untrusted public tool arguments.
      const fromDurableWorker =
        typeof caller?.durableWorker?.executionJobId === 'string' &&
        caller.durableWorker.executionJobId.trim().length > 0;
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
                        reason: 'Bounded ephemeral workspace command executed through the non-persistent direct path.',
                      };
              }
              if (handle?.processId) {
                payload.resultRef = { kind: 'process_logs', processId: handle.processId };
              }
              // Keep accepted true once the command was admitted to Process Runtime.
              payload.accepted = true;
              return processResult.ok === true || !completed ? result(payload) : { ...result(payload), isError: true };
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
      return undefined;
  }
}
