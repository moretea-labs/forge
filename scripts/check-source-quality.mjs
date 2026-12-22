#!/usr/bin/env bun
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  committedSourceCandidate,
  materializeCommittedSourceCandidate,
  materializeWorkspaceTypeScriptCandidate,
} from './testing/source-quality-candidate.ts';
import { fileURLToPath } from 'node:url';
import { collectChangedPaths, existingChangedFiles, workspaceValidationPaths } from './testing/test-governance.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const baseRef = process.env.TEST_BASE_REF?.trim();
// Publication of an already-committed main candidate checks Git objects at the
// pinned revision, not uncommitted edits by other Writers. Pre-commit/local
// checks still inspect the actual working source.
const committedMode = Boolean(baseRef && process.env.FORGE_CHECK_SOURCE_QUALITY_MODE === 'committed');
const candidate = committedMode
  ? committedSourceCandidate(ROOT, baseRef, process.env.FORGE_CHECK_CANDIDATE_SHA || 'HEAD')
  : undefined;
const workspacePaths = candidate ? undefined : workspaceValidationPaths(ROOT);
const changed = new Set(
  candidate?.paths ??
    collectChangedPaths(ROOT, {
      ...(baseRef ? { baseRef } : {}),
      explicit: workspacePaths,
      includeWorkspaceChanges: workspacePaths === undefined,
    }),
);
if (changed.size === 0 && !baseRef) {
  const lastCommitPaths = execFileSync('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  for (const path of lastCommitPaths.split(String.fromCharCode(0))) {
    if (path) changed.add(path);
  }
}

const sourcePaths = (candidate ? [...changed] : existingChangedFiles(ROOT, changed))
  .filter((path) => /\.(?:[cm]?[jt]sx?|jsonc?|json5|css|html|graphql|swift|rs|sh|bash|zsh)$/i.test(path))
  .filter(
    (path) => !/(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|bun\.lock|bun\.lockb|pnpm-lock\.yaml)$/i.test(path),
  )
  .sort();

if (sourcePaths.length === 0) {
  console.log('[source-quality] no changed source files; skipped');
  process.exit(0);
}

const checkRoot = candidate
  ? materializeCommittedSourceCandidate(ROOT, candidate.revision, sourcePaths)
  : workspacePaths
    ? materializeWorkspaceTypeScriptCandidate(ROOT, workspacePaths)
    : ROOT;
const biomeFiles = sourcePaths.filter((path) => /\.(?:[cm]?[jt]sx?|jsonc?|json5|css|html|graphql)$/i.test(path));
// These paths already had formatter debt on the base revision. Reformatting
// whole legacy files during an unrelated feature delivery creates thousands of
// lines of mechanical churn. Keep Biome lint/complexity active on them; require
// format + lint for new files and files that already meet the formatting baseline.
// The JSON test manifest has its own schema/manifest validation.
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
const strictBiomeFiles = biomeFiles.filter((path) => !legacyBiomeFormatPaths.has(path));
const legacyBiomeLintFiles = biomeFiles.filter(
  (path) => legacyBiomeFormatPaths.has(path) && /\.(?:[cm]?[jt]sx?)$/i.test(path),
);
const swiftFiles = sourcePaths.filter((path) => path.endsWith('.swift'));
const rustFiles = sourcePaths.filter((path) => path.endsWith('.rs'));
const shellFiles = sourcePaths.filter((path) => /\.(?:sh|bash|zsh)$/i.test(path));
const failures = [];

function runTool(label, command, args, stdio = 'inherit') {
  const result = spawnSync(command, args, { cwd: checkRoot, stdio });
  if (result.error) {
    console.error('[source-quality] BLOCKED: ' + label + ' could not run: ' + result.error.message);
    failures.push(label);
    return;
  }
  if (result.status !== 0) failures.push(label);
}

