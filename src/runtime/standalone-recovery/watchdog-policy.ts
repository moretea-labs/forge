/**
 * Pure watchdog decision, startup-grace, and release-scoped restart-budget policy.
 *
 * Extracted from standalone-recovery/core.ts so watchdog state-machine rules remain
 * independently testable and decoupled from launchd/systemd process control.
 */
import type { RecoveryConfig, ReleaseEvidence, WatchdogDecision, WatchdogState } from './recovery-shared';

export const WATCHDOG_RUNTIME_STARTUP_GRACE_MS = 60_000;
export const WATCHDOG_RUNTIME_RESTART_BUDGET_STABLE_MS = 5 * 60_000;

export function watchdogRuntimeStartupGraceMs(config: Pick<RecoveryConfig, 'primaryRuntimeService'>): number {
  const configuredVerifyTimeout = config.primaryRuntimeService?.postRestartVerifyTimeoutMs;
  return Math.max(
    WATCHDOG_RUNTIME_STARTUP_GRACE_MS,
    Number.isFinite(configuredVerifyTimeout) ? Math.max(0, configuredVerifyTimeout ?? 0) : 0,
  );
}

export function runtimeWithinWatchdogStartupGrace(
  input: { running: boolean; stale: boolean; snapshot?: { startedAt?: string } },
  nowMs = Date.now(),
  graceMs = WATCHDOG_RUNTIME_STARTUP_GRACE_MS,
): boolean {
  const startedAtMs = input.snapshot?.startedAt ? Date.parse(input.snapshot.startedAt) : Number.NaN;
  return Boolean(
    input.running &&
      !input.stale &&
      Number.isFinite(startedAtMs) &&
      nowMs >= startedAtMs &&
      nowMs - startedAtMs < Math.max(0, graceMs),
  );
}

export function runtimeRestartBudgetIdentity(
  release: Pick<ReleaseEvidence, 'revision' | 'artifactIdentity' | 'manifestSha256'> | undefined,
): string | undefined {
  if (!release?.revision || !release.artifactIdentity || !release.manifestSha256) return undefined;
  return `${release.revision}:${release.artifactIdentity}:${release.manifestSha256}`;
}

/**
 * Bind primary Runtime restart accounting to the exact immutable Runtime release.
 * A missing identity is a legacy-state migration: retain its counters and bind
 * them to the currently observed release so a watchdog upgrade cannot mint a
 * fresh restart budget for an already failing Runtime.
 */
export function scopeWatchdogStateToRuntimeRelease(
  state: WatchdogState,
  release: Pick<ReleaseEvidence, 'revision' | 'artifactIdentity' | 'manifestSha256'> | undefined,
): WatchdogState {
  const identity = runtimeRestartBudgetIdentity(release);
  if (!identity || state.runtimeRestartBudgetIdentity === identity) return state;
  if (!state.runtimeRestartBudgetIdentity) return { ...state, runtimeRestartBudgetIdentity: identity };
  return {
    ...state,
    failures: 0,
    firstFailureAt: undefined,
    rollbackUsed: false,
    runtimeRestartAttempts: 0,
    runtimeRestartFailures: 0,
    runtimeRestartLastAttemptAt: undefined,
    runtimeHealthySince: undefined,
    runtimeRestartBudgetExhaustedAt: undefined,
    runtimeRecoveryFailures: 0,
    runtimeRecoveryLastAttemptAt: undefined,
    runtimeRestartBudgetIdentity: identity,
  };
}

export function recordWatchdogRuntimeHealthy(
  state: WatchdogState,
  nowMs: number,
  stableDurationMs = WATCHDOG_RUNTIME_RESTART_BUDGET_STABLE_MS,
): WatchdogState {
  const runtimeHealthySince = state.runtimeHealthySince ?? nowMs;
  if (nowMs - runtimeHealthySince < Math.max(0, stableDurationMs)) {
    return { ...state, runtimeHealthySince };
  }
  return {
    ...state,
    runtimeHealthySince,
    runtimeRestartAttempts: 0,
    runtimeRestartFailures: 0,
    runtimeRestartLastAttemptAt: undefined,
    runtimeRestartBudgetExhaustedAt: undefined,
  };
}

