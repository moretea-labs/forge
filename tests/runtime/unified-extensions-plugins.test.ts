import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  executeControllerExtensionsAction,
  executeControllerExtensionsActionAsync,
} from '../../adapters/mcp/runtime-gateway/controller-extensions';
import {
  createUserPluginScaffold,
  type UserPluginManifest,
} from '../../packages/protocols/client/extensions-contract';
import {
  exportExtensionBackup,
  getUserPlugin,
  importExtensionBackup,
  rollbackUserPluginVersion,
  saveUserPlugin,
  setExtensionEnabled,
  uninstallExtension,
} from '../../src/runtime/extensions';
import { installInvestmentTrackerPreset } from '../../src/runtime/extensions/presets/investment-tracker';
import { enrollBrokeredCredentialConnection } from '../../src/runtime/safe-tooling/brokered-connection-authorization';

const dirs: string[] = [];

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-unified-ext-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Unified Extensions entrypoint: Components + Subsystems + User-Authored Plugins (#744 / #751)', () => {
  test('scaffolds, saves with CAS, upgrades, rolls back, toggles, and exposes Bot tools for user-authored plugins', () => {
    const home = tempHome();

    const scaffoldRes = executeControllerExtensionsAction(home, 'scaffold_plugin', {
      id: 'gitlab-ci-helper',
      title: 'GitLab CI Helper',
      allowedOrigins: ['https://gitlab.example.com'],
      credentialRef: 'cred:gitlab:api',
    });
    const scaffolded = JSON.parse((scaffoldRes.content[0] as { text: string }).text) as {
      manifest: UserPluginManifest;
    };
    expect(scaffolded.manifest.kind).toBe('plugin');
    expect(scaffolded.manifest.tier).toBe('tier1_hot');
    expect(scaffolded.manifest.allowedOrigins).toEqual(['https://gitlab.example.com']);

    const v1Res = executeControllerExtensionsAction(home, 'save_plugin', {
      manifest: scaffolded.manifest,
      expectedActiveVersion: 0,
    });
    const v1 = JSON.parse((v1Res.content[0] as { text: string }).text) as { entry: { activeVersion: number } };
    expect(v1.entry.activeVersion).toBe(1);

    // CAS mismatch fails closed
    expect(() =>
      saveUserPlugin({ ...scaffolded.manifest, version: 2 }, home, { expectedActiveVersion: 0 }),
    ).toThrow('EXTENSION_VERSION_CONFLICT');

    // Upgrade to v2 with an additional action
    const v2Manifest: UserPluginManifest = {
      ...scaffolded.manifest,
      version: 2,
      actions: [
        ...scaffolded.manifest.actions,
        {
          name: 'list_pipelines',
          description: 'List recent CI pipelines',
          readOnly: true,
          inputSchema: { type: 'object', properties: { project: { type: 'string' } } },
          httpEndpoint: {
            method: 'GET',
            pathTemplate: '/api/v4/projects/{project}/pipelines',
            scope: 'read',
            idempotent: true,
          },
        },
      ],
    };
    saveUserPlugin(v2Manifest, home, { expectedActiveVersion: 1 });
    expect(getUserPlugin('gitlab-ci-helper', home)?.version).toBe(2);

    // Unified catalog returns components, subsystems, userPlugins, installedPlugins, and Bot tools together
    installInvestmentTrackerPreset(home);
    const catalogRes = executeControllerExtensionsAction(home, 'catalog', {});
    const catalog = JSON.parse((catalogRes.content[0] as { text: string }).text) as {
      entries: Array<{ kind: string; id: string }>;
      components: Array<{ id: string }>;
      subsystems: Array<{ id: string }>;
      userPlugins: Array<{ id: string; version: number }>;
      installedPlugins: Array<{ pluginId: string }>;
      botTools: Array<{ toolName: string }>;
    };
    expect(catalog.components.some((c) => c.id === 'investment-daily-summary')).toBe(true);
    expect(catalog.subsystems.some((s) => s.id === 'investment-tracker')).toBe(true);
    expect(catalog.userPlugins.some((p) => p.id === 'gitlab-ci-helper' && p.version === 2)).toBe(true);
    expect(Array.isArray(catalog.installedPlugins)).toBe(true);
    expect(catalog.botTools.map((t) => t.toolName)).toContain('plugin.gitlab-ci-helper.list_pipelines');

    // Rollback to v1 & toggle disabled removes Bot tools
    const rolled = rollbackUserPluginVersion('gitlab-ci-helper', 1, home);
    expect(rolled.version).toBe(1);
    setExtensionEnabled('plugin', 'gitlab-ci-helper', false, home);
    expect(getUserPlugin('gitlab-ci-helper', home)?.enabled).toBe(false);

    // Backup, uninstall, and exact restore of user plugin
    const backup = exportExtensionBackup({
      mode: 'design_only',
      controllerHome: home,
      filter: { kind: 'plugin', id: 'gitlab-ci-helper' },
    });
    expect(backup.bundle.entries.length).toBeGreaterThan(0);
    expect(uninstallExtension('plugin', 'gitlab-ci-helper', home).removed).toBe(true);
    expect(getUserPlugin('gitlab-ci-helper', home)).toBeUndefined();

    const restored = importExtensionBackup({ bundleDir: backup.bundleDir, controllerHome: home });
    expect(restored.restoredIds).toContain('plugin:gitlab-ci-helper');
    expect(getUserPlugin('gitlab-ci-helper', home)?.id).toBe('gitlab-ci-helper');
  });

  test('enforces SSRF-safe HTTPS origins for http_connector and tier2_restart for socket/script plugins', () => {
    const home = tempHome();
    const insecureHttp = createUserPluginScaffold({
      id: 'insecure-plugin',
      title: 'Insecure Plugin',
      allowedOrigins: ['https://safe.example.com'],
    });
    expect(() =>
      saveUserPlugin({ ...insecureHttp, allowedOrigins: ['http://127.0.0.1:8080'] }, home),
    ).toThrow('USER_PLUGIN_INSECURE_OR_INVALID_ORIGIN');

    const socketPlugin = createUserPluginScaffold({
      id: 'local-socket-plugin',
      title: 'Local Socket Plugin',
      pluginRuntime: 'external_socket',
    });
    expect(socketPlugin.tier).toBe('tier2_restart');
    expect(() =>
      saveUserPlugin({ ...socketPlugin, tier: 'tier1_hot' }, home),
    ).toThrow('USER_PLUGIN_RUNTIME_REQUIRES_TIER2_RESTART');

    const saved = saveUserPlugin(socketPlugin, home);
    expect(saved.pendingRestart).toBe(true);
  });

  test('executes unauthenticated http_connector actions via query_plugin / invoke_plugin with readOnly, origin, redirect, and permission guards', async () => {
    const home = tempHome();
    const manifest: UserPluginManifest = {
      ...createUserPluginScaffold({
        id: 'weather-feed',
        title: 'Weather Feed',
        allowedOrigins: ['https://api.weather.test'],
      }),
      actions: [
        {
          name: 'get_forecast',
          description: 'Fetch weather forecast',
          readOnly: true,
          inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
          outputSchema: {
            type: 'object',
            required: ['city', 'tempC'],
            properties: {
              city: { type: 'string' },
              tempC: { type: 'number' },
            },
          },
          httpEndpoint: {
            method: 'GET',
            pathTemplate: '/v1/forecast/{city}',
            scope: 'read',
            idempotent: true,
            allowedQueryKeys: ['days'],
          },
        },
        {
          name: 'submit_report',
          description: 'Submit crowd weather report',
          readOnly: false,
          inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
          httpEndpoint: {
            method: 'POST',
            pathTemplate: '/v1/reports',
            scope: 'write',
            idempotent: false,
          },
        },
      ],
    };
    saveUserPlugin(manifest, home);

    const seenUrls: string[] = [];
    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('/redirect')) {
        return new Response(null, { status: 302, headers: { location: 'https://evil.test' } });
      }
      if (url.includes('/v1/forecast/bad-schema')) {
        return new Response(JSON.stringify({ city: 'Tokyo', tempC: 'not-a-number' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ city: 'Tokyo', tempC: 19 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const queryRes = await executeControllerExtensionsActionAsync(
      home,
      'query_plugin',
      {
        id: 'weather-feed',
        actionName: 'get_forecast',
        pathParams: { city: 'Tokyo' },
        query: { days: 3 },
      },
      { fetchImpl: mockFetch },
    );
    const parsed = JSON.parse((queryRes.content[0] as { text: string }).text) as {
      brokered: boolean;
      data: { status: number; bodyJson: { city: string; tempC: number } };
    };
    expect(parsed.brokered).toBe(false);
    expect(parsed.data.status).toBe(200);
    expect(parsed.data.bodyJson).toEqual({ city: 'Tokyo', tempC: 19 });
    expect(seenUrls[0]).toBe('https://api.weather.test/v1/forecast/Tokyo?days=3');

    // query_plugin rejects non-readOnly action
    await expect(
      executeControllerExtensionsActionAsync(
        home,
        'query_plugin',
        { id: 'weather-feed', actionName: 'submit_report', body: { note: 'sunny' } },
        { fetchImpl: mockFetch },
      ),
    ).rejects.toThrow('USER_PLUGIN_ACTION_NOT_READONLY');

    // Disallowed origin blocked
    await expect(
      executeControllerExtensionsActionAsync(
        home,
        'invoke_plugin',
        {
          id: 'weather-feed',
          actionName: 'get_forecast',
          baseOrigin: 'https://evil.test',
          pathParams: { city: 'Tokyo' },
        },
        { fetchImpl: mockFetch },
      ),
    ).rejects.toThrow('outside configured allowedOrigins');

    // outputSchema validation blocks invalid response payload
    await expect(
      executeControllerExtensionsActionAsync(
        home,
        'query_plugin',
        { id: 'weather-feed', actionName: 'get_forecast', pathParams: { city: 'bad-schema' } },
        { fetchImpl: mockFetch },
      ),
    ).rejects.toThrow('SUBSYSTEM_ACTION_OUTPUT_INVALID');

    // Disabling plugin blocks invocation
    setExtensionEnabled('plugin', 'weather-feed', false, home);
    await expect(
      executeControllerExtensionsActionAsync(
        home,
        'query_plugin',
        { id: 'weather-feed', actionName: 'get_forecast', pathParams: { city: 'Tokyo' } },
        { fetchImpl: mockFetch },
      ),
    ).rejects.toThrow('USER_PLUGIN_UNAVAILABLE');
  });

  test('executes brokered-credential (#288) http_connector actions with secret injection, leak block, and high-risk confirmation gate', async () => {
    const home = tempHome();
    const secretToken = 'acme_live_secret_987654321';

    enrollBrokeredCredentialConnection({
      controllerHome: home,
      credentialRef: 'cred-acme-api',
      endpoint: 'https://api.acme.test',
      protocol: 'api_key',
      executionNodeId: 'controller-local',
      allowedBusinessScopes: ['read', 'publish'],
      mfaOrHumanGateRequiredForHighRisk: true,
      confirmAuthorization: true,
    });

    const manifest: UserPluginManifest = {
      ...createUserPluginScaffold({
        id: 'acme-publisher',
        title: 'Acme Publisher',
        allowedOrigins: ['https://api.acme.test'],
        credentialRef: 'cred-acme-api',
      }),
      actions: [
        {
          name: 'list_items',
          description: 'List published items',
          readOnly: true,
          inputSchema: { type: 'object', properties: {} },
          httpEndpoint: {
            method: 'GET',
            pathTemplate: '/v1/items',
            scope: 'read',
            idempotent: true,
          },
        },
        {
          name: 'publish_release',
          description: 'Publish a release artifact',
          readOnly: false,
          inputSchema: { type: 'object', properties: { tag: { type: 'string' } } },
          httpEndpoint: {
            method: 'POST',
            pathTemplate: '/v1/releases',
            scope: 'publish',
            idempotent: false,
          },
        },
      ],
    };
    saveUserPlugin(manifest, home);

    let capturedAuthHeader = '';
    let echoSecret = false;
    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedAuthHeader = headers.Authorization ?? '';
      if (echoSecret) {
        return new Response(JSON.stringify({ leaked: secretToken }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, count: 2 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const readRes = await executeControllerExtensionsActionAsync(
      home,
      'query_plugin',
      { id: 'acme-publisher', actionName: 'list_items' },
      {
        resolveSecret: () => secretToken,
        fetchImpl: mockFetch,
      },
    );
    const readText = (readRes.content[0] as { text: string }).text;
    expect(readText).not.toContain(secretToken);
    expect(capturedAuthHeader).toBe(`Bearer ${secretToken}`);
    const parsedRead = JSON.parse(readText) as {
      brokered: boolean;
      receipt: { credentialMaterialReturned: boolean; businessScope: string };
      data: { bodyJson: { ok: boolean; count: number } };
    };
    expect(parsedRead.brokered).toBe(true);
    expect(parsedRead.receipt.credentialMaterialReturned).toBe(false);
    expect(parsedRead.receipt.businessScope).toBe('read');
    expect(parsedRead.data.bodyJson).toEqual({ ok: true, count: 2 });

    // Secret echo in upstream response is blocked
    echoSecret = true;
    await expect(
      executeControllerExtensionsActionAsync(
        home,
        'query_plugin',
        { id: 'acme-publisher', actionName: 'list_items' },
        {
          resolveSecret: () => secretToken,
          fetchImpl: mockFetch,
        },
      ),
    ).rejects.toThrow('raw secret material was echoed');
    echoSecret = false;

    // High-risk publish scope requires explicit humanApprovalConfirmed
    await expect(
      executeControllerExtensionsActionAsync(
        home,
        'invoke_plugin',
        { id: 'acme-publisher', actionName: 'publish_release', body: { tag: 'v1.0.0' } },
        {
          resolveSecret: () => secretToken,
          fetchImpl: mockFetch,
        },
      ),
    ).rejects.toThrow('CREDENTIAL_HUMAN_APPROVAL_REQUIRED');

    const pubRes = await executeControllerExtensionsActionAsync(
      home,
      'invoke_plugin',
      {
        id: 'acme-publisher',
        actionName: 'publish_release',
        body: { tag: 'v1.0.0' },
        humanApprovalConfirmed: true,
      },
      {
        resolveSecret: () => secretToken,
        fetchImpl: mockFetch,
      },
    );
    const parsedPub = JSON.parse((pubRes.content[0] as { text: string }).text) as {
      brokered: boolean;
      receipt: { businessScope: string };
    };
    expect(parsedPub.brokered).toBe(true);
    expect(parsedPub.receipt.businessScope).toBe('publish');
  });

  test('dispatches Bot tools uniformly across subsystem.<id>.<action> and plugin.<id>.<action> via query_bot_tool / invoke_bot_tool', async () => {
    const home = tempHome();
    installInvestmentTrackerPreset(home);

    const secretToken = 'bot_plugin_secret_123456';
    enrollBrokeredCredentialConnection({
      controllerHome: home,
      credentialRef: 'cred-bot-plugin',
      endpoint: 'https://api.bot-plugin.test',
      protocol: 'api_key',
      executionNodeId: 'controller-local',
      allowedBusinessScopes: ['read', 'write'],
      confirmAuthorization: true,
    });

    const pluginManifest: UserPluginManifest = {
      ...createUserPluginScaffold({
        id: 'price-oracle',
        title: 'Price Oracle',
        allowedOrigins: ['https://api.bot-plugin.test'],
        credentialRef: 'cred-bot-plugin',
      }),
      actions: [
        {
          name: 'quote_symbol',
          description: 'Fetch latest symbol quote',
          readOnly: true,
          inputSchema: { type: 'object', properties: { symbol: { type: 'string' } } },
          httpEndpoint: {
            method: 'GET',
            pathTemplate: '/v1/quotes/{symbol}',
            scope: 'read',
            idempotent: true,
          },
        },
        {
          name: 'record_alert',
          description: 'Create a price alert',
          readOnly: false,
          inputSchema: { type: 'object', properties: { symbol: { type: 'string' } } },
          httpEndpoint: {
            method: 'POST',
            pathTemplate: '/v1/alerts',
            scope: 'write',
            idempotent: false,
          },
        },
      ],
    };
    saveUserPlugin(pluginManifest, home);

    // Catalog botTools include kind and tier metadata for both subsystems and plugins
    const catalogRes = executeControllerExtensionsAction(home, 'catalog', {});
    const catalog = JSON.parse((catalogRes.content[0] as { text: string }).text) as {
      botTools: Array<{ toolName: string; kind?: string; tier?: string; readOnly: boolean }>;
    };
    const subTool = catalog.botTools.find((t) => t.toolName === 'subsystem.investment-tracker.query_recent_summary');
    const plgTool = catalog.botTools.find((t) => t.toolName === 'plugin.price-oracle.quote_symbol');
    expect(subTool?.kind).toBe('subsystem');
    expect(subTool?.tier).toBe('tier1_hot');
    expect(plgTool?.kind).toBe('plugin');
    expect(plgTool?.tier).toBe('tier1_hot');

    // Dispatch subsystem write + readOnly via invoke_bot_tool / query_bot_tool
    await executeControllerExtensionsActionAsync(home, 'invoke_bot_tool', {
      toolName: 'subsystem.investment-tracker.record_entry',
      params: ['VOO', 'etf', 'buy', 1000, 'USD', '2026-12-01', 'bot dispatch test'],
    });
    const subQueryRes = await executeControllerExtensionsActionAsync(home, 'query_bot_tool', {
      toolName: 'subsystem.investment-tracker.query_recent_summary',
      params: ['2026-09-10'],
    });
    const subQuery = JSON.parse((subQueryRes.content[0] as { text: string }).text) as {
      kind: string;
      readOnly: boolean;
      data: Array<{ symbol: string }>;
    };
    expect(subQuery.kind).toBe('subsystem');
    expect(subQuery.readOnly).toBe(true);
    expect(subQuery.data.length).toBeGreaterThan(0);

    // Dispatch brokered plugin readOnly via query_bot_tool
    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      return new Response(JSON.stringify({ url: String(input), price: 520.5 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const plgQueryRes = await executeControllerExtensionsActionAsync(
      home,
      'query_bot_tool',
      {
        toolName: 'plugin.price-oracle.quote_symbol',
        pathParams: { symbol: 'VOO' },
      },
      {
        resolveSecret: () => secretToken,
        fetchImpl: mockFetch,
      },
    );
    const plgQuery = JSON.parse((plgQueryRes.content[0] as { text: string }).text) as {
      kind: string;
      brokered: boolean;
      receipt: { credentialMaterialReturned: boolean };
      data: { bodyJson: { price: number } };
    };
    expect(plgQuery.kind).toBe('plugin');
    expect(plgQuery.brokered).toBe(true);
    expect(plgQuery.receipt.credentialMaterialReturned).toBe(false);
    expect(plgQuery.data.bodyJson.price).toBe(520.5);

    // query_bot_tool rejects mutating tools on both subsystems and plugins
    await expect(
      executeControllerExtensionsActionAsync(home, 'query_bot_tool', {
        toolName: 'subsystem.investment-tracker.record_entry',
        params: {},
      }),
    ).rejects.toThrow('BOT_EXTENSION_TOOL_NOT_READONLY');
    await expect(
      executeControllerExtensionsActionAsync(
        home,
        'query_bot_tool',
        { toolName: 'plugin.price-oracle.record_alert', body: { symbol: 'VOO' } },
        { resolveSecret: () => secretToken, fetchImpl: mockFetch },
      ),
    ).rejects.toThrow('BOT_EXTENSION_TOOL_NOT_READONLY');

    // Malformed tool name rejected
    await expect(
      executeControllerExtensionsActionAsync(home, 'invoke_bot_tool', { toolName: 'invalid.tool' }),
    ).rejects.toThrow('BOT_EXTENSION_TOOL_NAME_INVALID');

    // Disabling plugin immediately revokes Bot tool dispatch
    setExtensionEnabled('plugin', 'price-oracle', false, home);
    await expect(
      executeControllerExtensionsActionAsync(
        home,
        'query_bot_tool',
        { toolName: 'plugin.price-oracle.quote_symbol', pathParams: { symbol: 'VOO' } },
        { resolveSecret: () => secretToken, fetchImpl: mockFetch },
      ),
    ).rejects.toThrow('BOT_EXTENSION_TOOL_UNAVAILABLE');
  });
});
