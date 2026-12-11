import { createHash, randomUUID } from 'crypto';
import type { RepositoryRecord } from '../../core/repository/types';
import { ControllerLockContentionError } from '../../effects/controller-locks';
import type { ResourceClaimSpec } from '../execution/jobs/types';
import {
  claimControllerSystem,
  claimGitRefsWithMode,
  claimHostService,
  claimProviderState,
  claimRepositoryState,
  providerStateResourceKey,
} from '../execution/process-runtime/resource-claims';
import { iosSimulatorResourceKey } from '../resources/claims/conflicts';
import {
  acquireExecutionLeasesAsync,
  releaseExactExecutionLeasesAsync,
  renewExecutionLeases,
} from '../resources/leases/store';
import { isRuntimeWriteFenceError } from '../root/write-fence';
import {
  CONTROLLER_PLUGIN_SCOPE_KEY,
  clampPluginActionTimeoutMs,
  type PluginActionScopeContext,
} from './action-admission';
import { AssistantPluginError, isAssistantPluginError } from './errors';
import type { AssistantPluginActionDescriptor, AssistantPluginActionRequest } from './types';

export function browserRemoteResourceKey(
  pluginId: string,
  args: Record<string, unknown> | undefined,
  requestId?: string,
): string {
  // Browser and Computer browser actions share one native BrowserSession
  // authority. Scope their remote claims identically so distinct sessions do
  // not contend globally, while the same session/tab remains mutually fenced.
  if (pluginId !== 'browser' && pluginId !== 'computer') return providerStateResourceKey(pluginId);
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const browserProduct = text(args?.native_browser_product);
  const windowId = text(args?.native_window_id);
  const tabId = text(args?.native_tab_id);
  const sessionId = text(args?.session_id);
  const exactNativeTab = (browserProduct === 'chrome' || browserProduct === 'vivaldi') && Boolean(windowId && tabId);
  const identity = exactNativeTab
    ? `native-tab:${browserProduct}:${windowId}:${tabId}`
    : args?.native_active_tab === true
      ? `native-active-tab:${browserProduct === 'chrome' || browserProduct === 'vivaldi' ? browserProduct : 'auto'}`
      : sessionId
        ? `session:${sessionId}`
        : requestId
          ? `request:${requestId}`
          : undefined;
  if (!identity) return providerStateResourceKey('browser');
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 24);
  return `provider-resource:browser:${digest}`;
}

export function claimsForPluginActionScope(
  action: AssistantPluginActionDescriptor,
  scope: PluginActionScopeContext,
  trustedPluginId: string,
  args?: Record<string, unknown>,
  requestId?: string,
): ResourceClaimSpec[] {
  const pluginId = trustedPluginId.trim().replace(/[^a-zA-Z0-9._-]+/g, '-');
  if (!pluginId) throw new Error('PLUGIN_ID_REQUIRED_FOR_RESOURCE_CLAIMS');
  const providerStateIdentity =
    pluginId === 'computer' || pluginId === 'desktop_operator' ? 'desktop_operator' : pluginId;
  const claims = action.resourceClaims.map((claim) => {
    if (claim.resource === 'git-refs' && scope.kind !== 'controller') {
      return claimGitRefsWithMode(scope.scopeKey, claim.mode);
    }
    if (claim.resource === 'provider-state') {
      return claimProviderState(providerStateIdentity, claim.mode);
    }
    return {
      ...(claim.resource === 'remote'
        ? { resourceKey: browserRemoteResourceKey(pluginId, args, requestId), mode: claim.mode }
        : scope.kind === 'controller'
          ? claimControllerSystem(claim.resource, claim.mode)
          : claimRepositoryState(scope.scopeKey, claim.mode)),
    };
  });
  if (pluginId === 'ios' && ['build', 'xcode_test', 'smoke_review', 'agent_device_prepare'].includes(action.actionId)) {
    claims.push(claimHostService('ios-build'));
  }
  // The Process Runtime and iOS plugin must arbitrate the same physical
  // Simulator rather than independent provider-local / repository locks.
  if (
    pluginId === 'ios' &&
    ['xcode_test', 'smoke_review', 'launch_simulator', 'capture_screenshot', 'agent_device_prepare'].includes(
      action.actionId,
    )
  )
    claims.push({ resourceKey: iosSimulatorResourceKey(args?.udid ?? args?.device), mode: 'write' });
  return claims;
}