export function watchdogRuntimeRestartBudgetStableMs(config: Pick<RecoveryConfig, 'primaryRuntimeService'>): number {
  const configured = config.primaryRuntimeService?.restartBudgetStableDurationMs;
  return Number.isFinite(configured) ? Math.max(0, configured ?? 0) : WATCHDOG_RUNTIME_RESTART_BUDGET_STABLE_MS;
}

export function decideWatchdog(input: {
  failures: number;
  firstFailureAt?: number;
  evidenceClasses: string[];
  activeKnownGood: boolean;
  previousKnownGood: boolean;
  rollbackUsed: boolean;
  recoveryGatewayFailed?: boolean;
  recoveryGatewayRestartUsed?: boolean;
  primaryConnectorConfigured?: boolean;
  primaryConnectorFailed?: boolean;
  primaryConnectorFailures?: number;
  primaryConnectorFirstFailureAt?: number;
  primaryConnectorRestartAttempts?: number;
  primaryConnectorMaximumRestartAttempts?: number;
  primaryConnectorRestartLastAttemptAt?: number;
  primaryConnectorRestartCooldownMs?: number;
  primaryConnectorMinimumFailures?: number;
  primaryConnectorMinimumFailureDurationMs?: number;
  primaryRuntimeFailed?: boolean;
  runtimeRestartAttempts?: number;
  runtimeMaximumRestartAttempts?: number;
  runtimeRestartLastAttemptAt?: number;
  runtimeRestartCooldownMs?: number;
  runtimeMinimumFailures?: number;
  runtimeMinimumFailureDurationMs?: number;
  runtimeRecoveryLastAttemptAt?: number;
  runtimeRecoveryCooldownMs?: number;
  publicTunnelConfigured?: boolean;
  publicTunnelFailed?: boolean;
  publicTunnelFailures?: number;
  publicTunnelFirstFailureAt?: number;
  publicTunnelRepairFailures?: number;
  publicTunnelMinimumFailures?: number;
  publicTunnelMinimumFailureDurationMs?: number;
  nowMs?: number;
}): WatchdogDecision {
  const now = input.nowMs ?? Date.now();
  if (input.publicTunnelConfigured && input.publicTunnelFailed) {
    const failures = input.publicTunnelFailures ?? 0;
    const minimumFailures = input.publicTunnelMinimumFailures ?? 2;
    const minimumDuration = input.publicTunnelMinimumFailureDurationMs ?? 5_000;
    const sustained =
      input.publicTunnelFirstFailureAt !== undefined && now - input.publicTunnelFirstFailureAt >= minimumDuration;
    if (failures >= minimumFailures && sustained)
      return {
        action: 'repair_public_tunnel',
        reason:
          'local runtime and Recovery Gateway are healthy while the dedicated Recovery public endpoint is unavailable',
      };
    return { action: 'degraded', reason: 'Recovery tunnel failure has not yet met the bounded repair threshold' };
  }
  if (input.primaryConnectorConfigured && input.primaryConnectorFailed) {
    const failures = input.primaryConnectorFailures ?? 0;
    const minimumFailures = Math.max(1, input.primaryConnectorMinimumFailures ?? 2);
    const minimumDurationMs = Math.max(0, input.primaryConnectorMinimumFailureDurationMs ?? 5_000);
    const sustained =
      input.primaryConnectorFirstFailureAt !== undefined &&
      now - input.primaryConnectorFirstFailureAt >= minimumDurationMs;
    const attempts = input.primaryConnectorRestartAttempts ?? 0;
    const maximumAttempts = Math.max(1, input.primaryConnectorMaximumRestartAttempts ?? 3);
    const cooldownMs = Math.max(0, input.primaryConnectorRestartCooldownMs ?? 30_000);
    const cooldownElapsed =
      input.primaryConnectorRestartLastAttemptAt === undefined ||
      now - input.primaryConnectorRestartLastAttemptAt >= cooldownMs;
    if (failures >= minimumFailures && sustained && attempts < maximumAttempts && cooldownElapsed) {
      return {
        action: 'restart_primary_connector',
        reason: `local Runtime is healthy but the primary Connector endpoint is unavailable; restart attempt ${attempts + 1}/${maximumAttempts}`,
      };
    }
    return {
      action: 'degraded',
      reason:
        attempts >= maximumAttempts
          ? `primary Connector restart budget exhausted (${attempts}/${maximumAttempts}); keeping the local Runtime available for independent Recovery`
          : 'primary Connector failure has not yet met its bounded restart threshold or cooldown',
    };
  }
  if (input.failures === 0) return { action: 'healthy', reason: 'all recovery probes healthy' };
  const recoveryRestartSustained = input.firstFailureAt !== undefined && now - input.firstFailureAt >= 5_000;
  if (
    input.failures >= 2 &&
    recoveryRestartSustained &&
    input.recoveryGatewayFailed &&
    !input.recoveryGatewayRestartUsed
  ) {
    return {
      action: 'restart_recovery_gateway',
      reason: 'the independent Recovery Gateway health endpoint failed after a sustained bounded failure window',
    };
  }

  const restartAttempts = input.runtimeRestartAttempts ?? 0;
  const maximumRestartAttempts = Math.max(1, input.runtimeMaximumRestartAttempts ?? 3);
  const restartMinimumFailures = Math.max(1, input.runtimeMinimumFailures ?? 2);
  const restartMinimumDurationMs = Math.max(0, input.runtimeMinimumFailureDurationMs ?? 5_000);
  const restartSustained = input.firstFailureAt !== undefined && now - input.firstFailureAt >= restartMinimumDurationMs;
  const restartCooldownMs = Math.max(0, input.runtimeRestartCooldownMs ?? 10_000);
  const restartCooldownElapsed =
    input.runtimeRestartLastAttemptAt === undefined || now - input.runtimeRestartLastAttemptAt >= restartCooldownMs;
  if (
    input.primaryRuntimeFailed &&
    input.failures >= restartMinimumFailures &&
    restartSustained &&
    restartAttempts < maximumRestartAttempts &&
    restartCooldownElapsed
  ) {
    return {
      action: 'restart_primary_runtime',
      reason: `canonical Runtime failed sustained verification; attempt bounded whole-Runtime restart ${restartAttempts + 1}/${maximumRestartAttempts}`,
    };
  }

  const rollbackSustained = input.firstFailureAt !== undefined && now - input.firstFailureAt >= 30_000;
  const recoveryCooldownMs = Math.max(0, input.runtimeRecoveryCooldownMs ?? 60_000);
  const recoveryCooldownElapsed =
    input.runtimeRecoveryLastAttemptAt === undefined || now - input.runtimeRecoveryLastAttemptAt >= recoveryCooldownMs;
  const independentEvidence = new Set(input.evidenceClasses).size >= 2;
  if (
    input.primaryRuntimeFailed &&
    restartAttempts >= maximumRestartAttempts &&
    input.failures >= 6 &&
    rollbackSustained &&
    independentEvidence &&
    !input.activeKnownGood &&
    input.previousKnownGood &&
    !input.rollbackUsed &&
    recoveryCooldownElapsed
  ) {
    return {
      action: 'rollback',
      reason:
        'bounded primary Runtime restarts were exhausted and sustained multi-signal evidence permits previous whole-release recovery',
    };
  }
  if (
    input.primaryRuntimeFailed &&
    restartAttempts >= maximumRestartAttempts &&
    input.failures >= restartMinimumFailures &&
    restartSustained &&
    recoveryCooldownElapsed
  ) {
    return {
      action: 'recovery_exhausted',
      reason: `automatic restart budget exhausted for the active Runtime release (${restartAttempts}/${maximumRestartAttempts}); holding for rollback eligibility or operator handoff`,
    };
  }
  return {
    action: 'degraded',
    reason: 'restart or rollback threshold, duration, cooldown, or independent-evidence quorum not met',
  };
}
