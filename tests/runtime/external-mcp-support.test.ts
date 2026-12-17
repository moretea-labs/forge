import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { executeControllerExtensionsAction } from '../../adapters/mcp/runtime-gateway/controller-extensions';
import { discoverAgentSkills } from '../../src/runtime/control-plane/facade/agent-extension-discovery';
import {
  claudeMcpConfigArgs,
  codexMcpConfigArgs,
  FORGE_RUNTIME_MCP_TOKEN_ENV,
  type ProviderMcpBootstrap,
} from '../../src/runtime/control-plane/launcher/provider-mcp-bootstrap';
import { buildClaudeControllerInvocation } from '../../src/runtime/control-plane/launcher/thin-launcher';
import {
  getExternalMcpServer,
  listExternalMcpServers,
  removeExternalMcpServer,
  setExternalMcpServerEnabled,
  upsertExternalMcpServer,
} from '../../src/runtime/extensions/external-mcp-store';
import { resolveExternalMcpBearerToken } from '../../src/runtime/extensions/external-mcp-client';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

const VERCEL_MCP_URL = 'https://mcp.vercel.com';

describe('generic external MCP server support', () => {
  test('persists, lists, toggles, and removes http and stdio external MCP servers', () => {
    const controllerHome = makeTempDir('forge-ext-mcp-store-');

    const vercel = upsertExternalMcpServer(
      {
        id: 'vercel',
        title: 'Vercel MCP',
        description: 'Official remote Vercel MCP endpoint',
        enabled: true,
        transport: 'http',
        url: VERCEL_MCP_URL,
      },
      controllerHome,
    );
    expect(vercel.id).toBe('vercel');
    expect(vercel.oauthSupported).toBe(true);
    expect(vercel.requireHumanConfirmationForMutations).toBe(true);

    const stdioBridge = upsertExternalMcpServer(
      {
        id: 'remote-bridge',
        title: 'Stdio Bridge',
        enabled: true,
        transport: 'stdio',
        command: 'npx',
        args: ['mcp-remote', VERCEL_MCP_URL],
        envKeys: ['EXAMPLE_API_TOKEN'],
      },
      controllerHome,
    );
    expect(stdioBridge.transport).toBe('stdio');
    expect(listExternalMcpServers(controllerHome)).toHaveLength(2);

    setExternalMcpServerEnabled('remote-bridge', false, controllerHome);
    expect(listExternalMcpServers(controllerHome, { enabledOnly: true }).map((s) => s.id)).toEqual(['vercel']);
    expect(getExternalMcpServer('remote-bridge', controllerHome)?.enabled).toBe(false);

    expect(removeExternalMcpServer('remote-bridge', controllerHome)).toEqual({ removed: true });
    expect(listExternalMcpServers(controllerHome)).toHaveLength(1);
  });

  test('rejects reserved forge id, insecure remote http urls, and embedded url credentials', () => {
    const controllerHome = makeTempDir('forge-ext-mcp-validate-');
    expect(() =>
      upsertExternalMcpServer(
        { id: 'forge', title: 'Shadow', enabled: true, transport: 'http', url: VERCEL_MCP_URL },
        controllerHome,
      ),
    ).toThrow('RESERVED_EXTERNAL_MCP_ID');
    expect(() =>
      upsertExternalMcpServer(
        {
          id: 'insecure',
          title: 'Insecure',
          enabled: true,
          transport: 'http',
          url: ['http:', '//', 'mcp.vercel.com'].join(''),
        },
        controllerHome,
      ),
    ).toThrow('EXTERNAL_MCP_INSECURE_URL');
    expect(() =>
      upsertExternalMcpServer(
        {
          id: 'creds',
          title: 'Creds',
          enabled: true,
          transport: 'http',
          url: ['https://', 'user:pass@', 'mcp.vercel.com'].join(''),
        },
        controllerHome,
      ),
    ).toThrow('EXTERNAL_MCP_URL_CREDENTIALS_FORBIDDEN');
  });

  test('exposes external MCP CRUD and catalog listing via controller.extensions gateway', () => {
    const controllerHome = makeTempDir('forge-ext-mcp-gateway-');

    const upserted = executeControllerExtensionsAction(controllerHome, 'upsert_mcp_server', {
      id: 'vercel',
      title: 'Vercel',
      transport: 'http',
      url: VERCEL_MCP_URL,
    });
    expect(upserted.isError).not.toBe(true);

    const listed = executeControllerExtensionsAction(controllerHome, 'list_mcp_servers', {});
    const listedPayload = JSON.parse((listed.content[0] as { text: string }).text) as {
      servers: Array<{ id: string; url?: string }>;
    };
    expect(listedPayload.servers).toHaveLength(1);
    expect(listedPayload.servers[0]?.url).toBe(VERCEL_MCP_URL);

    const catalog = executeControllerExtensionsAction(controllerHome, 'catalog', {});
    const catalogPayload = JSON.parse((catalog.content[0] as { text: string }).text) as {
      externalMcpServers: Array<{ id: string }>;
    };
    expect(catalogPayload.externalMcpServers.map((s) => s.id)).toEqual(['vercel']);

    executeControllerExtensionsAction(controllerHome, 'set_mcp_server_enabled', { id: 'vercel', enabled: false });
    const enabledOnly = executeControllerExtensionsAction(controllerHome, 'list_mcp_servers', { enabledOnly: true });
    const enabledPayload = JSON.parse((enabledOnly.content[0] as { text: string }).text) as {
      servers: Array<{ id: string }>;
    };
    expect(enabledPayload.servers).toHaveLength(0);

    executeControllerExtensionsAction(controllerHome, 'remove_mcp_server', { id: 'vercel' });
    expect(listExternalMcpServers(controllerHome)).toHaveLength(0);
  });

  test('injects enabled external MCP servers into Claude and Codex launchers while preserving forge-mcp-only isolation', () => {
    const bootstrap: ProviderMcpBootstrap = {
      url: 'http://127.0.0.1:9876/mcp',
      bearerTokenEnvVar: FORGE_RUNTIME_MCP_TOKEN_ENV,
      principalId: 'external:claude:res-1',
      sessionId: 'external-session:claude:res-1',
      env: { [FORGE_RUNTIME_MCP_TOKEN_ENV]: 'secret' },
      externalMcpServers: [
        {
          schemaVersion: 1,
          id: 'vercel',
          title: 'Vercel',
          enabled: true,
          transport: 'http',
          url: VERCEL_MCP_URL,
          oauthSupported: true,
          requireHumanConfirmationForMutations: true,
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
        {
          schemaVersion: 1,
          id: 'local-stdio',
          title: 'Local Stdio',
          enabled: true,
          transport: 'stdio',
          command: 'npx',
          args: ['mcp-remote', VERCEL_MCP_URL],
          requireHumanConfirmationForMutations: true,
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
        {
          schemaVersion: 1,
          id: 'disabled-one',
          title: 'Disabled',
          enabled: false,
          transport: 'http',
          url: VERCEL_MCP_URL,
          requireHumanConfirmationForMutations: true,
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
      ],
    };

    const claudeArgs = claudeMcpConfigArgs(bootstrap);
    const configIdx = claudeArgs.indexOf('--mcp-config');
    const parsedClaude = JSON.parse(claudeArgs[configIdx + 1]!) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(parsedClaude.mcpServers).sort()).toEqual(['forge', 'local-stdio', 'vercel']);

    const forgeOnlyInvocation = buildClaudeControllerInvocation({
      executable: 'claude',
      prompt: 'hi',
      mcpBootstrap: bootstrap,
      toolAuthority: 'forge-mcp-only',
    });
    const isolatedIdx = forgeOnlyInvocation.args.indexOf('--mcp-config');
    const parsedIsolated = JSON.parse(forgeOnlyInvocation.args[isolatedIdx + 1]!) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(parsedIsolated.mcpServers)).toEqual(['forge']);

    const codexArgs = codexMcpConfigArgs(bootstrap).join(' ');
    expect(codexArgs).toContain('mcp_servers.forge=');
    expect(codexArgs).toContain(`mcp_servers.vercel={url="${VERCEL_MCP_URL}"}`);
    expect(codexArgs).toContain(`mcp_servers.local-stdio={command="npx", args=["mcp-remote", "${VERCEL_MCP_URL}"]}`);
    expect(codexArgs).not.toContain('disabled-one');
  });

  test('discovers skills installed under Claude and Codex plugin caches', () => {
    const root = makeTempDir('forge-plugin-skill-discovery-');
    const home = join(root, 'home');
    const repoRoot = join(root, 'repo');
    mkdirSync(repoRoot, { recursive: true });

    const claudePluginSkill = join(
      home,
      '.claude',
      'plugins',
      'cache',
      'claude-plugins-official',
      'vercel',
      '0.56.0',
      'skills',
      'vercel-deploy',
    );
    mkdirSync(claudePluginSkill, { recursive: true });
    writeFileSync(
      join(claudePluginSkill, 'SKILL.md'),
      '---\nname: vercel-deploy\ndescription: Deploy apps to Vercel\n---\n# Vercel Deploy\n',
    );

    const codexPluginSkill = join(
      home,
      '.codex',
      'plugins',
      'cache',
      'openai-curated-remote',
      'vercel',
      '0.54.1',
      'skills',
      'vercel-logs',
    );
    mkdirSync(codexPluginSkill, { recursive: true });
    writeFileSync(
      join(codexPluginSkill, 'SKILL.md'),
      '---\nname: vercel-logs\ndescription: Inspect Vercel logs\n---\n# Vercel Logs\n',
    );

    const discovered = discoverAgentSkills({ home, repositoryRoot: repoRoot });
    expect(discovered.items.map((item) => item.name).sort()).toEqual(['vercel-deploy', 'vercel-logs']);
    expect(discovered.items.find((item) => item.name === 'vercel-deploy')?.source).toBe('personal:claude-plugin:vercel');
    expect(discovered.items.find((item) => item.name === 'vercel-logs')?.source).toBe('personal:codex-plugin:vercel');
  });
});
