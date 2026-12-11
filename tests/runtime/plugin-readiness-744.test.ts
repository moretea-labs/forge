import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FORGE_INSTANCE_SCOPE_KEY, ensureControllerHome } from '../../src/effects/controller-home';
import { appStoreConnectPluginAdapter } from '../../src/runtime/plugins/app-store-connect-adapter';
import { buildIosPluginDiscoveryManifest } from '../../src/runtime/plugins/ios-adapter';
import { installExternalPluginRegistration } from '../../src/runtime/plugins/external-registration';
import { getExternalPluginAdapter } from '../../src/runtime/plugins/external-adapter';
import { gmailPluginAdapter } from '../../src/runtime/plugins/gmail-adapter';
import { googleCalendarPluginAdapter } from '../../src/runtime/plugins/google-calendar-adapter';
import { googleTasksPluginAdapter } from '../../src/runtime/plugins/google-tasks-adapter';
import { githubPluginAdapter } from '../../src/runtime/plugins/github-adapter';
import { resendPluginAdapter } from '../../src/runtime/plugins/resend-adapter';
import {
  derivePluginReadiness,
  getCachedPluginReadiness,
  getPluginCircuitState,
  onPluginReadinessTransition,
  recordPluginProbeObservation,
  resetPluginReadinessStateForTests,
  type PluginReadinessTransitionEvent,
} from '../../src/runtime/plugins/readiness';
import {
  clampPluginActionTimeoutMs as admissionClampPluginActionTimeoutMs,
  enforceConfirmation,
  isDirectNonPersistentPluginAction as admissionIsDirectNonPersistentPluginAction,
  isDirectPluginReadAction as admissionIsDirectPluginReadAction,
  CONTROLLER_PLUGIN_GRANT_SCOPE,
  validateActionArguments,
} from '../../src/runtime/plugins/action-admission';
import {
  compatibilityPluginJobFromReceipt as receiptCompatibilityPluginJobFromReceipt,
  normalizePluginActionReceipt,
} from '../../src/runtime/plugins/action-receipt-store';
import {
  browserRemoteResourceKey as leaseBrowserRemoteResourceKey,
  claimsForAssistantPluginAction as leaseClaimsForAssistantPluginAction,
} from '../../src/runtime/plugins/action-resource-leases';
import {
  browserRemoteResourceKey,
  clampPluginActionTimeoutMs as storeClampPluginActionTimeoutMs,
  claimsForAssistantPluginAction,
  clearAssistantPluginManifestCacheForTest,
  compatibilityPluginJobFromReceipt,
  executeControllerScopedPluginAction,
  isDirectNonPersistentPluginAction,
  isDirectPluginReadAction,
} from '../../src/runtime/plugins/store';
import {
  clampPluginActionTimeoutMs,
  resolvePluginActionExecutionRoute,
} from '../../src/runtime/plugins/action-application';
import type { AssistantPluginManifest } from '../../src/runtime/plugins/types';

function makeManifest(overrides: Partial<AssistantPluginManifest> = {}): AssistantPluginManifest {
  const base: AssistantPluginManifest = {
    schemaVersion: 1,
    manifestVersion: 1,
    revision: 1,
    pluginId: 'test_plugin',
    provider: 'first-party',
    displayName: 'Test Plugin',
    pluginVersion: '1.0.0',
    authority: {
      strategy: 'derived',
      duplicateStateAllowed: false,
      sourceOfTruth: ['test-fixture'],
    },
    enabled: true,
    updatedAt: '2026-12-09T00:00:00.000Z',
    lifecycle: {
      state: 'enabled',
    },
    health: {
      state: 'ready',
      ready: true,
      probed: true,
      checkedAt: '2026-12-09T00:00:00.000Z',
      errors: [],
      warnings: [],
    },
    permissions: [
      {
        scope: 'api.read',
        mode: 'read',
        description: 'Read API',
        required: true,
        granted: true,
      },
    ],
    capabilities: [
      {
        capabilityId: 'test-cap',
        title: 'Test Cap',
        description: 'Readiness test capability',
        scopes: ['api.read'],
        actions: ['ping'],
      },
    ],
    actions: [
      {
        actionId: 'ping',
        title: 'Ping',
        description: 'Health ping',
        readOnly: true,
        risk: 'readonly',
        confirmation: 'none',
        defaultTimeoutMs: 1_000,
        cancellable: true,
        idempotent: true,
        scopes: ['api.read'],
        resourceClaims: [],
        argumentsSchema: { type: 'object', properties: {} },
      },
    ],
    eventSources: [],
  };
  return {
    ...base,
    ...overrides,
    lifecycle: { ...base.lifecycle, ...(overrides.lifecycle ?? {}) },
    health: { ...base.health, ...(overrides.health ?? {}) },
  };
}

