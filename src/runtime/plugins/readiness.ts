import { BoundedTtlCache } from '../shared/bounded-ttl-cache';
import type {
  AssistantPluginAuthorizationReadiness,
  AssistantPluginHealthState,
  AssistantPluginInstallationReadiness,
  AssistantPluginManifest,
  AssistantPluginProviderReadiness,
  AssistantPluginReadinessDimensions,
  AssistantPluginReadinessFailureKind,
  AssistantPluginResourceReadiness,
} from './types';

export interface PluginReadinessDeriveOptions {
  source?: 'discovery' | 'cache' | 'live_probe';
  ttlMs?: number;
  nowMs?: number;
  targetId?: string;
  actionId?: string;
  circuitBreaker?: {
    state: 'closed' | 'open' | 'half_open';
    consecutiveFailures: number;
    nextRetryAt?: string;
  };
}

export interface PluginReadinessTransitionEvent {
  pluginId: string;
  targetKey?: string;
  previousProvider: AssistantPluginProviderReadiness | 'unknown';
  nextProvider: AssistantPluginProviderReadiness;
  previousResource: AssistantPluginResourceReadiness | 'unknown';
  nextResource: AssistantPluginResourceReadiness;
  transition: 'recovered' | 'degraded' | 'circuit_opened' | 'circuit_closed' | 'probed';
  observedAt: string;
  reason?: string;
}

const DEFAULT_DISCOVERY_TTL_MS = 300_000;
const DEFAULT_LIVE_PROBE_TTL_MS = 30_000;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

const WINDOWS_RELAY_OBSERVE_ACTIONS = new Set([
  'desktop_observe',
  'desktop_target_open',
  'desktop_target_close',
  'desktop_session_open',
  'desktop_session_close',
]);

interface CircuitRecord {
  consecutiveFailures: number;
  openedAtMs?: number;
  nextRetryAtMs?: number;
  lastProviderState?: AssistantPluginProviderReadiness;
  lastResourceState?: AssistantPluginResourceReadiness;
}

interface CachedReadinessEntry {
  readiness: AssistantPluginReadinessDimensions;
  cachedAtMs: number;
  ttlMs: number;
}

interface DiagnosticSignals {
  isTokenUnverified: boolean;
  isAuthExpired: boolean;
  isAuthRequired: boolean;
  isResourceOffline: boolean;
}

type ActionReadinessEntry = {
  state: 'ready' | 'degraded' | 'unprobed' | 'blocked';
  reason?: string;
  targetId?: string;
};

const readinessCache = new BoundedTtlCache<string, CachedReadinessEntry>({ maxEntries: 512 });
const circuitStateMap = new BoundedTtlCache<string, CircuitRecord>({ maxEntries: 512 });
const transitionListeners = new Set<(event: PluginReadinessTransitionEvent) => void>();

export function onPluginReadinessTransition(listener: (event: PluginReadinessTransitionEvent) => void): () => void {
  transitionListeners.add(listener);
  return () => {
    transitionListeners.delete(listener);
  };
}

function emitTransition(event: PluginReadinessTransitionEvent): void {
  for (const listener of transitionListeners) {
    try {
      listener(event);
    } catch {
      // Listeners must not break readiness evaluation.
    }
  }
}

function combinedDiagnosticText(manifest: AssistantPluginManifest): string {
  const details = manifest.health.details ? JSON.stringify(manifest.health.details) : '';
  return [manifest.lifecycle.reason ?? '', ...manifest.health.errors, ...manifest.health.warnings, details]
    .join(' ')
    .toLowerCase();
}

function hasRequiredMissingPermission(manifest: AssistantPluginManifest): boolean {
  return manifest.permissions.some((permission) => permission.required && !permission.granted);
}

function asDetailsRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function withOptionalTarget(entry: Omit<ActionReadinessEntry, 'targetId'>, targetId?: string): ActionReadinessEntry {
  return targetId ? { ...entry, targetId } : entry;
}

