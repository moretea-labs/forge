import type {
  AssistantPluginAuthorizationReadiness,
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

const readinessCache = new Map<string, CachedReadinessEntry>();
const circuitStateMap = new Map<string, CircuitRecord>();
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

function computerSubdomainActionReadiness(
  manifest: AssistantPluginManifest,
  actionId: string,
  targetId?: string,
): { state: 'ready' | 'degraded' | 'unprobed' | 'blocked'; reason?: string; targetId?: string } | undefined {
  if (manifest.pluginId !== 'computer' || !manifest.enabled || !manifest.health.probed) return undefined;
  const details = asDetailsRecord(manifest.health.details);
  if (!details) return undefined;

  if (actionId.startsWith('desktop_') || actionId.startsWith('console_unlock')) {
    const desktop = asDetailsRecord(details.desktop);
    if (!desktop) return undefined;
    if (desktop.supported === false) {
      const windowsDesktop = asDetailsRecord(details.windowsDesktop);
      const isWindowsRelayObserveAction =
        actionId === 'desktop_observe' ||
        actionId === 'desktop_target_open' ||
        actionId === 'desktop_target_close' ||
        actionId === 'desktop_session_open' ||
        actionId === 'desktop_session_close';
      if (windowsDesktop?.transportDetected === true && isWindowsRelayObserveAction) {
        return {
          state: 'unprobed',
          reason: 'Windows UIA observation-only relay transport is detected; live target probe is required per target.',
          ...(targetId ? { targetId } : {}),
        };
      }
      return {
        state: 'blocked',
        reason:
          windowsDesktop?.transportDetected === true
            ? 'Windows UIA relay is observation-only; native Desktop input and control actions are unsupported on this host platform.'
            : 'Computer native Desktop capability is unsupported on this host platform.',
        ...(targetId ? { targetId } : {}),
      };
    }
    return {
      state: desktop.ready === true ? 'ready' : 'degraded',
      reason:
        desktop.ready === true
          ? 'Computer native Desktop capability is ready.'
          : 'Computer native Desktop capability is not ready.',
      ...(targetId ? { targetId } : {}),
    };
  }

  if (actionId.startsWith('iphone_') || actionId.startsWith('ios_device_')) {
    const iphone = asDetailsRecord(details.iphone);
    if (!iphone) return undefined;
    if (iphone.supported === false) {
      return {
        state: 'blocked',
        reason: 'Computer physical iPhone capability is unsupported on this host platform.',
        ...(targetId ? { targetId } : {}),
      };
    }
    const isObserveOnly = /_(list|status|observe|screenshot|inspect|info)$/.test(actionId);
    const domainReady = isObserveOnly
      ? iphone.observationReady === true || iphone.ready === true
      : iphone.ready === true;
    return {
      state: domainReady ? 'ready' : 'degraded',
      reason: domainReady
        ? 'Computer physical iPhone capability is ready.'
        : 'Computer physical iPhone capability is not ready.',
      ...(targetId ? { targetId } : {}),
    };
  }

  if (actionId.startsWith('chatgpt_target_')) {
    const chatgpt = asDetailsRecord(details.chatgpt);
    if (!chatgpt) return undefined;
    return {
      state: chatgpt.ready === true ? 'ready' : 'degraded',
      reason:
        chatgpt.ready === true
          ? 'Computer ChatGPT extension provider is ready.'
          : 'Computer ChatGPT extension provider is not observed or unavailable.',
      ...(targetId ? { targetId } : {}),
    };
  }

  const browser = asDetailsRecord(details.browser);
  if (!browser) return undefined;
  return {
    state: browser.ready === true ? 'ready' : 'degraded',
    reason:
      browser.ready === true
        ? 'Computer native Browser capability is ready.'
        : 'Computer native Browser capability is not ready.',
    ...(targetId ? { targetId } : {}),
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

  const installation: AssistantPluginInstallationReadiness = manifest.enabled ? 'enabled' : 'disabled';

  if (!manifest.enabled) {
    return {
      installation,
      provider: manifest.health.probed ? (manifest.health.state === 'error' ? 'error' : 'degraded') : 'unprobed',
      authorization: 'not_required',
      resource: 'n/a',
      failureKind: 'disabled',
      summaryReason: manifest.lifecycle.reason ?? `${manifest.displayName} is disabled by configuration.`,
      freshness: {
        checkedAt: manifest.health.checkedAt,
        ttlMs,
        stale,
        source,
      },
      ...(options.circuitBreaker ? { circuitBreaker: options.circuitBreaker } : {}),
    };
  }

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

  let provider: AssistantPluginProviderReadiness;
  if (!manifest.health.probed) {
    provider = 'unprobed';
  } else if (manifest.health.ready) {
    provider = 'ready';
  } else if (manifest.health.state === 'error') {
    provider = 'error';
  } else {
    provider = 'degraded';
  }

  let authorization: AssistantPluginAuthorizationReadiness;
  if (isAuthExpired) {
    authorization = 'expired';
  } else if (isAuthRequired) {
    authorization = 'required';
  } else if (isTokenUnverified && !manifest.health.ready) {
    authorization = 'unverified';
  } else if (manifest.permissions.length === 0) {
    authorization = 'not_required';
  } else if (manifest.permissions.every((permission) => !permission.required || permission.granted)) {
    authorization = 'ready';
  } else {
    authorization = 'required';
  }

  let resource: AssistantPluginResourceReadiness;
  if (!manifest.health.probed) {
    resource = isResourceOffline ? 'offline' : 'unprobed';
  } else if (isResourceOffline && !manifest.health.ready) {
    resource = 'offline';
  } else if (manifest.health.ready) {
    resource = 'online';
  } else {
    resource = 'n/a';
  }

  let failureKind: AssistantPluginReadinessFailureKind = 'none';
  if (
    provider === 'ready' &&
    (authorization === 'ready' || authorization === 'not_required') &&
    resource !== 'offline'
  ) {
    failureKind = 'none';
  } else if (isAuthExpired) {
    failureKind = 'authorization_expired';
  } else if (authorization === 'required') {
    failureKind = 'authorization_required';
  } else if (isResourceOffline) {
    failureKind = 'resource_offline';
  } else if (provider === 'unprobed' || authorization === 'unverified') {
    failureKind = 'unprobed';
  } else {
    failureKind = 'provider_failure';
  }

  const discoveryReason =
    manifest.health.warnings.find((warning) => /discovery-only/i.test(warning)) ??
    (manifest.lifecycle.reason && /discovery-only/i.test(manifest.lifecycle.reason)
      ? manifest.lifecycle.reason
      : undefined);
  const summaryReason =
    manifest.health.errors[0] ??
    (failureKind === 'none'
      ? (manifest.lifecycle.reason ?? manifest.health.warnings[0])
      : failureKind === 'unprobed'
        ? (discoveryReason ?? manifest.health.warnings[0] ?? manifest.lifecycle.reason)
        : (manifest.health.warnings[0] ?? manifest.lifecycle.reason));

  const subdomainActionReadiness = options.actionId
    ? computerSubdomainActionReadiness(manifest, options.actionId, options.targetId)
    : undefined;
  const actionReadiness: AssistantPluginReadinessDimensions['actionReadiness'] = options.actionId
    ? {
        [options.actionId]: subdomainActionReadiness ?? {
          state:
            failureKind === 'none'
              ? 'ready'
              : failureKind === 'unprobed'
                ? 'unprobed'
                : failureKind === 'authorization_required' || failureKind === 'authorization_expired'
                  ? 'blocked'
                  : 'degraded',
          ...(summaryReason ? { reason: summaryReason } : {}),
          ...(options.targetId ? { targetId: options.targetId } : {}),
        },
      }
    : undefined;

  return {
    installation,
    provider,
    authorization,
    resource,
    failureKind,
    ...(summaryReason ? { summaryReason } : {}),
    freshness: {
      checkedAt: manifest.health.checkedAt,
      ttlMs,
      stale,
      source,
    },
    ...(options.circuitBreaker ? { circuitBreaker: options.circuitBreaker } : {}),
    ...(actionReadiness ? { actionReadiness } : {}),
  };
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

  if (baseReadiness.failureKind === 'provider_failure') {
    const nextFailures = prev.consecutiveFailures + 1;
    const backoffMs = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, nextFailures - 1));
    const nextRetryAtMs = nowMs + backoffMs;
    circuitStateMap.set(key, {
      consecutiveFailures: nextFailures,
      openedAtMs: nextFailures >= CIRCUIT_FAILURE_THRESHOLD ? (prev.openedAtMs ?? nowMs) : undefined,
      nextRetryAtMs,
      lastProviderState: baseReadiness.provider,
      lastResourceState: baseReadiness.resource,
    });
    if (!wasOpen && nextFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      emitTransition({
        pluginId: input.manifest.pluginId,
        targetKey: input.targetKey,
        previousProvider: prevProvider,
        nextProvider: baseReadiness.provider,
        previousResource: prevResource,
        nextResource: baseReadiness.resource,
        transition: 'circuit_opened',
        observedAt: new Date(nowMs).toISOString(),
        reason: baseReadiness.summaryReason,
      });
    } else if (prevProvider !== baseReadiness.provider) {
      emitTransition({
        pluginId: input.manifest.pluginId,
        targetKey: input.targetKey,
        previousProvider: prevProvider,
        nextProvider: baseReadiness.provider,
        previousResource: prevResource,
        nextResource: baseReadiness.resource,
        transition: 'degraded',
        observedAt: new Date(nowMs).toISOString(),
        reason: baseReadiness.summaryReason,
      });
    }
  } else {
    circuitStateMap.set(key, {
      consecutiveFailures: 0,
      lastProviderState: baseReadiness.provider,
      lastResourceState: baseReadiness.resource,
    });
    if (wasOpen) {
      emitTransition({
        pluginId: input.manifest.pluginId,
        targetKey: input.targetKey,
        previousProvider: prevProvider,
        nextProvider: baseReadiness.provider,
        previousResource: prevResource,
        nextResource: baseReadiness.resource,
        transition: 'circuit_closed',
        observedAt: new Date(nowMs).toISOString(),
        reason: baseReadiness.summaryReason,
      });
    } else if (
      (prevProvider === 'degraded' || prevProvider === 'error' || prevResource === 'offline') &&
      baseReadiness.provider === 'ready'
    ) {
      emitTransition({
        pluginId: input.manifest.pluginId,
        targetKey: input.targetKey,
        previousProvider: prevProvider,
        nextProvider: baseReadiness.provider,
        previousResource: prevResource,
        nextResource: baseReadiness.resource,
        transition: 'recovered',
        observedAt: new Date(nowMs).toISOString(),
        reason: baseReadiness.summaryReason,
      });
    }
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
  const entry = readinessCache.get(circuitKey(scopeKey, pluginId, targetKey));
  if (!entry) return undefined;
  const stale = nowMs - entry.cachedAtMs > entry.ttlMs;
  if (stale) return undefined;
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
