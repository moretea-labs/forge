import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MultiRepositoryMcpToolContext } from '../../adapters/mcp/multi-repository';
import { projectSemanticsCapabilityExecutionSchema } from '../../adapters/mcp/runtime-gateway/project-capability';
import {
  callRhProjectProjectOperation,
  isRhProjectProjectOperation,
} from '../../adapters/mcp/runtime-gateway/rh-project-project-operations';
import { RH_PROJECT_OPERATIONS } from '../../src/runtime/control-plane/facade/rh-project-operation-contract';
import {
  deriveDeliveryIdentityChain,
  summarizeDeliveryIdentityChain,
} from '../../src/runtime/release/delivery-identity-chain';
import {
  deriveDeliveryIdentityChainFromAuthorities,
  extractDeliveryObservationsFromExecutionJobs,
  parseInfoPlistBundleIdentity,
  readBundleIdentityFromAppPath,
} from '../../src/runtime/release/delivery-identity-receipts';

describe('Delivery Identity Chain (#741)', () => {
  test('verifies end-to-end traceability across Avela (macOS), Kidney V2 (iOS), and TempoVela (iOS) on version change', () => {
    const apps = [
      {
        targetApp: 'Avela',
        platform: 'macos' as const,
        bundleId: 'com.moretea.avela',
        deviceId: 'mac-local-1',
        version: '2.1.0',
        buildNumber: '210',
      },
      {
        targetApp: 'Kidney V2',
        platform: 'ios' as const,
        bundleId: 'com.moretea.kidneyv2',
        deviceId: 'ios-sim-1',
        version: '2.4.1',
        buildNumber: '241',
      },
      {
        targetApp: 'TempoVela',
        platform: 'ios' as const,
        bundleId: 'com.moretea.tempovela',
        deviceId: 'ios-dev-1',
        version: '1.8.0',
        buildNumber: '180',
      },
    ];

    for (const app of apps) {
      const chain = deriveDeliveryIdentityChain({
        targetApp: app.targetApp,
        platform: app.platform,
        expectedBundleId: app.bundleId,
        expectedDeviceId: app.deviceId,
        source: {
          repoId: `repo_${app.targetApp}`,
          checkoutId: 'chk_main',
          branch: 'main',
          commitSha: 'sha_v2',
          dirty: false,
        },
        build: {
          targetApp: app.targetApp,
          platform: app.platform,
          configuration: 'Release',
          sourceCommitSha: 'sha_v2',
          checkoutId: 'chk_main',
          dirtyAtBuild: false,
        },
        artifact: {
          artifactId: `art_${app.version}`,
          digest: `sha256:${app.buildNumber}`,
          bundleId: app.bundleId,
          version: app.version,
          buildNumber: app.buildNumber,
          sourceCommitSha: 'sha_v2',
          checkoutId: 'chk_main',
        },
        install: {
          deviceId: app.deviceId,
          bundleId: app.bundleId,
          version: app.version,
          buildNumber: app.buildNumber,
          artifactDigest: `sha256:${app.buildNumber}`,
        },
        running: {
          deviceId: app.deviceId,
          bundleId: app.bundleId,
          version: app.version,
          buildNumber: app.buildNumber,
          artifactDigest: `sha256:${app.buildNumber}`,
        },
        acceptance: {
          issueNumber: 741,
          acceptedByUser: true,
          acceptedVersion: app.version,
          acceptedBuildNumber: app.buildNumber,
        },
      });

      expect(chain.readOnly).toBe(true);
      expect(chain.status).toBe('verified_current');
      expect(chain.isLatestCompleteCode).toBe(true);
      expect(chain.mismatches).toHaveLength(0);

      const view = summarizeDeliveryIdentityChain(chain);
      expect(view.isLatestCompleteCode).toBe(true);
      expect(view.summary).toContain(app.version);
    }
  });

  test('classifies stale artifact, wrong checkout/device/bundle, not built, not installed, stale running, and not verified without reporting success', () => {
    const base = {
      targetApp: 'Kidney V2',
      platform: 'ios' as const,
      expectedBundleId: 'com.moretea.kidneyv2',
      expectedDeviceId: 'ios-dev-1',
      source: { repoId: 'repo_kv2', checkoutId: 'chk_main', commitSha: 'sha_new', dirty: false },
      build: {
        targetApp: 'Kidney V2',
        platform: 'ios' as const,
        configuration: 'Debug',
        sourceCommitSha: 'sha_new',
        checkoutId: 'chk_main',
      },
      artifact: {
        artifactId: 'art_1',
        digest: 'sha256:new',
        bundleId: 'com.moretea.kidneyv2',
        version: '2.5.0',
        buildNumber: '250',
        sourceCommitSha: 'sha_new',
        checkoutId: 'chk_main',
      },
      install: {
        deviceId: 'ios-dev-1',
        bundleId: 'com.moretea.kidneyv2',
        version: '2.5.0',
        buildNumber: '250',
        artifactDigest: 'sha256:new',
      },
      running: {
        deviceId: 'ios-dev-1',
        bundleId: 'com.moretea.kidneyv2',
        version: '2.5.0',
        buildNumber: '250',
        artifactDigest: 'sha256:new',
      },
      acceptance: { acceptedByUser: true, acceptedVersion: '2.5.0', acceptedBuildNumber: '250' },
    };

    const staleArtifact = deriveDeliveryIdentityChain({
      ...base,
      artifact: { ...base.artifact, sourceCommitSha: 'sha_old' },
    });
    expect(staleArtifact.status).toBe('stale_artifact');
    expect(staleArtifact.isLatestCompleteCode).toBe(false);

    const wrongCheckout = deriveDeliveryIdentityChain({
      ...base,
      artifact: { ...base.artifact, checkoutId: 'chk_other' },
    });
    expect(wrongCheckout.status).toBe('wrong_checkout');
    expect(wrongCheckout.isLatestCompleteCode).toBe(false);

    const wrongDevice = deriveDeliveryIdentityChain({
      ...base,
      running: { ...base.running, deviceId: 'ios-sim-other' },
    });
    expect(wrongDevice.status).toBe('wrong_device');
    expect(wrongDevice.isLatestCompleteCode).toBe(false);

    const wrongBundle = deriveDeliveryIdentityChain({
      ...base,
      install: { ...base.install, bundleId: 'com.moretea.wrong' },
    });
    expect(wrongBundle.status).toBe('wrong_bundle');
    expect(wrongBundle.isLatestCompleteCode).toBe(false);

    const notBuilt = deriveDeliveryIdentityChain({
      ...base,
      build: 'unknown',
      artifact: 'unknown',
      install: 'unknown',
      running: 'unknown',
    });
    expect(notBuilt.status).toBe('not_built');
    expect(notBuilt.links.artifact.observability).toBe('unknown');

    const notInstalled = deriveDeliveryIdentityChain({
      ...base,
      install: 'unknown',
      running: 'unknown',
    });
    expect(notInstalled.status).toBe('not_installed');

    const staleRunning = deriveDeliveryIdentityChain({
      ...base,
      running: { ...base.running, version: '2.4.0', buildNumber: '240', artifactDigest: 'sha256:old' },
    });
    expect(staleRunning.status).toBe('stale_running_version');
    expect(staleRunning.isLatestCompleteCode).toBe(false);

    const notVerified = deriveDeliveryIdentityChain({
      ...base,
      acceptance: 'unknown',
    });
    expect(notVerified.status).toBe('not_verified');
    expect(notVerified.links.acceptance.observability).toBe('unknown');
  });

  test('reads macOS and iOS bundle identities from Info.plist without mutating artifacts', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-delivery-plist-'));
    try {
      const macApp = join(root, 'Avela.app');
      mkdirSync(join(macApp, 'Contents'), { recursive: true });
      writeFileSync(
        join(macApp, 'Contents', 'Info.plist'),
        [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<plist version="1.0"><dict>',
          '  <key>CFBundleIdentifier</key><string>com.moretea.avela</string>',
          '  <key>CFBundleShortVersionString</key><string>1.0.6</string>',
          '  <key>CFBundleVersion</key><string>106</string>',
          '</dict></plist>',
        ].join('\n'),
        'utf8',
      );

      const iosApp = join(root, 'TempoVela.app');
      mkdirSync(iosApp, { recursive: true });
      writeFileSync(
        join(iosApp, 'Info.plist'),
        [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<plist version="1.0"><dict>',
          '  <key>CFBundleIdentifier</key><string>com.moretea.tempovela</string>',
          '  <key>CFBundleShortVersionString</key><string>1.8.0</string>',
          '  <key>CFBundleVersion</key><string>180</string>',
          '</dict></plist>',
        ].join('\n'),
        'utf8',
      );

      const macIdentity = readBundleIdentityFromAppPath(macApp);
      expect(macIdentity?.bundleId).toBe('com.moretea.avela');
      expect(macIdentity?.version).toBe('1.0.6');
      expect(macIdentity?.buildNumber).toBe('106');
      expect(macIdentity?.plistDigest).toMatch(/^sha256:[0-9a-f]{16}$/);

      const iosIdentity = readBundleIdentityFromAppPath(iosApp);
      expect(iosIdentity?.bundleId).toBe('com.moretea.tempovela');
      expect(iosIdentity?.version).toBe('1.8.0');
      expect(iosIdentity?.buildNumber).toBe('180');

      expect(parseInfoPlistBundleIdentity('<plist><dict></dict></plist>')).toBeUndefined();
      expect(readBundleIdentityFromAppPath(join(root, 'Missing.app'))).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('derives end-to-end chain from ExecutionJob receipts and Info.plist across a version bump while ignoring failed jobs', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-delivery-e2e-'));
    try {
      const appPath = join(root, 'KidneyV2.app');
      mkdirSync(appPath, { recursive: true });
      writeFileSync(
        join(appPath, 'Info.plist'),
        [
          '<plist version="1.0"><dict>',
          '  <key>CFBundleIdentifier</key><string>com.moretea.kidneyv2</string>',
          '  <key>CFBundleShortVersionString</key><string>2.5.0</string>',
          '  <key>CFBundleVersion</key><string>250</string>',
          '</dict></plist>',
        ].join('\n'),
        'utf8',
      );

      const jobsBeforeDeploy = [
        {
          id: 'job_failed_install',
          status: 'failed',
          finishedAt: '2026-12-09T00:05:00Z',
          payload: { operation: 'ios.install' },
          result: {
            bundleId: 'com.moretea.kidneyv2',
            deviceId: 'ios-dev-1',
            version: '2.5.0',
            buildNumber: '250',
          },
        },
        {
          id: 'job_build_250',
          status: 'succeeded',
          finishedAt: '2026-12-09T00:04:00Z',
          payload: { operation: 'ios.xcodebuild' },
          result: {
            targetApp: 'Kidney V2',
            platform: 'ios',
            configuration: 'Release',
            sourceCommitSha: 'sha_250',
            checkoutId: 'chk_main',
            dirtyAtBuild: false,
          },
        },
        {
          id: 'job_old_install_241',
          status: 'succeeded',
          finishedAt: '2026-12-08T12:00:00Z',
          payload: { operation: 'ios.install' },
          result: {
            bundleId: 'com.moretea.kidneyv2',
            deviceId: 'ios-dev-1',
            version: '2.4.1',
            buildNumber: '241',
          },
        },
        {
          id: 'job_old_launch_241',
          status: 'succeeded',
          finishedAt: '2026-12-08T12:01:00Z',
          payload: { operation: 'ios.launch' },
          result: {
            bundleId: 'com.moretea.kidneyv2',
            deviceId: 'ios-dev-1',
            version: '2.4.1',
            buildNumber: '241',
          },
        },
      ];

      const extracted = extractDeliveryObservationsFromExecutionJobs(jobsBeforeDeploy, {
        targetApp: 'Kidney V2',
        platform: 'ios',
        expectedBundleId: 'com.moretea.kidneyv2',
      });
      expect(extracted.install?.jobId).toBe('job_old_install_241');

      const stale = deriveDeliveryIdentityChainFromAuthorities({
        targetApp: 'Kidney V2',
        platform: 'ios',
        expectedBundleId: 'com.moretea.kidneyv2',
        expectedDeviceId: 'ios-dev-1',
        source: { repoId: 'repo_kv2', checkoutId: 'chk_main', commitSha: 'sha_250', dirty: false },
        executionJobs: jobsBeforeDeploy,
        artifactAppPath: appPath,
      });
      expect(stale.chain.status).toBe('stale_install');
      expect(stale.chain.isLatestCompleteCode).toBe(false);
      expect(stale.view.isLatestCompleteCode).toBe(false);
      expect(stale.provenance.build).toBe('execution_job:job_build_250');
      expect(stale.provenance.artifact).toContain('app_bundle_plist:');
      expect(stale.provenance.install).toBe('execution_job:job_old_install_241');

      const jobsAfterDeploy = [
        ...jobsBeforeDeploy,
        {
          id: 'job_install_250',
          status: 'succeeded',
          finishedAt: '2026-12-09T00:10:00Z',
          payload: { operation: 'ios.install' },
          result: {
            bundleId: 'com.moretea.kidneyv2',
            deviceId: 'ios-dev-1',
            version: '2.5.0',
            buildNumber: '250',
          },
        },
        {
          id: 'job_launch_250',
          status: 'succeeded',
          finishedAt: '2026-12-09T00:11:00Z',
          payload: { operation: 'ios.launch' },
          result: {
            bundleId: 'com.moretea.kidneyv2',
            deviceId: 'ios-dev-1',
            version: '2.5.0',
            buildNumber: '250',
          },
        },
      ];

      const verified = deriveDeliveryIdentityChainFromAuthorities({
        targetApp: 'Kidney V2',
        platform: 'ios',
        expectedBundleId: 'com.moretea.kidneyv2',
        expectedDeviceId: 'ios-dev-1',
        source: { repoId: 'repo_kv2', checkoutId: 'chk_main', commitSha: 'sha_250', dirty: false },
        executionJobs: jobsAfterDeploy,
        artifactAppPath: appPath,
        acceptance: { issueNumber: 741, acceptedByUser: true, acceptedVersion: '2.5.0', acceptedBuildNumber: '250' },
      });
      expect(verified.chain.status).toBe('verified_current');
      expect(verified.chain.isLatestCompleteCode).toBe(true);
      expect(verified.view.isLatestCompleteCode).toBe(true);
      expect(verified.provenance.install).toBe('execution_job:job_install_250');
      expect(verified.provenance.running).toBe('execution_job:job_launch_250');
      expect(verified.provenance.acceptance).toBe('issue_acceptance');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('exposes read-only delivery_identity_status on controller.project_semantics with schema and provenance', () => {
    expect((RH_PROJECT_OPERATIONS as readonly string[]).includes('delivery_identity_status')).toBe(true);
    expect(isRhProjectProjectOperation('delivery_identity_status')).toBe(true);

    const schema = projectSemanticsCapabilityExecutionSchema() as {
      actions: Record<string, { readOnly: boolean; risk: string }>;
      argumentsSchema: { properties: Record<string, unknown> };
    };
    expect(schema.actions.delivery_identity_status).toEqual({
      readOnly: true,
      risk: 'readonly',
    });
    expect(schema.argumentsSchema.properties.target_app).toBeDefined();
    expect(schema.argumentsSchema.properties.delivery_platform).toBeDefined();
    expect(schema.argumentsSchema.properties.expected_bundle_id).toBeDefined();
    expect(schema.argumentsSchema.properties.expected_device_id).toBeDefined();
    expect(schema.argumentsSchema.properties.artifact_app_path).toBeDefined();

    const root = mkdtempSync(join(tmpdir(), 'forge-delivery-op-'));
    try {
      const controllerHome = join(root, 'controller-home');
      const appPath = join(root, 'Avela.app');
      mkdirSync(join(appPath, 'Contents'), { recursive: true });
      writeFileSync(
        join(appPath, 'Contents', 'Info.plist'),
        [
          '<plist version="1.0"><dict>',
          '  <key>CFBundleIdentifier</key><string>com.moretea.avela</string>',
          '  <key>CFBundleShortVersionString</key><string>1.0.6</string>',
          '  <key>CFBundleVersion</key><string>106</string>',
          '</dict></plist>',
        ].join('\n'),
        'utf8',
      );

      const ctx = { controllerHome } as unknown as MultiRepositoryMcpToolContext;

      const invalidPlatform = callRhProjectProjectOperation(ctx, undefined, 'delivery_identity_status', {
        target_app: 'Avela',
        delivery_platform: 'android',
        expected_bundle_id: 'com.moretea.avela',
        expected_device_id: 'mac-local-1',
      });
      expect(invalidPlatform?.isError).toBe(true);

      const res = callRhProjectProjectOperation(ctx, undefined, 'delivery_identity_status', {
        target_app: 'Avela',
        delivery_platform: 'macos',
        expected_bundle_id: 'com.moretea.avela',
        expected_device_id: 'mac-local-1',
        artifact_app_path: appPath,
        issue_number: 741,
        accepted_by_user: false,
      });
      expect(res).toBeDefined();
      expect(res?.isError).toBeFalsy();
      const payload = res?.structuredContent as {
        data: {
          authority: string;
          readOnly: boolean;
          inspectedExecutionJobs: number;
          chain: { status: string; isLatestCompleteCode: boolean; links: { artifact: { observability: string } } };
          view: { status: string; summary: string };
          provenance: { source: string; artifact: string; install: string; acceptance: string };
        };
      };
      expect(payload.data.authority).toBe('delivery_identity_chain');
      expect(payload.data.readOnly).toBe(true);
      expect(payload.data.inspectedExecutionJobs).toBe(0);
      expect(payload.data.chain.status).toBe('not_built');
      expect(payload.data.chain.isLatestCompleteCode).toBe(false);
      expect(payload.data.chain.links.artifact.observability).toBe('observed');
      expect(payload.data.provenance.source).toBe('unknown');
      expect(payload.data.provenance.artifact).toContain('app_bundle_plist:');
      expect(payload.data.provenance.install).toBe('unknown');
      expect(payload.data.provenance.acceptance).toBe('issue_acceptance');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