function deriveDesktopSubdomainReadiness(
  details: Record<string, unknown>,
  capabilityReadiness: Record<string, unknown> | undefined,
  actionId: string,
  targetId?: string,
): ActionReadinessEntry | undefined {
  const desktop = asDetailsRecord(capabilityReadiness?.desktop) ?? asDetailsRecord(details.desktop);
  if (!desktop) return undefined;
  if (desktop.supported === false) {
    const windowsRelay = asDetailsRecord(capabilityReadiness?.windowsRelay) ?? asDetailsRecord(details.windowsDesktop);
    const transportDetected = windowsRelay?.transportDetected === true;
    if (transportDetected && WINDOWS_RELAY_OBSERVE_ACTIONS.has(actionId)) {
      return withOptionalTarget(
        {
          state: 'unprobed',
          reason: 'Windows UIA observation-only relay transport is detected; live target probe is required per target.',
        },
        targetId,
      );
    }
    return withOptionalTarget(
      {
        state: 'blocked',
        reason: transportDetected
          ? 'Windows UIA relay is observation-only; native Desktop input and control actions are unsupported on this host platform.'
          : 'Computer native Desktop capability is unsupported on this host platform.',
      },
      targetId,
    );
  }
  if (desktop.state === 'unprobed') {
    return withOptionalTarget(
      {
        state: 'unprobed',
        reason: 'Computer native Desktop capability has not been probed yet.',
      },
      targetId,
    );
  }
  const ready = desktop.ready === true;
  return withOptionalTarget(
    {
      state: ready ? 'ready' : 'degraded',
      reason: ready
        ? 'Computer native Desktop capability is ready.'
        : 'Computer native Desktop capability is not ready.',
    },
    targetId,
  );
}

function deriveIphoneSubdomainReadiness(
  details: Record<string, unknown>,
  capabilityReadiness: Record<string, unknown> | undefined,
  actionId: string,
  targetId?: string,
): ActionReadinessEntry | undefined {
  const iphone = asDetailsRecord(capabilityReadiness?.iphone) ?? asDetailsRecord(details.iphone);
  if (!iphone) return undefined;
  if (iphone.supported === false) {
    return withOptionalTarget(
      {
        state: 'blocked',
        reason: 'Computer physical iPhone capability is unsupported on this host platform.',
      },
      targetId,
    );
  }
  if (iphone.state === 'unprobed') {
    return withOptionalTarget(
      {
        state: 'unprobed',
        reason: 'Computer physical iPhone capability has not been probed yet.',
      },
      targetId,
    );
  }
  const isObserveOnly = /_(list|status|observe|screenshot|inspect|info)$/.test(actionId);
  const domainReady = isObserveOnly
    ? iphone.observationReady === true || iphone.ready === true
    : iphone.inputReady === true || iphone.ready === true;
  return withOptionalTarget(
    {
      state: domainReady ? 'ready' : 'degraded',
      reason: domainReady
        ? 'Computer physical iPhone capability is ready.'
        : 'Computer physical iPhone capability is not ready.',
    },
    targetId,
  );
}

function deriveBrowserSubdomainReadiness(
  details: Record<string, unknown>,
  capabilityReadiness: Record<string, unknown> | undefined,
  targetId?: string,
): ActionReadinessEntry | undefined {
  const browser = asDetailsRecord(capabilityReadiness?.browser) ?? asDetailsRecord(details.browser);
  if (!browser) return undefined;
  if (browser.state === 'unprobed') {
    return withOptionalTarget(
      {
        state: 'unprobed',
        reason: 'Computer native Browser capability has not been probed yet.',
      },
      targetId,
    );
  }
  const ready = browser.ready === true;
  return withOptionalTarget(
    {
      state: ready ? 'ready' : 'degraded',
      reason: ready
        ? 'Computer native Browser capability is ready.'
        : 'Computer native Browser capability is not ready.',
    },
    targetId,
  );
}

function computerSubdomainActionReadiness(
  manifest: AssistantPluginManifest,
  actionId: string,
  targetId?: string,
): ActionReadinessEntry | undefined {
  if (manifest.pluginId !== 'computer' || !manifest.enabled || !manifest.health.probed) return undefined;
  const details = asDetailsRecord(manifest.health.details);
  if (!details) return undefined;
  const capabilityReadiness = asDetailsRecord(details.capabilityReadiness);

  if (actionId.startsWith('desktop_') || actionId.startsWith('console_unlock')) {
    return deriveDesktopSubdomainReadiness(details, capabilityReadiness, actionId, targetId);
  }
  if (actionId.startsWith('physical_device_') || actionId.startsWith('iphone_') || actionId.startsWith('ios_device_')) {
    return deriveIphoneSubdomainReadiness(details, capabilityReadiness, actionId, targetId);
  }
  return deriveBrowserSubdomainReadiness(details, capabilityReadiness, targetId);
}

