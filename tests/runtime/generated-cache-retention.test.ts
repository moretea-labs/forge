import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  cleanupControllerHomeBrowserArtifacts,
  cleanupDeveloperAndForgeResources,
  cleanupGeneratedRepositoryCaches,
  cleanupGeneratedRepositoryCheckoutCaches,
  cleanupReleasableIosTestEvidence,
  inspectRepositoryIosTestEvidence,
  iosTestEvidenceResourceId,
  recordIosTestEvidenceOwner,
  recordProcessXcodeTestEvidenceOwner,
} from '../../src/runtime/control-plane/generated-cache-retention';
import { assertNoUnmanagedSimulatorMutation } from '../../src/runtime/repositories/command-scope';
import {
  getOwnedResource,
  markOwnedResourceRetained,
  recordOwnedResource,
} from '../../packages/kernel/identity/api/index';
import { stableCheckoutId } from '../../src/core/repository/identity';

import { planSchedulerPeriodicMaintenance } from '../../src/runtime/control-plane/global-scheduler/maintenance';

const roots: string[] = [];

function xcodeCache(path: string): void {
  mkdirSync(join(path, 'Build'), { recursive: true });
  writeFileSync(join(path, 'info.plist'), 'Xcode cache identity');
  writeFileSync(join(path, 'Build', 'cache.bin'), 'rebuildable');
  age(join(path, 'Build'));
}

function repository(): string {
  const root = mkdtempSync(join(tmpdir(), 'forge-generated-cache-retention-'));
  roots.push(root);
  execFileSync('git', ['init', '-q', root]);
  return root;
}

function controllerHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'forge-generated-cache-owner-'));
  roots.push(home);
  return home;
}

function registeredCheckout(
  repoId: string,
  localRoot: string,
  lifecycle: 'active' | 'removed' | 'archived' = 'active',
) {
  const canonicalRoot = realpathSync(localRoot);
  return { checkoutId: stableCheckoutId(repoId, canonicalRoot), localRoot, canonicalRoot, worktree: true, lifecycle };
}

function repositoryRootSet(canonicalRoot: string, checkouts: ReturnType<typeof registeredCheckout>[]) {
  return { repoId: 'test-repo', canonicalRoot: realpathSync(canonicalRoot), checkouts };
}

