import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  executeControllerExtensionsAction,
  executeControllerExtensionsActionAsync,
} from '../../adapters/mcp/runtime-gateway/controller-extensions';
import { discoverAgentSkills } from '../../src/runtime/control-plane/facade/agent-extension-discovery';
import {
  claudeMcpConfigArgs,
  codexMcpConfigArgs,
  externalMcpBearerTokenEnvVar,
  FORGE_RUNTIME_MCP_TOKEN_ENV,
  resolveProviderMcpBootstrap,
  type ProviderMcpBootstrap,
} from '../../src/runtime/control-plane/launcher/provider-mcp-bootstrap';
import { acquireRuntimeOwnership } from '../../src/runtime/root/ownership';
import { forgeRuntimeServicePaths } from '../../src/runtime/root/service';
import { writeRuntimeStatusSnapshot } from '../../src/runtime/root/status';
import { buildClaudeControllerInvocation } from '../../src/runtime/control-plane/launcher/thin-launcher';
import {
  getExternalMcpServer,
  listExternalMcpServers,
  removeExternalMcpServer,
  setExternalMcpServerEnabled,
  upsertExternalMcpServer,
} from '../../src/runtime/extensions/external-mcp-store';
import {
  buildExternalMcpStdioEnv,
  callExternalMcpTool,
  listExternalMcpTools,
  probeExternalMcpServer,
  resolveExternalMcpBearerToken,
} from '../../src/runtime/extensions/external-mcp-client';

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

  test('forwards stdio envKeys safely to Claude and Codex launchers without embedding raw secrets', () => {
    const bootstrap: ProviderMcpBootstrap = {
      url: 'http://127.0.0.1:9876/mcp',
      bearerTokenEnvVar: FORGE_RUNTIME_MCP_TOKEN_ENV,
      principalId: 'external:claude:res-env',
      sessionId: 'external-session:claude:res-env',
      env: { [FORGE_RUNTIME_MCP_TOKEN_ENV]: 'secret' },
      externalMcpServers: [
        {
          schemaVersion: 1,
          id: 'stdio-with-env',
          title: 'Stdio With Env',
          enabled: true,
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@example/mcp-server'],
          envKeys: ['EXAMPLE_API_TOKEN', 'EXAMPLE_ORG_ID'],
          requireHumanConfirmationForMutations: true,
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
        {
          schemaVersion: 1,
          id: 'custom-auth-http',
          title: 'Custom Auth Header HTTP',
          enabled: true,
          transport: 'http',
          url: VERCEL_MCP_URL,
          bearerTokenEnvVar: 'FALLBACK_TOKEN',
          headers: { authorization: 'Bearer ${CUSTOM_TOKEN}' },
          requireHumanConfirmationForMutations: true,
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
      ],
    };

    const codexArgs = codexMcpConfigArgs(bootstrap).join(' ');
    expect(codexArgs).toContain(
      'mcp_servers.stdio-with-env={command="npx", args=["-y", "@example/mcp-server"], env_vars=["EXAMPLE_API_TOKEN", "EXAMPLE_ORG_ID"]}',
    );

    const claudeArgs = claudeMcpConfigArgs(bootstrap);
    const configIdx = claudeArgs.indexOf('--mcp-config');
    const parsedClaude = JSON.parse(claudeArgs[configIdx + 1]!) as {
      mcpServers: Record<string, { env?: Record<string, string>; headers?: Record<string, string> }>;
    };
    expect(parsedClaude.mcpServers['stdio-with-env']?.env).toEqual({
      EXAMPLE_API_TOKEN: '${EXAMPLE_API_TOKEN}',
      EXAMPLE_ORG_ID: '${EXAMPLE_ORG_ID}',
    });
    expect(parsedClaude.mcpServers['custom-auth-http']?.headers).toEqual({
      authorization: 'Bearer ${CUSTOM_TOKEN}',
    });
  });

  test('resolves bearer tokens from env var or JSON/plain token files and handles missing files safely', () => {
    const dir = makeTempDir('forge-ext-mcp-token-');
    const jsonTokenFile = join(dir, 'auth.json');
    const plainTokenFile = join(dir, 'token.txt');
    writeFileSync(jsonTokenFile, JSON.stringify({ auth: { accessToken: 'file-json-secret' } }));
    writeFileSync(plainTokenFile, '  file-plain-secret\n');

    const baseServer = {
      schemaVersion: 1 as const,
      id: 'sample-http',
      title: 'Sample HTTP',
      enabled: true,
      transport: 'http' as const,
      url: VERCEL_MCP_URL,
      requireHumanConfirmationForMutations: true,
      updatedAt: '2026-12-18T00:00:00.000Z',
    };

    expect(
      resolveExternalMcpBearerToken(
        {
          ...baseServer,
          bearerTokenEnvVar: 'SAMPLE_TOKEN',
          bearerTokenFile: { path: jsonTokenFile, jsonKey: 'auth.accessToken' },
        },
        { SAMPLE_TOKEN: 'env-priority-secret' },
      ),
    ).toBe('env-priority-secret');

    expect(
      resolveExternalMcpBearerToken(
        {
          ...baseServer,
          bearerTokenEnvVar: 'SAMPLE_TOKEN',
          bearerTokenFile: { path: jsonTokenFile, jsonKey: 'auth.accessToken' },
        },
        {},
      ),
    ).toBe('file-json-secret');

    expect(
      resolveExternalMcpBearerToken({ ...baseServer, bearerTokenFile: { path: plainTokenFile } }, {}),
    ).toBe('file-plain-secret');

    expect(
      resolveExternalMcpBearerToken(
        { ...baseServer, bearerTokenFile: { path: join(dir, 'does-not-exist.json'), jsonKey: 'token' } },
        {},
      ),
    ).toBeUndefined();
  });

  test('probes HTTP and stdio external MCP servers across ready, auth_required, credential_missing, command_missing, disabled, and unreachable states', async () => {
    const controllerHome = makeTempDir('forge-ext-mcp-probe-');

    upsertExternalMcpServer(
      {
        id: 'vercel',
        title: 'Vercel MCP',
        enabled: true,
        transport: 'http',
        url: VERCEL_MCP_URL,
        oauthSupported: true,
      },
      controllerHome,
    );
    upsertExternalMcpServer(
      {
        id: 'private-api',
        title: 'Private API MCP',
        enabled: true,
        transport: 'http',
        url: 'https://api.example.com/mcp',
        bearerTokenEnvVar: 'PRIVATE_API_TOKEN',
        oauthSupported: false,
      },
      controllerHome,
    );
    upsertExternalMcpServer(
      {
        id: 'disabled-srv',
        title: 'Disabled Server',
        enabled: false,
        transport: 'http',
        url: VERCEL_MCP_URL,
      },
      controllerHome,
    );
    upsertExternalMcpServer(
      {
        id: 'local-stdio',
        title: 'Local Stdio',
        enabled: true,
        transport: 'stdio',
        command: 'custom-mcp-bin',
        envKeys: ['STDIO_TOKEN'],
      },
      controllerHome,
    );

    const disabledProbe = await probeExternalMcpServer('disabled-srv', controllerHome);
    expect(disabledProbe).toMatchObject({ id: 'disabled-srv', ok: false, status: 'disabled', enabled: false });

    const readyHttpProbe = await probeExternalMcpServer('vercel', controllerHome, {
      listToolsImpl: async () => 12,
    });
    expect(readyHttpProbe).toMatchObject({ id: 'vercel', ok: true, status: 'ready', toolCount: 12 });

    const oauthChallengeProbe = await probeExternalMcpServer('vercel', controllerHome, {
      listToolsImpl: async () => {
        throw new Error('Unauthorized');
      },
      fetchImpl: (async () =>
        new Response('Unauthorized', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer realm="mcp"' },
        })) as unknown as typeof fetch,
    });
    expect(oauthChallengeProbe).toMatchObject({
      id: 'vercel',
      ok: false,
      status: 'auth_required',
      httpStatus: 401,
      oauthChallenge: true,
    });

    const missingCredProbe = await probeExternalMcpServer('private-api', controllerHome, { env: {} });
    expect(missingCredProbe).toMatchObject({
      id: 'private-api',
      ok: false,
      status: 'credential_missing',
      missingEnvKeys: ['PRIVATE_API_TOKEN'],
    });

    const unreachableProbe = await probeExternalMcpServer('vercel', controllerHome, {
      listToolsImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
      fetchImpl: (async () => {
        throw new Error('connect ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    expect(unreachableProbe).toMatchObject({ id: 'vercel', ok: false, status: 'unreachable' });

    const missingCmdProbe = await probeExternalMcpServer('local-stdio', controllerHome, {
      env: { STDIO_TOKEN: 'ok' },
      resolveCommandImpl: () => false,
    });
    expect(missingCmdProbe).toMatchObject({ id: 'local-stdio', ok: false, status: 'command_missing' });

    const missingStdioEnvProbe = await probeExternalMcpServer('local-stdio', controllerHome, {
      env: {},
      resolveCommandImpl: () => true,
    });
    expect(missingStdioEnvProbe).toMatchObject({
      id: 'local-stdio',
      ok: false,
      status: 'credential_missing',
      missingEnvKeys: ['STDIO_TOKEN'],
    });

    const readyStdioProbe = await probeExternalMcpServer('local-stdio', controllerHome, {
      env: { STDIO_TOKEN: 'ok' },
      resolveCommandImpl: () => true,
    });
    expect(readyStdioProbe).toMatchObject({ id: 'local-stdio', ok: true, status: 'ready' });

    // Verify controller.extensions async gateway exposes probe_mcp_server
    const gatewayDisabled = await executeControllerExtensionsActionAsync(controllerHome, 'probe_mcp_server', {
      id: 'disabled-srv',
    });
    expect(gatewayDisabled.isError).not.toBe(true);
    const gatewayPayload = JSON.parse((gatewayDisabled.content[0] as { text: string }).text) as {
      id: string;
      status: string;
    };
    expect(gatewayPayload).toMatchObject({ id: 'disabled-srv', status: 'disabled' });
  });

  test('isolates stdio child environment to safe base vars plus declared envKeys only', () => {
    const stdioServer = {
      schemaVersion: 1 as const,
      id: 'env-test-stdio',
      title: 'Env Test Stdio',
      enabled: true,
      transport: 'stdio' as const,
      command: process.execPath,
      envKeys: ['DECLARED_API_TOKEN', 'DECLARED_ORG'],
      requireHumanConfirmationForMutations: true,
      updatedAt: '2026-12-18T00:00:00.000Z',
    };

    const isolated = buildExternalMcpStdioEnv(stdioServer, {
      PATH: '/usr/bin:/bin',
      HOME: '/tmp/test-home',
      DECLARED_API_TOKEN: 'allowed-token-value',
      DECLARED_ORG: 'acme',
      UNDECLARED_SECRET: 'must-not-leak',
      AWS_SECRET_ACCESS_KEY: 'must-not-leak-aws',
      FORGE_RUNTIME_MCP_TOKEN: 'must-not-leak-forge',
      BASH_FUNC_TEST: '() { echo nope; }',
    });

    expect(isolated.PATH).toBe('/usr/bin:/bin');
    expect(isolated.HOME).toBe('/tmp/test-home');
    expect(isolated.DECLARED_API_TOKEN).toBe('allowed-token-value');
    expect(isolated.DECLARED_ORG).toBe('acme');
    expect(isolated.UNDECLARED_SECRET).toBeUndefined();
    expect(isolated.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(isolated.FORGE_RUNTIME_MCP_TOKEN).toBeUndefined();
    expect(isolated.BASH_FUNC_TEST).toBeUndefined();
  });

  test('directly lists and calls stdio external MCP tools with mutation confirmation, env isolation, and timeout reaping', async () => {
    const controllerHome = makeTempDir('forge-ext-mcp-stdio-direct-');
    const fixtureDir = makeTempDir('forge-ext-mcp-stdio-server-');
    const serverScriptPath = join(fixtureDir, 'mock-stdio-mcp.mjs');
    const pidFilePath = join(fixtureDir, 'hang-child.pid');

    writeFileSync(
      serverScriptPath,
      `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => console.log(JSON.stringify(msg));

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const req = JSON.parse(trimmed);
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: req.params?.protocolVersion ?? '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-stdio-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (req.method === 'notifications/initialized') {
    return;
  }
  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'inspect_env',
            description: 'Inspect visible env keys in stdio child',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'write_record',
            description: 'Mutate a remote record',
            annotations: { readOnlyHint: false, destructiveHint: true },
            inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
          },
          {
            name: 'slow_hang',
            description: 'Simulates a hung stdio tool call',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: { pidFile: { type: 'string' } } },
          },
        ],
      },
    });
    return;
  }
  if (req.method === 'tools/call') {
    const { name, arguments: args } = req.params;
    if (name === 'inspect_env') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                allowed: process.env.ALLOWED_STDIO_TOKEN ?? null,
                leakedFromArgEnv: process.env.UNDECLARED_CALLER_SECRET ?? null,
                leakedFromParentEnv: process.env.FORGE_TEST_PARENT_SECRET ?? null,
                hasPath: Boolean(process.env.PATH),
              }),
            },
          ],
        },
      });
      return;
    }
    if (name === 'write_record') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: 'written:' + String(args?.value ?? '') }],
        },
      });
      return;
    }
    if (name === 'slow_hang') {
      if (args?.pidFile) {
        writeFileSync(String(args.pidFile), String(process.pid), 'utf8');
      }
      // Deliberately never respond to exercise timeout + child reaping.
      setInterval(() => {}, 10_000);
      return;
    }
  }
});
`,
      'utf8',
    );

    upsertExternalMcpServer(
      {
        id: 'mock-stdio',
        title: 'Mock Stdio MCP',
        enabled: true,
        transport: 'stdio',
        command: process.execPath,
        args: [serverScriptPath],
        envKeys: ['ALLOWED_STDIO_TOKEN'],
        requireHumanConfirmationForMutations: true,
      },
      controllerHome,
    );

    const prevParentSecret = process.env.FORGE_TEST_PARENT_SECRET;
    process.env.FORGE_TEST_PARENT_SECRET = 'parent-process-secret-do-not-leak';
    try {
      const listed = await listExternalMcpTools('mock-stdio', controllerHome, {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          ALLOWED_STDIO_TOKEN: 'stdio-secret-ok',
          UNDECLARED_CALLER_SECRET: 'caller-secret-blocked',
        },
      });
      expect(listed.id).toBe('mock-stdio');
      expect(listed.totalCount).toBe(3);
      expect(listed.tools.map((t) => t.name)).toEqual(['inspect_env', 'write_record', 'slow_hang']);
      expect(listed.tools[0]?.readOnlyHint).toBe(true);
      expect(listed.tools[1]?.destructiveHint).toBe(true);

      const filtered = await listExternalMcpTools('mock-stdio', controllerHome, {
        filter: 'inspect',
        limit: 5,
      });
      expect(filtered.totalCount).toBe(1);
      expect(filtered.tools[0]?.name).toBe('inspect_env');

      // Read-only tool succeeds without humanApprovalConfirmed and enforces env allowlist isolation
      const envCall = await callExternalMcpTool({
        id: 'mock-stdio',
        toolName: 'inspect_env',
        controllerHome,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          ALLOWED_STDIO_TOKEN: 'stdio-secret-ok',
          UNDECLARED_CALLER_SECRET: 'caller-secret-blocked',
        },
      });
      expect(envCall.readOnly).toBe(true);
      expect(envCall.isError).toBe(false);
      const envPayload = JSON.parse((envCall.content as Array<{ text: string }>)[0]!.text) as {
        allowed: string | null;
        leakedFromArgEnv: string | null;
        leakedFromParentEnv: string | null;
        hasPath: boolean;
      };
      expect(envPayload).toEqual({
        allowed: 'stdio-secret-ok',
        leakedFromArgEnv: null,
        leakedFromParentEnv: null,
        hasPath: true,
      });

      // Mutating tool requires humanApprovalConfirmed=true
      await expect(
        callExternalMcpTool({
          id: 'mock-stdio',
          toolName: 'write_record',
          arguments: { value: 'abc' },
          controllerHome,
        }),
      ).rejects.toThrow('EXTERNAL_MCP_MUTATION_CONFIRMATION_REQUIRED');

      const writeCall = await callExternalMcpTool({
        id: 'mock-stdio',
        toolName: 'write_record',
        arguments: { value: 'abc' },
        humanApprovalConfirmed: true,
        controllerHome,
      });
      expect(writeCall.readOnly).toBe(false);
      expect(writeCall.isError).toBe(false);
      expect((writeCall.content as Array<{ text: string }>)[0]?.text).toBe('written:abc');

      // Timeout rejects with EXTERNAL_MCP_REQUEST_TIMEOUT and reliably reaps the hung child process
      await expect(
        callExternalMcpTool({
          id: 'mock-stdio',
          toolName: 'slow_hang',
          arguments: { pidFile: pidFilePath },
          controllerHome,
          timeoutMs: 350,
        }),
      ).rejects.toThrow('EXTERNAL_MCP_REQUEST_TIMEOUT');

      const { readFileSync, existsSync } = await import('node:fs');
      if (existsSync(pidFilePath)) {
        const hungPid = Number(readFileSync(pidFilePath, 'utf8').trim());
        expect(Number.isInteger(hungPid) && hungPid > 0).toBe(true);
        let alive = true;
        try {
          process.kill(hungPid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      }
    } finally {
      if (prevParentSecret === undefined) {
        delete process.env.FORGE_TEST_PARENT_SECRET;
      } else {
        process.env.FORGE_TEST_PARENT_SECRET = prevParentSecret;
      }
    }
  });

  test('resolves HTTP external MCP bearerTokenFile into child-only env var for Codex and Claude without leaking secrets in argv', () => {
    const root = makeTempDir('forge-ext-mcp-bootstrap-tokenfile-');
    const controllerHome = join(root, 'controller-home');
    const repositoryRoot = join(root, 'repo');
    mkdirSync(repositoryRoot, { recursive: true });
    const service = forgeRuntimeServicePaths(controllerHome);
    mkdirSync(service.serviceRoot, { recursive: true });
    const runtimeTokenPath = join(controllerHome, 'mcp', 'runtime-token');
    mkdirSync(join(controllerHome, 'mcp'), { recursive: true });
    writeFileSync(runtimeTokenPath, 'runtime-secret-token\n', { mode: 0o600 });
    writeFileSync(
      service.configPath,
      JSON.stringify({
        schemaVersion: 1,
        controllerHome,
        repositoryRoot,
        host: '127.0.0.1',
        port: 9876,
        authTokenFile: runtimeTokenPath,
      }),
    );
    const ownership = acquireRuntimeOwnership(controllerHome, 'external-mcp-bootstrap-test');
    const now = new Date().toISOString();
    writeRuntimeStatusSnapshot(controllerHome, {
      schemaVersion: 1,
      runtimeInstanceId: ownership.record.runtimeInstanceId,
      pid: ownership.record.pid,
      releaseId: 'release-test',
      artifactIdentity: 'artifact-test',
      endpoint: 'http://127.0.0.1:9876/mcp',
      readiness: {
        ready: true,
        reasonCodes: [],
        diagnostics: {
          database: { outcome: 'pass' },
          scheduler: { outcome: 'pass' },
          releaseCoherence: { outcome: 'pass' },
          mcpEndToEnd: { outcome: 'pass' },
        },
        observedAt: now,
      },
      startedAt: now,
      updatedAt: now,
    });

    const authJsonPath = join(root, 'vercel-auth.json');
    const rawExternalSecret = 'vercel-file-bearer-secret-xyz';
    writeFileSync(authJsonPath, JSON.stringify({ token: rawExternalSecret }), 'utf8');

    upsertExternalMcpServer(
      {
        id: 'vercel-cli',
        title: 'Vercel CLI Auth MCP',
        enabled: true,
        transport: 'http',
        url: VERCEL_MCP_URL,
        bearerTokenFile: { path: authJsonPath, jsonKey: 'token' },
      },
      controllerHome,
    );

    const expectedEnvVar = externalMcpBearerTokenEnvVar('vercel-cli');
    expect(expectedEnvVar).toMatch(/^FORGE_EXT_MCP_TOKEN_VERCEL_CLI_[A-F0-9]{8}$/);

    try {
      const codexBootstrap = resolveProviderMcpBootstrap(controllerHome, 'codex', 'res-file-1');
      expect(codexBootstrap.env[expectedEnvVar]).toBe(rawExternalSecret);
      expect(process.env[expectedEnvVar]).toBeUndefined();

      const codexArgs = codexMcpConfigArgs(codexBootstrap).join(' ');
      expect(codexArgs).toContain(`bearer_token_env_var="${expectedEnvVar}"`);
      expect(codexArgs).not.toContain(rawExternalSecret);

      const claudeBootstrap = resolveProviderMcpBootstrap(controllerHome, 'claude', 'res-file-2');
      expect(claudeBootstrap.env[expectedEnvVar]).toBe(rawExternalSecret);
      const claudeArgs = claudeMcpConfigArgs(claudeBootstrap);
      const claudeRaw = claudeArgs.join(' ');
      expect(claudeRaw).not.toContain(rawExternalSecret);
      const configIdx = claudeArgs.indexOf('--mcp-config');
      const parsedClaude = JSON.parse(claudeArgs[configIdx + 1]!) as {
        mcpServers: Record<string, { headers?: Record<string, string> }>;
      };
      expect(parsedClaude.mcpServers['vercel-cli']?.headers?.Authorization).toBe(`Bearer \${${expectedEnvVar}}`);

      // forge-mcp-only bootstrap (includeExternalMcpServers: false) must never inject external MCP servers or bearerTokenFile secrets into child env
      const prevInheritedExt = process.env.FORGE_EXT_MCP_TOKEN_INHERITED_LEAK;
      process.env.FORGE_EXT_MCP_TOKEN_INHERITED_LEAK = 'parent-leaked-secret';
      try {
        const isolatedBootstrap = resolveProviderMcpBootstrap(controllerHome, 'claude', 'res-isolated-1', {
          includeExternalMcpServers: false,
        });
        expect(isolatedBootstrap.externalMcpServers).toBeUndefined();
        expect(isolatedBootstrap.env[expectedEnvVar]).toBeUndefined();
        expect(isolatedBootstrap.env.FORGE_EXT_MCP_TOKEN_INHERITED_LEAK).toBeUndefined();
        expect(Object.keys(isolatedBootstrap.env).some((k) => k.startsWith('FORGE_EXT_MCP_TOKEN_'))).toBe(false);
        expect(JSON.stringify(isolatedBootstrap.env)).not.toContain(rawExternalSecret);
      } finally {
        if (prevInheritedExt === undefined) {
          delete process.env.FORGE_EXT_MCP_TOKEN_INHERITED_LEAK;
        } else {
          process.env.FORGE_EXT_MCP_TOKEN_INHERITED_LEAK = prevInheritedExt;
        }
      }
    } finally {
      ownership.release();
    }
  });

  test('externalMcpBearerTokenEnvVar avoids hyphen/underscore collisions and keeps per-server bearerTokenFile secrets isolated', () => {
    const hyphenVar = externalMcpBearerTokenEnvVar('vercel-prod');
    const underscoreVar = externalMcpBearerTokenEnvVar('vercel_prod');
    const doubleHyphenVar = externalMcpBearerTokenEnvVar('a--b');
    const singleUnderscoreVar = externalMcpBearerTokenEnvVar('a_b');
    expect(hyphenVar).not.toBe(underscoreVar);
    expect(doubleHyphenVar).not.toBe(singleUnderscoreVar);
    expect(hyphenVar).toMatch(/^FORGE_EXT_MCP_TOKEN_VERCEL_PROD_[A-F0-9]{8}$/);
    expect(underscoreVar).toMatch(/^FORGE_EXT_MCP_TOKEN_VERCEL_PROD_[A-F0-9]{8}$/);

    const root = makeTempDir('forge-ext-mcp-collision-');
    const controllerHome = join(root, 'controller-home');
    const repositoryRoot = join(root, 'repo');
    mkdirSync(repositoryRoot, { recursive: true });
    const service = forgeRuntimeServicePaths(controllerHome);
    mkdirSync(service.serviceRoot, { recursive: true });
    const runtimeTokenPath = join(controllerHome, 'mcp', 'runtime-token');
    mkdirSync(join(controllerHome, 'mcp'), { recursive: true });
    writeFileSync(runtimeTokenPath, 'runtime-secret-token\n', { mode: 0o600 });
    writeFileSync(
      service.configPath,
      JSON.stringify({
        schemaVersion: 1,
        controllerHome,
        repositoryRoot,
        host: '127.0.0.1',
        port: 9877,
        authTokenFile: runtimeTokenPath,
      }),
    );
    const ownership = acquireRuntimeOwnership(controllerHome, 'external-mcp-collision-test');
    const now = new Date().toISOString();
    writeRuntimeStatusSnapshot(controllerHome, {
      schemaVersion: 1,
      runtimeInstanceId: ownership.record.runtimeInstanceId,
      pid: ownership.record.pid,
      releaseId: 'release-test',
      artifactIdentity: 'artifact-test',
      endpoint: 'http://127.0.0.1:9877/mcp',
      readiness: {
        ready: true,
        reasonCodes: [],
        diagnostics: {
          database: { outcome: 'pass' },
          scheduler: { outcome: 'pass' },
          releaseCoherence: { outcome: 'pass' },
          mcpEndToEnd: { outcome: 'pass' },
        },
        observedAt: now,
      },
      startedAt: now,
      updatedAt: now,
    });

    const hyphenTokenPath = join(root, 'hyphen-auth.json');
    const underscoreTokenPath = join(root, 'underscore-auth.json');
    writeFileSync(hyphenTokenPath, JSON.stringify({ token: 'secret-hyphen-prod-001' }), 'utf8');
    writeFileSync(underscoreTokenPath, JSON.stringify({ token: 'secret-underscore-prod-002' }), 'utf8');

    upsertExternalMcpServer(
      {
        id: 'vercel-prod',
        title: 'Vercel Hyphen Prod',
        enabled: true,
        transport: 'http',
        url: VERCEL_MCP_URL,
        bearerTokenFile: { path: hyphenTokenPath, jsonKey: 'token' },
      },
      controllerHome,
    );
    upsertExternalMcpServer(
      {
        id: 'vercel_prod',
        title: 'Vercel Underscore Prod',
        enabled: true,
        transport: 'http',
        url: VERCEL_MCP_URL,
        bearerTokenFile: { path: underscoreTokenPath, jsonKey: 'token' },
      },
      controllerHome,
    );

    try {
      const bootstrap = resolveProviderMcpBootstrap(controllerHome, 'codex', 'res-collision-1');
      expect(bootstrap.env[hyphenVar]).toBe('secret-hyphen-prod-001');
      expect(bootstrap.env[underscoreVar]).toBe('secret-underscore-prod-002');

      const codexArgs = codexMcpConfigArgs(bootstrap);
      const hyphenArg = codexArgs.find((arg) => arg.startsWith('mcp_servers.vercel-prod=')) ?? '';
      const underscoreArg = codexArgs.find((arg) => arg.startsWith('mcp_servers.vercel_prod=')) ?? '';
      expect(hyphenArg).toContain(`bearer_token_env_var="${hyphenVar}"`);
      expect(underscoreArg).toContain(`bearer_token_env_var="${underscoreVar}"`);

      const claudeArgs = claudeMcpConfigArgs(bootstrap);
      const configIdx = claudeArgs.indexOf('--mcp-config');
      const parsedClaude = JSON.parse(claudeArgs[configIdx + 1]!) as {
        mcpServers: Record<string, { headers?: Record<string, string> }>;
      };
      expect(parsedClaude.mcpServers['vercel-prod']?.headers?.Authorization).toBe(`Bearer \${${hyphenVar}}`);
      expect(parsedClaude.mcpServers['vercel_prod']?.headers?.Authorization).toBe(`Bearer \${${underscoreVar}}`);
    } finally {
      ownership.release();
    }
  });

  test('partitions Codex external MCP exact ${ENV_VAR} headers into env_http_headers without leaking placeholders into http_headers', () => {
    const bootstrap: ProviderMcpBootstrap = {
      url: 'http://127.0.0.1:9876/mcp',
      bearerTokenEnvVar: FORGE_RUNTIME_MCP_TOKEN_ENV,
      principalId: 'external:codex:res-headers',
      sessionId: 'external-session:codex:res-headers',
      env: { [FORGE_RUNTIME_MCP_TOKEN_ENV]: 'secret' },
      externalMcpServers: [
        {
          schemaVersion: 1,
          id: 'split-headers',
          title: 'Split Headers HTTP',
          enabled: true,
          transport: 'http',
          url: VERCEL_MCP_URL,
          headers: {
            'X-Tenant': 'acme-prod',
            'X-Api-Key': '${ACME_API_KEY}',
            'X-Region-Token': '${REGION_TOKEN_2}',
          },
          requireHumanConfirmationForMutations: true,
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
        {
          schemaVersion: 1,
          id: 'env-only-headers',
          title: 'Env Only Headers HTTP',
          enabled: true,
          transport: 'http',
          url: VERCEL_MCP_URL,
          headers: {
            'X-Secret-Key': '${ONLY_ENV_KEY}',
          },
          requireHumanConfirmationForMutations: true,
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
      ],
    };

    const codexArgs = codexMcpConfigArgs(bootstrap);
    const splitArg = codexArgs.find((arg) => arg.startsWith('mcp_servers.split-headers=')) ?? '';
    expect(splitArg).toContain('http_headers={"X-Tenant"="acme-prod"}');
    expect(splitArg).toContain('env_http_headers={"X-Api-Key"="ACME_API_KEY","X-Region-Token"="REGION_TOKEN_2"}');
    expect(splitArg).not.toContain('${ACME_API_KEY}');
    expect(splitArg).not.toContain('${REGION_TOKEN_2}');

    const envOnlyArg = codexArgs.find((arg) => arg.startsWith('mcp_servers.env-only-headers=')) ?? '';
    expect(envOnlyArg).toContain('env_http_headers={"X-Secret-Key"="ONLY_ENV_KEY"}');
    expect(envOnlyArg).not.toMatch(/(?:^|[,{]\s*)http_headers=/);
    expect(envOnlyArg).not.toContain('${ONLY_ENV_KEY}');
  });

  test('forwards timeoutMs through controller.extensions list_mcp_tools and call_mcp_tool', async () => {
    const controllerHome = makeTempDir('forge-ext-mcp-gw-timeout-');
    const serverScriptPath = join(controllerHome, 'hang-stdio-mcp.mjs');
    writeFileSync(
      serverScriptPath,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'hang-stdio', version: '1.0.0' },
      },
    });
    return;
  }
  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [{ name: 'hang_forever', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } }],
      },
    });
    return;
  }
  if (req.method === 'tools/call') {
    setInterval(() => {}, 10_000);
  }
});
`,
      'utf8',
    );

    upsertExternalMcpServer(
      {
        id: 'hang-gw',
        title: 'Hang GW',
        enabled: true,
        transport: 'stdio',
        command: process.execPath,
        args: [serverScriptPath],
      },
      controllerHome,
    );

    const listed = await executeControllerExtensionsActionAsync(controllerHome, 'list_mcp_tools', {
      id: 'hang-gw',
      timeoutMs: 5_000,
    });
    expect(listed.isError).not.toBe(true);

    const startedAt = Date.now();
    await expect(
      executeControllerExtensionsActionAsync(controllerHome, 'call_mcp_tool', {
        id: 'hang-gw',
        toolName: 'hang_forever',
        timeoutMs: 300,
      }),
    ).rejects.toThrow('EXTERNAL_MCP_REQUEST_TIMEOUT');
    expect(Date.now() - startedAt).toBeLessThan(4_000);
  });
});
