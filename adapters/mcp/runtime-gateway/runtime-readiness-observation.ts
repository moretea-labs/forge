import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import { readForgeRuntimeStatus } from '../../../src/runtime/control-plane/runtime-status-client';
import { observeRuntimeStatus } from '../../../src/runtime/root/status';
import { readSchedulerHealthSnapshot } from '../../../src/runtime/control-plane/global-scheduler/scheduler';
import {
  evaluateActiveRuntimeSourceDrift,
  type RuntimeSourceIdentity,
} from '../../../src/runtime/control-plane/runtime-generation';
import {
  projectionObservation,
  readRepositoryProjectionSnapshot,
} from '../../../src/runtime/projections/materialized-view';
import {
  buildRuntimeLayeredHealth,
  classifyRuntimeReadinessSemantics,
  evaluateRuntimeHealth,
  RUNTIME_HEALTH_THRESHOLDS,
  type GradedObservation,
} from '../../../src/runtime/health';
import {
  FORGE_MCP_SCHEMA_VERSION,
  FORGE_TOOL_SURFACE,
  FORGE_VERSION,
} from '../../../src/runtime/shared/runtime-config';
import { inspectRepositoryRuntimeStorage } from '../../../src/runtime/repositories/runtime-storage';
import { resolveLocalBridgeSurface } from '../../../src/runtime/diagnostics/local-bridge-surface';

export function ageMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.max(0, Date.now() - parsed) : undefined;
}

const LOCAL_HEALTH_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function validateLocalControllerHealthUrl(endpoint: string | undefined): URL | null {
  if (!endpoint) return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'http:' ||
    url.username ||
    url.password ||
    !LOCAL_HEALTH_LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
  ) {
    return null;
  }
  url.pathname = '/health';
  url.search = '';
  url.hash = '';
  return url;
}