function age(path: string): void {
  const old = new Date('2026-08-24T00:00:00.000Z');
  utimesSync(path, old, old);
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('generated repository cache retention', () => {
  test('removes stale caches and browser artifacts only from Forge-owned namespaces while preserving recent and tracked content', () => {
    const root = repository();
    const stale = join(root, '.repo-harness', 'old-run', 'custom-preview');
    const active = join(root, '.ai', 'harness', 'deriveddata-active');
    const tracked = join(root, '.forge', 'ios', 'DerivedData', 'tracked-build');
    const staleUpload = join(root, '.forge', 'browser', 'uploads', 'stale.zip');
    const staleScreenshot = join(root, '.forge', 'browser', 'screenshots', 'stale.png');
    const recentScreenshot = join(root, '.forge', 'browser', 'screenshots', 'recent.png');
    const trackedScreenshot = join(root, '.forge', 'browser', 'screenshots', 'tracked.png');
    const resultBundle = join(stale, 'Logs', 'Test', 'result.xcresult');
    const dependencies = join(stale, 'SourcePackages');
    const unknown = join(root, '.repo-harness', 'DerivedData-unknown');
    mkdirSync(unknown, { recursive: true });
    writeFileSync(join(unknown, 'keep.txt'), 'not proven rebuildable');
    mkdirSync(dependencies, { recursive: true });
    xcodeCache(stale);
    xcodeCache(active);
    xcodeCache(tracked);
    mkdirSync(resultBundle, { recursive: true });
    writeFileSync(join(stale, 'cache.bin'), 'cache');
    writeFileSync(join(active, 'cache.bin'), 'cache');
    writeFileSync(join(tracked, 'keep.txt'), 'tracked');
    writeFileSync(join(resultBundle, 'Info.plist'), 'evidence');
    mkdirSync(join(root, '.forge', 'browser', 'uploads'), { recursive: true });
    mkdirSync(join(root, '.forge', 'browser', 'screenshots'), { recursive: true });
    writeFileSync(staleUpload, 'upload');
    writeFileSync(staleScreenshot, 'screenshot');
    writeFileSync(recentScreenshot, 'recent screenshot');
    writeFileSync(trackedScreenshot, 'tracked screenshot');
    execFileSync('git', ['-C', root, 'add', '.forge/ios/DerivedData/tracked-build/keep.txt']);
    execFileSync('git', ['-C', root, 'add', '.forge/browser/screenshots/tracked.png']);
    age(stale);
    age(active);
    age(tracked);
    age(staleUpload);
    age(staleScreenshot);
    age(trackedScreenshot);

    const report = cleanupGeneratedRepositoryCaches(root, {
      nowMs: Date.parse('2026-08-25T12:00:00.000Z'),
      graceMs: 60_000,
      processCommands: [`xcodebuild -derivedDataPath ${active}`],
      maxRemovals: 10,
    });

    expect(existsSync(join(stale, 'Build'))).toBe(false);
    expect(existsSync(stale)).toBe(true);
    expect(existsSync(dependencies)).toBe(true);
    expect(existsSync(unknown)).toBe(true);
    expect(existsSync(active)).toBe(true);
    expect(existsSync(tracked)).toBe(true);
    expect(existsSync(staleUpload)).toBe(false);
    expect(existsSync(staleScreenshot)).toBe(false);
    expect(existsSync(recentScreenshot)).toBe(true);
    expect(existsSync(trackedScreenshot)).toBe(true);
    expect(existsSync(resultBundle)).toBe(true);
    expect(report.removedPaths).toContain('.repo-harness/old-run/custom-preview/Build');
    expect(report.removedPaths).toContain('.forge/browser/uploads/stale.zip');
    expect(report.removedPaths).toContain('.forge/browser/screenshots/stale.png');
    expect(report.skippedByReason.active_process ?? 0).toBeGreaterThanOrEqual(1);
    expect(report.skippedByReason.tracked_content ?? 0).toBeGreaterThanOrEqual(2);
  });

  test('reclaims idle Forge iOS DerivedData after one hour without shortening generic cache retention', () => {
    const root = repository();
    const iosCache = join(root, '.forge', 'ios', 'DerivedData', 'build-Avela-stable');
    const genericCache = join(root, '.ai', 'harness', 'deriveddata-generic');
    xcodeCache(iosCache);
    xcodeCache(genericCache);

    const lastUsed = new Date('2026-11-10T10:30:00.000Z');
    for (const path of [iosCache, join(iosCache, 'Build'), genericCache, join(genericCache, 'Build')]) {
      utimesSync(path, lastUsed, lastUsed);
    }

    const report = cleanupGeneratedRepositoryCaches(root, {
      nowMs: Date.parse('2026-11-10T12:00:00.000Z'),
      processCommands: [],
      maxRemovals: 10,
    });

    expect(existsSync(join(iosCache, 'Build'))).toBe(false);
    expect(existsSync(join(genericCache, 'Build'))).toBe(true);
    expect(report.removedPaths).toContain('.forge/ios/DerivedData/build-Avela-stable/Build');
    expect(report.skippedByReason.retention_grace ?? 0).toBeGreaterThanOrEqual(1);
  });

  test('keeps Forge iOS DerivedData when active or when an explicit longer grace is requested', () => {
    const activeRoot = repository();
    const active = join(activeRoot, '.forge', 'ios', 'DerivedData', 'build-active');
    xcodeCache(active);

    const lastUsed = new Date('2026-11-10T10:30:00.000Z');
    for (const path of [active, join(active, 'Build')]) {
      utimesSync(path, lastUsed, lastUsed);
    }

    const activeReport = cleanupGeneratedRepositoryCaches(activeRoot, {
      nowMs: Date.parse('2026-11-10T12:00:00.000Z'),
      processCommands: [`xcodebuild -derivedDataPath ${active} build`],
      maxRemovals: 10,
    });
    expect(existsSync(join(active, 'Build'))).toBe(true);
    expect(activeReport.skippedByReason.active_process ?? 0).toBeGreaterThanOrEqual(1);

    const explicitRoot = repository();
    const overridden = join(explicitRoot, '.forge', 'ios', 'DerivedData', 'build-explicit-grace');
    xcodeCache(overridden);
    for (const path of [overridden, join(overridden, 'Build')]) {
      utimesSync(path, lastUsed, lastUsed);
    }

    const explicitReport = cleanupGeneratedRepositoryCaches(explicitRoot, {
      nowMs: Date.parse('2026-11-10T12:00:00.000Z'),
      graceMs: 2 * 60 * 60_000,
      processCommands: [],
      maxRemovals: 10,
    });
    expect(existsSync(join(overridden, 'Build'))).toBe(true);
    expect(explicitReport.skippedByReason.retention_grace ?? 0).toBeGreaterThanOrEqual(1);
  });

  test('reclaims aged build/DerivedData-* caches while preserving evidence, active builds and unknown content', () => {
    const root = repository();
    const stale = join(root, 'build', 'DerivedData-courses-old');
    const active = join(root, 'build', 'DerivedData-active');
    const tracked = join(root, 'build', 'DerivedData-tracked');
    const unknown = join(root, 'build', 'DerivedData-no-xcode-info');
    const unrelated = join(root, 'build', 'other-cache');
    for (const path of [stale, active, tracked, unrelated]) {
      xcodeCache(path);
      age(path);
    }
    writeFileSync(join(tracked, 'keep.txt'), 'tracked build input');
    execFileSync('git', ['-C', root, 'add', 'build/DerivedData-tracked/keep.txt']);
    age(tracked);
    mkdirSync(join(unknown, 'Build'), { recursive: true });
    writeFileSync(join(unknown, 'Build', 'do-not-delete'), 'unknown');
    age(unknown);
    const evidence = join(stale, 'Logs', 'Test', 'result.xcresult');
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, 'report.txt'), 'persistent test evidence');
    age(stale);

    const report = cleanupGeneratedRepositoryCaches(root, {
      nowMs: Date.parse('2026-11-10T00:00:00.000Z'),
      processCommands: [`xcodebuild -derivedDataPath ${active}`],
      maxRemovals: 10,
    });
    expect(report.removedPaths).toContain('build/DerivedData-courses-old/Build');
    expect(existsSync(join(stale, 'Build'))).toBe(false);
    expect(existsSync(evidence)).toBe(true);
    expect(existsSync(join(active, 'Build'))).toBe(true);
    expect(existsSync(join(tracked, 'Build'))).toBe(true);
    expect(existsSync(join(unknown, 'Build', 'do-not-delete'))).toBe(true);
    expect(existsSync(join(unrelated, 'Build'))).toBe(true);
    expect(report.skippedByReason.active_process ?? 0).toBeGreaterThanOrEqual(1);
    expect(report.skippedByReason.tracked_content ?? 0).toBeGreaterThanOrEqual(1);
  });

  test('project build caches get a fair turn when older namespaces exhaust the scan budget', () => {
    const root = repository();
    const existing = join(root, '.forge', 'ios', 'DerivedData', 'preexisting');
    const projectBuild = join(root, 'build', 'DerivedData-course');
    for (const cache of [existing, projectBuild]) {
      xcodeCache(cache);
      age(cache);
    }
    const report = cleanupGeneratedRepositoryCaches(root, {
      nowMs: Date.parse('2026-11-10T00:00:00.000Z'),
      maxEntries: 1,
      maxRemovals: 1,
      scanStartIndex: 1,
      processCommands: [],
    });
    expect(report.inspected).toBe(1);
    expect(report.removedPaths).toContain('build/DerivedData-course/Build');
    expect(existsSync(join(existing, 'Build'))).toBe(true);
    expect(existsSync(join(projectBuild, 'Build'))).toBe(false);
  });

  test('reclaims only proven aged SwiftPM, Cargo and Next build output inside bounded checkout paths', () => {
    const root = repository();
    const swift = join(root, 'integrations', 'note-editor');
    const swiftOutput = join(swift, '.build', 'arm64-apple-macosx', 'debug');
    mkdirSync(join(swiftOutput, 'Modules'), { recursive: true });
    writeFileSync(join(swift, 'Package.swift'), '// swift-tools-version: 6.0');
    writeFileSync(join(swiftOutput, 'Modules', 'editor.swiftmodule'), 'generated');

    const cargo = join(root, 'apps', 'desktop-native', 'bridge');
    const cargoOutput = join(cargo, 'target', 'debug');
    mkdirSync(join(cargoOutput, '.fingerprint'), { recursive: true });
    mkdirSync(join(cargoOutput, 'deps'), { recursive: true });
    writeFileSync(join(cargo, 'Cargo.toml'), '[package]\nname = "app"');
    writeFileSync(join(cargo, 'target', 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55');

    const site = join(root, 'apps', 'site');
    const nextOutput = join(site, '.next');
    mkdirSync(join(nextOutput, 'cache'), { recursive: true });
    writeFileSync(join(nextOutput, 'cache', 'generated-cache'), 'temporary');
    writeFileSync(join(site, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }));
    writeFileSync(join(nextOutput, 'BUILD_ID'), 'generated');

    const unknown = join(root, 'apps', 'docs', '.next');
    mkdirSync(unknown, { recursive: true });
    writeFileSync(join(unknown, 'BUILD_ID'), 'user data');
    writeFileSync(join(root, 'apps', 'docs', 'package.json'), '{"name":"docs"}');
    for (const p of [
      join(swift, '.build'),
      join(swift, '.build', 'arm64-apple-macosx'),
      swiftOutput,
      join(cargo, 'target'),
      cargoOutput,
      join(cargoOutput, 'deps'),
      join(cargoOutput, '.fingerprint'),
      join(swiftOutput, 'Modules'),
      nextOutput,
      join(nextOutput, 'cache'),
      unknown,
    ])
      age(p);

    const report = cleanupGeneratedRepositoryCaches(root, {
      nowMs: Date.parse('2026-11-10T00:00:00.000Z'),
      maxEntries: 300,
      processCommands: [],
      maxRemovals: 8,
    });
    expect(report.removedPaths).toContain('integrations/note-editor/.build/arm64-apple-macosx/debug');
    expect(report.removedPaths).toContain('apps/desktop-native/bridge/target/debug');
    expect(report.removedPaths).toContain('apps/site/.next/cache');
    expect(existsSync(join(nextOutput, 'BUILD_ID'))).toBe(true);
    expect(existsSync(join(swift, 'Package.swift'))).toBe(true);
    expect(existsSync(join(swift, '.build'))).toBe(true);
    expect(existsSync(join(cargo, 'target', 'CACHEDIR.TAG'))).toBe(true);
    expect(existsSync(join(cargo, 'Cargo.toml'))).toBe(true);
    expect(existsSync(join(site, 'package.json'))).toBe(true);
    expect(existsSync(unknown)).toBe(true);
    expect(report.byClass.swiftpm_build).toMatchObject({ scanned: 1, eligible: 1, retained: 0, removed: 1 });
    expect(report.byClass.cargo_build).toMatchObject({ scanned: 1, eligible: 1, retained: 0, removed: 1 });
    expect(report.byClass.next_build).toMatchObject({ scanned: 1, eligible: 1, retained: 0, removed: 1 });
    expect(report.errors).toEqual([]);
  });

  test('protects active, tracked, recent, unknown and symlinked toolchain caches', () => {
    const root = repository();
    const cargo = join(root, 'target');
    const debug = join(cargo, 'debug');
    mkdirSync(join(debug, 'deps'), { recursive: true });
    mkdirSync(join(debug, '.fingerprint'), { recursive: true });
    writeFileSync(join(root, 'Cargo.toml'), '[workspace]');
    writeFileSync(join(cargo, 'CACHEDIR.TAG'), 'generated');
    writeFileSync(join(debug, 'deps', 'save'), 'keep');
    age(join(debug, 'deps'));
    age(join(debug, '.fingerprint'));
    age(debug);
    age(cargo);

    const live = cleanupGeneratedRepositoryCaches(root, {
      processCommands: ['cargo build'],
      nowMs: Date.parse('2026-11-10T00:00:00.000Z'),
    });
    expect(existsSync(debug)).toBe(true);
    expect(live.skippedByReason.active_process ?? 0).toBeGreaterThanOrEqual(1);
    expect(live.byClass.cargo_build).toMatchObject({ scanned: 1, retained: 1, removed: 0 });

    execFileSync('git', ['-C', root, 'add', 'target/debug/deps/save']);
    const tracked = cleanupGeneratedRepositoryCaches(root, {
      processCommands: [],
      nowMs: Date.parse('2026-11-10T00:00:00.000Z'),
    });
    expect(existsSync(debug)).toBe(true);
    expect(tracked.skippedByReason.tracked_content ?? 0).toBeGreaterThanOrEqual(1);

    const fake = join(root, 'target', 'release');
    mkdirSync(join(fake, 'deps'), { recursive: true });
    writeFileSync(join(fake, 'keep'), 'unknown');
    age(fake);
    const unknown = cleanupGeneratedRepositoryCaches(root, {
      processCommands: [],
      nowMs: Date.parse('2026-11-10T00:00:00.000Z'),
    });
    expect(existsSync(fake)).toBe(true);
    expect(unknown.removedPaths).not.toContain('target/release');
  });

  test('retains active SwiftPM and Next build outputs when compiler commands are present', () => {
    const root = repository();
    writeFileSync(join(root, 'Package.swift'), '// swift-tools-version: 6.0');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { next: '15.0.0' } }));

    const swiftRoot = join(root, '.build');
    const swiftOutput = join(swiftRoot, 'arm64-apple-macosx', 'debug');
    mkdirSync(join(swiftOutput, 'Modules'), { recursive: true });
    writeFileSync(join(swiftOutput, 'Modules', 'editor.swiftmodule'), 'compiled');
    age(join(swiftOutput, 'Modules'));
    age(swiftOutput);
    age(join(swiftRoot, 'arm64-apple-macosx'));
    age(swiftRoot);

    const nextRoot = join(root, '.next');
    const nextCache = join(nextRoot, 'cache');
    mkdirSync(nextCache, { recursive: true });
    writeFileSync(join(nextRoot, 'BUILD_ID'), 'generated');
    writeFileSync(join(nextCache, 'cache.bin'), 'compiled');
    age(nextCache);
    age(nextRoot);

    const report = cleanupGeneratedRepositoryCaches(root, {
      nowMs: Date.parse('2026-11-10T00:00:00.000Z'),
      processCommands: ['swiftc -module-name Editor', 'node /tmp/project/node_modules/next/dist/bin/next build'],
    });
    expect(existsSync(swiftOutput)).toBe(true);
    expect(existsSync(nextCache)).toBe(true);
    expect(report.skippedByReason.active_process ?? 0).toBeGreaterThanOrEqual(2);
  });

  test('retains recently updated compiler markers and refuses symlinked Cargo cache roots', () => {
    const root = repository();
    writeFileSync(join(root, 'Cargo.toml'), '[workspace]');
    const cargo = join(root, 'target');
    const output = join(cargo, 'debug');
    mkdirSync(join(output, '.fingerprint'), { recursive: true });
    mkdirSync(join(output, 'deps'), { recursive: true });
    writeFileSync(join(cargo, 'CACHEDIR.TAG'), 'generated');
    writeFileSync(join(output, 'deps', 'live.bin'), 'just rebuilt');
    age(output);
    age(cargo);
    age(join(output, '.fingerprint'));
    const recent = cleanupGeneratedRepositoryCaches(root, {
      nowMs: Date.now(),
      processCommands: [],
    });
    expect(existsSync(output)).toBe(true);
    expect(recent.skippedByReason.retention_grace ?? 0).toBeGreaterThanOrEqual(1);

    const outside = join(root, 'not-a-cache');
    mkdirSync(join(outside, '.fingerprint'), { recursive: true });
    mkdirSync(join(outside, 'deps'), { recursive: true });
    symlinkSync(outside, join(cargo, 'release'), 'dir');
    const linked = cleanupGeneratedRepositoryCaches(root, {
      nowMs: Date.parse('2026-11-10T00:00:00.000Z'),
      processCommands: [],
    });
    expect(existsSync(join(cargo, 'release'))).toBe(true);
    expect(existsSync(outside)).toBe(true);
    expect(linked.removedPaths).not.toContain('target/release');
  });

  test('reclaims SwiftPM, Cargo and Next caches across multiple clean integrated linked checkouts', () => {
    const canonicalRoot = repository();
    writeFileSync(join(canonicalRoot, 'Package.swift'), '// swift-tools-version: 6.0');
    writeFileSync(join(canonicalRoot, 'Cargo.toml'), '[workspace]');
    writeFileSync(join(canonicalRoot, 'package.json'), JSON.stringify({ devDependencies: { next: '15.0.0' } }));
    writeFileSync(join(canonicalRoot, '.gitignore'), '.build/\n.next/\ntarget/\n');
    writeFileSync(join(canonicalRoot, 'README.md'), 'baseline');
    execFileSync('git', ['-C', canonicalRoot, 'add', '.']);
    execFileSync('git', [
      '-C',
      canonicalRoot,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '-qm',
      'initial',
    ]);

    const parent = mkdtempSync(join(tmpdir(), 'forge-gc-multi-checkouts-'));
    roots.push(parent);
    const swiftCheckout = join(parent, 'swift');
    const nextCheckout = join(parent, 'next');
    const cargoCheckout = join(parent, 'cargo');
    execFileSync('git', ['-C', canonicalRoot, 'worktree', 'add', '--detach', swiftCheckout]);
    execFileSync('git', ['-C', canonicalRoot, 'worktree', 'add', '--detach', nextCheckout]);
    execFileSync('git', ['-C', canonicalRoot, 'worktree', 'add', '--detach', cargoCheckout]);

    const swiftRoot = join(swiftCheckout, '.build');
    const swiftOutput = join(swiftRoot, 'arm64-apple-macosx', 'debug');
    mkdirSync(join(swiftOutput, 'Modules'), { recursive: true });
    writeFileSync(join(swiftOutput, 'Modules', 'editor.swiftmodule'), 'compiled');
    age(join(swiftOutput, 'Modules'));
    age(swiftOutput);
    age(join(swiftRoot, 'arm64-apple-macosx'));
    age(swiftRoot);

    const nextRoot = join(nextCheckout, '.next');
    const nextCache = join(nextRoot, 'cache');
    mkdirSync(nextCache, { recursive: true });
    writeFileSync(join(nextRoot, 'BUILD_ID'), 'generated');
    writeFileSync(join(nextCache, 'cache.bin'), 'compiled');
    age(nextCache);
    age(nextRoot);

    const cargoRoot = join(cargoCheckout, 'target');
    const cargoOutput = join(cargoRoot, 'debug');
    mkdirSync(join(cargoOutput, '.fingerprint'), { recursive: true });
    mkdirSync(join(cargoOutput, 'deps'), { recursive: true });
    writeFileSync(join(cargoRoot, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55');
    writeFileSync(join(cargoOutput, 'deps', 'editor'), 'compiled');
    age(join(cargoOutput, '.fingerprint'));
    age(join(cargoOutput, 'deps'));
    age(cargoOutput);
    age(cargoRoot);

    const report = cleanupGeneratedRepositoryCheckoutCaches(
      repositoryRootSet(canonicalRoot, [
        registeredCheckout('test-repo', swiftCheckout),
        registeredCheckout('test-repo', nextCheckout),
        registeredCheckout('test-repo', cargoCheckout),
      ]),
      {
        controllerHome: controllerHome(),
        nowMs: Date.parse('2026-11-10T00:00:00.000Z'),
        processCommands: [],
        maxEntries: 300,
        maxRemovals: 8,
      },
    );
    expect(
      report.removedPaths.some(
        (path) => path.startsWith(swiftCheckout + ':') && path.endsWith('.build/arm64-apple-macosx/debug'),
      ),
    ).toBe(true);
    expect(
      report.removedPaths.some((path) => path.startsWith(nextCheckout + ':') && path.endsWith('.next/cache')),
    ).toBe(true);
    expect(
      report.removedPaths.some((path) => path.startsWith(cargoCheckout + ':') && path.endsWith('target/debug')),
    ).toBe(true);
    expect(report.byClass.swiftpm_build).toMatchObject({ scanned: 1, eligible: 1, removed: 1 });
    expect(report.byClass.next_build).toMatchObject({ scanned: 1, eligible: 1, removed: 1 });
    expect(report.byClass.cargo_build).toMatchObject({ scanned: 1, eligible: 1, removed: 1 });
    expect(typeof report.filesystemAvailableBytesDelta).toBe('number');
    for (const root of [canonicalRoot, swiftCheckout, nextCheckout, cargoCheckout]) {
      expect(typeof report.filesystemAvailableBytesDeltaByRoot[realpathSync(root)]).toBe('number');
    }
    const canonicalHead = execFileSync('git', ['-C', canonicalRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    for (const root of [canonicalRoot, swiftCheckout, nextCheckout, cargoCheckout]) {
      expect(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()).toBe(canonicalHead);
      expect(
        execFileSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=normal'], {
          encoding: 'utf8',
        }).trim(),
      ).toBe('');
    }
    expect(existsSync(join(swiftCheckout, 'Package.swift'))).toBe(true);
    expect(existsSync(join(nextCheckout, 'package.json'))).toBe(true);
  });

  test('reclaims clean integrated linked worktree caches but preserves dirty and unmerged worktrees', () => {
    const canonicalRoot = repository();
    writeFileSync(join(canonicalRoot, 'Cargo.toml'), '[workspace]');
    writeFileSync(join(canonicalRoot, '.gitignore'), 'target/');
    writeFileSync(join(canonicalRoot, 'README.md'), 'baseline');
    execFileSync('git', ['-C', canonicalRoot, 'add', '.']);
    execFileSync('git', [
      '-C',
      canonicalRoot,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '-qm',
      'initial',
    ]);

    const parent = mkdtempSync(join(tmpdir(), 'forge-gc-linked-checkout-'));
    roots.push(parent);
    const linked = join(parent, 'linked');
    execFileSync('git', ['-C', canonicalRoot, 'worktree', 'add', '--detach', linked]);
    const output = join(linked, 'target', 'debug');
    const createCache = () => {
      mkdirSync(join(output, 'deps'), { recursive: true });
      mkdirSync(join(output, '.fingerprint'), { recursive: true });
      writeFileSync(join(linked, 'target', 'CACHEDIR.TAG'), 'cargo-generated');
      writeFileSync(join(output, 'deps', 'artifact'), 'compiled');
      age(join(output, 'deps'));
      age(join(output, '.fingerprint'));
      age(output);
      age(join(linked, 'target'));
    };
    const options = {
      controllerHome: controllerHome(),
      nowMs: Date.parse('2026-11-10T00:00:00.000Z'),
      processCommands: [],
      maxEntries: 300,
      maxRemovals: 5,
      rootStartIndex: 1,
    };
    const repoSet = repositoryRootSet(canonicalRoot, [registeredCheckout('test-repo', linked)]);
    createCache();
    const clean = cleanupGeneratedRepositoryCheckoutCaches(repoSet, options);
    expect(clean.removedPaths.some((path) => path.includes(linked) && path.endsWith('target/debug'))).toBe(true);
    expect(existsSync(join(linked, 'Cargo.toml'))).toBe(true);

    createCache();
    writeFileSync(join(linked, 'README.md'), 'dirty source');
    const dirty = cleanupGeneratedRepositoryCheckoutCaches(repoSet, options);
    expect(existsSync(output)).toBe(true);
    expect(dirty.skippedByReason.worktree_source_protected ?? 0).toBeGreaterThanOrEqual(1);

    execFileSync('git', ['-C', linked, 'checkout', '--', 'README.md']);
    writeFileSync(join(linked, 'untracked-source.md'), 'new source');
    const untracked = cleanupGeneratedRepositoryCheckoutCaches(repoSet, options);
    expect(existsSync(output)).toBe(true);
    expect(untracked.skippedByReason.worktree_source_protected ?? 0).toBeGreaterThanOrEqual(1);
    rmSync(join(linked, 'untracked-source.md'));
    writeFileSync(join(linked, 'extra.md'), 'independent commit');
    execFileSync('git', ['-C', linked, 'add', 'extra.md']);
    execFileSync('git', [
      '-C',
      linked,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '-qm',
      'unmerged',
    ]);
    const unmerged = cleanupGeneratedRepositoryCheckoutCaches(repoSet, options);
    expect(existsSync(output)).toBe(true);
    expect(unmerged.skippedByReason.worktree_source_protected ?? 0).toBeGreaterThanOrEqual(1);
  });

  test('fails closed on foreign clones and ambiguous or recycled linked-worktree Owner identities', () => {
    const canonicalRoot = repository();
    writeFileSync(join(canonicalRoot, '.gitignore'), '.repo-harness/\n');
    writeFileSync(join(canonicalRoot, 'README.md'), 'baseline');
    execFileSync('git', ['-C', canonicalRoot, 'add', '.']);
    execFileSync('git', [
      '-C',
      canonicalRoot,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '-qm',
      'initial',
    ]);
    const parent = mkdtempSync(join(tmpdir(), 'forge-gc-owner-identity-'));
    roots.push(parent);
    const validRoot = join(parent, 'valid');
    const recycledRoot = join(parent, 'recycled');
    const ambiguousRoot = join(parent, 'ambiguous');
    const foreignClone = join(parent, 'foreign-clone');
    execFileSync('git', ['-C', canonicalRoot, 'worktree', 'add', '--detach', validRoot]);
    execFileSync('git', ['-C', canonicalRoot, 'worktree', 'add', '--detach', recycledRoot]);
    execFileSync('git', ['-C', canonicalRoot, 'worktree', 'add', '--detach', ambiguousRoot]);
    execFileSync('git', ['clone', '-q', canonicalRoot, foreignClone]);
    const validCache = join(validRoot, '.repo-harness', 'ios-build', 'DerivedData-valid');
    const recycledCache = join(recycledRoot, '.repo-harness', 'ios-build', 'DerivedData-recycled');
    const ambiguousCache = join(ambiguousRoot, '.repo-harness', 'ios-build', 'DerivedData-ambiguous');
    const foreignCache = join(foreignClone, '.repo-harness', 'ios-build', 'DerivedData-foreign');
    for (const cache of [validCache, recycledCache, ambiguousCache, foreignCache]) {
      xcodeCache(cache);
      age(cache);
    }
    const home = controllerHome();
    const validCheckout = registeredCheckout('test-repo', validRoot);
    const recycledCheckout = registeredCheckout('test-repo', recycledRoot);
    const ambiguousCheckout = registeredCheckout('test-repo', ambiguousRoot);
    const foreignCheckout = registeredCheckout('test-repo', foreignClone);
    recordOwnedResource(home, {
      resourceId: 'test-worktree-owner-valid',
      kind: 'worktree',
      targetRef: validCheckout.canonicalRoot,
      creator: 'forge:managed-workspace',
      repoId: 'test-repo',
    });
    recordOwnedResource(home, {
      resourceId: 'test-worktree-owner-recycled',
      kind: 'worktree',
      targetRef: recycledCheckout.canonicalRoot,
      creator: 'forge:managed-workspace',
      repoId: 'test-repo',
      identityFingerprint: 'not-the-current-filesystem-identity',
    });
    for (const resourceId of ['test-worktree-owner-ambiguous-a', 'test-worktree-owner-ambiguous-b']) {
      recordOwnedResource(home, {
        resourceId,
        kind: 'worktree',
        targetRef: ambiguousCheckout.canonicalRoot,
        creator: 'forge:managed-workspace',
        repoId: 'test-repo',
      });
    }
    const report = cleanupGeneratedRepositoryCheckoutCaches(
      repositoryRootSet(canonicalRoot, [validCheckout, recycledCheckout, ambiguousCheckout, foreignCheckout]),
      {
        controllerHome: home,
        nowMs: Date.parse('2026-11-10T00:00:00.000Z'),
        graceMs: 60_000,
        processCommands: [],
        maxEntries: 300,
        maxRemovals: 10,
      },
    );
    expect(existsSync(join(validCache, 'Build'))).toBe(false);
    expect(existsSync(join(recycledCache, 'Build'))).toBe(true);
    expect(existsSync(join(ambiguousCache, 'Build'))).toBe(true);
    expect(existsSync(join(foreignCache, 'Build'))).toBe(true);
    expect(report.skippedByReason.owned_resource_identity_mismatch).toBe(2);
    expect(report.skippedByReason.checkout_identity_unproven).toBe(1);
  });

  test('preserves linked-worktree caches when the Owner inventory is corrupt', () => {
    const canonicalRoot = repository();
    writeFileSync(join(canonicalRoot, 'Cargo.toml'), '[workspace]');
    writeFileSync(join(canonicalRoot, '.gitignore'), 'target/\n');
    writeFileSync(join(canonicalRoot, 'README.md'), 'baseline');
    execFileSync('git', ['-C', canonicalRoot, 'add', '.']);
    execFileSync('git', [
      '-C',
      canonicalRoot,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '-qm',
      'initial',
    ]);

    const parent = mkdtempSync(join(tmpdir(), 'forge-gc-owner-inventory-'));
    roots.push(parent);
    const linked = join(parent, 'linked');
    execFileSync('git', ['-C', canonicalRoot, 'worktree', 'add', '--detach', linked]);
    const output = join(linked, 'target', 'debug');
    mkdirSync(join(output, 'deps'), { recursive: true });
    mkdirSync(join(output, '.fingerprint'), { recursive: true });
    writeFileSync(join(linked, 'target', 'CACHEDIR.TAG'), 'cargo-generated');
    writeFileSync(join(output, 'deps', 'artifact'), 'compiled');
    age(join(output, 'deps'));
    age(join(output, '.fingerprint'));
    age(output);
    age(join(linked, 'target'));

    const home = controllerHome();
    const checkout = registeredCheckout('test-repo', linked);
    recordOwnedResource(home, {
      resourceId: 'test-worktree-owner-corrupt',
      kind: 'worktree',
      targetRef: checkout.canonicalRoot,
      creator: 'forge:managed-workspace',
      repoId: 'test-repo',
    });
    writeFileSync(join(home, 'owned-resources', 'test-worktree-owner-corrupt.json'), '{not-json');

    const report = cleanupGeneratedRepositoryCheckoutCaches(repositoryRootSet(canonicalRoot, [checkout]), {
      controllerHome: home,
      nowMs: Date.parse('2026-11-10T00:00:00.000Z'),
      graceMs: 60_000,
      processCommands: [],
      maxEntries: 300,
      maxRemovals: 10,
    });
    expect(existsSync(output)).toBe(true);
    expect(report.removedPaths).toEqual([]);
    expect(report.skippedByReason.owned_resource_inventory_unavailable).toBe(1);
    expect(report.errors.some((error) => error.includes('OWNED_RESOURCE_STORE_CORRUPT'))).toBe(true);
  });

  test('repeated bounded passes converge on old Cargo outputs without deleting source or producer metadata', () => {
    const root = repository();
    writeFileSync(join(root, 'Cargo.toml'), '[workspace]');
    const target = join(root, 'target');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'CACHEDIR.TAG'), 'cargo-generated');
    for (const variant of ['debug', 'release']) {
      const output = join(target, variant);
      mkdirSync(join(output, '.fingerprint'), { recursive: true });
      mkdirSync(join(output, 'deps'), { recursive: true });
      writeFileSync(join(output, 'deps', 'cache.bin'), 'rebuildable compilation cache');
      age(join(output, '.fingerprint'));
      age(join(output, 'deps'));
      age(output);
    }
    age(target);
    const options = {
      nowMs: Date.parse('2026-11-10T00:00:00.000Z'),
      processCommands: [],
      maxEntries: 300,
      maxRemovals: 1,
    };
    const first = cleanupGeneratedRepositoryCaches(root, options);
    expect(first.removedPaths).toHaveLength(1);
    expect(first.byClass.cargo_build).toMatchObject({ scanned: 2, eligible: 1, removed: 1, retained: 1 });
    expect(first.reclaimedBytes).toBeGreaterThan(0);
    // Removing debug updates target mtime. Simulate the configured grace
    // elapsing before the next bounded repository scan.
    age(target);
    const second = cleanupGeneratedRepositoryCaches(root, { ...options, scanStartIndex: 1 });
    expect(second.removedPaths).toHaveLength(1);
    expect(second.byClass.cargo_build?.removed).toBe(1);
    expect(existsSync(join(target, 'debug'))).toBe(false);
    expect(existsSync(join(target, 'release'))).toBe(false);
    expect(existsSync(join(root, 'Cargo.toml'))).toBe(true);
    expect(existsSync(join(target, 'CACHEDIR.TAG'))).toBe(true);
  });

  test('discovers only valid sibling DerivedData-* buckets under .forge/ios and preserves guarded content', () => {
    const root = repository();
    const ios = join(root, '.forge', 'ios');
    const stale = join(ios, 'DerivedData-icon-signed-20261012');
    const protectedBuild = join(ios, 'DerivedData-active');
    const tracked = join(ios, 'DerivedData-tracked');
    const invalid = join(ios, 'DerivedData-unknown');
    const unrelated = join(ios, 'other-build-cache');
    const linked = join(ios, 'DerivedData-symlink');
    const outside = join(root, 'external-cache');

    xcodeCache(stale);
    mkdirSync(join(stale, 'CompilationCache.noindex'), { recursive: true });
    writeFileSync(join(stale, 'CompilationCache.noindex', 'rebuild.bin'), 'rebuildable');
    mkdirSync(join(stale, 'SourcePackages'), { recursive: true });
    mkdirSync(join(stale, 'Logs', 'Build'), { recursive: true });
    writeFileSync(join(stale, 'Logs', 'Build', 'evidence.log'), 'must retain');
    age(join(stale, 'Build'));
    age(join(stale, 'CompilationCache.noindex'));
    age(stale);

    xcodeCache(protectedBuild);
    xcodeCache(tracked);
    writeFileSync(join(tracked, 'keep.txt'), 'tracked identity');
    execFileSync('git', ['-C', root, 'add', '.forge/ios/DerivedData-tracked/keep.txt']);
    age(protectedBuild);
    age(tracked);

    mkdirSync(join(invalid, 'Build'), { recursive: true });
    writeFileSync(join(invalid, 'Build', 'keep.bin'), 'no Xcode identity');
    age(join(invalid, 'Build'));
    age(invalid);

    xcodeCache(unrelated);
    age(unrelated);
    xcodeCache(outside);
    age(outside);
    symlinkSync(outside, linked, 'dir');

    const result = cleanupGeneratedRepositoryCaches(root, {
      nowMs: Date.parse('2026-10-31T00:00:00.000Z'),
      graceMs: 60_000,
      processCommands: [`xcodebuild -derivedDataPath ${protectedBuild}`],
      maxRemovals: 10,
    });

    expect(existsSync(join(stale, 'Build'))).toBe(false);
    // The first deletion updates the bucket's mtime; the existing grace rule
    // intentionally defers other siblings until their next eligible scan.
    expect(existsSync(join(stale, 'CompilationCache.noindex'))).toBe(true);
    expect(existsSync(join(stale, 'info.plist'))).toBe(true);
    expect(existsSync(join(stale, 'SourcePackages'))).toBe(true);
    expect(existsSync(join(stale, 'Logs', 'Build', 'evidence.log'))).toBe(true);
    expect(existsSync(join(protectedBuild, 'Build'))).toBe(true);
    expect(existsSync(join(tracked, 'Build'))).toBe(true);
    expect(existsSync(join(invalid, 'Build', 'keep.bin'))).toBe(true);
    expect(existsSync(join(unrelated, 'Build'))).toBe(true);
    expect(existsSync(linked)).toBe(true);
    expect(existsSync(join(outside, 'Build'))).toBe(true);
    expect(result.removedPaths).toContain('.forge/ios/DerivedData-icon-signed-20261012/Build');
    age(stale);
    const next = cleanupGeneratedRepositoryCaches(root, {
      nowMs: Date.parse('2026-10-31T00:00:00.000Z'),
      graceMs: 60_000,
      processCommands: [`xcodebuild -derivedDataPath ${protectedBuild}`],
      maxRemovals: 10,
    });
    expect(next.removedPaths).toContain('.forge/ios/DerivedData-icon-signed-20261012/CompilationCache.noindex');
    expect(existsSync(join(stale, 'CompilationCache.noindex'))).toBe(false);
    expect(result.skippedByReason.active_process ?? 0).toBeGreaterThanOrEqual(1);
    expect(result.skippedByReason.tracked_content ?? 0).toBeGreaterThanOrEqual(1);
  });

  test('rotates sibling and nested iOS DerivedData priority under a one-entry scan budget', () => {
    const root = repository();
    const nested = join(root, '.forge', 'ios', 'DerivedData', 'nested');
    const sibling = join(root, '.forge', 'ios', 'DerivedData-sibling');
    xcodeCache(nested);
    xcodeCache(sibling);
    age(nested);
    age(sibling);
    const options = {
      nowMs: Date.parse('2026-10-31T00:00:00.000Z'),
      graceMs: 60_000,
      processCommands: [] as string[],
      maxEntries: 1,
      maxRemovals: 1,
    };
    const first = cleanupGeneratedRepositoryCaches(root, { ...options, scanStartIndex: 0 });
    expect(first.removedPaths).toContain('.forge/ios/DerivedData/nested/Build');
    expect(existsSync(join(sibling, 'Build'))).toBe(true);
    const next = cleanupGeneratedRepositoryCaches(root, { ...options, scanStartIndex: 6 });
    expect(next.removedPaths).toContain('.forge/ios/DerivedData-sibling/Build');
    expect(existsSync(join(sibling, 'Build'))).toBe(false);
  });

  test('one-entry rotation reaches every nested and sibling iOS bucket across priority cycles', () => {
    const root = repository();
    const ios = join(root, '.forge', 'ios');
    const nestedA = join(ios, 'DerivedData', 'nested-a');
    const nestedB = join(ios, 'DerivedData', 'nested-b');
    const siblingA = join(ios, 'DerivedData-sibling-a');
    const siblingB = join(ios, 'DerivedData-sibling-b');
    for (const bucket of [nestedA, nestedB, siblingA, siblingB]) {
      xcodeCache(bucket);
      age(bucket);
    }
    const options = {
      nowMs: Date.parse('2026-10-31T00:00:00.000Z'),
      graceMs: 60_000,
      processCommands: [] as string[],
      maxEntries: 1,
      maxRemovals: 1,
    };
    const removed: string[] = [];
    for (const scanStartIndex of [0, 6, 12, 18]) {
      removed.push(...cleanupGeneratedRepositoryCaches(root, { ...options, scanStartIndex }).removedPaths);
    }
    expect(removed).toContain('.forge/ios/DerivedData/nested-a/Build');
    expect(removed).toContain('.forge/ios/DerivedData/nested-b/Build');
    expect(removed).toContain('.forge/ios/DerivedData-sibling-a/Build');
    expect(removed).toContain('.forge/ios/DerivedData-sibling-b/Build');
  });

  test('nested cache discovery ignores non-directory evidence file churn within bounded scan budget (#194)', () => {
    const root = repository();
    const noisy = join(root, '.repo-harness', 'a-visual-evidence', 'screenshots');
    const stale = join(root, '.repo-harness', 'z-owned-review', '.repo-harness', 'ios-derived-cache');
    const result = join(stale, 'Logs', 'Test', 'must-retain.xcresult');
    mkdirSync(noisy, { recursive: true });
    for (let i = 0; i < 100; i++) writeFileSync(join(noisy, `review-${i}.png`), 'review evidence');
    xcodeCache(stale);
    mkdirSync(result, { recursive: true });
    writeFileSync(join(result, 'Info.plist'), 'retained XCTest evidence');
    age(stale);
    age(join(stale, 'Build'));
    const report = cleanupGeneratedRepositoryCaches(root, {
      nowMs: Date.parse('2026-11-04T06:00:00Z'),
      graceMs: 60_000,
      maxEntries: 20,
      maxRemovals: 1,
      processCommands: [],
    });
    expect(report.removedPaths).toContain('.repo-harness/z-owned-review/.repo-harness/ios-derived-cache/Build');
    expect(report.reclaimedBytes).toBeGreaterThan(0);
    expect(report.inspected).toBeLessThan(20);
    expect(existsSync(join(stale, 'Build'))).toBe(false);
    expect(existsSync(result)).toBe(true);
    expect(existsSync(join(noisy, 'review-99.png'))).toBe(true);
  });

  test('one-entry nested scan rotates Xcode cache buckets independently of review file count (#194)', () => {
    const root = repository();
    const harness = join(root, '.repo-harness');
    const first = join(harness, 'a-older-xcode');
    const second = join(harness, 'z-older-xcode');
    xcodeCache(first);
    xcodeCache(second);
    age(first);
    age(second);
    for (let i = 0; i < 60; i++) writeFileSync(join(harness, `review-${i}.png`), 'protected review artifact');

    const options = {
      nowMs: Date.parse('2026-11-04T06:00:00Z'),
      graceMs: 60_000,
      maxEntries: 1,
      maxRemovals: 1,
      processCommands: [] as string[],
    };
    const firstRound = cleanupGeneratedRepositoryCaches(root, { ...options, scanStartIndex: 0 });
    const secondRound = cleanupGeneratedRepositoryCaches(root, { ...options, scanStartIndex: 6 });
    expect(firstRound.removedPaths).toContain('.repo-harness/a-older-xcode/Build');
    expect(secondRound.removedPaths).toContain('.repo-harness/z-older-xcode/Build');
    expect(firstRound.inspected).toBe(1);
    expect(secondRound.inspected).toBe(1);
    expect(existsSync(join(harness, 'review-59.png'))).toBe(true);
  });

  test('reclaims stale generated caches from active managed worktrees with one repository budget', () => {
    const canonicalRoot = repository();
    writeFileSync(join(canonicalRoot, '.gitignore'), '.repo-harness/\n');
    writeFileSync(join(canonicalRoot, 'README.md'), 'baseline');
    execFileSync('git', ['-C', canonicalRoot, 'add', '.']);
    execFileSync('git', [
      '-C',
      canonicalRoot,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '-qm',
      'initial',
    ]);
    const parent = mkdtempSync(join(tmpdir(), 'forge-gc-active-worktrees-'));
    roots.push(parent);
    const activeWorktreeRoot = join(parent, 'active');
    const siblingWorktreeRoot = join(parent, 'sibling');
    const removedWorktreeRoot = join(parent, 'removed');
    for (const root of [activeWorktreeRoot, siblingWorktreeRoot, removedWorktreeRoot]) {
      execFileSync('git', ['-C', canonicalRoot, 'worktree', 'add', '--detach', root]);
    }
    const activeCache = join(activeWorktreeRoot, '.repo-harness', 'ios-build', 'DerivedData-generic-simulator');
    const siblingCache = join(siblingWorktreeRoot, '.repo-harness', 'ios-build', 'DerivedData-generic-simulator');
    const removedCache = join(removedWorktreeRoot, '.repo-harness', 'ios-build', 'DerivedData-generic-simulator');
    xcodeCache(activeCache);
    xcodeCache(siblingCache);
    xcodeCache(removedCache);
    writeFileSync(join(activeCache, 'cache.bin'), 'cache');
    writeFileSync(join(siblingCache, 'cache.bin'), 'cache');
    writeFileSync(join(removedCache, 'cache.bin'), 'cache');
    age(activeCache);
    age(siblingCache);
    age(removedCache);

    const report = cleanupGeneratedRepositoryCheckoutCaches(
      repositoryRootSet(canonicalRoot, [
        registeredCheckout('test-repo', activeWorktreeRoot),
        registeredCheckout('test-repo', siblingWorktreeRoot),
        registeredCheckout('test-repo', removedWorktreeRoot, 'removed'),
      ]),
      {
        controllerHome: controllerHome(),
        nowMs: Date.parse('2026-08-25T12:00:00.000Z'),
        graceMs: 60_000,
        maxEntries: 100,
        maxRemovals: 10,
        processCommands: [
          `xcodebuild -project ${join(activeWorktreeRoot, 'ios', 'App.xcodeproj')} -derivedDataPath ${activeCache}`,
        ],
      },
    );

    expect(existsSync(activeCache)).toBe(true);
    expect(existsSync(join(siblingCache, 'Build'))).toBe(false);
    expect(existsSync(removedCache)).toBe(true);
    expect(report.rootsInspected).toBe(3);
    expect(report.removedPaths.some((path) => path.includes(siblingWorktreeRoot))).toBe(true);
    expect(report.skippedByReason.active_process).toBe(1);
  });

  test('rotates repository roots so an earlier root cannot permanently starve a managed worktree', () => {
    const canonicalRoot = repository();
    writeFileSync(join(canonicalRoot, '.gitignore'), '.forge/ios/DerivedData/\n');
    writeFileSync(join(canonicalRoot, 'README.md'), 'baseline');
    execFileSync('git', ['-C', canonicalRoot, 'add', '.']);
    execFileSync('git', [
      '-C',
      canonicalRoot,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '-qm',
      'initial',
    ]);
    const parent = mkdtempSync(join(tmpdir(), 'forge-gc-root-rotation-'));
    roots.push(parent);
    const activeWorktreeRoot = join(parent, 'active');
    execFileSync('git', ['-C', canonicalRoot, 'worktree', 'add', '--detach', activeWorktreeRoot]);
    const repoSet = repositoryRootSet(canonicalRoot, [registeredCheckout('test-repo', activeWorktreeRoot)]);
    const home = controllerHome();
    const canonicalCache = join(canonicalRoot, '.forge', 'ios', 'DerivedData', 'canonical');
    const activeCache = join(activeWorktreeRoot, '.forge', 'ios', 'DerivedData', 'worktree');
    xcodeCache(canonicalCache);
    xcodeCache(activeCache);
    writeFileSync(join(canonicalCache, 'cache.bin'), 'cache');
    writeFileSync(join(activeCache, 'cache.bin'), 'cache');
    age(canonicalCache);
    age(activeCache);

    const report = cleanupGeneratedRepositoryCheckoutCaches(repoSet, {
      controllerHome: home,
      nowMs: Date.parse('2026-08-25T12:00:00.000Z'),
      graceMs: 60_000,
      maxEntries: 1,
      maxRemovals: 1,
      processCommands: [],
      rootStartIndex: 1,
    });

    expect(existsSync(join(activeCache, 'Build'))).toBe(false);
    expect(existsSync(join(canonicalCache, 'Build'))).toBe(true);
    // Two repositories and two checkout roots previously visited only one
    // parity of roots forever because both used the global sequence.
    const visits = [0, 1, 2, 3].map((round) =>
      planSchedulerPeriodicMaintenance({
        nowMs: round * 5 * 60_000,
        cleanupIntervalMs: 60_000,
        repositoryCount: 2,
      }),
    );
    expect(
      visits.map((visit) => [visit.generatedCacheRepositoryIndex, visit.generatedCacheRootStartIndex % 2]),
    ).toEqual([
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ]);
    // Thirty registered repositories must not turn five-minute retention
    // cadence into a 150-minute generated-cache collection cycle.
    const thirty = [0, 1, 29, 30].map((minute) =>
      planSchedulerPeriodicMaintenance({
        nowMs: minute * 60_000,
        cleanupIntervalMs: 60_000,
        repositoryCount: 30,
      }),
    );
    expect(thirty.map((visit) => [visit.generatedCacheRepositoryIndex, visit.generatedCacheRootStartIndex])).toEqual([
      [0, 0],
      [1, 0],
      [29, 0],
      [0, 1],
    ]);
    expect(thirty.map((visit) => visit.runRetention)).toEqual([true, false, false, true]);
    // Advance entry rotation after a complete root/namespace cycle.
    const protectedCache = join(activeWorktreeRoot, '.forge', 'ios', 'DerivedData', 'aaa-protected');
    const lateCache = join(activeWorktreeRoot, '.forge', 'ios', 'DerivedData', 'zzz-late');
    xcodeCache(protectedCache);
    xcodeCache(lateCache);
    age(protectedCache);
    age(lateCache);
    const next = cleanupGeneratedRepositoryCheckoutCaches(repoSet, {
      controllerHome: home,
      nowMs: Date.parse('2026-08-25T12:00:00.000Z'),
      graceMs: 60_000,
      maxEntries: 1,
      maxRemovals: 1,
      rootStartIndex: 25,
      processCommands: [`xcodebuild -derivedDataPath ${protectedCache}`],
    });
    expect(next.rootsInspected).toBe(1);
    expect(existsSync(join(protectedCache, 'Build'))).toBe(true);
    expect(existsSync(join(lateCache, 'Build'))).toBe(false);
    expect(next.removedPaths.some((path) => path.endsWith('zzz-late/Build'))).toBe(true);
    expect(report.rootsInspected).toBe(1);
    expect(report.budgetExhausted).toBe(true);
  });

  test('records exact physical reclaimed bytes across bounded maintenance rounds without claiming protected evidence', () => {
    const root = repository();
    const stale = join(root, '.repo-harness', 'old-run', 'DerivedData');
    const recent = join(root, '.forge', 'ios', 'DerivedData', 'current');
    const unknown = join(root, '.repo-harness', 'unverified-review');
    xcodeCache(stale);
    xcodeCache(recent);
    writeFileSync(join(stale, 'Build', 'bytes.bin'), '1234567890');
    writeFileSync(join(recent, 'Build', 'keep.bin'), 'still in use');
    mkdirSync(unknown, { recursive: true });
    writeFileSync(join(unknown, 'review.txt'), 'historical evidence');
    age(stale);
    age(join(stale, 'Build'));
    age(recent);
    age(join(recent, 'Build'));

    const first = cleanupGeneratedRepositoryCaches(root, {
      nowMs: Date.parse('2026-11-03T12:00:00Z'),
      graceMs: 60_000,
      processCommands: [`xcodebuild -derivedDataPath ${recent}`],
      maxEntries: 100,
      maxRemovals: 1,
    });
    expect(first.removedPaths).toContain('.repo-harness/old-run/DerivedData/Build');
    expect(first.reclaimedBytes).toBeGreaterThanOrEqual(10);
    expect(first.unknownReclaimedByteCount).toBe(0);
    expect(existsSync(join(stale, 'Build'))).toBe(false);
    expect(existsSync(join(recent, 'Build', 'keep.bin'))).toBe(true);
    expect(existsSync(join(unknown, 'review.txt'))).toBe(true);

    const second = cleanupGeneratedRepositoryCaches(root, {
      nowMs: Date.parse('2026-11-03T12:00:00Z'),
      graceMs: 60_000,
      processCommands: [`xcodebuild -derivedDataPath ${recent}`],
      maxEntries: 100,
      maxRemovals: 1,
    });
    expect(second.reclaimedBytes).toBe(0);
    expect(second.unknownReclaimedByteCount).toBe(0);
    expect(second.removedPaths).toEqual([]);
    expect(existsSync(join(recent, 'Build'))).toBe(true);

    const aggregate = cleanupGeneratedRepositoryCheckoutCaches(repositoryRootSet(root, []), {
      controllerHome: controllerHome(),
      nowMs: Date.parse('2026-11-03T12:00:00Z'),
      graceMs: 60_000,
      processCommands: [`xcodebuild -derivedDataPath ${recent}`],
      maxEntries: 100,
    });
    expect(aggregate.reclaimedBytes).toBe(0);
    expect(aggregate.unknownReclaimedByteCount).toBe(0);
  });

  test('scans bounded browser artifact roots before high-cardinality cache trees', () => {
    const root = repository();
    const upload = join(root, '.forge', 'browser', 'uploads', 'stale.zip');
    mkdirSync(join(root, '.forge', 'browser', 'uploads'), { recursive: true });
    writeFileSync(upload, 'upload');
    age(upload);
    mkdirSync(join(root, '.repo-harness', 'many', 'DerivedData'), { recursive: true });

    const report = cleanupGeneratedRepositoryCaches(root, {
      nowMs: Date.parse('2026-08-25T12:00:00.000Z'),
      graceMs: 60_000,
      maxEntries: 1,
      maxRemovals: 1,
    });

    expect(existsSync(upload)).toBe(false);
    expect(report.removedPaths).toEqual(['.forge/browser/uploads/stale.zip']);
    expect(report.budgetExhausted).toBe(true);
  });

  test('inspects only bounded iOS xcresult evidence without deleting bundles or asserting ownership', () => {
    const canonicalRoot = repository();
    const worktreeRoot = repository();
    const retiredRoot = repository();
    const outsideRoot = repository();
    const canonicalEvidence = join(canonicalRoot, '.forge', 'ios', 'test-results');
    const worktreeEvidence = join(worktreeRoot, '.forge', 'ios', 'test-results');
    const retiredEvidence = join(retiredRoot, '.forge', 'ios', 'test-results');
    const actual = join(canonicalEvidence, '20261103T100000Z-42-1-AppTests.xcresult');
    const unknown = join(worktreeEvidence, 'review-output.xcresult');
    const retired = join(retiredEvidence, '20261103T090000Z-43-1-OldTests.xcresult');
    const outside = join(outsideRoot, 'outside.xcresult');
    mkdirSync(actual, { recursive: true });
    mkdirSync(unknown, { recursive: true });
    mkdirSync(retired, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(actual, 'Info.plist'), 'diagnostic evidence only');
    writeFileSync(join(unknown, 'Info.plist'), 'not producer-owned');
    writeFileSync(join(retired, 'Info.plist'), 'retired checkout must remain untouched');
    writeFileSync(join(outside, 'Info.plist'), 'external artifact');
    symlinkSync(outside, join(canonicalEvidence, 'linked.xcresult'), 'dir');
    age(actual);
    const input = {
      canonicalRoot,
      checkouts: [
        { localRoot: worktreeRoot, worktree: true, lifecycle: 'active' as const },
        { localRoot: retiredRoot, worktree: true, lifecycle: 'removed' as const },
      ],
    };
    const report = inspectRepositoryIosTestEvidence(input, {
      nowMs: Date.parse('2026-11-03T12:00:00Z'),
      maxEntries: 100,
    });
    expect(report.inspectionOnly).toBe(true);
    expect(report.rootsInspected).toBe(2);
    expect(report.bundlesObserved).toBe(2);
    expect(report.producerNamedBundles).toBe(1);
    expect(report.ownershipUnverified).toBe(3); // both bundles + symlink, including producer-like name
    expect(report.observedBytesLowerBound).toBeGreaterThan(20);
    expect(report.verifiedOwnerBytesLowerBound).toBe(0);
    expect(report.unverifiedOwnerBytesLowerBound).toBe(report.observedBytesLowerBound);
    expect(report.oldestObservedAgeMs).toBeGreaterThan(0);
    expect(report.errors).toEqual([]);
    expect(existsSync(actual)).toBe(true);
    expect(existsSync(unknown)).toBe(true);
    expect(existsSync(retired)).toBe(true);
    expect(existsSync(outside)).toBe(true);
    const bounded = inspectRepositoryIosTestEvidence(input, {
      nowMs: Date.parse('2026-11-03T12:00:00Z'),
      maxEntries: 1,
      rootStartIndex: 1,
    });
    expect(bounded.budgetExhausted).toBe(true);
    expect(bounded.rootsInspected).toBe(1);
    expect(existsSync(unknown)).toBe(true);
  });

  test('binds Xcode result bundles to one exact inode-backed OwnedResource and rejects replacement', () => {
    const root = repository();
    const controllerHome = join(root, 'controller-home');
    const repoId = 'repo-owned-ios-evidence';
    const relativePath = '.forge/ios/test-results/20261103T130000Z-22-1-AppTests.xcresult';
    const path = join(root, relativePath);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'Info.plist'), 'finished Xcode test evidence');
    const args = {
      controllerHome,
      repoId,
      repoRoot: root,
      resultBundlePath: relativePath,
      producerRequestId: 'JOB-exact-1',
    };
    const created = recordIosTestEvidenceOwner(args);
    expect(created.recorded).toBe(true);
    expect(created.resourceId).toBe(iosTestEvidenceResourceId(repoId, path));
    expect(recordIosTestEvidenceOwner(args)).toEqual(created);
    const stored = getOwnedResource(controllerHome, created.resourceId!);
    expect(stored?.provenance.creator).toBe('forge:ios.xcode_test:JOB-exact-1');
    expect(stored?.retention.intent).toBe('persistent_until_explicit_release');
    expect(stored?.locator).toEqual({ kind: 'filesystem_path', value: realpathSync(path) });
    const owned = inspectRepositoryIosTestEvidence(
      { canonicalRoot: root, checkouts: [] },
      {
        owner: { controllerHome, repoId },
        maxEntries: 50,
      },
    );
    expect(owned.verifiedOwnerCount).toBe(1);
    expect(owned.ownershipUnverified).toBe(0);
    expect(owned.verifiedOwnerBytesLowerBound).toBeGreaterThan(0);
    expect(owned.unverifiedOwnerBytesLowerBound).toBe(0);
    expect(owned.observedBytesLowerBound).toBe(owned.verifiedOwnerBytesLowerBound);
    expect(existsSync(path)).toBe(true);
    const foreign = recordIosTestEvidenceOwner({ ...args, resultBundlePath: '../../outside.xcresult' });
    expect(foreign.recorded).toBe(false);

    // Replaced on disk: old metadata cannot confer ownership of a new inode.
    renameSync(path, join(root, 'old-result-elsewhere'));
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'Info.plist'), 'different evidence, same name');
    const replaced = inspectRepositoryIosTestEvidence(
      { canonicalRoot: root, checkouts: [] },
      {
        owner: { controllerHome, repoId },
        maxEntries: 50,
      },
    );
    expect(replaced.verifiedOwnerCount).toBe(0);
    expect(replaced.ownershipUnverified).toBe(1);
    expect(replaced.verifiedOwnerBytesLowerBound).toBe(0);
    expect(replaced.unverifiedOwnerBytesLowerBound).toBeGreaterThan(0);
    expect(replaced.observedBytesLowerBound).toBe(replaced.unverifiedOwnerBytesLowerBound);
    expect(() => recordIosTestEvidenceOwner(args)).toThrow('OWNED_RESOURCE_IDENTITY_CONFLICT');
    expect(existsSync(path)).toBe(true);
  });

  test('records literal Process xcodebuild evidence under repo-harness but rejects nested worktrees and dynamic shell paths', () => {
    const root = repository();
    const controllerHome = join(root, 'controller-home');
    const repoId = 'repo-process-xcode-evidence';
    const raw = join(root, '.repo-harness', 'process-results', 'literal.xcresult');
    mkdirSync(raw, { recursive: true });
    writeFileSync(join(raw, 'Info.plist'), 'literal result');

    const recorded = recordProcessXcodeTestEvidenceOwner({
      controllerHome,
      repoId,
      repoRoot: root,
      command: {
        kind: 'argv',
        executable: '/usr/bin/xcrun',
        args: ['xcodebuild', 'test', '-resultBundlePath', raw],
        cwd: root,
      },
      processId: 'proc-literal-xcode',
    });
    expect(recorded.recorded).toBe(true);
    expect(getOwnedResource(controllerHome, recorded.resourceId!)?.provenance).toMatchObject({
      creator: 'forge:ios.xcode_test:process:proc-literal-xcode',
      repoId,
    });

    const rawCanonical = realpathSync(raw);
    const cleaned = cleanupReleasableIosTestEvidence(
      { canonicalRoot: root, checkouts: [] },
      {
        owner: { controllerHome, repoId },
        nowMs: Date.now() + 8 * 24 * 60 * 60_000,
        graceMs: 1,
        maxAgeMs: 1,
        maxCount: 0,
        maxBytes: 0,
        maxEntries: 100,
        maxRemovals: 8,
      },
    );
    expect(cleaned.removedPaths).toEqual([rawCanonical]);
    expect(existsSync(raw)).toBe(false);
    expect(getOwnedResource(controllerHome, recorded.resourceId!)?.status).toBe('released');

    const nestedWorktree = join(root, '.repo-harness', 'nested-worktree');
    const nestedResult = join(nestedWorktree, 'results', 'nested.xcresult');
    mkdirSync(nestedResult, { recursive: true });
    writeFileSync(join(nestedWorktree, '.git'), 'gitdir: /tmp/foreign-worktree');
    writeFileSync(join(nestedResult, 'Info.plist'), 'nested result');
    expect(
      recordProcessXcodeTestEvidenceOwner({
        controllerHome,
        repoId,
        repoRoot: root,
        command: {
          kind: 'argv',
          executable: 'xcodebuild',
          args: ['test', '-resultBundlePath', nestedResult],
          cwd: root,
        },
        processId: 'proc-nested-worktree',
      }),
    ).toEqual({ recorded: false, reason: 'missing_or_untrusted_result_path' });

    const dynamic = join(root, '.repo-harness', 'dynamic', 'dynamic.xcresult');
    mkdirSync(dynamic, { recursive: true });
    writeFileSync(join(dynamic, 'Info.plist'), 'dynamic result');
    expect(
      recordProcessXcodeTestEvidenceOwner({
        controllerHome,
        repoId,
        repoRoot: root,
        command: {
          kind: 'shell',
          shellCommand: 'xcodebuild test -resultBundlePath "$RESULT_BUNDLE"',
          cwd: root,
        },
        processId: 'proc-dynamic-xcode',
      }),
    ).toEqual({ recorded: false, reason: 'unsupported_or_dynamic_xcode_result_path' });
  });

  test('reclaims old exact-owner XCTest evidence by bounded policy while explicit retained resources stay protected', () => {
    const root = repository();
    const controllerHome = join(root, 'controller-home');
    const repoId = 'repo-ios-release';
    const evidenceRoot = join(root, '.forge', 'ios', 'test-results');
    const cancelled = join(evidenceRoot, '20261101T120000Z-1-1-CancelledTests.xcresult');
    const active = join(evidenceRoot, '20261101T120001Z-1-2-ActiveTests.xcresult');
    const retained = join(evidenceRoot, '20261101T120002Z-1-3-RetainedTests.xcresult');
    for (const path of [cancelled, active, retained]) {
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'Info.plist'), 'evidence payload');
      age(path);
    }
    const cancelledOwner = recordIosTestEvidenceOwner({
      controllerHome,
      repoId,
      repoRoot: root,
      resultBundlePath: cancelled,
      producerRequestId: 'JOB-cancelled',
    });
    const activeOwner = recordIosTestEvidenceOwner({
      controllerHome,
      repoId,
      repoRoot: root,
      resultBundlePath: active,
      producerRequestId: 'JOB-active',
    });
    const retainedOwner = recordIosTestEvidenceOwner({
      controllerHome,
      repoId,
      repoRoot: root,
      resultBundlePath: retained,
      producerRequestId: 'JOB-retained',
    });
    markOwnedResourceRetained(controllerHome, retainedOwner.resourceId!);

    const report = cleanupReleasableIosTestEvidence(
      { canonicalRoot: root, checkouts: [] },
      {
        owner: { controllerHome, repoId },
        nowMs: Date.parse('2026-11-04T12:00:00Z'),
        graceMs: 1,
        maxAgeMs: 1,
        maxCount: 0,
        maxBytes: 0,
        maxEntries: 100,
        maxRemovals: 8,
      },
    );
    expect(report.policyVersion).toBe('ios-test-evidence-retention-v1');
    expect(new Set(report.removedPaths)).toEqual(new Set([cancelled, active]));
    expect(report.reclaimedBytes).toBeGreaterThan(0);
    expect(report.skippedByReason.work_not_releasable).toBeUndefined();
    expect(report.skippedByReason.explicit_retained).toBe(1);
    expect(existsSync(cancelled)).toBe(false);
    expect(existsSync(active)).toBe(false);
    expect(existsSync(retained)).toBe(true);
    expect(getOwnedResource(controllerHome, cancelledOwner.resourceId!)?.status).toBe('released');
    expect(getOwnedResource(controllerHome, activeOwner.resourceId!)?.status).toBe('released');
    expect(getOwnedResource(controllerHome, retainedOwner.resourceId!)?.status).toBe('retained');
  });

  test('bounds Controller Home Browser disposable artifacts by TTL, count/bytes and active grace', () => {
    const root = repository();
    const controllerHome = join(root, 'controller-home');
    const browserRoot = join(controllerHome, 'repositories', 'repo-a', 'browser');
    const screenshots = join(browserRoot, 'screenshots');
    const downloads = join(browserRoot, 'downloads');
    const diagnostics = join(browserRoot, 'diagnostics');
    for (const dir of [screenshots, downloads, diagnostics]) mkdirSync(dir, { recursive: true });
    const staleShot = join(screenshots, 'stale.png');
    const quotaShot = join(screenshots, 'quota.png');
    const activeShot = join(screenshots, 'active.png');
    const staleDownload = join(downloads, 'stale.zip');
    const staleDiagnostic = join(diagnostics, 'stale.json');
    for (const [path, body] of [
      [staleShot, '1111'],
      [quotaShot, '2222'],
      [activeShot, '3333'],
      [staleDownload, 'download'],
      [staleDiagnostic, 'diagnostic'],
    ] as const)
      writeFileSync(path, body);
    age(staleShot);
    age(quotaShot);
    age(staleDownload);
    age(staleDiagnostic);

    const report = cleanupControllerHomeBrowserArtifacts(controllerHome, 'repo-a', {
      nowMs: Date.parse('2026-08-25T12:00:00.000Z'),
      activeGraceMs: 60 * 60_000,
      graceMs: 60_000,
      maxCountPerClass: 1,
      maxBytesPerClass: 8,
      maxEntries: 20,
      maxRemovals: 10,
    });

    expect(existsSync(staleShot)).toBe(false);
    expect(existsSync(quotaShot)).toBe(false);
    expect(existsSync(activeShot)).toBe(true);
    expect(existsSync(staleDownload)).toBe(false);
    expect(existsSync(staleDiagnostic)).toBe(false);
    expect(report.policyVersion).toBe('browser-disposable-artifact-retention-v1');
    expect(report.classes.screenshots.retainedCount).toBe(1);
    expect(report.classes.screenshots.overCapacity).toBe(false);
    expect(report.removedPaths).toContain('screenshots/stale.png');
    expect(report.removedPaths).toContain('downloads/stale.zip');
    expect(report.removedPaths).toContain('diagnostics/stale.json');
    expect(report.removedBytes).toBeGreaterThan(0);
  });

  test('fails closed on Browser symlinks and exposes capacity blockers when active grace prevents quota cleanup', () => {
    const root = repository();
    const controllerHome = join(root, 'controller-home');
    const screenshots = join(controllerHome, 'repositories', 'repo-a', 'browser', 'screenshots');
    mkdirSync(screenshots, { recursive: true });
    const liveA = join(screenshots, 'live-a.png');
    const liveB = join(screenshots, 'live-b.png');
    writeFileSync(liveA, 'aaaa');
    writeFileSync(liveB, 'bbbb');
    const foreign = join(root, 'foreign.txt');
    writeFileSync(foreign, 'foreign');
    const link = join(screenshots, 'foreign-link.png');
    symlinkSync(foreign, link);

    const report = cleanupControllerHomeBrowserArtifacts(controllerHome, 'repo-a', {
      nowMs: Date.now(),
      activeGraceMs: 60 * 60_000,
      maxCountPerClass: 1,
      maxBytesPerClass: 4,
      maxEntries: 20,
      maxRemovals: 10,
    });

    expect(existsSync(liveA)).toBe(true);
    expect(existsSync(liveB)).toBe(true);
    expect(existsSync(link)).toBe(true);
    expect(existsSync(foreign)).toBe(true);
    expect(report.classes.screenshots.overCapacity).toBe(true);
    expect(report.classes.screenshots.blockers).toContain('capacity_remains_above_limit');
    expect(report.skippedByReason.ownership_unproven ?? 0).toBeGreaterThanOrEqual(1);
    expect(report.skippedByReason.active_grace ?? 0).toBeGreaterThanOrEqual(1);
  });
});

