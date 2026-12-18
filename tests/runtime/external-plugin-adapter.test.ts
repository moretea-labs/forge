import { describe, expect, test } from 'bun:test';
import { createExternalPluginAdapter } from '../../src/runtime/plugins/external-adapter';
import { AssistantPluginError } from '../../src/runtime/plugins/errors';
import type { ExternalPluginRegistration } from '../../src/runtime/plugins/external-registration';
import type { ExternalUnixSocketCallOptions } from '../../src/runtime/plugins/external-unix-socket';

function registration(overrides: Partial<ExternalPluginRegistration> = {}): ExternalPluginRegistration {
  return {
    schemaVersion: 1,
    revision: 1,
    pluginId: 'desktop_operator',
    providerPluginId: 'desktop_operator',
    displayName: 'Forge Desktop Operator',
    provider: 'local-macos',
    pluginVersion: '0.1.0',
    protocolVersion: '1.0',
    scope: 'controller',
    enabled: true,
    transport: {
      kind: 'unix_socket_jsonl',
      socketPath: '/tmp/desktop.sock',
      maxRequestBytes: 1_048_576,
      maxResponseBytes: 1_048_576,
      healthTimeoutMs: 2_000,
      actionTimeoutMs: 30_000,
    },
    permissions: [
      { scope: 'desktop.observe', mode: 'read', description: 'Observe desktop.', granted: true, required: true },
    ],
    capabilities: [
      {
        capabilityId: 'desktop-observe',
        title: 'Desktop observe',
        description: 'Observe desktop.',
        scopes: ['desktop.observe'],
        actions: ['desktop_status'],
      },
    ],
    actions: [
      {
        actionId: 'desktop_status',
        title: 'Desktop status',
        description: 'Read status.',
        readOnly: true,
        risk: 'readonly',
        confirmation: 'none',
        defaultTimeoutMs: 2_000,
        cancellable: true,
        idempotent: true,
        scopes: ['desktop.observe'],
        resourceClaims: [],
        argumentsSchema: { type: 'object' },
      },
    ],
    legacyIdentities: [],
    registrationFingerprint: 'f'.repeat(64),
    installedAt: '2026-08-08T00:00:00.000Z',
    updatedAt: '2026-08-08T00:00:00.000Z',
    ...overrides,
  };
}

function providerManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'desktop_operator',
    name: 'Forge Desktop Operator',
    version: '0.1.0',
    protocolVersion: '1.0',
    mode: 'external',
    scope: 'controller',
    provider: 'local-macos',
    capabilities: ['desktop.status'],
    actions: ['desktop_status'],
    ...overrides,
  };
}

function uuDesktopStatus(): Record<string, unknown> {
  return {
    sessions: [
      {
        interactionId: 'desk-uu',
        bundleIdentifier: 'com.netease.uuremote',
        appName: 'UU远程',
        pid: 8361,
      },
    ],
    applications: [
      {
        active: true,
        terminated: false,
        bundle_id: 'com.netease.uuremote',
        name: 'UU远程',
        pid: 8361,
      },
    ],
  };
}

function uuWindowObservation(focused: 'terminal' | 'main' | 'descendant'): Record<string, unknown> {
  const terminalFrame = { x: 335, y: 117, width: 800, height: 520 };
  const mainFrame = { x: 485, y: 117, width: 921, height: 680 };
  return {
    snapshot: {
      root: {
        role: 'AXApplication',
        children: [
          {
            role: 'AXWindow',
            title: '终端 - GREYSON-DESKTOP',
            focused: focused === 'terminal',
            frame: terminalFrame,
            ...(focused === 'descendant'
              ? { children: [{ role: 'AXTextArea', focused: true, frame: { x: 350, y: 250, width: 100, height: 80 } }] }
              : {}),
          },
          { role: 'AXWindow', title: '', focused: focused === 'main', frame: mainFrame },
        ],
      },
    },
    windows: [
      { windowId: 4190, title: '终端 - GREYSON-DESKTOP', onScreen: true, pid: 8361, frame: terminalFrame },
      { windowId: 3654, title: '', onScreen: true, pid: 8361, frame: mainFrame },
    ],
  };
}

