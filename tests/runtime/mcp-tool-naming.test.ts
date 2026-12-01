import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import {
  applyMcpToolNamePrefix,
  applyMcpToolNaming,
  resolveMcpToolNamingConfig,
  stripMcpToolNamePrefix,
} from '../../adapters/mcp/tool-naming';
import {
  clearControllerExposureCacheForTest,
  controllerExposureSnapshot,
  controllerToolSurfaceStatus,
  isControllerToolExposed,
} from '../../adapters/mcp/toolset';
import {
  canonicalRuntimeToolCallIsReplaySafe,
  createForgeMcpServerFromContext,
  createMcpToolContext,
} from '../../adapters/mcp/server';

const tempDirs: string[] = [];
const originalEnv = {
  FORGE_MCP_TOOL_PREFIX: process.env.FORGE_MCP_TOOL_PREFIX,
  FORGE_MCP_ENV: process.env.FORGE_MCP_ENV,
  FORGE_MCP_TOOL_DESCRIPTION_PREFIX: process.env.FORGE_MCP_TOOL_DESCRIPTION_PREFIX,
};

function restoreEnv() {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  clearControllerExposureCacheForTest();
}

function makeTempControllerHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mcp-naming-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  restoreEnv();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('MCP tool naming by environment', () => {
  it('leaves tool names and descriptions untouched when env vars are unset', () => {
    delete process.env.FORGE_MCP_TOOL_PREFIX;
    delete process.env.FORGE_MCP_ENV;
    delete process.env.FORGE_MCP_TOOL_DESCRIPTION_PREFIX;
    clearControllerExposureCacheForTest();

    const config = resolveMcpToolNamingConfig({});
    expect(config).toEqual({ prefix: '', environment: '', descriptionPrefix: '' });
    expect(applyMcpToolNamePrefix('execute_command', config)).toBe('execute_command');
    expect(stripMcpToolNamePrefix('execute_command', config)).toBe('execute_command');

    const controllerHome = makeTempControllerHome();
    const ctx = createMcpToolContext({ controllerHome });
    const status = controllerToolSurfaceStatus(ctx);
    expect(status.ready).toBe(true);
    expect(status.expectedToolNames).toContain('execute_command');
    expect(status.expectedToolNames).toContain('rh_status');
  });

  it('applies prefix and WSL boundary description when FORGE_MCP_TOOL_PREFIX and FORGE_MCP_ENV are set', () => {
    process.env.FORGE_MCP_TOOL_PREFIX = 'wsl_';
    process.env.FORGE_MCP_ENV = 'wsl';
    delete process.env.FORGE_MCP_TOOL_DESCRIPTION_PREFIX;
    clearControllerExposureCacheForTest();

    const controllerHome = makeTempControllerHome();
    const ctx = createMcpToolContext({ controllerHome });
    const snapshot = controllerExposureSnapshot(ctx);

    expect(snapshot.ready).toBe(true);
    expect(snapshot.missingToolNames).toEqual([]);
    expect(snapshot.unexpectedToolNames).toEqual([]);
    expect(snapshot.duplicateToolNames).toEqual([]);
    expect(snapshot.actualToolNames.every((name) => name.startsWith('wsl_'))).toBe(true);
    expect(isControllerToolExposed(ctx, 'wsl_execute_command')).toBe(true);
    expect(isControllerToolExposed(ctx, 'execute_command')).toBe(false);

    const execDef = snapshot.definitions.find((tool) => tool.name === 'wsl_execute_command');
    expect(execDef?.description?.startsWith('[Forge WSL / Linux-WSL - SECONDARY]')).toBe(true);

    const facadeInventory = snapshot.inventory.find((item) => item.name === 'wsl_rh_status');
    expect(facadeInventory?.capability).toBe('facade');
    expect(facadeInventory?.exposedVia).toBe('facade');

    expect(canonicalRuntimeToolCallIsReplaySafe('wsl_execute_command', { request_id: 'req-1' })).toBe(true);
    expect(canonicalRuntimeToolCallIsReplaySafe('wsl_rh_status', { request_id: 'req-1' })).toBe(false);
  });

  it('supports custom description prefix override and idempotent naming', () => {
    const config = resolveMcpToolNamingConfig({
      FORGE_MCP_TOOL_PREFIX: 'mac_',
      FORGE_MCP_ENV: 'mac',
      FORGE_MCP_TOOL_DESCRIPTION_PREFIX: '[MAC PRIMARY]',
    });
    const once = applyMcpToolNaming({ name: 'rh_status', description: 'Check status.', inputSchema: { type: 'object' } }, config);
    const twice = applyMcpToolNaming(once, config);
    expect(once.name).toBe('mac_rh_status');
    expect(once.description).toBe('[MAC PRIMARY] Check status.');
    expect(twice).toEqual(once);
  });

  it('lists prefixed tools and strips prefix before executing tools/call', async () => {
    process.env.FORGE_MCP_TOOL_PREFIX = 'wsl_';
    process.env.FORGE_MCP_ENV = 'wsl';
    clearControllerExposureCacheForTest();

    const controllerHome = makeTempControllerHome();
    const ctx = createMcpToolContext({ controllerHome });
    const server = createForgeMcpServerFromContext(ctx);
    const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listResult = await client.listTools();
      const toolNames = listResult.tools.map((t) => t.name);
      expect(toolNames).toContain('wsl_repository_list');
      expect(toolNames).toContain('wsl_rh_access');
      expect(toolNames).not.toContain('repository_list');

      const callResult = await client.callTool({
        name: 'wsl_repository_list',
        arguments: {},
      });
      expect(callResult.isError).not.toBe(true);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
  it('reads persisted naming.json under FORGE_CONTROLLER_HOME and allows env overrides', () => {
    const controllerHome = makeTempControllerHome();
    fs.mkdirSync(path.join(controllerHome, 'mcp'), { recursive: true });
    fs.writeFileSync(
      path.join(controllerHome, 'mcp', 'naming.json'),
      JSON.stringify({ env: 'mac', toolPrefix: 'mac_' }),
      'utf8',
    );

    const fromFile = resolveMcpToolNamingConfig({ FORGE_CONTROLLER_HOME: controllerHome });
    expect(fromFile.prefix).toBe('mac_');
    expect(fromFile.environment).toBe('mac');
    expect(fromFile.descriptionPrefix.startsWith('[Forge Mac / macOS - PRIMARY]')).toBe(true);

    const overridden = resolveMcpToolNamingConfig({
      FORGE_CONTROLLER_HOME: controllerHome,
      FORGE_MCP_ENV: 'wsl',
      FORGE_MCP_TOOL_PREFIX: 'wsl_',
    });
    expect(overridden.prefix).toBe('wsl_');
    expect(overridden.environment).toBe('wsl');
    expect(overridden.descriptionPrefix.startsWith('[Forge WSL / Linux-WSL - SECONDARY]')).toBe(true);
  });
});
