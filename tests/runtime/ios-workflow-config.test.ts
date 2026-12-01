import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  FORGE_CONFIG_GIT_POLICY,
  inspectRepositoryForgeConfigGitPolicy,
  readIosWorkflowConfig,
} from '../../src/runtime/safe-tooling/ios-workflow-config';

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function repository() {
  const root = mkdtempSync(join(tmpdir(), 'forge-ios-workflow-'));
  roots.push(root);
  return root;
}

function writeConfig(root: string, value: unknown) {
  const directory = join(root, '.forge');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'ios-workflow.json'), JSON.stringify(value), 'utf8');
}

describe('Forge shared iOS workflow config', () => {
  test('uses automatic discovery defaults when a project has no config', () => {
    const root = repository();
    const result = readIosWorkflowConfig(root);
    expect(result.ready).toBe(true);
    if (!result.ready) throw new Error('unexpected config error');
    expect(result.configured).toBe(false);
    expect(result.config.schemaVersion).toBe(1);
  });

  test('loads project, Simulator preview, physical-device and explicit test defaults', () => {
    const root = repository();
    writeConfig(root, {
      schemaVersion: 1,
      project: {
        workspace: 'App.xcworkspace',
        scheme: 'App',
        configuration: 'Debug',
        bundleId: 'com.example.app',
      },
      preview: {
        target: 'simulator',
        simulator: { name: 'iPhone 17 Pro', udid: 'SIM-1' },
        cleanupPolicy: 'keep',
        launchWaitMs: 0,
        screenshotLabel: 'acceptance',
      },
      tests: {
        scheme: 'AppTests',
        simulator: { udid: 'SIM-1' },
        onlyTesting: ['AppTests/LaunchTests/testLaunch'],
        parallelTesting: false,
        maxParallelTestingWorkers: 1,
      },
    });
    const result = readIosWorkflowConfig(root);
    expect(result.ready).toBe(true);
    if (!result.ready) throw new Error('unexpected config error');
    expect(result.configured).toBe(true);
    expect(result.config.project?.workspace).toBe('App.xcworkspace');
    expect(result.config.preview?.simulator?.udid).toBe('SIM-1');
    expect(result.config.tests?.onlyTesting).toEqual(['AppTests/LaunchTests/testLaunch']);
    expect(result.config.tests?.parallelTesting).toBe(false);
  });

  test('rejects unknown fields and unsupported schema versions', () => {
    const root = repository();
    writeConfig(root, { schemaVersion: 1, preview: { simulatorName: 'not-a-supported-key' } });
    const result = readIosWorkflowConfig(root);
    expect(result.ready).toBe(false);
    if (result.ready) throw new Error('expected invalid config');
    expect(result.error.code).toBe('IOS_WORKFLOW_CONFIG_INVALID');
    expect(result.error.message).toContain('unsupported field');

    writeConfig(root, { schemaVersion: 2 });
    const unsupported = readIosWorkflowConfig(root);
    expect(unsupported.ready).toBe(false);
    if (unsupported.ready) throw new Error('expected invalid config');
    expect(unsupported.error.message).toContain('schemaVersion must be 1');
  });

  test('requires an exact UDID for physical-device build targets', () => {
    const root = repository();
    writeConfig(root, {
      schemaVersion: 1,
      preview: { target: 'physical_device', physicalDevice: { selector: 'greyson' } },
    });
    const missingUdid = readIosWorkflowConfig(root);
    expect(missingUdid.ready).toBe(false);
    if (missingUdid.ready) throw new Error('expected physical-device UDID requirement');
    expect(missingUdid.error.message).toContain('preview.physicalDevice.udid is required');

    writeConfig(root, {
      schemaVersion: 1,
      preview: { target: 'physical_device', physicalDevice: { selector: 'greyson', udid: '00008150-TEST' } },
    });
    const valid = readIosWorkflowConfig(root);
    expect(valid.ready).toBe(true);
    if (!valid.ready) throw new Error('expected valid physical-device config');
    expect(valid.config.preview?.physicalDevice?.udid).toBe('00008150-TEST');
  });

  test('rejects repository path traversal and excessive parallel test workers', () => {
    const root = repository();
    writeConfig(root, { schemaVersion: 1, project: { workspace: '../Other.xcworkspace' } });
    const traversal = readIosWorkflowConfig(root);
    expect(traversal.ready).toBe(false);
    if (traversal.ready) throw new Error('expected path rejection');
    expect(traversal.error.message).toContain('must stay inside the repository');

    writeConfig(root, { schemaVersion: 1, tests: { maxParallelTestingWorkers: 3 } });
    const workers = readIosWorkflowConfig(root);
    expect(workers.ready).toBe(false);
    if (workers.ready) throw new Error('expected worker limit rejection');
    expect(workers.error.message).toContain('must be 1 or 2');
  });

  test('loads and validates signing, checks, and scheduling declarative config', () => {
    const root = repository();
    writeConfig(root, {
      schemaVersion: 1,
      project: { scheme: 'App', bundleId: 'com.example.app' },
      signing: {
        expectedTeamId: 'TEAM12345',
        expectedBundleId: 'com.example.app',
        requiredEntitlements: {
          'aps-environment': 'production',
          'com.apple.developer.applesignin': ['Default'],
          'com.apple.developer.associated-domains': true,
        },
      },
      checks: {
        preflight: ['bun run check:type'],
        build: ['xcodebuild -version'],
        test: ['bun test tests/ios.test.ts'],
      },
      scheduling: {
        priority: 'high',
        preemptible: false,
        queueTimeoutMs: 120_000,
      },
    });
    const valid = readIosWorkflowConfig(root);
    expect(valid.ready).toBe(true);
    if (!valid.ready) throw new Error('unexpected config error');
    expect(valid.config.signing?.expectedTeamId).toBe('TEAM12345');
    expect(valid.config.signing?.expectedBundleId).toBe('com.example.app');
    expect(valid.config.signing?.requiredEntitlements?.['aps-environment']).toBe('production');
    expect(valid.config.checks?.preflight).toEqual(['bun run check:type']);
    expect(valid.config.scheduling).toEqual({
      priority: 'high',
      preemptible: false,
      queueTimeoutMs: 120_000,
    });

    writeConfig(root, { schemaVersion: 1, signing: { expectedBundleId: 'invalid-bundle' } });
    const badBundle = readIosWorkflowConfig(root);
    expect(badBundle.ready).toBe(false);
    if (badBundle.ready) throw new Error('expected invalid bundle id');
    expect(badBundle.error.message).toContain('signing.expectedBundleId');

    writeConfig(root, { schemaVersion: 1, scheduling: { priority: 'urgent' } });
    const badPriority = readIosWorkflowConfig(root);
    expect(badPriority.ready).toBe(false);
    if (badPriority.ready) throw new Error('expected invalid priority');
    expect(badPriority.error.message).toContain('scheduling.priority');
  });

  test('classifies shared Git-tracked .forge configs vs machine-local ignored artifacts', () => {
    const root = repository();
    const forgeDir = join(root, '.forge');
    const controllerTarget = mkdtempSync(join(tmpdir(), 'forge-controller-target-'));
    roots.push(controllerTarget);
    mkdirSync(join(forgeDir, 'ios'), { recursive: true });
    mkdirSync(join(forgeDir, 'review-artifacts'), { recursive: true });
    writeFileSync(join(forgeDir, 'ios-workflow.json'), JSON.stringify({ schemaVersion: 1 }), 'utf8');
    writeFileSync(join(forgeDir, 'checks.json'), JSON.stringify({ checks: [] }), 'utf8');
    writeFileSync(join(forgeDir, 'external-filesystem-grants.json'), '{}', 'utf8');
    symlinkSync(controllerTarget, join(forgeDir, 'interactions'));

    const report = inspectRepositoryForgeConfigGitPolicy(root);
    expect(FORGE_CONFIG_GIT_POLICY.trackInGit.map((entry) => entry.path)).toContain('.forge/ios-workflow.json');
    expect(FORGE_CONFIG_GIT_POLICY.trackInGit.map((entry) => entry.path)).toContain('.forge/checks.json');
    expect(report.trackedRecommended.find((entry) => entry.path === '.forge/ios-workflow.json')?.exists).toBe(true);
    expect(report.trackedRecommended.find((entry) => entry.path === '.forge/checks.json')?.exists).toBe(true);
    expect(report.ignoredRecommended.find((entry) => entry.path === '.forge/external-filesystem-grants.json')?.exists).toBe(
      true,
    );
    expect(report.ignoredRecommended.find((entry) => entry.path === '.forge/ios/')?.exists).toBe(true);
    expect(report.ignoredRecommended.find((entry) => entry.path === '.forge/review-artifacts/')?.exists).toBe(true);
    const interactionRule = report.ignoredRecommended.find((entry) => entry.path === '.forge/interactions');
    expect(interactionRule?.exists).toBe(true);
    expect(interactionRule?.isSymlink).toBe(true);
    expect(report.gitCommitReminder.some((line) => line.includes('.forge/ios-workflow.json'))).toBe(true);
  });
});
