import { observeRuntimeStatus } from '../root/status';
import {
  audit,
  configuredPrimaryPublicTunnel,
  configuredRecoveryTunnel,
  isPrimaryTunnelControlPlaneOnlyDegradation,
  type PrimaryConnectorRestartResult,
  type PrimaryRuntimeRecoveryResult,
  type PrimaryRuntimeRestartResult,
  type PublicTunnelRepairResult,
  type RecoveryConfig,
  type RollbackResult,
  type VerifyResult,
  type WatchdogDecision,
  type WatchdogState,
} from './recovery-shared';
import {
  canonicalRuntimeSafeForTargetedConnectorRecovery,
  connectorCapacityRecoveryRecommended,
  isUpstreamOpenAiControlPlaneIncident,
  openAiTunnelObservationFromProbe,
} from './probe-observation';
import {
  decideWatchdog,
  recordWatchdogRuntimeHealthy,
  runtimeWithinWatchdogStartupGrace,
  scopeWatchdogStateToRuntimeRelease,
  watchdogRuntimeRestartBudgetStableMs,
  watchdogRuntimeStartupGraceMs,
} from './watchdog-policy';
import { configuredPrimaryRuntimeService } from './primary-service-owners';
import { isExternalTunnelFailure, type RecoveryGatewayRestartResult } from './tunnel-gateway-repair';
import type { WatchdogTickCoreDeps } from './core-types';