describe('developer-only Mole-inspired cleanup and simulator creation guard', () => {
  test('cleans stale Forge worktrees, Xcode caches, dev caches, and project build artifacts while ignoring consumer apps', () => {
    const root = repository();
    const homeDir = join(root, 'home');
    const controllerHome = join(homeDir, '.forge', 'controller');
    const staleWorktree = join(controllerHome, 'managed-worktrees', 'old-wt');
    const activeWorktree = join(controllerHome, 'managed-worktrees', 'active-wt');
    const staleDerived = join(homeDir, 'Library', 'Developer', 'Xcode', 'DerivedData', 'OldApp-abc');
    const staleNpm = join(homeDir, '.npm', '_cacache', 'old-entry');
    const wechatDir = join(homeDir, 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data');
    const projectRoot = join(root, 'registered-project');
    const staleDist = join(projectRoot, 'dist');

    for (const dir of [staleWorktree, activeWorktree, staleDerived, staleNpm, wechatDir, staleDist]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'file.bin'), '12345678');
      age(dir);
    }

    const report = cleanupDeveloperAndForgeResources({
      controllerHome,
      homeDir,
      registeredProjectRoots: [projectRoot],
      activeWorktreePaths: [activeWorktree],
      nowMs: Date.now(),
      processCommands: [],
    });

    expect(existsSync(staleWorktree)).toBe(false);
    expect(existsSync(activeWorktree)).toBe(true);
    expect(existsSync(staleDerived)).toBe(false);
    expect(existsSync(staleNpm)).toBe(false);
    expect(existsSync(staleDist)).toBe(false);
    expect(existsSync(wechatDir)).toBe(true);
    expect(report.byCategory.forge_worktrees.removed).toBe(1);
    expect(report.byCategory.xcode_derived_data.removed).toBe(1);
    expect(report.byCategory.package_and_compiler_caches.removed).toBe(1);
    expect(report.byCategory.project_build_artifacts.removed).toBe(1);
  });

  test('blocks unmanaged simctl create/clone and platform downloads unless explicitly authorized', () => {
    expect(() => assertNoUnmanagedSimulatorMutation(['xcrun', 'simctl', 'create', 'Test', 'iPhone 17'], {})).toThrow(
      /SIMULATOR_CREATION_BLOCKED/,
    );
    expect(() => assertNoUnmanagedSimulatorMutation('xcrun simctl clone UUID TestClone', {})).toThrow(
      /SIMULATOR_CREATION_BLOCKED/,
    );
    expect(() => assertNoUnmanagedSimulatorMutation('xcodebuild -downloadPlatform iOS', {})).toThrow(
      /SIMULATOR_DOWNLOAD_BLOCKED/,
    );
    expect(() => assertNoUnmanagedSimulatorMutation(['xcrun', 'simctl', 'list', 'devices'], {})).not.toThrow();
    expect(() =>
      assertNoUnmanagedSimulatorMutation(['xcrun', 'simctl', 'create', 'Test', 'iPhone 17'], {
        FORGE_ALLOW_SIMULATOR_CREATE: '1',
      }),
    ).not.toThrow();
  });
});