describe('#744 Item 02: plugin dimensional readiness, freshness cache, and circuit breaker', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    resetPluginReadinessStateForTests();
    clearAssistantPluginManifestCacheForTest();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('classifies unprobed discovery-only plugins as unprobed instead of false authorization_required', () => {
    const githubDiscovery = makeManifest({
      pluginId: 'github',
      displayName: 'GitHub',
      health: {
        state: 'degraded',
        ready: false,
        probed: false,
        checkedAt: '2026-12-09T00:00:00.000Z',
        errors: [],
        warnings: ['Discovery-only GitHub manifest: live provider/credential readiness is verified before execution.'],
      },
      permissions: [
        {
          scope: 'github.token',
          mode: 'read',
          description: 'GitHub token',
          required: true,
          granted: false,
        },
      ],
    });

    const readiness = derivePluginReadiness(githubDiscovery, {
      source: 'discovery',
      actionId: 'list_issues',
      targetId: 'moretea-labs/forge',
      nowMs: Date.parse('2026-12-09T00:00:05.000Z'),
    });

    expect(readiness.installation).toBe('enabled');
    expect(readiness.provider).toBe('unprobed');
    expect(readiness.authorization).toBe('unverified');
    expect(readiness.resource).toBe('unprobed');
    expect(readiness.failureKind).toBe('unprobed');
    expect(readiness.actionReadiness?.list_issues).toEqual({
      state: 'unprobed',
      reason: 'Discovery-only GitHub manifest: live provider/credential readiness is verified before execution.',
      targetId: 'moretea-labs/forge',
    });

    const computerDiscovery = makeManifest({
      pluginId: 'computer',
      displayName: 'Forge Computer',
      lifecycle: {
        state: 'enabled',
        reason: 'Discovery-only Computer manifest; live Browser/Desktop readiness is verified on demand.',
      },
      health: {
        state: 'degraded',
        ready: false,
        probed: false,
        checkedAt: '2026-12-09T00:00:00.000Z',
        errors: [],
        warnings: [
          'Native browser attach is the single selected provider; CDP and managed browsers are not automatic alternatives.',
          'Discovery-only Computer manifest; live Browser readiness is verified on demand.',
        ],
      },
    });
    const computerReadiness = derivePluginReadiness(computerDiscovery, {
      source: 'discovery',
      actionId: 'desktop_element_action',
      nowMs: Date.parse('2026-12-09T00:00:05.000Z'),
    });
    expect(computerReadiness.failureKind).toBe('unprobed');
    expect(computerReadiness.summaryReason).toBe(
      'Discovery-only Computer manifest; live Browser readiness is verified on demand.',
    );

    // Explicit OAuth/auth error still reports authorization_required even when unprobed.
    const gmailAuthMissing = makeManifest({
      pluginId: 'gmail',
      displayName: 'Gmail',
      health: {
        state: 'degraded',
        ready: false,
        probed: false,
        checkedAt: '2026-12-09T00:00:00.000Z',
        errors: [
          'A refresh token is stored, but Google has not verified it. A matching OAuth client secret may also be required.',
        ],
        warnings: [],
      },
      permissions: [
        {
          scope: 'gmail.oauth',
          mode: 'read',
          description: 'Gmail OAuth',
          required: true,
          granted: false,
        },
      ],
    });
    const gmailReadiness = derivePluginReadiness(gmailAuthMissing, { actionId: 'search_messages' });
    expect(gmailReadiness.authorization).toBe('required');
    expect(gmailReadiness.failureKind).toBe('authorization_required');
    expect(gmailReadiness.actionReadiness?.search_messages?.state).toBe('blocked');
  });

  test('distinguishes offline target resources from provider failures and never trips provider circuit breaker', () => {
    const scopeKey = 'scope:offline-test';
    const baseMs = Date.parse('2026-12-09T00:01:00.000Z');
    const offlineCases = [
      {
        pluginId: 'agentmail',
        error: 'EXTERNAL_PLUGIN_SOCKET_UNAVAILABLE: connect ENOENT /tmp/agentmail.sock',
      },
      {
        pluginId: 'figma',
        error: 'Figma plugin is not connected. Run Forge Figma Bridge in the target Figma file.',
      },
      {
        pluginId: 'uu_remote_rescue',
        error: 'Configured UU Remote target is not currently ready for rescue.',
      },
    ];

    for (const item of offlineCases) {
      const manifest = makeManifest({
        pluginId: item.pluginId,
        health: {
          state: 'degraded',
          ready: false,
          probed: true,
          checkedAt: new Date(baseMs).toISOString(),
          errors: [item.error],
          warnings: [],
        },
      });

      // Repeat 5 times to confirm resource_offline never trips provider circuit breaker.
      for (let i = 0; i < 5; i += 1) {
        const obs = recordPluginProbeObservation({
          scopeKey,
          manifest,
          targetKey: 'default',
          nowMs: baseMs + i * 1_000,
        });
        expect(obs.resource).toBe('offline');
        expect(obs.failureKind).toBe('resource_offline');
        expect(obs.circuitBreaker?.state).toBe('closed');
        expect(obs.circuitBreaker?.consecutiveFailures).toBe(0);
      }

      const circuit = getPluginCircuitState(scopeKey, item.pluginId, 'default', baseMs + 6_000);
      expect(circuit.allowProbe).toBe(true);
      expect(circuit.state).toBe('closed');
    }
  });

  test('enforces freshness TTL cache, finite backoff circuit breaker, and emits recovery transition events', () => {
    const scopeKey = 'scope:circuit-test';
    const t0 = Date.parse('2026-12-09T00:05:00.000Z');
    const events: PluginReadinessTransitionEvent[] = [];
    const unsubscribe = onPluginReadinessTransition((ev) => events.push(ev));

    try {
      const failingManifest = makeManifest({
        pluginId: 'flaky_provider',
        health: {
          state: 'error',
          ready: false,
          probed: true,
          checkedAt: new Date(t0).toISOString(),
          errors: ['Upstream 503 service unavailable'],
          warnings: [],
        },
      });

      const obs1 = recordPluginProbeObservation({ scopeKey, manifest: failingManifest, ttlMs: 5_000, nowMs: t0 });
      expect(obs1.failureKind).toBe('provider_failure');
      expect(obs1.circuitBreaker?.state).toBe('closed');
      expect(obs1.circuitBreaker?.consecutiveFailures).toBe(1);

      // Freshness cache hit within TTL, miss after TTL.
      const cachedHit = getCachedPluginReadiness(scopeKey, 'flaky_provider', undefined, t0 + 2_000);
      expect(cachedHit?.freshness.source).toBe('cache');
      expect(cachedHit?.freshness.stale).toBe(false);
      expect(getCachedPluginReadiness(scopeKey, 'flaky_provider', undefined, t0 + 6_000)).toBeUndefined();

      recordPluginProbeObservation({ scopeKey, manifest: failingManifest, nowMs: t0 + 1_000 });
      const obs3 = recordPluginProbeObservation({ scopeKey, manifest: failingManifest, nowMs: t0 + 2_000 });
      expect(obs3.circuitBreaker?.state).toBe('open');
      expect(obs3.circuitBreaker?.consecutiveFailures).toBe(3);

      // Circuit is open before backoff window elapses, then half_open after finite backoff (4000ms for 3rd failure).
      const openState = getPluginCircuitState(scopeKey, 'flaky_provider', undefined, t0 + 3_000);
      expect(openState.allowProbe).toBe(false);
      expect(openState.state).toBe('open');

      const halfOpenState = getPluginCircuitState(scopeKey, 'flaky_provider', undefined, t0 + 7_000);
      expect(halfOpenState.allowProbe).toBe(true);
      expect(halfOpenState.state).toBe('half_open');

      // Healthy probe closes circuit and emits circuit_closed.
      const healthyManifest = makeManifest({
        pluginId: 'flaky_provider',
        health: {
          state: 'ready',
          ready: true,
          probed: true,
          checkedAt: new Date(t0 + 7_000).toISOString(),
          errors: [],
          warnings: [],
        },
      });
      const recovered = recordPluginProbeObservation({ scopeKey, manifest: healthyManifest, nowMs: t0 + 7_000 });
      expect(recovered.failureKind).toBe('none');
      expect(recovered.circuitBreaker?.state).toBe('closed');
      expect(recovered.circuitBreaker?.consecutiveFailures).toBe(0);

      expect(events.map((e) => e.transition)).toEqual(['degraded', 'circuit_opened', 'circuit_closed']);
    } finally {
      unsubscribe();
    }
  });

  test('preserves disabled plugin configuration without misreporting provider failure', () => {
    const disabledManifest = makeManifest({
      pluginId: 'google_calendar',
      displayName: 'Google Calendar',
      enabled: false,
      lifecycle: {
        state: 'disabled',
        reason: 'Disabled by user configuration.',
      },
      health: {
        state: 'disabled',
        ready: false,
        probed: false,
        checkedAt: '2026-12-09T00:00:00.000Z',
        errors: [],
        warnings: [],
      },
    });

    const readiness = derivePluginReadiness(disabledManifest);
    expect(readiness.installation).toBe('disabled');
    expect(readiness.failureKind).toBe('disabled');
    expect(readiness.summaryReason).toBe('Disabled by user configuration.');
  });

  test('diagnose_plugin returns actionReadiness and preserves live_probe freshness for external plugins', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-744-readiness-'));
    tempDirs.push(controllerHome);
    ensureControllerHome(controllerHome);

    installExternalPluginRegistration(controllerHome, {
      pluginId: 'mock_external_bridge',
      providerPluginId: 'mock_external_bridge',
      displayName: 'Mock External Bridge',
      provider: 'third-party',
      pluginVersion: '0.1.0',
      protocolVersion: '1.0',
      scope: 'controller',
      enabled: true,
      transport: { kind: 'unix_socket_jsonl', socketPath: join(controllerHome, 'missing-bridge.sock') },
      permissions: [{ scope: 'bridge.read', mode: 'read', description: 'Read bridge', granted: true, required: true }],
      capabilities: [
        {
          capabilityId: 'bridge-read',
          title: 'Bridge read',
          description: 'Ping external bridge',
          scopes: ['bridge.read'],
          actions: ['send_ping'],
        },
      ],
      actions: [
        {
          actionId: 'send_ping',
          title: 'Send Ping',
          description: 'Send ping to external bridge',
          readOnly: true,
          risk: 'readonly',
          confirmation: 'none',
          defaultTimeoutMs: 1_000,
          cancellable: true,
          idempotent: true,
          scopes: ['bridge.read'],
          resourceClaims: [],
          argumentsSchema: { type: 'object', properties: {} },
        },
      ],
    });

    const executed = await executeControllerScopedPluginAction({
      controllerHome,
      pluginId: 'plugin_management',
      actionId: 'diagnose_plugin',
      args: {
        plugin_id: 'mock_external_bridge',
        action_id: 'send_ping',
        target_id: 'workspace-a',
      },
      requestId: 'test-744-ext-diagnose',
      origin: { surface: 'mcp', actor: 'test' },
    });

    const result = executed.result as {
      kind: string;
      readiness: {
        resource: string;
        failureKind: string;
        freshness: { source: string };
        actionReadiness?: Record<string, { state: string; targetId?: string }>;
      };
    };

    expect(result.kind).toBe('external');
    expect(result.readiness.resource).toBe('offline');
    expect(result.readiness.failureKind).toBe('resource_offline');
    expect(result.readiness.freshness.source).toBe('live_probe');
    expect(result.readiness.actionReadiness?.send_ping?.state).toBe('degraded');
    expect(result.readiness.actionReadiness?.send_ping?.targetId).toBe('workspace-a');
  });

  test('decouples Computer subdomain actionReadiness across desktop, browser, and iphone and uses lifecycle reason when ready', () => {
    const partialComputer = makeManifest({
      pluginId: 'computer',
      displayName: 'Forge Computer',
      lifecycle: {
        state: 'degraded',
        reason: 'Computer is only partially ready; inspect Browser and native Desktop capability health.',
      },
      health: {
        state: 'degraded',
        ready: false,
        probed: true,
        checkedAt: '2026-12-11T00:00:00.000Z',
        errors: ['Browser provider unavailable'],
        warnings: [],
        details: {
          browser: { ready: false, state: 'degraded' },
          desktop: { supported: true, ready: true, state: 'ready' },
          iphone: { supported: false, ready: false, observationReady: false, inputReady: false },
        },
      },
    });

    const desktopReadiness = derivePluginReadiness(partialComputer, {
      source: 'live_probe',
      actionId: 'desktop_element_action',
      nowMs: Date.parse('2026-12-11T00:00:05.000Z'),
    });
    expect(desktopReadiness.actionReadiness?.desktop_element_action?.state).toBe('ready');

    const browserReadiness = derivePluginReadiness(partialComputer, {
      source: 'live_probe',
      actionId: 'open_url',
      nowMs: Date.parse('2026-12-11T00:00:05.000Z'),
    });
    expect(browserReadiness.actionReadiness?.open_url?.state).toBe('degraded');

    const iphoneReadiness = derivePluginReadiness(partialComputer, {
      source: 'live_probe',
      actionId: 'iphone_list_devices',
      nowMs: Date.parse('2026-12-11T00:00:05.000Z'),
    });
    expect(iphoneReadiness.actionReadiness?.iphone_list_devices?.state).toBe('blocked');

    const readyComputer = makeManifest({
      pluginId: 'computer',
      displayName: 'Forge Computer',
      lifecycle: {
        state: 'enabled',
        reason: 'Computer Browser and native Desktop semantic capabilities are ready.',
      },
      health: {
        state: 'ready',
        ready: true,
        probed: true,
        checkedAt: '2026-12-11T00:00:00.000Z',
        errors: [],
        warnings: [
          'Native browser attach is the single selected provider; CDP and managed browsers are not automatic alternatives.',
        ],
      },
    });
    const readyDerived = derivePluginReadiness(readyComputer, {
      source: 'live_probe',
      nowMs: Date.parse('2026-12-11T00:00:05.000Z'),
    });
    expect(readyDerived.failureKind).toBe('none');
    expect(readyDerived.summaryReason).toBe('Computer Browser and native Desktop semantic capabilities are ready.');
  });

  test('distinguishes WSL Windows UIA observation-only relay from blocked native Desktop input actions', () => {
    const wslComputer = makeManifest({
      pluginId: 'computer',
      displayName: 'Forge Computer',
      lifecycle: {
        state: 'degraded',
        reason: 'Computer native Browser/Desktop providers are unavailable on linux.',
      },
      health: {
        state: 'degraded',
        ready: false,
        probed: true,
        checkedAt: '2026-12-11T00:00:00.000Z',
        errors: [],
        warnings: ['Native Desktop Computer capabilities are unsupported on linux.'],
        details: {
          browser: { ready: false, state: 'degraded' },
          desktop: { supported: false, ready: false, state: 'unsupported' },
          windowsDesktop: {
            provider: 'windows-uia',
            transportDetected: true,
            observationOnly: true,
            ready: false,
            state: 'live_target_probe_required',
          },
        },
      },
    });

    const observeReadiness = derivePluginReadiness(wslComputer, {
      source: 'live_probe',
      actionId: 'desktop_observe',
      nowMs: Date.parse('2026-12-11T00:00:05.000Z'),
    });
    expect(observeReadiness.actionReadiness?.desktop_observe?.state).toBe('unprobed');
    expect(observeReadiness.actionReadiness?.desktop_observe?.reason).toContain('observation-only');

    const inputReadiness = derivePluginReadiness(wslComputer, {
      source: 'live_probe',
      actionId: 'desktop_element_action',
      nowMs: Date.parse('2026-12-11T00:00:05.000Z'),
    });
    expect(inputReadiness.actionReadiness?.desktop_element_action?.state).toBe('blocked');
  });

  test('unifies plugin action execution route classification and guards against non-idempotent direct_read', () => {
    const baseAction = {
      actionId: 'sample_action',
      title: 'Sample',
      description: 'Sample action',
      readOnly: true,
      risk: 'readonly' as const,
      confirmation: 'none' as const,
      defaultTimeoutMs: 5_000,
      cancellable: true,
      idempotent: true,
      scopes: ['sample.read'],
      resourceClaims: [],
      argumentsSchema: { type: 'object', properties: {} },
    };

    expect(resolvePluginActionExecutionRoute(baseAction)).toBe('direct_read');
    expect(resolvePluginActionExecutionRoute({ ...baseAction, idempotent: false })).toBe('managed');
    expect(
      resolvePluginActionExecutionRoute({
        ...baseAction,
        remoteEffectCompletion: 'terminal' as const,
      }),
    ).toBe('managed');
    expect(resolvePluginActionExecutionRoute({ ...baseAction, executionMode: 'runtime' })).toBe('direct_read');
    expect(
      resolvePluginActionExecutionRoute({
        ...baseAction,
        readOnly: false,
        risk: 'workspace_write',
        executionMode: 'runtime',
      }),
    ).toBe('runtime');
    expect(resolvePluginActionExecutionRoute({ ...baseAction, executionMode: 'direct_non_persistent' })).toBe(
      'direct_non_persistent',
    );
    expect(() =>
      resolvePluginActionExecutionRoute({
        ...baseAction,
        executionMode: 'direct_non_persistent',
        readOnly: false,
        risk: 'remote_write',
      }),
    ).toThrow('PLUGIN_DIRECT_NON_PERSISTENT_CONTRACT_INVALID');

    expect(clampPluginActionTimeoutMs).toBe(storeClampPluginActionTimeoutMs);
    expect(clampPluginActionTimeoutMs(undefined, 5_000)).toBe(5_000);
    expect(clampPluginActionTimeoutMs(Number.NaN, 5_000)).toBe(5_000);
    expect(clampPluginActionTimeoutMs(250, 5_000)).toBe(1_000);
    expect(clampPluginActionTimeoutMs(99_999_999, 5_000)).toBeLessThanOrEqual(600_000);
  });

  test('converges store admission, resource-lease, and receipt-store owners without breaking store exports', () => {
    expect(storeClampPluginActionTimeoutMs).toBe(admissionClampPluginActionTimeoutMs);
    expect(isDirectPluginReadAction).toBe(admissionIsDirectPluginReadAction);
    expect(isDirectNonPersistentPluginAction).toBe(admissionIsDirectNonPersistentPluginAction);
    expect(browserRemoteResourceKey).toBe(leaseBrowserRemoteResourceKey);
    expect(claimsForAssistantPluginAction).toBe(leaseClaimsForAssistantPluginAction);
    expect(compatibilityPluginJobFromReceipt).toBe(receiptCompatibilityPluginJobFromReceipt);

    const strictAction = {
      actionId: 'send_note',
      title: 'Send Note',
      description: 'Send note',
      readOnly: false,
      risk: 'destructive' as const,
      confirmation: 'strong_confirmation' as const,
      requiredConfirmationText: 'CONFIRM SEND',
      defaultTimeoutMs: 5_000,
      cancellable: true,
      idempotent: false,
      scopes: ['note.write'],
      resourceClaims: [],
      argumentsSchema: {
        type: 'object',
        required: ['target'],
        additionalProperties: false,
        properties: {
          b: { type: 'string' },
          target: { type: 'string' },
        },
      },
    };

    const normalized = validateActionArguments(strictAction, { target: 'alpha', b: 'beta' });
    expect(Object.keys(normalized)).toEqual(['b', 'target']);
    expect(() => validateActionArguments(strictAction, { target: 'alpha', extra: 1 })).toThrow(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
    );
    expect(() =>
      enforceConfirmation(strictAction, {
        pluginId: 'test',
        actionId: 'send_note',
        requestId: 'req-confirm-1',
        args: { target: 'alpha' },
        origin: { surface: 'mcp' },
      }),
    ).toThrow('PLUGIN_CONFIRMATION_REQUIRED');
    expect(() =>
      enforceConfirmation(strictAction, {
        pluginId: 'test',
        actionId: 'send_note',
        requestId: 'req-confirm-2',
        args: { target: 'alpha' },
        confirmAuthorization: true,
        confirmationText: 'WRONG',
        origin: { surface: 'mcp' },
      }),
    ).toThrow('PLUGIN_CONFIRMATION_TEXT_REQUIRED');

    const tabA = browserRemoteResourceKey('computer', {
      native_browser_product: 'chrome',
      native_window_id: 'w1',
      native_tab_id: 't1',
    });
    const tabASame = browserRemoteResourceKey('browser', {
      native_browser_product: 'chrome',
      native_window_id: 'w1',
      native_tab_id: 't1',
    });
    const tabB = browserRemoteResourceKey('browser', {
      native_browser_product: 'chrome',
      native_window_id: 'w1',
      native_tab_id: 't2',
    });
    expect(tabA).toBe(tabASame);
    expect(tabA).not.toBe(tabB);

    const normalizedReceipt = normalizePluginActionReceipt({
      schemaVersion: 1,
      receiptId: 'rcpt-1',
      requestId: 'req-1',
      scopeKey: FORGE_INSTANCE_SCOPE_KEY,
      repoId: 'repo_should_drop_for_instance',
      pluginId: 'gmail',
      actionId: 'send_message',
      semanticKey: `plugin-action:${FORGE_INSTANCE_SCOPE_KEY}:gmail:send_message:abc`,
      status: 'failed',
      effectOutcome: 'outcome_unknown',
      createdAt: '2026-12-11T00:00:00.000Z',
    });
    expect(normalizedReceipt.repoId).toBeUndefined();
    const compatJob = compatibilityPluginJobFromReceipt(normalizedReceipt);
    expect(compatJob.status).toBe('human_attention_required');
  });

  test('first-party Google and App Store Connect adapters expose discovery-only manifests without live credential probing', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-744-discovery-first-party-'));
    tempDirs.push(controllerHome);
    ensureControllerHome(controllerHome);
    const context = { controllerHome, repoId: 'controller', repoRoot: controllerHome, controllerScoped: true };

    for (const adapter of [
      gmailPluginAdapter,
      googleCalendarPluginAdapter,
      googleTasksPluginAdapter,
      appStoreConnectPluginAdapter,
    ]) {
      const discovery = adapter.buildDiscoveryManifest(0, undefined, controllerHome, context);
      expect(discovery.health.probed).toBe(false);
      expect(discovery.health.details).toMatchObject({
        discoveryOnly: true,
        readinessDeferred: true,
      });
      const readiness = derivePluginReadiness(discovery, { source: 'discovery' });
      if (!discovery.enabled) {
        expect(readiness.installation).toBe('disabled');
        expect(readiness.failureKind).toBe('disabled');
      } else {
        expect(readiness.provider).toBe('unprobed');
        expect(readiness.authorization).toBe('unverified');
        expect(readiness.failureKind).toBe('unprobed');
      }
    }
  });

  test('iOS discovery and mixed probed manifests derive subdomain action readiness without treating unprobed as degraded', () => {
    const discovery = buildIosPluginDiscoveryManifest();
    expect(discovery.health.probed).toBe(false);
    const discoveryCaps = (discovery.health.details as Record<string, unknown>)?.capabilityReadiness as Record<
      string,
      Record<string, unknown>
    >;
    expect(discoveryCaps.development.probed).toBe(false);
    expect(discoveryCaps.physicalDevice.probed).toBe(false);
    expect(discoveryCaps.agentDevice.probed).toBe(false);
    if (discovery.enabled) {
      expect(discoveryCaps.development.state).toBe('unprobed');
      expect(derivePluginReadiness(discovery, { actionId: 'build' }).actionReadiness?.build.state).toBe('unprobed');
      expect(
        derivePluginReadiness(discovery, { actionId: 'agent_device_snapshot' }).actionReadiness?.agent_device_snapshot
          .state,
      ).toBe('unprobed');
    }

    const mixedIosManifest = makeManifest({
      pluginId: 'ios',
      displayName: 'iOS Development',
      health: {
        state: 'ready',
        ready: true,
        probed: true,
        checkedAt: '2026-12-11T00:00:00.000Z',
        errors: [],
        warnings: [],
        details: {
          capabilityReadiness: {
            development: { supported: true, ready: true, probed: true, state: 'ready', transport: 'xcodebuild-simctl' },
            physicalDevice: {
              supported: true,
              ready: false,
              probed: true,
              state: 'unavailable',
              transport: 'coredevice',
            },
            agentDevice: {
              supported: true,
              ready: false,
              probed: false,
              state: 'unprobed',
              transport: 'agent-device-cli',
            },
          },
        },
      },
    });
    expect(derivePluginReadiness(mixedIosManifest, { actionId: 'build' }).actionReadiness?.build.state).toBe('ready');
    expect(
      derivePluginReadiness(mixedIosManifest, { actionId: 'agent_device_snapshot' }).actionReadiness
        ?.agent_device_snapshot.state,
    ).toBe('unprobed');
    expect(
      derivePluginReadiness(mixedIosManifest, { actionId: 'physical_device_status' }).actionReadiness
        ?.physical_device_status.state,
    ).toBe('degraded');

    const mixedComputerManifest = makeManifest({
      pluginId: 'computer',
      displayName: 'Computer',
      health: {
        state: 'ready',
        ready: true,
        probed: true,
        checkedAt: '2026-12-11T00:00:00.000Z',
        errors: [],
        warnings: [],
        details: {
          capabilityReadiness: {
            browser: { supported: true, ready: true, state: 'ready', transport: 'native-browser' },
            desktop: { supported: true, ready: false, state: 'unprobed', transport: 'macos-native-ax' },
            iphone: {
              supported: true,
              observationReady: false,
              inputReady: false,
              ready: false,
              state: 'unprobed',
              transport: 'coredevice-remotexpc',
            },
          },
        },
      },
    });
    expect(
      derivePluginReadiness(mixedComputerManifest, { actionId: 'desktop_observe' }).actionReadiness?.desktop_observe
        .state,
    ).toBe('unprobed');
    expect(
      derivePluginReadiness(mixedComputerManifest, { actionId: 'physical_device_observe' }).actionReadiness
        ?.physical_device_observe.state,
    ).toBe('unprobed');
  });

  test('external discovery manifest exposes discoveryOnly details and circuit-open diagnose_plugin preserves cached failureKind with action_id', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-744-circuit-open-diagnose-'));
    tempDirs.push(controllerHome);
    ensureControllerHome(controllerHome);

    installExternalPluginRegistration(controllerHome, {
      pluginId: 'mock_circuit_open_bridge',
      providerPluginId: 'mock_circuit_open_bridge',
      displayName: 'Mock Circuit Open Bridge',
      provider: 'third-party',
      pluginVersion: '0.1.0',
      protocolVersion: '1.0',
      scope: 'controller',
      enabled: true,
      transport: { kind: 'unix_socket_jsonl', socketPath: join(controllerHome, 'missing-circuit.sock') },
      permissions: [{ scope: 'bridge.read', mode: 'read', description: 'Read bridge', granted: true, required: true }],
      capabilities: [
        {
          capabilityId: 'bridge-read',
          title: 'Bridge read',
          description: 'Ping external bridge',
          scopes: ['bridge.read'],
          actions: ['send_ping'],
        },
      ],
      actions: [
        {
          actionId: 'send_ping',
          title: 'Send Ping',
          description: 'Send ping to external bridge',
          readOnly: true,
          risk: 'readonly',
          confirmation: 'none',
          defaultTimeoutMs: 1_000,
          cancellable: true,
          idempotent: true,
          scopes: ['bridge.read'],
          resourceClaims: [],
          argumentsSchema: { type: 'object', properties: {} },
        },
      ],
    });

    const externalAdapter = getExternalPluginAdapter(controllerHome, 'mock_circuit_open_bridge');
    expect(externalAdapter?.buildDiscoveryManifest).toBeDefined();
    const discovery = externalAdapter!.buildDiscoveryManifest!(1, undefined, controllerHome);
    expect(discovery.health.probed).toBe(false);
    expect(discovery.health.details).toMatchObject({ discoveryOnly: true, readinessDeferred: true });

    const scopeKey = `${controllerHome}:${CONTROLLER_PLUGIN_GRANT_SCOPE}`;
    const failedManifest = makeManifest({
      pluginId: 'mock_circuit_open_bridge',
      health: {
        state: 'error',
        ready: false,
        probed: true,
        checkedAt: new Date().toISOString(),
        errors: ['Provider handshake crashed.'],
        warnings: [],
      },
    });
    const nowMs = Date.now();
    recordPluginProbeObservation({ scopeKey, manifest: failedManifest, nowMs });
    recordPluginProbeObservation({ scopeKey, manifest: failedManifest, nowMs: nowMs + 10 });
    recordPluginProbeObservation({ scopeKey, manifest: failedManifest, nowMs: nowMs + 20 });

    const executed = await executeControllerScopedPluginAction({
      controllerHome,
      pluginId: 'plugin_management',
      actionId: 'diagnose_plugin',
      requestId: 'diagnose-circuit-open-action-id',
      args: { plugin_id: 'mock_circuit_open_bridge', action_id: 'send_ping' },
      origin: { surface: 'cli' },
    });
    const result = executed.result as {
      readiness: {
        provider: string;
        failureKind: string;
        freshness: { source: string };
        circuitBreaker?: { state: string };
        actionReadiness?: Record<string, { state: string }>;
      };
      rootCause: { failureKind: string };
    };
    expect(result.readiness.circuitBreaker?.state).toBe('open');
    expect(result.readiness.freshness.source).toBe('cache');
    expect(result.readiness.provider).toBe('error');
    expect(result.readiness.failureKind).toBe('provider_failure');
    expect(result.rootCause.failureKind).toBe('provider_failure');
    expect(result.readiness.actionReadiness?.send_ping.state).toBe('degraded');
  });

  test('GitHub and Resend discovery manifests expose discoveryOnly metadata and list_plugins does not double-count cached ready plugins as degraded', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-744-list-plugins-counts-'));
    tempDirs.push(controllerHome);
    ensureControllerHome(controllerHome);
    const context = { controllerHome, repoId: 'controller', repoRoot: controllerHome, controllerScoped: true };

    const ghDiscovery = githubPluginAdapter.buildDiscoveryManifest(0, undefined, controllerHome);
    expect(ghDiscovery.health.probed).toBe(false);
    expect(ghDiscovery.health.details).toMatchObject({ discoveryOnly: true, readinessDeferred: true });

    const resendDiscovery = resendPluginAdapter.buildDiscoveryManifest(0, undefined, controllerHome, context);
    expect(resendDiscovery.health.probed).toBe(false);
    expect(resendDiscovery.health.details).toMatchObject({ discoveryOnly: true, readinessDeferred: true });

    installExternalPluginRegistration(controllerHome, {
      pluginId: 'mock_cached_ready_bridge',
      providerPluginId: 'mock_cached_ready_bridge',
      displayName: 'Mock Cached Ready Bridge',
      provider: 'third-party',
      pluginVersion: '0.1.0',
      protocolVersion: '1.0',
      scope: 'controller',
      enabled: true,
      transport: { kind: 'unix_socket_jsonl', socketPath: join(controllerHome, 'ready-bridge.sock') },
      permissions: [{ scope: 'bridge.read', mode: 'read', description: 'Read bridge', granted: true, required: true }],
      capabilities: [
        {
          capabilityId: 'bridge-read',
          title: 'Bridge read',
          description: 'Ping external bridge',
          scopes: ['bridge.read'],
          actions: ['send_ping'],
        },
      ],
      actions: [
        {
          actionId: 'send_ping',
          title: 'Send Ping',
          description: 'Send ping to external bridge',
          readOnly: true,
          risk: 'readonly',
          confirmation: 'none',
          defaultTimeoutMs: 1_000,
          cancellable: true,
          idempotent: true,
          scopes: ['bridge.read'],
          resourceClaims: [],
          argumentsSchema: { type: 'object', properties: {} },
        },
      ],
    });

    const scopeKey = `${controllerHome}:${CONTROLLER_PLUGIN_GRANT_SCOPE}`;
    recordPluginProbeObservation({
      scopeKey,
      manifest: makeManifest({
        pluginId: 'mock_cached_ready_bridge',
        health: {
          state: 'ready',
          ready: true,
          probed: true,
          checkedAt: new Date().toISOString(),
          errors: [],
          warnings: [],
        },
      }),
    });

    const listed = await executeControllerScopedPluginAction({
      controllerHome,
      pluginId: 'plugin_management',
      actionId: 'list_plugins',
      requestId: 'list-plugins-cached-ready-counts',
      args: { kind: 'external', plugin_id: 'mock_cached_ready_bridge', probe: false },
      origin: { surface: 'cli' },
    });
    const payload = listed.result as {
      plugins: Array<{ pluginId: string; healthState: string; readiness: { failureKind: string } }>;
      counts: { total: number; ready: number; degraded: number; unprobed: number };
    };
    expect(payload.counts.total).toBe(1);
    expect(payload.counts.ready).toBe(1);
    expect(payload.counts.degraded).toBe(0);
    expect(payload.counts.unprobed).toBe(0);
    expect(payload.plugins[0]?.readiness.failureKind).toBe('none');
  });
});