export async function watchdogTickImpl(
  deps: WatchdogTickCoreDeps,
  config: RecoveryConfig,
  prior: WatchdogState,
): Promise<{
  state: WatchdogState;
  decision: WatchdogDecision;
  verify: VerifyResult;
  rollback?: RollbackResult;
  publicTunnelRepair?: PublicTunnelRepairResult;
  recoveryGatewayRestart?: RecoveryGatewayRestartResult;
  primaryConnectorRestart?: PrimaryConnectorRestartResult;
  primaryRuntimeRestart?: PrimaryRuntimeRestartResult;
  primaryRuntimeRecovery?: PrimaryRuntimeRecoveryResult;
}> {
  const {
    activeAuthorityRelease,
    liveRecoveryMutationLock,
    managedPrimaryTransportNeedsConnectorRepair,
    matchingKnownGood,
    observeWatchdogHealthTier,
    persistOpenAiTransportIncidentEvidence,
    recoverPrimaryRuntime,
    recoveryLockOwnerAttributable,
    repairPublicTunnel,
    restartPrimaryConnector,
    restartPrimaryRuntime,
    restartRecoveryGateway,
  } = deps;
  const now = Date.now();
  const scopedPrior = scopeWatchdogStateToRuntimeRelease(prior, activeAuthorityRelease(config));
  const runtimeObservation = observeRuntimeStatus(config.controllerHome);
  const runtimeStartupGrace = runtimeWithinWatchdogStartupGrace(
    runtimeObservation,
    now,
    watchdogRuntimeStartupGraceMs(config),
  );
  // Watchdog owns bounded health observation only. Never run strict Runtime or
  // known-good bundle verification from startup or the five-second tick, even
  // when the bounded tier degrades: those checks can hash/inspect multi-GB
  // recovery evidence and would make liveness depend on release-acceptance cost.
  // Explicit verify/attest/release/rollback operations remain the sole strict
  // recoverability boundaries. Keep the legacy timestamp as non-authoritative
  // compatibility state so existing persisted WatchdogState remains readable.
  const health = await observeWatchdogHealthTier(config);
  const verified = health;
  const localVerify = health;
  const lastFullVerifyAt = scopedPrior.lastFullVerifyAt ?? now;
  const activeMutation = liveRecoveryMutationLock(config);
  if (activeMutation) {
    const attributable = recoveryLockOwnerAttributable(activeMutation);
    if (!attributable) {
      audit(config, 'recovery_operation_lock_identity_uncertain', {
        pid: activeMutation.pid,
        instanceId: activeMutation.instanceId,
        action: activeMutation.action ?? null,
        requestId: activeMutation.requestId ?? null,
        acquiredAt: activeMutation.acquiredAt,
      });
    }
    const reason = attributable
      ? `Recovery mutation in progress: action=${activeMutation.action} request=${activeMutation.requestId}; watchdog repair escalation suppressed`
      : 'Recovery mutation lock identity is uncertain; watchdog repair escalation suppressed';
    const state: WatchdogState = {
      ...scopedPrior,
      failures: 0,
      firstFailureAt: undefined,
      publicTunnelFailures: 0,
      publicTunnelFirstFailureAt: undefined,
      primaryConnectorFailures: 0,
      primaryConnectorFirstFailureAt: undefined,
      lastFullVerifyAt,
      lastDecision: 'degraded',
      lastReason: reason,
    };
    return { state, decision: { action: 'degraded', reason }, verify: verified };
  }
  if (runtimeStartupGrace && !localVerify.runtime.ok) {
    const state: WatchdogState = {
      ...scopedPrior,
      failures: 0,
      firstFailureAt: undefined,
      runtimeHealthySince: undefined,
      lastFullVerifyAt,
      lastDecision: 'degraded',
      lastReason: 'canonical Runtime is within startup grace; restart escalation suppressed',
    };
    return {
      state,
      decision: {
        action: 'degraded',
        reason: 'canonical Runtime is within startup grace; restart escalation suppressed',
      },
      verify: verified,
    };
  }
  // Recovery is only usable when the transport the Recovery connector actually
  // reaches is itself verified. Treat the configured Recovery transport as part
  // of the recovery-health gate so a dead tunnel degrades the watchdog and
  // reaches the bounded `repair_public_tunnel` path instead of reporting healthy.
  const recoveryTransportHealthy =
    configuredRecoveryTunnel(config)?.platform === 'openai-secure-tunnel'
      ? verified.probes.recovery_tunnel_runtime?.ok === true
      : verified.probes.recovery_external_http?.ok !== false;
  const recoveryHealthy = verified.probes.recovery_gateway?.ok !== false && recoveryTransportHealthy;
  const recoveryTunnelObservation = openAiTunnelObservationFromProbe(verified.probes.recovery_tunnel_runtime);
  if (isUpstreamOpenAiControlPlaneIncident(recoveryTunnelObservation) && scopedPrior.failures === 0) {
    await persistOpenAiTransportIncidentEvidence({
      config,
      verify: verified,
      runtimeObservation,
      recoveryTunnel: recoveryTunnelObservation!,
    });
  }
  const primaryRuntimeHealthy = canonicalRuntimeSafeForTargetedConnectorRecovery(localVerify);
  const primaryConnectorConfigured = Boolean(config.primaryConnectorService);
  const primaryConnectorLocalFailed = verified.probes.primary_connector_local?.ok === false;
  const primaryConnectorCapacityFailed = connectorCapacityRecoveryRecommended(verified);
  const primaryPublicTunnel = configuredPrimaryPublicTunnel(config);
  const primaryPublicTransportManaged = Boolean(primaryPublicTunnel);
  const primaryTunnelControlPlaneOnlyDegradation = isPrimaryTunnelControlPlaneOnlyDegradation(
    verified.probes.primary_tunnel_runtime,
    verified.probes.external_mcp_http?.ok === true &&
      verified.probes.primary_connector_ready?.ok === true &&
      verified.probes.primary_connector_local?.ok === true,
  );
  const primaryPublicTransportFailed = Boolean(
    primaryRuntimeHealthy &&
      !primaryConnectorCapacityFailed &&
      ((primaryPublicTunnel?.platform === 'openai-secure-tunnel' &&
        verified.probes.primary_tunnel_runtime?.ok === false &&
        !primaryTunnelControlPlaneOnlyDegradation) ||
        (Boolean(config.publicMcpUrl) &&
          (verified.probes.external_mcp_http?.ok === false || verified.probes.primary_connector_ready?.ok === false))),
  );
  const primaryConnectorFailed = Boolean(
    primaryConnectorConfigured &&
      primaryRuntimeHealthy &&
      (primaryConnectorLocalFailed ||
        primaryConnectorCapacityFailed ||
        (primaryPublicTransportManaged &&
          managedPrimaryTransportNeedsConnectorRepair(
            primaryPublicTransportFailed,
            verified.probes.primary_tunnel_runtime,
          ))),
  );
  if (primaryRuntimeHealthy && !primaryConnectorFailed && !primaryPublicTransportFailed && recoveryHealthy) {
    const stable = recordWatchdogRuntimeHealthy(
      scopeWatchdogStateToRuntimeRelease(scopedPrior, verified.releases.active),
      now,
      watchdogRuntimeRestartBudgetStableMs(config),
    );
    const state: WatchdogState = {
      ...stable,
      failures: 0,
      firstFailureAt: undefined,
      runtimeRecoveryFailures: 0,
      runtimeRecoveryLastAttemptAt: undefined,
      publicTunnelFailures: 0,
      publicTunnelFirstFailureAt: undefined,
      publicTunnelRepairFailures: 0,
      primaryConnectorFailures: 0,
      primaryConnectorFirstFailureAt: undefined,
      primaryConnectorRestartAttempts: 0,
      primaryConnectorRestartFailures: 0,
      primaryConnectorRestartLastAttemptAt: undefined,
      recoveryGatewayRestartUsed: false,
      lastFullVerifyAt,
      lastDecision: 'healthy',
      lastReason: 'primary runtime and standalone Recovery verification passed',
    };
    return {
      state,
      decision: { action: 'healthy', reason: 'primary runtime and standalone Recovery verification passed' },
      verify: verified,
    };
  }
  if (primaryRuntimeHealthy && !primaryConnectorFailed && primaryPublicTransportFailed && recoveryHealthy) {
    const reason = primaryPublicTransportManaged
      ? 'primary public transport is unavailable but no safely repairable primary Connector path was established'
      : 'primary public transport is unavailable while the local Connector is healthy, but no managed primary public tunnel is configured; external transport repair is required';
    const state: WatchdogState = {
      ...recordWatchdogRuntimeHealthy(
        scopeWatchdogStateToRuntimeRelease(scopedPrior, verified.releases.active),
        now,
        watchdogRuntimeRestartBudgetStableMs(config),
      ),
      failures: scopedPrior.failures + 1,
      firstFailureAt: scopedPrior.firstFailureAt ?? now,
      primaryConnectorFailures: 0,
      primaryConnectorFirstFailureAt: undefined,
      lastFullVerifyAt,
      lastDecision: 'degraded',
      lastReason: reason,
    };
    return { state, decision: { action: 'degraded', reason }, verify: verified };
  }
  const publicTunnelFailed = isExternalTunnelFailure(config, verified, localVerify);
  const evidenceClasses = Object.entries(localVerify.probes)
    .filter(([name, value]) => !name.startsWith('recovery_') && !value.ok)
    .map(([name]) => (name.startsWith('mcp') ? 'mcp' : name.startsWith('active') ? 'gateway' : name));
  if (!localVerify.runtime.ok) evidenceClasses.push('runtime');
  const activeKnownGood = Boolean(matchingKnownGood(config, verified.releases.active));
  const previousKnownGood = Boolean(matchingKnownGood(config, verified.releases.previous));
  const budgetPrior = primaryRuntimeHealthy
    ? recordWatchdogRuntimeHealthy(
        scopeWatchdogStateToRuntimeRelease(scopedPrior, verified.releases.active),
        now,
        watchdogRuntimeRestartBudgetStableMs(config),
      )
    : scopedPrior;
  const state: WatchdogState = publicTunnelFailed
    ? {
        ...budgetPrior,
        lastFullVerifyAt,
        failures: budgetPrior.failures + 1,
        firstFailureAt: budgetPrior.firstFailureAt ?? now,
        publicTunnelFailures: (budgetPrior.publicTunnelFailures ?? 0) + 1,
        publicTunnelFirstFailureAt: budgetPrior.publicTunnelFirstFailureAt ?? now,
        primaryConnectorFailures: 0,
        primaryConnectorFirstFailureAt: undefined,
      }
    : primaryConnectorFailed
      ? {
          ...budgetPrior,
          lastFullVerifyAt,
          failures: budgetPrior.failures + 1,
          firstFailureAt: budgetPrior.firstFailureAt ?? now,
          publicTunnelFailures: 0,
          publicTunnelFirstFailureAt: undefined,
          primaryConnectorFailures: (budgetPrior.primaryConnectorFailures ?? 0) + 1,
          primaryConnectorFirstFailureAt: budgetPrior.primaryConnectorFirstFailureAt ?? now,
        }
      : {
          ...budgetPrior,
          lastFullVerifyAt,
          failures: budgetPrior.failures + 1,
          firstFailureAt: budgetPrior.firstFailureAt ?? now,
          publicTunnelFailures: 0,
          publicTunnelFirstFailureAt: undefined,
          primaryConnectorFailures: 0,
          primaryConnectorFirstFailureAt: undefined,
        };
  if (!primaryRuntimeHealthy) state.runtimeHealthySince = undefined;
  const primaryConfig = configuredPrimaryRuntimeService(config);
  const decision = decideWatchdog({
    ...state,
    nowMs: now,
    evidenceClasses,
    activeKnownGood,
    previousKnownGood,
    primaryRuntimeFailed: !primaryRuntimeHealthy,
    runtimeMaximumRestartAttempts: primaryConfig.maximumRestartAttempts,
    runtimeRestartCooldownMs: primaryConfig.restartCooldownMs,
    runtimeMinimumFailures: primaryConfig.minimumFailures,
    runtimeMinimumFailureDurationMs: primaryConfig.minimumFailureDurationMs,
    runtimeRecoveryLastAttemptAt: state.runtimeRecoveryLastAttemptAt,
    runtimeRecoveryCooldownMs: primaryConfig.recoveryCooldownMs,
    recoveryGatewayFailed: verified.probes.recovery_gateway?.ok === false,
    primaryConnectorConfigured,
    primaryConnectorFailed,
    primaryConnectorFailures: state.primaryConnectorFailures,
    primaryConnectorFirstFailureAt: state.primaryConnectorFirstFailureAt,
    primaryConnectorRestartAttempts: state.primaryConnectorRestartAttempts,
    primaryConnectorMaximumRestartAttempts: config.primaryConnectorService?.maximumRestartAttempts,
    primaryConnectorRestartLastAttemptAt: state.primaryConnectorRestartLastAttemptAt,
    primaryConnectorRestartCooldownMs: config.primaryConnectorService?.restartCooldownMs,
    primaryConnectorMinimumFailures: config.primaryConnectorService?.minimumFailures,
    primaryConnectorMinimumFailureDurationMs: config.primaryConnectorService?.minimumFailureDurationMs,
    publicTunnelConfigured: Boolean(configuredRecoveryTunnel(config)),
    publicTunnelFailed,
    publicTunnelMinimumFailures: configuredRecoveryTunnel(config)?.minimumFailures,
    publicTunnelMinimumFailureDurationMs: configuredRecoveryTunnel(config)?.minimumFailureDurationMs,
  });
  if (
    config.installProfile !== 'self-healing' &&
    (decision.action === 'restart_primary_connector' ||
      decision.action === 'restart_primary_runtime' ||
      decision.action === 'rollback')
  ) {
    const profileDecision: WatchdogDecision = {
      action: 'degraded',
      reason: `Recovery install profile ${config.installProfile} permits only Recovery publication self-heal; ${decision.action} requires self-healing`,
    };
    state.lastDecision = profileDecision.action;
    state.lastReason = profileDecision.reason;
    return { state, decision: profileDecision, verify: verified };
  }
  state.lastDecision = decision.action;
  state.lastReason = decision.reason;
  if (decision.action === 'repair_public_tunnel') {
    const publicTunnelRepair = await repairPublicTunnel(config);
    const nextState = publicTunnelRepair.ok
      ? {
          ...state,
          failures: 0,
          publicTunnelFailures: 0,
          publicTunnelRepairFailures: 0,
          firstFailureAt: undefined,
          publicTunnelFirstFailureAt: undefined,
        }
      : { ...state, publicTunnelRepairFailures: (state.publicTunnelRepairFailures ?? 0) + 1 };
    return { state: nextState, decision, verify: verified, publicTunnelRepair };
  }
  if (decision.action === 'restart_recovery_gateway') {
    const recoveryGatewayRestart = await restartRecoveryGateway(config);
    return {
      state: { ...state, recoveryGatewayRestartUsed: true },
      decision,
      verify: verified,
      recoveryGatewayRestart,
    };
  }
  if (decision.action === 'restart_primary_connector') {
    const primaryConnectorRestart = await restartPrimaryConnector(config, {
      requestId: `watchdog:restart_primary_connector:${now}`,
    });
    const attempts = (state.primaryConnectorRestartAttempts ?? 0) + (primaryConnectorRestart.attempted ? 1 : 0);
    const nextState: WatchdogState = primaryConnectorRestart.ok
      ? {
          ...state,
          failures: 0,
          firstFailureAt: undefined,
          primaryConnectorFailures: 0,
          primaryConnectorFirstFailureAt: undefined,
          primaryConnectorRestartAttempts: 0,
          primaryConnectorRestartFailures: 0,
          primaryConnectorRestartLastAttemptAt: now,
        }
      : {
          ...state,
          primaryConnectorRestartAttempts: attempts,
          primaryConnectorRestartFailures:
            (state.primaryConnectorRestartFailures ?? 0) + (primaryConnectorRestart.attempted ? 1 : 0),
          primaryConnectorRestartLastAttemptAt: now,
        };
    return { state: nextState, decision, verify: verified, primaryConnectorRestart };
  }
  if (decision.action === 'restart_primary_runtime') {
    const primaryRuntimeRestart = await restartPrimaryRuntime(config);
    const attempts = (state.runtimeRestartAttempts ?? 0) + (primaryRuntimeRestart.attempted ? 1 : 0);
    const nextState: WatchdogState = primaryRuntimeRestart.ok
      ? {
          ...state,
          failures: 0,
          firstFailureAt: undefined,
          runtimeRestartAttempts: attempts,
          runtimeRestartFailures: state.runtimeRestartFailures ?? 0,
          runtimeRestartLastAttemptAt: now,
          runtimeHealthySince: undefined,
        }
      : {
          ...state,
          runtimeRestartAttempts: attempts,
          runtimeRestartFailures: (state.runtimeRestartFailures ?? 0) + 1,
          runtimeRestartLastAttemptAt: now,
        };
    return { state: nextState, decision, verify: verified, primaryRuntimeRestart };
  }
  if (decision.action === 'rollback') {
    const primaryRuntimeRecovery = await recoverPrimaryRuntime(
      config,
      'watchdog exhausted bounded primary Runtime restarts with sustained multi-signal failure',
    );
    const rollbackCommitted =
      primaryRuntimeRecovery.rollback?.ok === true && primaryRuntimeRecovery.rollback.noOp !== true;
    return {
      state: {
        ...state,
        rollbackUsed: state.rollbackUsed || rollbackCommitted,
        runtimeRestartAttempts: rollbackCommitted ? 0 : state.runtimeRestartAttempts,
        runtimeRestartFailures: rollbackCommitted ? 0 : state.runtimeRestartFailures,
        runtimeRestartLastAttemptAt: rollbackCommitted ? undefined : state.runtimeRestartLastAttemptAt,
        runtimeRecoveryFailures: primaryRuntimeRecovery.ok ? 0 : (state.runtimeRecoveryFailures ?? 0) + 1,
        runtimeRecoveryLastAttemptAt: now,
      },
      decision,
      verify: verified,
      primaryRuntimeRecovery,
      ...(primaryRuntimeRecovery.rollback ? { rollback: primaryRuntimeRecovery.rollback } : {}),
    };
  }
  if (decision.action === 'recovery_exhausted') {
    if (state.runtimeRestartBudgetExhaustedAt === undefined) {
      audit(config, 'primary_runtime_restart_budget_exhausted', {
        runtimeRestartBudgetIdentity: state.runtimeRestartBudgetIdentity,
        attempts: state.runtimeRestartAttempts ?? 0,
        maximumRestartAttempts: primaryConfig.maximumRestartAttempts ?? 3,
        activeKnownGood,
        previousKnownGood,
        evidenceClasses,
      });
    }
    return {
      state: { ...state, runtimeRestartBudgetExhaustedAt: state.runtimeRestartBudgetExhaustedAt ?? now },
      decision,
      verify: verified,
    };
  }
  return { state, decision, verify: verified };
}