function deriveStructuredSubdomainEntry(
  domain: Record<string, unknown> | undefined,
  label: string,
  targetId?: string,
): ActionReadinessEntry | undefined {
  if (!domain) return undefined;
  if (domain.supported === false || domain.state === 'unsupported') {
    return withOptionalTarget(
      {
        state: 'blocked',
        reason: `${label} is unsupported on this host platform.`,
      },
      targetId,
    );
  }
  if (domain.state === 'unprobed' || domain.probed === false) {
    return withOptionalTarget(
      {
        state: 'unprobed',
        reason: `${label} has not been probed yet.`,
      },
      targetId,
    );
  }
  const ready = domain.ready === true || domain.state === 'ready';
  return withOptionalTarget(
    {
      state: ready ? 'ready' : 'degraded',
      reason: ready ? `${label} is ready.` : `${label} is not ready.`,
    },
    targetId,
  );
}

function iosSubdomainActionReadiness(
  manifest: AssistantPluginManifest,
  actionId: string,
  targetId?: string,
): ActionReadinessEntry | undefined {
  if (manifest.pluginId !== 'ios' || !manifest.enabled) return undefined;
  const details = asDetailsRecord(manifest.health.details);
  if (!details) return undefined;
  const capabilityReadiness = asDetailsRecord(details.capabilityReadiness);
  if (!capabilityReadiness) return undefined;

  if (actionId.startsWith('agent_device_')) {
    return deriveStructuredSubdomainEntry(
      asDetailsRecord(capabilityReadiness.agentDevice),
      'iOS agent-device capability',
      targetId,
    );
  }
  if (actionId.startsWith('physical_device_') || actionId.startsWith('iphone_')) {
    return deriveStructuredSubdomainEntry(
      asDetailsRecord(capabilityReadiness.physicalDevice),
      'iOS CoreDevice physical-device capability',
      targetId,
    );
  }
  return deriveStructuredSubdomainEntry(
    asDetailsRecord(capabilityReadiness.development),
    'iOS Xcode/Simulator development capability',
    targetId,
  );
}

function deriveDiagnosticSignals(manifest: AssistantPluginManifest): DiagnosticSignals {
  const diag = combinedDiagnosticText(manifest);
  const isTokenUnverified =
    diag.includes('live_token_unverified') ||
    diag.includes('unverified') ||
    (!manifest.health.probed && (diag.includes('not been probed') || diag.includes('discovery-only')));
  const isAuthExpired = /\b(expired|revoked|invalid_grant|token_expired|401|unauthorized)\b/.test(diag);
  const hasExplicitAuthError =
    /\b(auth_required|not authenticated|missing credential|credential.*required|login required|oauth.*required)\b/.test(
      diag,
    );
  const isUnprobedDiscoveryOnly =
    !manifest.health.probed && isTokenUnverified && !isAuthExpired && !hasExplicitAuthError;
  const isAuthRequired =
    isAuthExpired || hasExplicitAuthError || (!isUnprobedDiscoveryOnly && hasRequiredMissingPermission(manifest));
  const isResourceOffline =
    /\b(offline|unreachable|socket unavailable|econnrefused|enoent|no target|not connected|unpaired|not paired|disconnected|target\s+(?:is\s+)?not\s+(?:currently\s+)?ready)\b/.test(
      diag,
    );
  return { isTokenUnverified, isAuthExpired, isAuthRequired, isResourceOffline };
}

function deriveProviderReadiness(manifest: AssistantPluginManifest): AssistantPluginProviderReadiness {
  if (!manifest.health.probed) return 'unprobed';
  if (manifest.health.ready) return 'ready';
  return manifest.health.state === 'error' ? 'error' : 'degraded';
}

