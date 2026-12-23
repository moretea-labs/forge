import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveLocalBridgeSurface } from '../../src/runtime/diagnostics/local-bridge-surface';

test('resolveLocalBridgeSurface returns none fallback when mcp.runtime.json and mcp.local.json are missing', () => {
  const home = mkdtempSync(join(tmpdir(), 'forge-lbs-missing-'));
  try {
    const surface = resolveLocalBridgeSurface({
      controllerHome: home,
      repoRoot: home,
      allowProcessScan: false,
    });
    expect(surface.mode).toBe('unknown');
    expect(surface.enabled).toBe(false);
    expect(surface.requiredForReadiness).toBe(false);
    expect(surface.source).toBe('none');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('resolveLocalBridgeSurface falls back to mcp.local.json when mcp.runtime.json is absent', () => {
  const home = mkdtempSync(join(tmpdir(), 'forge-lbs-config-'));
  try {
    const mcpDir = join(home, 'mcp');
    mkdirSync(mcpDir, { recursive: true });
    writeFileSync(
      join(mcpDir, 'mcp.local.json'),
      JSON.stringify({ localController: { enabled: true, mode: 'standalone', host: '127.0.0.1', port: 9123 } }),
      'utf8',
    );
    const surface = resolveLocalBridgeSurface({
      controllerHome: home,
      repoRoot: home,
      allowProcessScan: false,
    });
    expect(surface.mode).toBe('standalone');
    expect(surface.enabled).toBe(true);
    expect(surface.endpoint).toBe('http://127.0.0.1:9123/');
    expect(surface.source).toBe('service-config');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