if (biomeFiles.length > 0) {
  const biomePackage = resolve(ROOT, 'node_modules', '@biomejs', 'biome', 'package.json');
  if (!existsSync(biomePackage)) {
    console.error('[source-quality] BLOCKED: pinned @biomejs/biome dev dependency is not installed');
    failures.push('Biome');
  } else {
    const biomeCommand = candidate ? resolve(ROOT, 'node_modules', '.bin', 'biome') : 'bun';
    const biomePrefix = candidate ? [] : ['x', 'biome'];
    if (strictBiomeFiles.length > 0) {
      runTool('Biome format/lint/complexity', biomeCommand, [
        ...biomePrefix,
        'ci',
        '--vcs-enabled=false',
        '--reporter=summary',
        ...strictBiomeFiles,
      ]);
    }
    if (legacyBiomeLintFiles.length > 0) {
      runTool('Biome lint/complexity (legacy format baseline)', biomeCommand, [
        ...biomePrefix,
        'lint',
        '--vcs-enabled=false',
        '--reporter=summary',
        ...legacyBiomeLintFiles,
      ]);
    }
  }
}

// These desktop Swift files predate a swift-format baseline. Their large
// existing indentation/spacing debt is not an authorization for an unrelated
// whole-file rewrite. Mechanical shell splits keep the same parse-only gate.
// Require syntax parsing here; other Swift sources still use strict formatting.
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
if (swiftFiles.length > 0) {
  const strictSwiftFiles = swiftFiles.filter((path) => !legacySwiftPaths.has(path));
  const legacySwiftFiles = swiftFiles.filter((path) => legacySwiftPaths.has(path));
  const onMac = process.platform === 'darwin';
  if (strictSwiftFiles.length > 0) {
    // Ubuntu runner Swift 6 exposes the formatter as `swift format`, while
    // Xcode resolves the same tool through `xcrun swift-format` on macOS.
    runTool('Swift formatting', onMac ? 'xcrun' : 'swift', [
      ...(onMac ? ['swift-format'] : ['format']),
      'lint',
      '--strict',
      ...strictSwiftFiles,
    ]);
  }
  for (const path of legacySwiftFiles) {
    runTool('Legacy Swift syntax', onMac ? 'xcrun' : 'swiftc', [
      ...(onMac ? ['swiftc'] : []),
      '-frontend',
      '-parse',
      path,
    ]);
  }
}

if (rustFiles.length > 0) {
  // The desktop crate declares edition 2021. Raw rustfmt otherwise defaults to
  // Rust 2015 and rejects valid async syntax on Linux CI.
  // These desktop Rust files predate a rustfmt baseline: full reformatting
  // adds hundreds of lines that exceed the architecture-fitness line ratchet.
  // Verify syntax parsing here; all other Rust files (including new modules)
  // retain strict rustfmt --check enforcement.
  const legacyRustFormatPaths = new Set([
    'apps/desktop-native/bridge/src/main.rs',
    'apps/desktop-native/bridge/src/codex_turn.rs',
    'apps/desktop-native/bridge/src/local_api_turn.rs',
    'apps/desktop-native/bridge/src/local_tool_harness.rs',
  ]);
  const strictRustFiles = rustFiles.filter((path) => !legacyRustFormatPaths.has(path));
  const legacyRustFiles = rustFiles.filter((path) => legacyRustFormatPaths.has(path));
  if (strictRustFiles.length > 0) {
    runTool('Rust formatting', 'rustfmt', [
      '--edition',
      '2021',
      '--config',
      'skip_children=true',
      '--check',
      ...strictRustFiles,
    ]);
  }
  for (const legacyRustFile of legacyRustFiles) {
    runTool(
      'Rust parsing',
      'rustfmt',
      ['--edition', '2021', '--config', 'skip_children=true', '--emit', 'stdout', '--quiet', legacyRustFile],
      ['ignore', 'ignore', 'inherit'],
    );
  }
}

if (shellFiles.length > 0) {
  runTool('Shell formatting', 'shfmt', ['-d', '-i', '2', ...shellFiles]);
  runTool('ShellCheck', 'shellcheck', ['--severity=style', ...shellFiles]);
}

if (checkRoot !== ROOT) rmSync(checkRoot, { recursive: true, force: true });
if (failures.length > 0) {
  console.error('[source-quality] FAILED: ' + failures.join(', '));
  process.exitCode = 1;
} else {
  console.log(
    '[source-quality] PASS (' +
      sourcePaths.length +
      ' changed source files' +
      (candidate ? ` at committed ${candidate.revision.slice(0, 12)}` : '') +
      ')',
  );
}
