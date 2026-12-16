#!/usr/bin/env bun
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectChangedPaths, existingChangedFiles } from './testing/test-governance.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const baseRef = process.env.TEST_BASE_REF?.trim() || 'origin/main';

const changed = new Set(collectChangedPaths(ROOT, { baseRef, includeWorkspaceChanges: true }));
if (changed.size === 0) {
  const lastCommitPaths = execFileSync('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  for (const path of lastCommitPaths.split(String.fromCharCode(0))) {
    if (path) changed.add(path);
  }
}

const sourcePaths = existingChangedFiles(ROOT, changed)
  .filter((path) => /\.(?:[cm]?[jt]sx?|jsonc?|json5|css|html|graphql|swift|rs|sh|bash|zsh)$/i.test(path))
  .filter(
    (path) => !/(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|bun\.lock|bun\.lockb|pnpm-lock\.yaml)$/i.test(path),
  )
  .sort();

if (sourcePaths.length === 0) {
  console.log('[format-changed] no changed source files');
  process.exit(0);
}

const legacyBiomeFormatPaths = new Set([
  'adapters/mcp/runtime-gateway/runtime-tool-definitions.ts',
  'src/runtime/control-plane/facade/capability-registry.ts',
  'src/runtime/plugins/app-store-connect-adapter.ts',
  'src/runtime/plugins/computer-registration.ts',
  'src/runtime/plugins/github-client.ts',
  'src/runtime/plugins/gmail-adapter.ts',
  'src/runtime/plugins/google-calendar-adapter.ts',
  'src/runtime/plugins/google-tasks-adapter.ts',
  'src/runtime/plugins/ios-adapter.ts',
  'src/runtime/plugins/ios-physical-device.ts',
  'src/runtime/safe-tooling/ios-development.ts',
  'tests/runtime/app-store-connect-plugin.test.ts',
  'tests/runtime/autopilot-runtime.test.ts',
  'tests/test-manifest.v1.json',
]);

const legacySwiftPaths = new Set([
  'apps/desktop-native/Sources/ForgeNative/ForgeNativeApp.swift',
  'apps/desktop-native/Sources/ForgeNative/ForgeClientShell.swift',
  'apps/desktop-native/Sources/ForgeNative/ForgeClientSidebar.swift',
  'apps/desktop-native/Sources/ForgeNative/AgentWorkbenchViews.swift',
  'apps/desktop-native/Sources/ForgeNative/SettingsPaneView.swift',
  'apps/desktop-native/Sources/ForgeNative/ForgeClientUtilityPanes.swift',
  'apps/desktop-native/Sources/ForgeNative/ZenModeView.swift',
  'apps/desktop-native/Tests/ForgeNativeTests/NativeWorkspaceTests.swift',
]);

const biomeFiles = sourcePaths.filter(
  (path) => /\.(?:[cm]?[jt]sx?|jsonc?|json5|css|html|graphql)$/i.test(path) && !legacyBiomeFormatPaths.has(path),
);
const swiftFiles = sourcePaths.filter((path) => path.endsWith('.swift') && !legacySwiftPaths.has(path));
const rustFiles = sourcePaths.filter(
  (path) => path.endsWith('.rs') && path !== 'apps/desktop-native/bridge/src/main.rs',
);
const shellFiles = sourcePaths.filter((path) => /\.(?:sh|bash|zsh)$/i.test(path));

function runFormat(label, command, args) {
  console.log(`[format-changed] ${label} (${args.length} args)`);
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' });
  if (result.error) {
    console.error(`[format-changed] WARN: ${label} unavailable: ${result.error.message}`);
    return false;
  }
  return result.status === 0;
}

if (biomeFiles.length > 0 && existsSync(resolve(ROOT, 'node_modules', '@biomejs', 'biome', 'package.json'))) {
  runFormat('Biome format', 'bun', ['x', 'biome', 'format', '--write', '--vcs-enabled=false', ...biomeFiles]);
}
if (swiftFiles.length > 0) {
  const onMac = process.platform === 'darwin';
  runFormat('Swift format', onMac ? 'xcrun' : 'swift', [
    ...(onMac ? ['swift-format'] : ['format']),
    'format',
    '-i',
    ...swiftFiles,
  ]);
}
if (rustFiles.length > 0) {
  runFormat('Rust format', 'rustfmt', ['--edition', '2021', '--config', 'skip_children=true', ...rustFiles]);
}
if (shellFiles.length > 0) {
  runFormat('Shell format', 'shfmt', ['-w', '-i', '2', ...shellFiles]);
}

console.log(`[format-changed] done (${sourcePaths.length} changed source files inspected)`);