describe('external plugin adapter', () => {
  test('preserves the registered action timeout through managed provider execution and lets an explicit timeout override it', async () => {
    const base = registration();
    const observedTimeouts: Array<number | undefined> = [];
    const observedTimeoutOutcomes: Array<string | undefined> = [];
    const managedRegistration = registration({
      pluginId: 'fixture_provider',
      providerPluginId: 'fixture_provider',
      displayName: 'Fixture Provider',
      provider: 'fixture',
      transport: {
        kind: 'managed_cli_json',
        runtimeExecutable: process.execPath,
        helperPath: '/tmp/fixture-provider.mjs',
        healthTimeoutMs: 2_000,
        actionTimeoutMs: 30_000,
      },
      capabilities: [{ ...base.capabilities[0]!, actions: ['long_action'] }],
      actions: [{ ...base.actions[0]!, actionId: 'long_action', readOnly: false, defaultTimeoutMs: 240_000 }],
    });
    const adapter = createExternalPluginAdapter(managedRegistration, {
      managedCall: async (_spec, request) => {
        observedTimeouts.push(request.timeoutMs);
        observedTimeoutOutcomes.push(request.effectOutcomeOnTimeout);
        return { ok: true };
      },
    });

    const input = {
      controllerHome: '/tmp/home',
      repoId: 'repo',
      repoRoot: '/tmp/repo',
      pluginId: 'fixture_provider',
      actionId: 'long_action',
      args: {},
      origin: { surface: 'mcp' as const },
      providerIdentityPrevalidated: true,
    };
    await adapter.executeAction({ ...input, requestId: 'managed-default-timeout' });
    await adapter.executeAction({ ...input, requestId: 'managed-explicit-timeout', timeoutMs: 45_000 });

    expect(observedTimeouts).toEqual([240_000, 45_000]);
    expect(observedTimeoutOutcomes).toEqual(['outcome_unknown', 'outcome_unknown']);
  });

  test('builds discovery contracts without probing the external provider', () => {
    let probes = 0;
    const adapter = createExternalPluginAdapter(registration(), {
      now: () => new Date('2026-08-08T01:00:00.000Z'),
      probe: (options) => {
        probes += 1;
        return options.method === 'manifest'
          ? providerManifest()
          : { state: 'ready', warnings: [], accessibilityTrusted: true };
      },
    });
    const discovery = adapter.buildDiscoveryManifest?.(0);
    expect(probes).toBe(0);
    expect(discovery).toMatchObject({
      pluginId: 'desktop_operator',
      enabled: true,
      lifecycle: { state: 'enabled' },
      health: { state: 'degraded', ready: false, probed: false },
      actions: [{ actionId: 'desktop_status' }],
    });
    const live = adapter.buildManifest(0);
    expect(probes).toBe(2);
    expect(live.health).toMatchObject({ state: 'ready', ready: true, probed: true });
  });

  test('derives ready Forge manifest policy from registration while provider proves identity and health', () => {
    const adapter = createExternalPluginAdapter(registration(), {
      now: () => new Date('2026-08-08T01:00:00.000Z'),
      probe: (options) =>
        options.method === 'manifest'
          ? providerManifest()
          : { state: 'ready', warnings: [], accessibilityTrusted: true },
    });
    const manifest = adapter.buildManifest(0);
    expect(manifest).toMatchObject({
      pluginId: 'desktop_operator',
      displayName: 'Forge Desktop Operator',
      enabled: true,
      lifecycle: { state: 'enabled' },
      health: { state: 'ready', ready: true, probed: true },
      actions: [{ actionId: 'desktop_status', risk: 'readonly', confirmation: 'none' }],
    });
    expect(manifest.authority.sourceOfTruth[0]).toContain(
      'controllerHome:system/plugins/external/registrations/desktop_operator.json',
    );
  });

  test('keeps provider transport/identity failure visible as degraded health instead of hiding the plugin', () => {
    const adapter = createExternalPluginAdapter(registration(), {
      now: () => new Date('2026-08-08T01:00:00.000Z'),
      probe: () => {
        throw new Error('EXTERNAL_PLUGIN_SOCKET_UNAVAILABLE: missing socket');
      },
    });
    const manifest = adapter.buildManifest(0);
    expect(manifest.lifecycle.state).toBe('degraded');
    expect(manifest.health.ready).toBe(false);
    expect(manifest.health.errors[0]).toContain('EXTERNAL_PLUGIN_SOCKET_UNAVAILABLE');
  });

  test('fails provider identity/version/action drift before execution', async () => {
    const calls: ExternalUnixSocketCallOptions[] = [];
    const adapter = createExternalPluginAdapter(registration(), {
      call: async (options) => {
        calls.push(options);
        return providerManifest({ version: '0.2.0' });
      },
    });
    await expect(
      adapter.executeAction({
        controllerHome: '/tmp/home',
        repoId: 'repo',
        repoRoot: '/tmp/repo',
        pluginId: 'desktop_operator',
        actionId: 'desktop_status',
        requestId: 'request-1',
        args: {},
        origin: { surface: 'mcp' },
      }),
    ).rejects.toThrow('EXTERNAL_PLUGIN_VERSION_MISMATCH');
    expect(calls).toHaveLength(1);
  });

  test('allows contract-compatible patch/minor version drift with a non-blocking health warning while still blocking major drift', async () => {
    const patchAdapter = createExternalPluginAdapter(registration({ pluginVersion: '0.4.14' }), {
      now: () => new Date('2026-08-08T01:00:00.000Z'),
      probe: (options) =>
        options.method === 'manifest'
          ? providerManifest({ version: '0.4.12' })
          : { state: 'ready', warnings: [], accessibilityTrusted: true },
      call: async (options) =>
        options.method === 'manifest' ? providerManifest({ version: '0.4.12' }) : { observed: true },
    });

    const manifest = patchAdapter.buildManifest(0);
    expect(manifest.lifecycle.state).toBe('enabled');
    expect(manifest.health.ready).toBe(true);
    expect(manifest.health.warnings).toContain(
      'Provider version drift: registered 0.4.14, running 0.4.12 (contract compatible).',
    );
    expect(manifest.health.details).toMatchObject({
      registeredPluginVersion: '0.4.14',
      runningPluginVersion: '0.4.12',
    });

    await expect(
      patchAdapter.executeAction({
        controllerHome: '/tmp/home',
        repoId: 'repo',
        repoRoot: '/tmp/repo',
        pluginId: 'desktop_operator',
        actionId: 'desktop_status',
        requestId: 'compatible-patch-drift',
        args: {},
        origin: { surface: 'mcp' },
      }),
    ).resolves.toEqual({ observed: true });

    const majorDriftAdapter = createExternalPluginAdapter(registration({ pluginVersion: '1.2.0' }), {
      call: async () => providerManifest({ version: '2.0.0' }),
    });
    await expect(
      majorDriftAdapter.executeAction({
        controllerHome: '/tmp/home',
        repoId: 'repo',
        repoRoot: '/tmp/repo',
        pluginId: 'desktop_operator',
        actionId: 'desktop_status',
        requestId: 'breaking-major-drift',
        args: {},
        origin: { surface: 'mcp' },
      }),
    ).rejects.toThrow('EXTERNAL_PLUGIN_VERSION_MISMATCH');
  });

  test('tolerates only the retired Forge-only foreground pointer action in a legacy Desktop Operator registration', async () => {
    const base = registration();
    const legacy = registration({
      actions: [
        ...base.actions,
        {
          ...base.actions[0]!,
          actionId: 'desktop_foreground_pointer_click',
          title: 'Legacy foreground pointer click',
          readOnly: false,
          risk: 'workspace_write',
          confirmation: 'authorization',
        },
      ],
    });
    const calls: ExternalUnixSocketCallOptions[] = [];
    const adapter = createExternalPluginAdapter(legacy, {
      call: async (options) => {
        calls.push(options);
        return options.method === 'manifest' ? providerManifest() : { observed: true };
      },
    });
    const result = await adapter.executeAction({
      controllerHome: '/tmp/home',
      repoId: 'repo',
      repoRoot: '/tmp/repo',
      pluginId: 'desktop_operator',
      actionId: 'desktop_status',
      requestId: 'legacy-pointer-registration',
      args: {},
      origin: { surface: 'mcp' },
    });
    expect(result).toEqual({ observed: true });
    expect(calls.map((entry) => entry.method)).toEqual(['manifest', 'execute']);
  });

  test('requires explicit provider support for the stable desktop_pointer_click action', async () => {
    const base = registration();
    const pointerAction = {
      ...base.actions[0]!,
      actionId: 'desktop_pointer_click',
      title: 'Click observed desktop element',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
      scopes: ['desktop.interact', 'desktop.capture'],
    };
    const adapter = createExternalPluginAdapter(registration({ actions: [...base.actions, pointerAction] }), {
      call: async (options) => (options.method === 'manifest' ? providerManifest() : { observed: true }),
    });
    await expect(
      adapter.executeAction({
        controllerHome: '/tmp/home',
        repoId: 'repo',
        repoRoot: '/tmp/repo',
        pluginId: 'desktop_operator',
        actionId: 'desktop_status',
        requestId: 'stable-pointer-provider-required',
        args: {},
        origin: { surface: 'mcp' },
      }),
    ).rejects.toThrow('EXTERNAL_PLUGIN_ACTION_MISMATCH');
  });

  test('injects and executes registration-bound provider lifecycle without calling a stopped provider', async () => {
    const lifecycle = {
      kind: 'verified_user_launch_agent' as const,
      label: 'com.moretea.desktop-operator',
      expectedProgramContains: 'forge-desktop-operator',
    };
    const lifecycleCalls: string[] = [];
    const providerCalls: ExternalUnixSocketCallOptions[] = [];
    const adapter = createExternalPluginAdapter(registration({ lifecycle }), {
      probe: () => {
        throw new Error('provider is currently stopped');
      },
      call: async (options) => {
        providerCalls.push(options);
        throw new Error('provider should not be called for lifecycle actions');
      },
      startVerifiedUserLaunchAgent: (label, expected) => {
        lifecycleCalls.push(`start:${label}:${expected}`);
        return { started: true };
      },
      stopVerifiedUserLaunchAgent: (label, expected) => {
        lifecycleCalls.push(`stop:${label}:${expected}`);
        return { stopped: true };
      },
      restartVerifiedUserLaunchAgent: (label, expected) => {
        lifecycleCalls.push(`restart:${label}:${expected}`);
        return { restarted: true };
      },
    });
    const manifest = adapter.buildManifest(0);
    expect(manifest.lifecycle.state).toBe('degraded');
    expect(manifest.permissions).toContainEqual(
      expect.objectContaining({ scope: 'external-provider.lifecycle', mode: 'write' }),
    );
    expect(manifest.capabilities).toContainEqual(
      expect.objectContaining({ capabilityId: 'external-provider-lifecycle' }),
    );
    expect(manifest.actions.map((action) => action.actionId)).toEqual(
      expect.arrayContaining(['provider_start', 'provider_stop', 'provider_restart']),
    );

    expect(
      await adapter.executeAction({
        controllerHome: '/tmp/home',
        repoId: 'repo',
        repoRoot: '/tmp/repo',
        pluginId: 'desktop_operator',
        actionId: 'provider_start',
        requestId: 'lifecycle-1',
        args: {},
        origin: { surface: 'mcp' },
      }),
    ).toEqual({ started: true });
    expect(
      await adapter.executeAction({
        controllerHome: '/tmp/home',
        repoId: 'repo',
        repoRoot: '/tmp/repo',
        pluginId: 'desktop_operator',
        actionId: 'provider_restart',
        requestId: 'lifecycle-2',
        args: {},
        origin: { surface: 'mcp' },
      }),
    ).toEqual({ restarted: true });
    expect(lifecycleCalls).toEqual([
      'start:com.moretea.desktop-operator:forge-desktop-operator',
      'restart:com.moretea.desktop-operator:forge-desktop-operator',
    ]);
    expect(providerCalls).toHaveLength(0);
  });

  test('reports discovery-only external manifest as enabled and auto-starts lifecycle-bound unix socket provider on demand', async () => {
    const lifecycleStarts: string[] = [];
    let manifestAttempts = 0;
    const adapter = createExternalPluginAdapter(
      registration({
        lifecycle: {
          kind: 'verified_user_launch_agent',
          label: 'com.moretea.desktop-operator',
          expectedProgramContains: 'forge-desktop-operator',
        },
      }),
      {
        startVerifiedUserLaunchAgent: (label, expected) => {
          lifecycleStarts.push(`start:${String(label)}:${String(expected)}`);
          return { started: true };
        },
        sleep: async () => {},
        call: async (options) => {
          if (options.method === 'manifest') {
            manifestAttempts += 1;
            if (manifestAttempts === 1) {
              throw new Error('EXTERNAL_PLUGIN_SOCKET_UNAVAILABLE: ENOENT socket missing');
            }
            return providerManifest();
          }
          return { observed: true };
        },
      },
    );

    const discovery = adapter.buildDiscoveryManifest?.(0);
    expect(discovery?.lifecycle.state).toBe('enabled');
    expect(discovery?.health.probed).toBe(false);

    const result = await adapter.executeAction({
      controllerHome: '/tmp/home',
      repoId: 'repo',
      repoRoot: '/tmp/repo',
      pluginId: 'desktop_operator',
      actionId: 'desktop_status',
      requestId: 'autostart-1',
      args: {},
      origin: { surface: 'mcp' },
    });
    expect(result).toEqual({ observed: true });
    expect(lifecycleStarts).toEqual(['start:com.moretea.desktop-operator:forge-desktop-operator']);
    expect(manifestAttempts).toBe(2);
  });

  test('routes supported execution only after provider manifest validation', async () => {
    const calls: ExternalUnixSocketCallOptions[] = [];
    const adapter = createExternalPluginAdapter(registration(), {
      call: async (options) => {
        calls.push(options);
        return options.method === 'manifest' ? providerManifest() : { observed: true };
      },
    });
    const result = await adapter.executeAction({
      controllerHome: '/tmp/home',
      repoId: 'repo',
      repoRoot: '/tmp/repo',
      pluginId: 'desktop_operator',
      actionId: 'desktop_status',
      requestId: 'request-2',
      args: {},
      origin: { surface: 'mcp' },
    });
    expect(result).toEqual({ observed: true });
    expect(calls.map((entry) => entry.method)).toEqual(['manifest', 'execute']);
    expect(calls[1]?.params).toEqual({ action: 'desktop_status', arguments: {} });
  });

  test('executes stable ref-bound pointer fallback only after source-window fencing, verified activation, semantic rebind, and fresh capture', async () => {
    const base = registration();
    const pointerAction = {
      ...base.actions[0]!,
      actionId: 'desktop_pointer_click',
      title: 'Click observed desktop element',
      description: 'Ref-bound pointer fallback owned by Forge.',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
      scopes: ['desktop.interact', 'desktop.capture'],
    };
    const calls: ExternalUnixSocketCallOptions[] = [];
    const activationTargets: Array<{ bundleId?: string; appName?: string }> = [];
    let observeCalls = 0;
    const windowFrame = { x: 100, y: 100, width: 500, height: 400 };
    const adapter = createExternalPluginAdapter(registration({ actions: [...base.actions, pointerAction] }), {
      activateAndVerifyFrontmostApplication: async (target) => {
        activationTargets.push(target);
        return {
          activated: true,
          verified: true,
          bundleId: 'com.google.Chrome',
          appName: 'Google Chrome',
          activationCommand: ['/usr/bin/open', '-b', 'com.google.Chrome'],
          frontmostQueryCommand: ['/usr/bin/lsappinfo', 'info'],
        };
      },
      call: async (options) => {
        calls.push(options);
        if (options.method === 'manifest') {
          return providerManifest({
            actions: [
              'desktop_status',
              'desktop_observe',
              'desktop_session_open',
              'desktop_screenshot',
              'desktop_pointer_click',
            ],
          });
        }
        const params = options.params as { action?: string; arguments?: Record<string, unknown> } | undefined;
        switch (params?.action) {
          case 'desktop_status':
            return {
              sessions: [
                { interactionId: 'desk-source', bundleIdentifier: 'com.google.Chrome', appName: 'Google Chrome' },
              ],
            };
          case 'desktop_observe':
            observeCalls += 1;
            if (observeCalls === 1) {
              expect(params.arguments).toEqual({
                interaction_id: 'desk-source',
                root_selector: { ref: 'ax-ref-17' },
                max_depth: 1,
                max_nodes: 4,
                include_values: false,
                include_actions: false,
                include_windows: true,
              });
              return {
                snapshot: {
                  root: {
                    ref: 'ax-ref-17',
                    identifier: 'bookmarks.organize',
                    role: 'AXButton',
                    title: 'Organize',
                    enabled: true,
                    frame: { x: 130, y: 140, width: 80, height: 40 },
                  },
                },
                windows: [{ windowId: 4159, onScreen: true, frame: windowFrame }],
              };
            }
            expect(params.arguments).toEqual({
              interaction_id: 'desk-active',
              root_selector: { identifier: 'bookmarks.organize' },
              max_depth: 1,
              max_nodes: 4,
              include_values: false,
              include_actions: false,
              include_windows: true,
            });
            return {
              snapshot: {
                root: {
                  identifier: 'bookmarks.organize',
                  role: 'AXButton',
                  title: 'Organize',
                  enabled: true,
                  frame: { x: 150, y: 160, width: 100, height: 50 },
                },
              },
              windows: [{ windowId: 4159, onScreen: true, frame: windowFrame }],
            };
          case 'desktop_session_open':
            expect(params.arguments).toEqual({ bundle_id: 'com.google.Chrome', launch: false, activate: true });
            return { interactionId: 'desk-active' };
          case 'desktop_screenshot':
            expect(params.arguments).toEqual({
              interaction_id: 'desk-active',
              scope: 'window',
              window_id: 4159,
              label: 'bookmarks-organize',
            });
            return { visual_revision: 8, windowId: 4159, artifactPath: '/tmp/ref-bound.png' };
          case 'desktop_pointer_click':
            expect(params.arguments).toEqual({
              interaction_id: 'desk-active',
              window_id: 4159,
              visual_revision: 8,
              x: 200,
              y: 185,
            });
            return { clicked: true };
          default:
            throw new Error(`unexpected provider action: ${String(params?.action)}`);
        }
      },
    });

    const result = await adapter.executeAction({
      controllerHome: '/tmp/home',
      repoId: 'repo',
      repoRoot: '/tmp/repo',
      pluginId: 'desktop_operator',
      actionId: 'desktop_pointer_click',
      requestId: 'ref-pointer-1',
      args: {
        interaction_id: 'desk-source',
        selector: { ref: 'ax-ref-17' },
        window_id: 4159,
        label: 'bookmarks-organize',
      },
      origin: { surface: 'mcp' },
    });

    expect(activationTargets).toEqual([{ bundleId: 'com.google.Chrome', appName: undefined }]);
    expect(result).toMatchObject({
      interactionId: 'desk-active',
      activationVerified: true,
      sourceRef: 'ax-ref-17',
      reboundSelector: { identifier: 'bookmarks.organize' },
      windowId: 4159,
      visualRevision: 8,
      frame: { x: 150, y: 160, width: 100, height: 50 },
      click: { clicked: true },
    });
    expect(calls.slice(1).map((entry) => (entry.params as { action?: string } | undefined)?.action)).toEqual([
      'desktop_status',
      'desktop_observe',
      'desktop_session_open',
      'desktop_observe',
      'desktop_screenshot',
      'desktop_pointer_click',
    ]);
  });

  test('fails closed before activation when a source ref is not fenced to the requested window', async () => {
    const base = registration();
    const pointerAction = {
      ...base.actions[0]!,
      actionId: 'desktop_pointer_click',
      title: 'Click observed desktop element',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
      scopes: ['desktop.interact', 'desktop.capture'],
    };
    const providerActions: string[] = [];
    const adapter = createExternalPluginAdapter(registration({ actions: [...base.actions, pointerAction] }), {
      activateAndVerifyFrontmostApplication: async () => {
        throw new Error('activation must not happen after source-window mismatch');
      },
      call: async (options) => {
        if (options.method === 'manifest') {
          return providerManifest({
            actions: [
              'desktop_status',
              'desktop_observe',
              'desktop_session_open',
              'desktop_screenshot',
              'desktop_pointer_click',
            ],
          });
        }
        const params = options.params as { action?: string } | undefined;
        providerActions.push(String(params?.action));
        if (params?.action === 'desktop_status') {
          return {
            sessions: [
              { interactionId: 'desk-source', bundleIdentifier: 'com.google.Chrome', appName: 'Google Chrome' },
            ],
          };
        }
        if (params?.action === 'desktop_observe') {
          return {
            snapshot: {
              root: {
                ref: 'ax-ref-other-window',
                identifier: 'bookmarks.organize',
                enabled: true,
                frame: { x: 720, y: 160, width: 80, height: 40 },
              },
            },
            windows: [{ windowId: 4159, onScreen: true, frame: { x: 100, y: 100, width: 500, height: 400 } }],
          };
        }
        throw new Error(`unexpected provider action: ${String(params?.action)}`);
      },
    });

    await expect(
      adapter.executeAction({
        controllerHome: '/tmp/home',
        repoId: 'repo',
        repoRoot: '/tmp/repo',
        pluginId: 'desktop_operator',
        actionId: 'desktop_pointer_click',
        requestId: 'ref-pointer-window-mismatch',
        args: { interaction_id: 'desk-source', selector: { ref: 'ax-ref-other-window' }, window_id: 4159 },
        origin: { surface: 'mcp' },
      }),
    ).rejects.toThrow('DESKTOP_POINTER_WINDOW_MISMATCH');
    expect(providerActions).toEqual(['desktop_status', 'desktop_observe']);
  });

  test('executes Forge-composed foreground pointer interaction through the shared verified activation fallback and a fresh visual revision', async () => {
    const base = registration();
    const foregroundAction = {
      ...base.actions[0]!,
      actionId: 'desktop_foreground_pointer_click',
      title: 'Foreground pointer click',
      description: 'Composite action owned by Forge.',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
      scopes: ['desktop.interact', 'desktop.capture'],
    };
    const calls: ExternalUnixSocketCallOptions[] = [];
    const fallbackTargets: Array<{ bundleId?: string; appName?: string }> = [];
    let statusReads = 0;
    let sessionOpenCalls = 0;
    const adapter = createExternalPluginAdapter(registration({ actions: [...base.actions, foregroundAction] }), {
      activateAndVerifyFrontmostApplication: async (target) => {
        fallbackTargets.push(target);
        return {
          activated: true,
          verified: true,
          bundleId: 'com.google.Chrome',
          appName: 'Google Chrome',
          activationCommand: ['/usr/bin/open', '-b', 'com.google.Chrome'],
          frontmostQueryCommand: ['/usr/bin/lsappinfo', 'info'],
        };
      },
      call: async (options) => {
        calls.push(options);
        if (options.method === 'manifest') {
          return providerManifest({
            actions: ['desktop_status', 'desktop_session_open', 'desktop_screenshot', 'desktop_pointer_click'],
          });
        }
        const params = options.params as { action?: string; arguments?: Record<string, unknown> } | undefined;
        switch (params?.action) {
          case 'desktop_status':
            statusReads += 1;
            return statusReads === 1
              ? {
                  sessions: [
                    { interactionId: 'desk-source', bundleIdentifier: 'com.google.Chrome', appName: 'Google Chrome' },
                  ],
                  applications: [],
                }
              : {
                  sessions: [],
                  applications: [
                    { active: true, terminated: false, bundle_id: 'com.google.Chrome', name: 'Google Chrome' },
                  ],
                };
          case 'desktop_session_open':
            sessionOpenCalls += 1;
            if (sessionOpenCalls === 1) {
              expect(params.arguments).toEqual({ bundle_id: 'com.google.Chrome', launch: false, activate: true });
              throw new AssistantPluginError('APP_ACTIVATION_FAILED', 'Target application did not become frontmost', {
                retryable: true,
              });
            }
            expect(params.arguments).toEqual({ bundle_id: 'com.google.Chrome', launch: false, activate: false });
            return { interactionId: 'desk-active' };
          case 'desktop_screenshot':
            expect(params.arguments).toMatchObject({ interaction_id: 'desk-active', scope: 'window', window_id: 4159 });
            return { visual_revision: 7, windowId: 4159, artifactPath: '/tmp/shot.png' };
          case 'desktop_pointer_click':
            expect(params.arguments).toEqual({
              interaction_id: 'desk-active',
              window_id: 4159,
              visual_revision: 7,
              x: 1663,
              y: 179,
            });
            return { clicked: true };
          default:
            throw new Error(`unexpected provider action: ${String(params?.action)}`);
        }
      },
    });

    const result = await adapter.executeAction({
      controllerHome: '/tmp/home',
      repoId: 'repo',
      repoRoot: '/tmp/repo',
      pluginId: 'desktop_operator',
      actionId: 'desktop_foreground_pointer_click',
      requestId: 'foreground-click-1',
      args: { interaction_id: 'desk-source', window_id: 4159, x: 1663, y: 179, label: 'bookmarks-organize' },
      origin: { surface: 'mcp' },
    });

    expect(fallbackTargets).toEqual([{ bundleId: 'com.google.Chrome', appName: undefined }]);
    expect(result).toMatchObject({
      interactionId: 'desk-active',
      activationVerified: true,
      windowId: 4159,
      visualRevision: 7,
      click: { clicked: true },
    });
    expect(calls.slice(1).map((entry) => (entry.params as { action?: string } | undefined)?.action)).toEqual([
      'desktop_status',
      'desktop_session_open',
      'desktop_session_open',
      'desktop_screenshot',
      'desktop_pointer_click',
    ]);
  });

  test('preserves the exact same-bundle secondary window and canonicalizes ENTER/RETURN without application reactivation', async () => {
    const base = registration();
    const keyAction = {
      ...base.actions[0]!,
      actionId: 'desktop_key',
      title: 'Press desktop keys',
      description: 'Foreground-bound key action.',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
      scopes: ['desktop.interact'],
    };
    const providerActions: string[] = [];
    const keyArguments: Record<string, unknown>[] = [];
    const adapter = createExternalPluginAdapter(registration({ actions: [...base.actions, keyAction] }), {
      activateAndVerifyFrontmostApplication: async () => {
        throw new Error('desktop_key must not reactivate the application bundle');
      },
      call: async (options) => {
        if (options.method === 'manifest')
          return providerManifest({ actions: ['desktop_status', 'desktop_observe', 'desktop_key'] });
        const params = options.params as { action?: string; arguments?: Record<string, unknown> } | undefined;
        providerActions.push(String(params?.action));
        if (params?.action === 'desktop_status') return uuDesktopStatus();
        if (params?.action === 'desktop_observe') return uuWindowObservation('terminal');
        if (params?.action === 'desktop_key') {
          keyArguments.push(params.arguments ?? {});
          return { pressed: true };
        }
        throw new Error(`unexpected provider action: ${String(params?.action)}`);
      },
    });

    for (const [index, key] of ['ENTER', 'RETURN'].entries()) {
      expect(
        await adapter.executeAction({
          controllerHome: '/tmp/home',
          repoId: 'repo',
          repoRoot: '/tmp/repo',
          pluginId: 'desktop_operator',
          actionId: 'desktop_key',
          requestId: `foreground-key-${index}`,
          args: { interaction_id: 'desk-uu', keys: [key] },
          origin: { surface: 'mcp' },
        }),
      ).toEqual({ pressed: true });
    }

    expect(keyArguments).toEqual([
      { interaction_id: 'desk-uu', keys: ['return'] },
      { interaction_id: 'desk-uu', keys: ['return'] },
    ]);
    expect(providerActions).not.toContain('desktop_session_open');
  });

  test('maps a Chromium-style focused descendant to one exact AX/CG window without requiring AXWindow.focused', async () => {
    const base = registration();
    const keyAction = {
      ...base.actions[0]!,
      actionId: 'desktop_key',
      title: 'Press desktop keys',
      description: 'Foreground-bound key action.',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
      scopes: ['desktop.interact'],
    };
    let keyCalls = 0;
    const adapter = createExternalPluginAdapter(registration({ actions: [...base.actions, keyAction] }), {
      call: async (options) => {
        if (options.method === 'manifest')
          return providerManifest({ actions: ['desktop_status', 'desktop_observe', 'desktop_key'] });
        const params = options.params as { action?: string } | undefined;
        if (params?.action === 'desktop_status') return uuDesktopStatus();
        if (params?.action === 'desktop_observe') return uuWindowObservation('descendant');
        if (params?.action === 'desktop_key') {
          keyCalls += 1;
          return { pressed: true };
        }
        throw new Error(`unexpected provider action: ${String(params?.action)}`);
      },
    });

    await expect(
      adapter.executeAction({
        controllerHome: '/tmp/home',
        repoId: 'repo',
        repoRoot: '/tmp/repo',
        pluginId: 'desktop_operator',
        actionId: 'desktop_key',
        requestId: 'foreground-key-descendant-focus',
        args: { interaction_id: 'desk-uu', keys: ['ENTER'] },
        origin: { surface: 'mcp' },
      }),
    ).resolves.toEqual({ pressed: true });
    expect(keyCalls).toBe(1);
  });

  test('fails closed before key input when the main window steals focus from the bound UU terminal window', async () => {
    const base = registration();
    const keyAction = {
      ...base.actions[0]!,
      actionId: 'desktop_key',
      title: 'Press desktop keys',
      description: 'Foreground-bound key action.',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
      scopes: ['desktop.interact'],
    };
    let observations = 0;
    let keyCalls = 0;
    const adapter = createExternalPluginAdapter(registration({ actions: [...base.actions, keyAction] }), {
      call: async (options) => {
        if (options.method === 'manifest')
          return providerManifest({ actions: ['desktop_status', 'desktop_observe', 'desktop_key'] });
        const params = options.params as { action?: string } | undefined;
        if (params?.action === 'desktop_status') return uuDesktopStatus();
        if (params?.action === 'desktop_observe') {
          observations += 1;
          return uuWindowObservation(observations === 1 ? 'terminal' : 'main');
        }
        if (params?.action === 'desktop_key') {
          keyCalls += 1;
          return { pressed: true };
        }
        throw new Error(`unexpected provider action: ${String(params?.action)}`);
      },
    });

    await expect(
      adapter.executeAction({
        controllerHome: '/tmp/home',
        repoId: 'repo',
        repoRoot: '/tmp/repo',
        pluginId: 'desktop_operator',
        actionId: 'desktop_key',
        requestId: 'foreground-key-focus-steal',
        args: { interaction_id: 'desk-uu', keys: ['RETURN'] },
        origin: { surface: 'mcp' },
      }),
    ).rejects.toThrow('DESKTOP_EXACT_WINDOW_FOCUS_CHANGED');
    expect(keyCalls).toBe(0);
  });

  test('preserves exact-window authority for paste and one-session batch input without bundle activation', async () => {
    const base = registration();
    const pasteAction = {
      ...base.actions[0]!,
      actionId: 'desktop_paste',
      title: 'Paste',
      description: 'Paste.',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
      scopes: ['desktop.clipboard'],
    };
    const batchAction = {
      ...base.actions[0]!,
      actionId: 'desktop_batch',
      title: 'Batch',
      description: 'Batch.',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
      scopes: ['desktop.batch'],
    };
    const executed: Array<{ action: string; arguments: Record<string, unknown> }> = [];
    const adapter = createExternalPluginAdapter(
      registration({ actions: [...base.actions, pasteAction, batchAction] }),
      {
        activateAndVerifyFrontmostApplication: async () => {
          throw new Error('paste/batch must not reactivate the application bundle');
        },
        call: async (options) => {
          if (options.method === 'manifest')
            return providerManifest({
              actions: ['desktop_status', 'desktop_observe', 'desktop_paste', 'desktop_batch'],
            });
          const params = options.params as { action?: string; arguments?: Record<string, unknown> } | undefined;
          if (params?.action === 'desktop_status') return uuDesktopStatus();
          if (params?.action === 'desktop_observe') return uuWindowObservation('terminal');
          if (params?.action === 'desktop_paste' || params?.action === 'desktop_batch') {
            executed.push({ action: params.action, arguments: params.arguments ?? {} });
            return params.action === 'desktop_paste' ? { pasted: true } : { completed: true };
          }
          throw new Error(`unexpected provider action: ${String(params?.action)}`);
        },
      },
    );

    expect(
      await adapter.executeAction({
        controllerHome: '/tmp/home',
        repoId: 'repo',
        repoRoot: '/tmp/repo',
        pluginId: 'desktop_operator',
        actionId: 'desktop_paste',
        requestId: 'foreground-paste',
        args: { interaction_id: 'desk-uu' },
        origin: { surface: 'mcp' },
      }),
    ).toEqual({ pasted: true });
    expect(
      await adapter.executeAction({
        controllerHome: '/tmp/home',
        repoId: 'repo',
        repoRoot: '/tmp/repo',
        pluginId: 'desktop_operator',
        actionId: 'desktop_batch',
        requestId: 'foreground-batch',
        args: {
          steps: [
            { action: 'desktop_paste', arguments: { interaction_id: 'desk-uu' } },
            { action: 'desktop_key', arguments: { interaction_id: 'desk-uu', keys: ['ENTER'] } },
          ],
          on_error: 'stop',
        },
        origin: { surface: 'mcp' },
      }),
    ).toEqual({ completed: true });

    expect(executed).toEqual([
      { action: 'desktop_paste', arguments: { interaction_id: 'desk-uu' } },
      {
        action: 'desktop_batch',
        arguments: {
          steps: [
            { action: 'desktop_paste', arguments: { interaction_id: 'desk-uu' } },
            { action: 'desktop_key', arguments: { interaction_id: 'desk-uu', keys: ['return'] } },
          ],
          on_error: 'stop',
        },
      },
    ]);
  });

  test('rejects a focus-moving batch step before exact-window key input', async () => {
    const base = registration();
    const batchAction = {
      ...base.actions[0]!,
      actionId: 'desktop_batch',
      title: 'Batch',
      description: 'Batch.',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
      scopes: ['desktop.batch'],
    };
    let providerBatchCalls = 0;
    const adapter = createExternalPluginAdapter(registration({ actions: [...base.actions, batchAction] }), {
      call: async (options) => {
        if (options.method === 'manifest')
          return providerManifest({ actions: ['desktop_status', 'desktop_observe', 'desktop_batch'] });
        const params = options.params as { action?: string } | undefined;
        if (params?.action === 'desktop_batch') providerBatchCalls += 1;
        return { completed: true };
      },
    });

    await expect(
      adapter.executeAction({
        controllerHome: '/tmp/home',
        repoId: 'repo',
        repoRoot: '/tmp/repo',
        pluginId: 'desktop_operator',
        actionId: 'desktop_batch',
        requestId: 'foreground-batch-focus-mutation',
        args: {
          steps: [
            { action: 'desktop_press', arguments: { interaction_id: 'desk-uu', selector: { title: 'Other control' } } },
            { action: 'desktop_key', arguments: { interaction_id: 'desk-uu', keys: ['RETURN'] } },
          ],
        },
        origin: { surface: 'mcp' },
      }),
    ).rejects.toThrow('DESKTOP_BATCH_EXACT_WINDOW_FOCUS_MUTATION_CONFLICT');
    expect(providerBatchCalls).toBe(0);
  });

  test('recovers APP_ACTIVATION_FAILED by rebinding first and then requiring exact independent frontmost proof', async () => {
    const base = registration();
    const sessionOpenAction = {
      ...base.actions[0]!,
      actionId: 'desktop_session_open',
      title: 'Open desktop session',
      description: 'Open session.',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
      scopes: ['desktop.session'],
    };
    const providerArgs: Record<string, unknown>[] = [];
    const fallbackTargets: Array<{ bundleId?: string; appName?: string }> = [];
    let opens = 0;
    const adapter = createExternalPluginAdapter(registration({ actions: [...base.actions, sessionOpenAction] }), {
      activateAndVerifyFrontmostApplication: async (target) => {
        fallbackTargets.push(target);
        return {
          activated: true,
          verified: true,
          bundleId: 'com.vivaldi.Vivaldi',
          appName: 'Vivaldi',
          activationCommand: ['/usr/bin/open', '-b', 'com.vivaldi.Vivaldi'],
          frontmostQueryCommand: ['/usr/bin/lsappinfo', 'info'],
        };
      },
      call: async (options) => {
        if (options.method === 'manifest')
          return providerManifest({ actions: ['desktop_status', 'desktop_session_open'] });
        const params = options.params as { action?: string; arguments?: Record<string, unknown> } | undefined;
        if (params?.action === 'desktop_session_open') {
          providerArgs.push(params.arguments ?? {});
          opens += 1;
          if (opens === 1)
            throw new AssistantPluginError('APP_ACTIVATION_FAILED', 'Target application did not become frontmost', {
              retryable: true,
            });
          return { interactionId: 'desk-vivaldi' };
        }
        if (params?.action === 'desktop_status')
          return {
            applications: [{ active: true, terminated: false, bundle_id: 'com.vivaldi.Vivaldi', name: 'Vivaldi' }],
          };
        throw new Error(`unexpected provider action: ${String(params?.action)}`);
      },
    });

    const result = await adapter.executeAction({
      controllerHome: '/tmp/home',
      repoId: 'repo',
      repoRoot: '/tmp/repo',
      pluginId: 'desktop_operator',
      actionId: 'desktop_session_open',
      requestId: 'activate-fallback-success',
      args: { bundle_id: 'com.vivaldi.Vivaldi', launch: false, activate: true },
      origin: { surface: 'mcp' },
    });

    expect(result).toEqual({ interactionId: 'desk-vivaldi' });
    expect(fallbackTargets).toEqual([{ bundleId: 'com.vivaldi.Vivaldi', appName: undefined }]);
    expect(providerArgs).toEqual([
      { bundle_id: 'com.vivaldi.Vivaldi', launch: false, activate: true },
      { bundle_id: 'com.vivaldi.Vivaldi', launch: false, activate: false },
    ]);
  });

  test('fails closed when APP_ACTIVATION_FAILED fallback cannot independently verify frontmost identity', async () => {
    const base = registration();
    const sessionOpenAction = {
      ...base.actions[0]!,
      actionId: 'desktop_session_open',
      title: 'Open desktop session',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
    };
    let providerOpenCalls = 0;
    const adapter = createExternalPluginAdapter(registration({ actions: [...base.actions, sessionOpenAction] }), {
      activateAndVerifyFrontmostApplication: async () => {
        throw new AssistantPluginError('DESKTOP_FALLBACK_ACTIVATION_NOT_CONFIRMED', 'wrong app remained frontmost', {
          retryable: true,
        });
      },
      call: async (options) => {
        if (options.method === 'manifest')
          return providerManifest({ actions: ['desktop_status', 'desktop_session_open'] });
        const params = options.params as { action?: string } | undefined;
        if (params?.action === 'desktop_session_open') {
          providerOpenCalls += 1;
          if (providerOpenCalls === 1) {
            throw new AssistantPluginError('APP_ACTIVATION_FAILED', 'Target application did not become frontmost', {
              retryable: true,
            });
          }
          return { interactionId: 'desk-fallback-failure' };
        }
        throw new Error(`unexpected provider action: ${String(params?.action)}`);
      },
    });

    const promise = adapter.executeAction({
      controllerHome: '/tmp/home',
      repoId: 'repo',
      repoRoot: '/tmp/repo',
      pluginId: 'desktop_operator',
      actionId: 'desktop_session_open',
      requestId: 'activate-fallback-failure',
      args: { bundle_id: 'com.google.Chrome', launch: false, activate: true },
      origin: { surface: 'mcp' },
    });
    await expect(promise).rejects.toThrow('DESKTOP_ACTIVATION_FALLBACK_FAILED');
    expect(providerOpenCalls).toBe(2);
  });

  test('rejects false-positive fallback proof when its verified identity does not match the exact requested application', async () => {
    const base = registration();
    const sessionOpenAction = {
      ...base.actions[0]!,
      actionId: 'desktop_session_open',
      title: 'Open desktop session',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
    };
    let opens = 0;
    const adapter = createExternalPluginAdapter(registration({ actions: [...base.actions, sessionOpenAction] }), {
      activateAndVerifyFrontmostApplication: async () => ({
        activated: true,
        verified: true,
        bundleId: 'com.apple.dt.Xcode',
        appName: 'Xcode',
        activationCommand: ['/usr/bin/open'],
        frontmostQueryCommand: ['/usr/bin/lsappinfo'],
      }),
      call: async (options) => {
        if (options.method === 'manifest')
          return providerManifest({ actions: ['desktop_status', 'desktop_session_open'] });
        const params = options.params as { action?: string } | undefined;
        if (params?.action === 'desktop_session_open') {
          opens += 1;
          if (opens === 1)
            throw new AssistantPluginError('APP_ACTIVATION_FAILED', 'Target application did not become frontmost', {
              retryable: true,
            });
          return { interactionId: 'desk-rebound' };
        }
        throw new Error(`unexpected provider action: ${String(params?.action)}`);
      },
    });

    await expect(
      adapter.executeAction({
        controllerHome: '/tmp/home',
        repoId: 'repo',
        repoRoot: '/tmp/repo',
        pluginId: 'desktop_operator',
        actionId: 'desktop_session_open',
        requestId: 'activate-fallback-false-positive',
        args: { bundle_id: 'com.google.Chrome', launch: false, activate: true },
        origin: { surface: 'mcp' },
      }),
    ).rejects.toThrow('DESKTOP_ACTIVATION_FALLBACK_FAILED');
  });

  test('independently proves exact system frontmost identity after the provider reports activated-session success', async () => {
    const base = registration();
    const sessionOpenAction = {
      ...base.actions[0]!,
      actionId: 'desktop_session_open',
      title: 'Open desktop session',
      description: 'Open session.',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
      scopes: ['desktop.session'],
    };
    const proofTargets: Array<{ bundleId?: string; appName?: string }> = [];
    const providerActions: string[] = [];
    const adapter = createExternalPluginAdapter(registration({ actions: [...base.actions, sessionOpenAction] }), {
      activateAndVerifyFrontmostApplication: async (target) => {
        proofTargets.push(target);
        return {
          activated: true,
          verified: true,
          bundleId: 'com.vivaldi.Vivaldi',
          appName: 'Vivaldi',
          activationCommand: ['/usr/bin/open'],
          frontmostQueryCommand: ['/usr/bin/lsappinfo'],
        };
      },
      call: async (options) => {
        if (options.method === 'manifest')
          return providerManifest({ actions: ['desktop_status', 'desktop_session_open'] });
        const params = options.params as { action?: string } | undefined;
        providerActions.push(String(params?.action ?? ''));
        if (params?.action === 'desktop_session_open') return { interactionId: 'desk-new' };
        throw new Error(`unexpected provider action: ${String(params?.action)}`);
      },
    });

    const result = await adapter.executeAction({
      controllerHome: '/tmp/home',
      repoId: 'repo',
      repoRoot: '/tmp/repo',
      pluginId: 'desktop_operator',
      actionId: 'desktop_session_open',
      requestId: 'activate-independently-proven',
      args: { bundle_id: 'com.vivaldi.Vivaldi', launch: false, activate: true },
      origin: { surface: 'mcp' },
    });

    expect(result).toEqual({ interactionId: 'desk-new' });
    expect(proofTargets).toEqual([{ bundleId: 'com.vivaldi.Vivaldi', appName: undefined }]);
    expect(providerActions).toEqual(['desktop_session_open']);
  });

  test('fails activated desktop session open when independent system frontmost proof cannot be established', async () => {
    const base = registration();
    const sessionOpenAction = {
      ...base.actions[0]!,
      actionId: 'desktop_session_open',
      title: 'Open desktop session',
      description: 'Open session.',
      readOnly: false,
      risk: 'workspace_write' as const,
      confirmation: 'authorization' as const,
      scopes: ['desktop.session'],
    };
    const adapter = createExternalPluginAdapter(registration({ actions: [...base.actions, sessionOpenAction] }), {
      activateAndVerifyFrontmostApplication: async () => {
        throw new AssistantPluginError('DESKTOP_FALLBACK_ACTIVATION_NOT_CONFIRMED', 'wrong app remained frontmost', {
          retryable: true,
        });
      },
      call: async (options) => {
        if (options.method === 'manifest')
          return providerManifest({ actions: ['desktop_status', 'desktop_session_open'] });
        const params = options.params as { action?: string } | undefined;
        if (params?.action === 'desktop_session_open') return { interactionId: 'desk-new' };
        throw new Error(`unexpected provider action: ${String(params?.action)}`);
      },
    });

    await expect(
      adapter.executeAction({
        controllerHome: '/tmp/home',
        repoId: 'repo',
        repoRoot: '/tmp/repo',
        pluginId: 'desktop_operator',
        actionId: 'desktop_session_open',
        requestId: 'activate-unconfirmed',
        args: { bundle_id: 'com.vivaldi.Vivaldi', launch: false, activate: true },
        origin: { surface: 'mcp' },
      }),
    ).rejects.toThrow('DESKTOP_ACTIVATION_NOT_CONFIRMED');
  });

  test('reuses same-call live provider identity proof without a duplicate manifest round trip', async () => {
    const calls: ExternalUnixSocketCallOptions[] = [];
    const adapter = createExternalPluginAdapter(registration(), {
      call: async (options) => {
        calls.push(options);
        return { observed: true };
      },
    });
    const result = await adapter.executeAction({
      controllerHome: '/tmp/home',
      repoId: 'repo',
      repoRoot: '/tmp/repo',
      pluginId: 'desktop_operator',
      actionId: 'desktop_status',
      requestId: 'request-3',
      args: {},
      origin: { surface: 'mcp' },
      providerIdentityPrevalidated: true,
    });
    expect(result).toEqual({ observed: true });
    expect(calls.map((entry) => entry.method)).toEqual(['execute']);
    expect(adapter.shouldRefreshManifestAfterAction?.('desktop_status')).toBe(false);
    expect(adapter.shouldRefreshManifestAfterAction?.('provider_restart')).toBe(true);
  });
});