function deriveAuthorizationReadiness(
  manifest: AssistantPluginManifest,
  signals: DiagnosticSignals,
): AssistantPluginAuthorizationReadiness {
  if (signals.isAuthExpired) return 'expired';
  if (signals.isAuthRequired) return 'required';
  if (signals.isTokenUnverified && !manifest.health.ready) return 'unverified';
  if (manifest.permissions.length === 0) return 'not_required';
  return manifest.permissions.every((permission) => !permission.required || permission.granted) ? 'ready' : 'required';
}

function deriveResourceReadiness(
  manifest: AssistantPluginManifest,
  signals: DiagnosticSignals,
): AssistantPluginResourceReadiness {
  if (!manifest.health.probed) return signals.isResourceOffline ? 'offline' : 'unprobed';
  if (signals.isResourceOffline && !manifest.health.ready) return 'offline';
  return manifest.health.ready ? 'online' : 'n/a';
}

function deriveFailureKind(
  provider: AssistantPluginProviderReadiness,
  authorization: AssistantPluginAuthorizationReadiness,
  resource: AssistantPluginResourceReadiness,
  signals: DiagnosticSignals,
): AssistantPluginReadinessFailureKind {
  if (
    provider === 'ready' &&
    (authorization === 'ready' || authorization === 'not_required') &&
    resource !== 'offline'
  ) {
    return 'none';
  }
  if (signals.isAuthExpired) return 'authorization_expired';
  if (authorization === 'required') return 'authorization_required';
  if (signals.isResourceOffline) return 'resource_offline';
  if (provider === 'unprobed' || authorization === 'unverified') return 'unprobed';
  return 'provider_failure';
}

function resolveSummaryReason(
  manifest: AssistantPluginManifest,
  failureKind: AssistantPluginReadinessFailureKind,
): string | undefined {
  if (manifest.health.errors[0]) return manifest.health.errors[0];
  if (failureKind === 'none') return manifest.lifecycle.reason ?? manifest.health.warnings[0];
  if (failureKind === 'unprobed') {
    const discoveryReason =
      manifest.health.warnings.find((warning) => /discovery-only/i.test(warning)) ??
      (manifest.lifecycle.reason && /discovery-only/i.test(manifest.lifecycle.reason)
        ? manifest.lifecycle.reason
        : undefined);
    return discoveryReason ?? manifest.health.warnings[0] ?? manifest.lifecycle.reason;
  }
  return manifest.health.warnings[0] ?? manifest.lifecycle.reason;
}

function resolveActionReadiness(
  manifest: AssistantPluginManifest,
  failureKind: AssistantPluginReadinessFailureKind,
  summaryReason: string | undefined,
  options: PluginReadinessDeriveOptions,
): AssistantPluginReadinessDimensions['actionReadiness'] {
  if (!options.actionId) return undefined;
  const subdomain =
    computerSubdomainActionReadiness(manifest, options.actionId, options.targetId) ??
    iosSubdomainActionReadiness(manifest, options.actionId, options.targetId);
  if (subdomain) return { [options.actionId]: subdomain };

  const state: ActionReadinessEntry['state'] =
    failureKind === 'none'
      ? 'ready'
      : failureKind === 'unprobed'
        ? 'unprobed'
        : failureKind === 'authorization_required' || failureKind === 'authorization_expired'
          ? 'blocked'
          : 'degraded';
  return {
    [options.actionId]: withOptionalTarget(
      { state, ...(summaryReason ? { reason: summaryReason } : {}) },
      options.targetId,
    ),
  };
}

