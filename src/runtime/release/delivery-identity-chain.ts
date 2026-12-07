export type DeliveryPlatform = 'macos' | 'ios';

export type DeliveryLinkObservability = 'observed' | 'unknown';

export interface SourceIdentityObservation {
  repoId: string;
  checkoutId: string;
  branch?: string | null;
  commitSha: string;
  dirty: boolean;
}

export interface BuildInputObservation {
  targetApp: string;
  platform: DeliveryPlatform;
  configuration: string;
  sourceCommitSha?: string;
  checkoutId?: string;
  dirtyAtBuild?: boolean;
  inputManifestDigest?: string;
}

export interface ArtifactIdentityObservation {
  artifactId: string;
  digest: string;
  bundleId: string;
  version: string;
  buildNumber: string;
  sourceCommitSha?: string;
  checkoutId?: string;
}

export interface DeviceInstallObservation {
  deviceId: string;
  deviceName?: string;
  bundleId: string;
  version: string;
  buildNumber: string;
  artifactDigest?: string;
  installedAt?: string;
}

export interface RunningAppObservation {
  deviceId: string;
  bundleId: string;
  version: string;
  buildNumber: string;
  artifactDigest?: string;
  processId?: string;
  observedAt?: string;
}

export interface AcceptanceObservation {
  issueNumber?: number;
  acceptedByUser: boolean;
  acceptedVersion?: string;
  acceptedBuildNumber?: string;
}

export type DeliveryChainClassification =
  | 'verified_current'
  | 'stale_artifact'
  | 'wrong_checkout'
  | 'wrong_device'
  | 'wrong_bundle'
  | 'stale_install'
  | 'stale_running_version'
  | 'not_built'
  | 'not_installed'
  | 'not_running'
  | 'not_verified';

export interface DeliveryChainMismatch {
  code: Exclude<DeliveryChainClassification, 'verified_current'>;
  stage: 'source' | 'build' | 'artifact' | 'install' | 'running' | 'acceptance';
  detail: string;
}

export interface DeliveryIdentityChainInput {
  targetApp: string;
  platform: DeliveryPlatform;
  expectedBundleId: string;
  expectedDeviceId: string;
  source?: SourceIdentityObservation | 'unknown';
  build?: BuildInputObservation | 'unknown';
  artifact?: ArtifactIdentityObservation | 'unknown';
  install?: DeviceInstallObservation | 'unknown';
  running?: RunningAppObservation | 'unknown';
  acceptance?: AcceptanceObservation | 'unknown';
}

export interface DeliveryIdentityChainResult {
  schemaVersion: 1;
  readOnly: true;
  targetApp: string;
  platform: DeliveryPlatform;
  status: DeliveryChainClassification;
  isLatestCompleteCode: boolean;
  mismatches: DeliveryChainMismatch[];
  links: {
    source: { observability: DeliveryLinkObservability; commitSha?: string; checkoutId?: string; dirty?: boolean };
    build: { observability: DeliveryLinkObservability; configuration?: string; sourceCommitSha?: string };
    artifact: {
      observability: DeliveryLinkObservability;
      artifactId?: string;
      digest?: string;
      bundleId?: string;
      version?: string;
      buildNumber?: string;
    };
    install: {
      observability: DeliveryLinkObservability;
      deviceId?: string;
      bundleId?: string;
      version?: string;
      buildNumber?: string;
      artifactDigest?: string;
    };
    running: {
      observability: DeliveryLinkObservability;
      deviceId?: string;
      bundleId?: string;
      version?: string;
      buildNumber?: string;
      artifactDigest?: string;
    };
    acceptance: { observability: DeliveryLinkObservability; issueNumber?: number; acceptedByUser?: boolean };
  };
}

function isObserved<T>(value: T | 'unknown' | undefined): value is T {
  return value !== undefined && value !== 'unknown';
}