export async function probeLocalControllerHealth(
  endpoint: string | undefined,
): Promise<Record<string, unknown> | null> {
  const url = validateLocalControllerHealthUrl(endpoint);
  if (!url) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1_500);
  try {
    const response = await fetch(url, {
      redirect: 'manual',
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return null;
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export function localControllerDiagnosticMatchesRuntime(
  payload: Record<string, unknown> | null,
  expected: { generation?: string } = {},
): boolean {
  return (
    payload?.status === 'ok' &&
    payload.toolSurface === FORGE_TOOL_SURFACE &&
    payload.schemaVersion === FORGE_MCP_SCHEMA_VERSION &&
    payload.version === FORGE_VERSION &&
    (expected.generation === undefined || payload.generation === expected.generation)
  );
}

export interface ControllerReadinessSignals {
  externalEndpoint?: GradedObservation;
  mcpHandshake?: GradedObservation;
  sessionContinuity?: GradedObservation;
}

export interface ControllerReadinessPrecomputed {
  projectionSnapshot?: ReturnType<typeof readRepositoryProjectionSnapshot>;
  runtimeStorageInspection?: ReturnType<typeof inspectRepositoryRuntimeStorage>;
  /** Request-scoped probe injection; omitted callers use the canonical bounded probe. */
  localBridgeProbe?: (endpoint: string | undefined) => Promise<Record<string, unknown> | null>;
  /** Reuse one source-of-truth Runtime observation across readiness and identity projection. */
  runtimeObservation?: ReturnType<typeof observeRuntimeStatus>;
}

export async function controllerReadinessEvidence(
  ctx: MultiRepositoryMcpToolContext,
  repository = ctx.explicitRepository,
  signals: ControllerReadinessSignals = {},
  precomputed: ControllerReadinessPrecomputed = {},
) {
  const runtimeObservation = precomputed.runtimeObservation ?? observeRuntimeStatus(ctx.controllerHome);
  const daemon = readForgeRuntimeStatus(ctx.controllerHome, runtimeObservation);
  const scheduler = readSchedulerHealthSnapshot(ctx.controllerHome);
  const projectionSnapshot =
    precomputed.projectionSnapshot ??
    (repository ? readRepositoryProjectionSnapshot(ctx.controllerHome, repository.repoId) : undefined);
  const projection = projectionSnapshot?.projection;
  const localBridgeSurface = repository
    ? resolveLocalBridgeSurface({
        controllerHome: ctx.controllerHome,
        repoRoot: repository.canonicalRoot,
        allowProcessScan: false,
      })
    : undefined;
  const localBridgeEndpoint = localBridgeSurface?.endpoint;
  const shouldProbeLocalBridge = Boolean(
    localBridgeSurface?.enabled &&
      localBridgeSurface.requiredForReadiness &&
      localBridgeSurface.endpointConfigured &&
      localBridgeEndpoint &&
      localBridgeSurface.mode !== 'disabled',
  );
  const localBridgeLiveHealth = shouldProbeLocalBridge
    ? await (precomputed.localBridgeProbe ?? probeLocalControllerHealth)(localBridgeEndpoint)
    : null;
  const localBridgeEndpointReachable = localBridgeLiveHealth !== null;
  const localBridgeExpectedSurface = shouldProbeLocalBridge
    ? localControllerDiagnosticMatchesRuntime(localBridgeLiveHealth, {
        generation: localBridgeSurface?.generation,
      })
    : true;
  const schedulerHeartbeatAgeMs = ageMs(scheduler.lastTickAt);
  const dispatchHeartbeatAgeMs = ageMs(scheduler.lastDispatchAt);
  const localBridgeObservation = {
    enabled: localBridgeSurface?.enabled ?? false,
    requiredForReadiness: localBridgeSurface?.requiredForReadiness ?? false,
    mode: localBridgeSurface?.mode ?? ('disabled' as const),
    endpoint: localBridgeEndpoint,
    endpointReachable: shouldProbeLocalBridge ? localBridgeEndpointReachable : true,
    expectedSurface: localBridgeExpectedSurface,
    observed: !localBridgeSurface?.enabled || localBridgeSurface.mode === 'disabled' || shouldProbeLocalBridge,
    processAlive: localBridgeSurface?.processRunning,
    runtimeStateFresh: localBridgeSurface?.source === 'service-runtime',
    error: localBridgeSurface?.error,
  };
  const runtimeHealth = evaluateRuntimeHealth({
    daemon: {
      status: daemon.status,
      error: daemon.error,
      // Scheduler ticks are emitted by the Canonical Forge Runtime process and provide
      // its continuously refreshed heartbeat without introducing a second timer.
      heartbeatAgeMs: schedulerHeartbeatAgeMs,
    },
    scheduler: {
      status: daemon.degraded ? 'degraded' : daemon.status,
      heartbeatAgeMs: schedulerHeartbeatAgeMs,
      dispatchHeartbeatAgeMs,
    },
    workers: {
      queueDepth: projection?.queueDepth,
      runningWorkers: projection?.runningWorkers,
      activeLeases: projection?.activeLeases,
      activeAttentionCount: projection?.currentAttention.length,
    },
    projection: projectionSnapshot
      ? projectionObservation(projectionSnapshot)
      : {
          readable: true,
          persisted: true,
        },
    localBridge: localBridgeObservation,
    runtimeStorage: repository
      ? (() => {
          // Read-only counterpart of the status path: never creates or migrates
          // storage during a readiness probe. Legitimately lazy binding stays
          // benign; real legacy blockers and unusable paths stop readiness.
          const inspection =
            precomputed.runtimeStorageInspection ?? inspectRepositoryRuntimeStorage(repository, ctx.controllerHome);
          return { readable: true, ready: inspection.readyForExecution, warnings: inspection.warnings };
        })()
      : { readable: true, ready: true },
    ...signals,
  });
  const layeredHealth = buildRuntimeLayeredHealth(runtimeHealth);
  const reasons: Array<{ code: string; message: string }> = runtimeHealth.activeBlockers.map((item) => ({
    code:
      item.code === 'SCHEDULER_NOT_PROGRESSING'
        ? 'DISPATCH_LOOP_STALLED'
        : item.code === 'LEASE_WITHOUT_WORKER' || item.code === 'WORKER_NOT_RUNNING'
          ? 'WORKER_NOT_RUNNING'
          : item.code,
    message: item.message,
  }));
  if (
    reasons.some((item) => item.code === 'WORKER_NOT_RUNNING') &&
    (dispatchHeartbeatAgeMs === undefined || dispatchHeartbeatAgeMs > RUNTIME_HEALTH_THRESHOLDS.queueProgressStaleMs)
  ) {
    reasons.push({
      code: 'QUEUE_NOT_PROGRESSING',
      message: 'Queued Jobs have not received a recent dispatch heartbeat.',
    });
  }
  const ready = runtimeHealth.ready;
  return {
    ready,
    state: ready
      ? runtimeHealth.state === 'healthy'
        ? ('ready' as const)
        : ('degraded' as const)
      : daemon.status === 'ready'
        ? ('degraded' as const)
        : ('not_ready' as const),
    reasons,
    warnings: runtimeHealth.warnings.map((item) => ({ code: item.code, message: item.message })),
    health: runtimeHealth,
    daemon,
    durableScheduler: {
      status: runtimeHealth.components.scheduler.ready ? 'ready' : daemon.status === 'ready' ? 'degraded' : 'not_ready',
      loopStartedAt: scheduler.loopStartedAt,
      lastTickAt: scheduler.lastTickAt,
      lastDispatchAt: scheduler.lastDispatchAt,
      lastReconcileAt: scheduler.lastReconcileAt,
      heartbeatAgeMs: schedulerHeartbeatAgeMs,
      dispatchHeartbeatAgeMs,
    },
    workerLoop: {
      status: projection?.runningWorkers ? 'running' : projection?.queueDepth ? 'idle' : 'ready',
      queueDepth: projection?.queueDepth ?? 0,
      runningWorkers: projection?.runningWorkers ?? 0,
      activeLeases: projection?.activeLeases ?? 0,
      activeAttentionCount: projection?.currentAttention.length ?? 0,
      consuming: (projection?.queueDepth ?? 0) === 0 || (projection?.runningWorkers ?? 0) > 0,
    },
    localBridge: repository
      ? {
          running: shouldProbeLocalBridge
            ? runtimeHealth.components.localBridge.ready && localBridgeEndpointReachable && localBridgeExpectedSurface
            : localBridgeSurface?.enabled
              ? null
              : false,
          endpoint: localBridgeEndpoint,
          error: localBridgeSurface?.error,
          inferredPid: localBridgeSurface?.pid,
          statusSource: localBridgeSurface?.source ?? 'none',
          health: runtimeHealth.components.localBridge,
        }
      : undefined,
    projection,
    projectionSnapshot,
    executionDisposition: layeredHealth.disposition,
    healthLayers: layeredHealth.layers,
    semantics: classifyRuntimeReadinessSemantics(runtimeHealth),
  };
}

export function runtimeSourceSnapshotStatus(active: RuntimeSourceIdentity | undefined, currentRuntimeRoot?: string) {
  const drift = evaluateActiveRuntimeSourceDrift(active, {
    currentRuntimeRoot,
  });
  return {
    current: drift.current,
    restartRequired: drift.restartRequired,
    reasons: drift.reasons,
    code: drift.code,
  };
}