export function derivePluginReadiness(
  manifest: AssistantPluginManifest,
  options: PluginReadinessDeriveOptions = {},
): AssistantPluginReadinessDimensions {
  const nowMs = options.nowMs ?? Date.now();
  const checkedAtMs = Date.parse(manifest.health.checkedAt);
  const effectiveCheckedAtMs = Number.isFinite(checkedAtMs) ? checkedAtMs : nowMs;
  const source = options.source ?? (manifest.health.probed ? 'live_probe' : 'discovery');
  const ttlMs = options.ttlMs ?? (source === 'discovery' ? DEFAULT_DISCOVERY_TTL_MS : DEFAULT_LIVE_PROBE_TTL_MS);
  const stale = nowMs - effectiveCheckedAtMs > ttlMs;
  const freshness = { checkedAt: manifest.health.checkedAt, ttlMs, stale, source };
  const installation: AssistantPluginInstallationReadiness = manifest.enabled ? 'enabled' : 'disabled';

  if (!manifest.enabled) {
    return {
      installation,
      provider: manifest.health.probed ? (manifest.health.state === 'error' ? 'error' : 'degraded') : 'unprobed',
      authorization: 'not_required',
      resource: 'n/a',
      failureKind: 'disabled',
      summaryReason: manifest.lifecycle.reason ?? `${manifest.displayName} is disabled by configuration.`,
      freshness,
      ...(options.circuitBreaker ? { circuitBreaker: options.circuitBreaker } : {}),
    };
  }

  const signals = deriveDiagnosticSignals(manifest);
  const provider = deriveProviderReadiness(manifest);
  const authorization = deriveAuthorizationReadiness(manifest, signals);
  const resource = deriveResourceReadiness(manifest, signals);
  const failureKind = deriveFailureKind(provider, authorization, resource, signals);
  const summaryReason = resolveSummaryReason(manifest, failureKind);
  const actionReadiness = resolveActionReadiness(manifest, failureKind, summaryReason, options);

  return {
    installation,
    provider,
    authorization,
    resource,
    failureKind,
    ...(summaryReason ? { summaryReason } : {}),
    freshness,
    ...(options.circuitBreaker ? { circuitBreaker: options.circuitBreaker } : {}),
    ...(actionReadiness ? { actionReadiness } : {}),
  };
}

export type AssistantPluginEffectiveHealthState = AssistantPluginHealthState | 'unprobed';

export function deriveEffectivePluginHealthState(
  manifest: AssistantPluginManifest,
  readiness?: AssistantPluginReadinessDimensions,
): AssistantPluginEffectiveHealthState {
  if (!manifest.enabled) return 'disabled';
  const effectiveReadiness = readiness ?? manifest.readiness ?? derivePluginReadiness(manifest);
  if (effectiveReadiness.failureKind === 'unprobed') return 'unprobed';
  return manifest.health.state;
}

function circuitKey(scopeKey: string, pluginId: string, targetKey?: string): string {
  return targetKey ? `${scopeKey}:${pluginId}:${targetKey}` : `${scopeKey}:${pluginId}`;
}

export function getPluginCircuitState(
  scopeKey: string,
  pluginId: string,
  targetKey?: string,
  nowMs = Date.now(),
): {
  allowProbe: boolean;
  state: 'closed' | 'open' | 'half_open';
  consecutiveFailures: number;
  nextRetryAt?: string;
} {
  const key = circuitKey(scopeKey, pluginId, targetKey);
  const record = circuitStateMap.get(key);
  if (!record || record.consecutiveFailures === 0) {
    return { allowProbe: true, state: 'closed', consecutiveFailures: 0 };
  }
  if (record.consecutiveFailures < CIRCUIT_FAILURE_THRESHOLD) {
    return {
      allowProbe: true,
      state: 'closed',
      consecutiveFailures: record.consecutiveFailures,
      ...(record.nextRetryAtMs ? { nextRetryAt: new Date(record.nextRetryAtMs).toISOString() } : {}),
    };
  }
  const nextRetryAtMs = record.nextRetryAtMs ?? nowMs;
  if (nowMs < nextRetryAtMs) {
    return {
      allowProbe: false,
      state: 'open',
      consecutiveFailures: record.consecutiveFailures,
      nextRetryAt: new Date(nextRetryAtMs).toISOString(),
    };
  }
  return {
    allowProbe: true,
    state: 'half_open',
    consecutiveFailures: record.consecutiveFailures,
    nextRetryAt: new Date(nextRetryAtMs).toISOString(),
  };
}