export function deriveDeliveryIdentityChain(input: DeliveryIdentityChainInput): DeliveryIdentityChainResult {
  const mismatches: DeliveryChainMismatch[] = [];

  const source = isObserved(input.source) ? input.source : undefined;
  const build = isObserved(input.build) ? input.build : undefined;
  const artifact = isObserved(input.artifact) ? input.artifact : undefined;
  const install = isObserved(input.install) ? input.install : undefined;
  const running = isObserved(input.running) ? input.running : undefined;
  const acceptance = isObserved(input.acceptance) ? input.acceptance : undefined;

  if (!source) {
    mismatches.push({
      code: 'not_verified',
      stage: 'source',
      detail: 'Canonical source identity is unknown.',
    });
  } else if (source.dirty) {
    mismatches.push({
      code: 'stale_artifact',
      stage: 'source',
      detail: 'Source workspace has uncommitted changes; any prior build cannot represent current source.',
    });
  }

  if (!build) {
    mismatches.push({
      code: 'not_built',
      stage: 'build',
      detail: 'Build configuration/input manifest has not been observed.',
    });
  } else {
    if (build.dirtyAtBuild) {
      mismatches.push({
        code: 'stale_artifact',
        stage: 'build',
        detail: 'Build was produced from a dirty workspace.',
      });
    }
    if (source && build.sourceCommitSha && build.sourceCommitSha !== source.commitSha) {
      mismatches.push({
        code: 'stale_artifact',
        stage: 'build',
        detail: `Build commit (${build.sourceCommitSha}) differs from source (${source.commitSha}).`,
      });
    }
    if (source && build.checkoutId && build.checkoutId !== source.checkoutId) {
      mismatches.push({
        code: 'wrong_checkout',
        stage: 'build',
        detail: `Build checkout (${build.checkoutId}) differs from source checkout (${source.checkoutId}).`,
      });
    }
  }

  if (!artifact) {
    mismatches.push({
      code: 'not_built',
      stage: 'artifact',
      detail: 'No built artifact receipt is present.',
    });
  } else {
    if (artifact.bundleId !== input.expectedBundleId) {
      mismatches.push({
        code: 'wrong_bundle',
        stage: 'artifact',
        detail: `Artifact bundle (${artifact.bundleId}) differs from expected (${input.expectedBundleId}).`,
      });
    }
    if (source && artifact.checkoutId && artifact.checkoutId !== source.checkoutId) {
      mismatches.push({
        code: 'wrong_checkout',
        stage: 'artifact',
        detail: `Artifact checkout (${artifact.checkoutId}) differs from source checkout (${source.checkoutId}).`,
      });
    }
    if (source && artifact.sourceCommitSha && artifact.sourceCommitSha !== source.commitSha) {
      mismatches.push({
        code: 'stale_artifact',
        stage: 'artifact',
        detail: `Artifact commit (${artifact.sourceCommitSha}) differs from source (${source.commitSha}).`,
      });
    }
  }

  if (!install) {
    mismatches.push({
      code: 'not_installed',
      stage: 'install',
      detail: 'No device install receipt is observed.',
    });
  } else {
    if (install.deviceId !== input.expectedDeviceId) {
      mismatches.push({
        code: 'wrong_device',
        stage: 'install',
        detail: `Installed on device (${install.deviceId}) instead of expected (${input.expectedDeviceId}).`,
      });
    }
    if (install.bundleId !== input.expectedBundleId) {
      mismatches.push({
        code: 'wrong_bundle',
        stage: 'install',
        detail: `Installed bundle (${install.bundleId}) differs from expected (${input.expectedBundleId}).`,
      });
    }
    if (artifact) {
      if (
        (install.artifactDigest && install.artifactDigest !== artifact.digest) ||
        install.version !== artifact.version ||
        install.buildNumber !== artifact.buildNumber
      ) {
        mismatches.push({
          code: 'stale_install',
          stage: 'install',
          detail: `Installed ${install.version} (${install.buildNumber}) differs from artifact ${artifact.version} (${artifact.buildNumber}).`,
        });
      }
    }
  }

  if (!running) {
    mismatches.push({
      code: 'not_running',
      stage: 'running',
      detail: 'Running app identity is not observed.',
    });
  } else {
    if (running.deviceId !== input.expectedDeviceId) {
      mismatches.push({
        code: 'wrong_device',
        stage: 'running',
        detail: `Observed running on device (${running.deviceId}) instead of expected (${input.expectedDeviceId}).`,
      });
    }
    if (running.bundleId !== input.expectedBundleId) {
      mismatches.push({
        code: 'wrong_bundle',
        stage: 'running',
        detail: `Observed running bundle (${running.bundleId}) differs from expected (${input.expectedBundleId}).`,
      });
    }
    if (install) {
      if (
        (running.artifactDigest && install.artifactDigest && running.artifactDigest !== install.artifactDigest) ||
        running.version !== install.version ||
        running.buildNumber !== install.buildNumber
      ) {
        mismatches.push({
          code: 'stale_running_version',
          stage: 'running',
          detail: `Running ${running.version} (${running.buildNumber}) differs from installed ${install.version} (${install.buildNumber}).`,
        });
      }
    } else if (artifact) {
      if (
        (running.artifactDigest && running.artifactDigest !== artifact.digest) ||
        running.version !== artifact.version ||
        running.buildNumber !== artifact.buildNumber
      ) {
        mismatches.push({
          code: 'stale_running_version',
          stage: 'running',
          detail: `Running ${running.version} (${running.buildNumber}) differs from artifact ${artifact.version} (${artifact.buildNumber}).`,
        });
      }
    }
  }

  if (!acceptance || !acceptance.acceptedByUser) {
    mismatches.push({
      code: 'not_verified',
      stage: 'acceptance',
      detail: 'User/Issue acceptance is not yet recorded.',
    });
  } else if (
    running &&
    ((acceptance.acceptedVersion && acceptance.acceptedVersion !== running.version) ||
      (acceptance.acceptedBuildNumber && acceptance.acceptedBuildNumber !== running.buildNumber))
  ) {
    mismatches.push({
      code: 'not_verified',
      stage: 'acceptance',
      detail: 'Recorded acceptance does not match the currently running version/build.',
    });
  }

  const priorityOrder: Exclude<DeliveryChainClassification, 'verified_current'>[] = [
    'wrong_device',
    'wrong_bundle',
    'wrong_checkout',
    'stale_artifact',
    'not_built',
    'stale_install',
    'not_installed',
    'stale_running_version',
    'not_running',
    'not_verified',
  ];

  let status: DeliveryChainClassification = 'verified_current';
  if (mismatches.length > 0) {
    status = priorityOrder.find((code) => mismatches.some((m) => m.code === code)) ?? 'not_verified';
  }

  return {
    schemaVersion: 1,
    readOnly: true,
    targetApp: input.targetApp,
    platform: input.platform,
    status,
    isLatestCompleteCode: status === 'verified_current',
    mismatches,
    links: {
      source: source
        ? { observability: 'observed', commitSha: source.commitSha, checkoutId: source.checkoutId, dirty: source.dirty }
        : { observability: 'unknown' },
      build: build
        ? { observability: 'observed', configuration: build.configuration, sourceCommitSha: build.sourceCommitSha }
        : { observability: 'unknown' },
      artifact: artifact
        ? {
            observability: 'observed',
            artifactId: artifact.artifactId,
            digest: artifact.digest,
            bundleId: artifact.bundleId,
            version: artifact.version,
            buildNumber: artifact.buildNumber,
          }
        : { observability: 'unknown' },
      install: install
        ? {
            observability: 'observed',
            deviceId: install.deviceId,
            bundleId: install.bundleId,
            version: install.version,
            buildNumber: install.buildNumber,
            artifactDigest: install.artifactDigest,
          }
        : { observability: 'unknown' },
      running: running
        ? {
            observability: 'observed',
            deviceId: running.deviceId,
            bundleId: running.bundleId,
            version: running.version,
            buildNumber: running.buildNumber,
            artifactDigest: running.artifactDigest,
          }
        : { observability: 'unknown' },
      acceptance: acceptance
        ? {
            observability: 'observed',
            issueNumber: acceptance.issueNumber,
            acceptedByUser: acceptance.acceptedByUser,
          }
        : { observability: 'unknown' },
    },
  };
}

export interface BoundedDeliveryStatusView {
  targetApp: string;
  platform: DeliveryPlatform;
  status: DeliveryChainClassification;
  isLatestCompleteCode: boolean;
  mismatchCodes: string[];
  summary: string;
}

export function summarizeDeliveryIdentityChain(chain: DeliveryIdentityChainResult): BoundedDeliveryStatusView {
  const mismatchCodes = [...new Set(chain.mismatches.map((m) => m.code))].slice(0, 8);
  const summary = chain.isLatestCompleteCode
    ? `${chain.targetApp} (${chain.platform}) verified current: ${chain.links.running.version ?? 'unknown'} (${chain.links.running.buildNumber ?? 'unknown'}).`
    : `${chain.targetApp} (${chain.platform}) status=${chain.status}: ${chain.mismatches[0]?.detail ?? 'unverified'}`.slice(
        0,
        300,
      );
  return {
    targetApp: chain.targetApp,
    platform: chain.platform,
    status: chain.status,
    isLatestCompleteCode: chain.isLatestCompleteCode,
    mismatchCodes,
    summary,
  };
}
