import { describe, expect, test } from 'bun:test';
import {
  deriveDeliveryIdentityChain,
  summarizeDeliveryIdentityChain,
} from '../../src/runtime/release/delivery-identity-chain';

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
});