export function claimsForAssistantPluginAction(
  action: AssistantPluginActionDescriptor,
  repository: RepositoryRecord,
  trustedPluginId: string,
  args?: Record<string, unknown>,
  requestId?: string,
): ResourceClaimSpec[] {
  return claimsForPluginActionScope(
    action,
    {
      kind: 'repository',
      scopeKey: repository.repoId,
      grantRepoId: repository.repoId,
      root: repository.canonicalRoot,
      checkoutId: repository.activeCheckoutId,
      repository,
    },
    trustedPluginId,
    args,
    requestId,
  );
}

export async function withAssistantPluginResourceLeases<T>(
  controllerHome: string,
  scope: PluginActionScopeContext,
  action: AssistantPluginActionDescriptor,
  request: AssistantPluginActionRequest,
  operation: () => Promise<T>,
): Promise<T> {
  const claims = claimsForPluginActionScope(action, scope, request.pluginId, request.args, request.requestId).map(
    (claim) => ({
      ...claim,
      repoId: scope.scopeKey,
      ...(scope.checkoutId ? { checkoutId: scope.checkoutId } : {}),
    }),
  );
  if (claims.length === 0) return operation();

  // requestId is the semantic idempotency key, but before its receipt/index is
  // persisted two concurrent replays can enter this function. Give each live
  // invocation a distinct lease owner so the later replay contends on the
  // first invocation's declared resource instead of silently accumulating a
  // second same-owner lease and then failing exact release with LEASE_SET_MISMATCH.
  const ownerJobId = `plugin:${request.requestId}:${randomUUID()}`;
  const timeoutMs = Math.max(5_000, clampPluginActionTimeoutMs(request.timeoutMs, action.defaultTimeoutMs));
  const acquisition = await acquireExecutionLeasesAsync(controllerHome, scope.scopeKey, ownerJobId, claims, {
    ttlMs: timeoutMs + 60_000,
    // This lease exists only to fence concurrent invocations of one external
    // effect. It is not Scheduler/recovery authority, so derived projection,
    // event-ledger, and wake side effects must never participate in the effect
    // outcome. The lease file + fencing token remain cross-process durable for
    // the bounded invocation and expire if its process dies.
    visibility: 'ephemeral',
    ownerIdentity: {
      repositoryId: scope.scopeKey,
      checkoutId: scope.checkoutId ?? CONTROLLER_PLUGIN_SCOPE_KEY,
      worktreeId: scope.checkoutId ?? CONTROLLER_PLUGIN_SCOPE_KEY,
      branch: 'workflow-plugin-action',
      principalId: request.origin.actor?.trim() || 'workflow-plugin-action',
      controllerInstanceId:
        process.env.FORGE_RUNTIME_INSTANCE_ID?.trim() ||
        process.env.FORGE_WRITER_INSTANCE_ID?.trim() ||
        process.env.FORGE_DAEMON_INSTANCE_ID?.trim() ||
        `process:${process.pid}`,
      controllerGeneration:
        process.env.FORGE_RUNTIME_INCARNATION_GENERATION?.trim() ||
        process.env.FORGE_WRITER_GENERATION?.trim() ||
        process.env.FORGE_ACTIVE_RUNTIME_REVISION?.trim() ||
        'unbound',
    },
  });
  if (!acquisition.acquired) {
    const blockers = acquisition.blockers.slice(0, 16).map((blocker) => ({
      resourceKey: blocker.resourceKey,
      ownerJobId: blocker.ownerJobId,
      leaseId: blocker.leaseId,
      mode: blocker.mode,
      ...(blocker.ownerIdentityDigest ? { ownerIdentityDigest: blocker.ownerIdentityDigest } : {}),
      ...('expiresAt' in blocker && typeof blocker.expiresAt === 'string' ? { expiresAt: blocker.expiresAt } : {}),
    }));
    // Managed Process failures often surface only the error message, not details.
    // Include the existing owner's non-secret identity/expiry so the caller can
    // distinguish a live input owner from an expired/fenced one without bypassing
    // the canonical global lease or exposing its fencing token.
    const primary = blockers[0];
    const ownerEvidence = primary
      ? ` Blocking ${primary.resourceKey}: owner=${primary.ownerJobId}, lease=${primary.leaseId}` +
        (primary.expiresAt ? `, expiresAt=${primary.expiresAt}` : '') +
        (primary.ownerIdentityDigest ? `, ownerDigest=${primary.ownerIdentityDigest}` : '') +
        '.'
      : '';
    throw new AssistantPluginError(
      'PLUGIN_RESOURCE_CONTENTION',
      `${request.pluginId}/${request.actionId} could not acquire its declared resource claims before dispatch.${ownerEvidence}`,
      { retryable: true, details: { blockers } },
    );
  }
  const expected = acquisition.leases.map((lease) => ({
    leaseId: lease.leaseId,
    fencingToken: lease.fencingToken,
    repoId: lease.repoId,
    checkoutId: lease.checkoutId,
    resourceKey: lease.resourceKey,
    ownerIdentityDigest: lease.ownerIdentityDigest,
  }));
  // Native file attachment can outlive the nominal action timeout while many
  // bounded Apple Events stage bytes. Keep the same exact lease alive only
  // while its one invocation is executing; crashed owners still expire.
  let heartbeatError: unknown;
  const heartbeat = setInterval(() => {
    try {
      renewExecutionLeases(controllerHome, scope.scopeKey, ownerJobId, timeoutMs + 60_000, expected);
    } catch (error) {
      if (error instanceof ControllerLockContentionError) return; // Retry the existing lock next tick.
      clearInterval(heartbeat);
      if (!isRuntimeWriteFenceError(error)) heartbeatError = error;
    }
  }, 5_000);
  heartbeat.unref?.();
  let retainForReconciliation = false;
  let cleanupUnknown: AssistantPluginError | undefined;
  let result: Awaited<ReturnType<typeof operation>> | undefined;
  try {
    result = await operation();
    if (heartbeatError) {
      throw new AssistantPluginError(
        'PLUGIN_RESOURCE_LEASE_LOST',
        `${request.pluginId}/${request.actionId} lost its exact execution lease during dispatch; reconcile the external effect before another attempt.`,
        {
          retryable: false,
          effectOutcome: 'outcome_unknown',
          details: { cause: heartbeatError instanceof Error ? heartbeatError.message : String(heartbeatError) },
        },
      );
    }
    const nestedResult =
      result && typeof result === 'object' && !Array.isArray(result)
        ? (result as Record<string, unknown>).result
        : undefined;
    retainForReconciliation = Boolean(
      nestedResult &&
        typeof nestedResult === 'object' &&
        !Array.isArray(nestedResult) &&
        (nestedResult as Record<string, unknown>).outcome === 'outcome_unknown',
    );
  } catch (error) {
    retainForReconciliation = isAssistantPluginError(error) && error.effectOutcome === 'outcome_unknown';
    clearInterval(heartbeat);
    if (!retainForReconciliation) {
      try {
        await releaseExactExecutionLeasesAsync(controllerHome, scope.scopeKey, ownerJobId, expected, {
          visibility: 'ephemeral',
        });
      } catch (cleanupError) {
        // Prefer the original dispatch error when cleanup fails under a Runtime
        // write fence; otherwise surface cleanup as outcome_unknown after throw.
        if (!isRuntimeWriteFenceError(cleanupError)) {
          cleanupUnknown = new AssistantPluginError(
            'PLUGIN_RESOURCE_LEASE_CLEANUP_UNKNOWN',
            `${request.pluginId}/${request.actionId} completed dispatch but exact lease cleanup failed; reconcile the external effect.`,
            {
              retryable: false,
              effectOutcome: 'outcome_unknown',
              details: { cause: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) },
            },
          );
        }
      }
    }
    if (cleanupUnknown) throw cleanupUnknown;
    throw error;
  }
  clearInterval(heartbeat);
  if (!retainForReconciliation) {
    try {
      await releaseExactExecutionLeasesAsync(controllerHome, scope.scopeKey, ownerJobId, expected, {
        visibility: 'ephemeral',
      });
    } catch (error) {
      // A successful provider effect can rotate Runtime authority (for example
      // a fenced Runtime cutover). The old sidecar must not release leases
      // after it is fenced, but that cleanup denial must not overwrite the
      // already-known provider result. The canonical successor Runtime can
      // reclaim this ephemeral lease from its fenced owner immediately.
      if (!isRuntimeWriteFenceError(error)) {
        // Cleanup is not proof the provider failed. A lease that expired
        // after dispatch must be reconciled, never recorded as a definite
        // failed external effect (which could invite an unsafe replay).
        throw new AssistantPluginError(
          'PLUGIN_RESOURCE_LEASE_CLEANUP_UNKNOWN',
          `${request.pluginId}/${request.actionId} completed dispatch but exact lease cleanup failed; reconcile the external effect.`,
          {
            retryable: false,
            effectOutcome: 'outcome_unknown',
            details: { cause: error instanceof Error ? error.message : String(error) },
          },
        );
      }
    }
  }
  return result;
}