function resolveProbeTransition(
  prevProvider: AssistantPluginProviderReadiness | 'unknown',
  prevResource: AssistantPluginResourceReadiness | 'unknown',
  wasOpen: boolean,
  nextFailures: number,
  baseReadiness: AssistantPluginReadinessDimensions,
): PluginReadinessTransitionEvent['transition'] | undefined {
  if (baseReadiness.failureKind === 'provider_failure') {
    if (!wasOpen && nextFailures >= CIRCUIT_FAILURE_THRESHOLD) return 'circuit_opened';
    return prevProvider !== baseReadiness.provider ? 'degraded' : undefined;
  }
  if (wasOpen) return 'circuit_closed';
  if (
    (prevProvider === 'degraded' || prevProvider === 'error' || prevResource === 'offline') &&
    baseReadiness.provider === 'ready'
  ) {
    return 'recovered';
  }
  return undefined;
}

export function recordPluginProbeObservation(input: {
  scopeKey: string;
  manifest: AssistantPluginManifest;
  targetKey?: string;
  ttlMs?: number;
  nowMs?: number;
}): AssistantPluginReadinessDimensions {
  const nowMs = input.nowMs ?? Date.now();
  const key = circuitKey(input.scopeKey, input.manifest.pluginId, input.targetKey);
  const prev = circuitStateMap.get(key) ?? { consecutiveFailures: 0 };
  const baseReadiness = derivePluginReadiness(input.manifest, {
    source: input.manifest.health.probed ? 'live_probe' : 'discovery',
    ttlMs: input.ttlMs,
    nowMs,
    targetId: input.targetKey,
  });

  const prevProvider = prev.lastProviderState ?? 'unknown';
  const prevResource = prev.lastResourceState ?? 'unknown';
  const wasOpen = prev.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD;
  const isFailure = baseReadiness.failureKind === 'provider_failure';
  const nextFailures = isFailure ? prev.consecutiveFailures + 1 : 0;

  if (isFailure) {
    const backoffMs = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, nextFailures - 1));
    circuitStateMap.set(key, {
      consecutiveFailures: nextFailures,
      openedAtMs: nextFailures >= CIRCUIT_FAILURE_THRESHOLD ? (prev.openedAtMs ?? nowMs) : undefined,
      nextRetryAtMs: nowMs + backoffMs,
      lastProviderState: baseReadiness.provider,
      lastResourceState: baseReadiness.resource,
    });
  } else {
    circuitStateMap.set(key, {
      consecutiveFailures: 0,
      lastProviderState: baseReadiness.provider,
      lastResourceState: baseReadiness.resource,
    });
  }

  const transition = resolveProbeTransition(prevProvider, prevResource, wasOpen, nextFailures, baseReadiness);
  if (transition) {
    emitTransition({
      pluginId: input.manifest.pluginId,
      targetKey: input.targetKey,
      previousProvider: prevProvider,
      nextProvider: baseReadiness.provider,
      previousResource: prevResource,
      nextResource: baseReadiness.resource,
      transition,
      observedAt: new Date(nowMs).toISOString(),
      reason: baseReadiness.summaryReason,
    });
  }

  const circuit = getPluginCircuitState(input.scopeKey, input.manifest.pluginId, input.targetKey, nowMs);
  const finalReadiness: AssistantPluginReadinessDimensions = {
    ...baseReadiness,
    circuitBreaker: {
      state: circuit.state,
      consecutiveFailures: circuit.consecutiveFailures,
      ...(circuit.nextRetryAt ? { nextRetryAt: circuit.nextRetryAt } : {}),
    },
  };
  const ttlMs = input.ttlMs ?? DEFAULT_LIVE_PROBE_TTL_MS;
  readinessCache.set(key, { readiness: finalReadiness, cachedAtMs: nowMs, ttlMs });
  return finalReadiness;
}

export function getCachedPluginReadiness(
  scopeKey: string,
  pluginId: string,
  targetKey?: string,
  nowMs = Date.now(),
): AssistantPluginReadinessDimensions | undefined {
  const key = circuitKey(scopeKey, pluginId, targetKey);
  const entry = readinessCache.get(key);
  if (!entry) return undefined;
  if (nowMs - entry.cachedAtMs > entry.ttlMs) {
    readinessCache.delete(key);
    return undefined;
  }
  return {
    ...entry.readiness,
    freshness: {
      ...entry.readiness.freshness,
      source: 'cache',
      stale: false,
    },
  };
}

export function resetPluginReadinessStateForTests(): void {
  readinessCache.clear();
  circuitStateMap.clear();
}
