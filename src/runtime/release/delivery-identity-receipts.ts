import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AcceptanceObservation,
  ArtifactIdentityObservation,
  BoundedDeliveryStatusView,
  BuildInputObservation,
  DeliveryIdentityChainResult,
  DeliveryPlatform,
  DeviceInstallObservation,
  RunningAppObservation,
  SourceIdentityObservation,
} from './delivery-identity-chain';
import { deriveDeliveryIdentityChain, summarizeDeliveryIdentityChain } from './delivery-identity-chain';

export interface ParsedBundleIdentity {
  bundleId: string;
  version: string;
  buildNumber: string;
  plistDigest: string;
  plistPath?: string;
}

export interface ExecutionJobReceiptLike {
  id: string;
  status: string;
  createdAt?: string;
  finishedAt?: string;
  payload?: Record<string, unknown>;
  result?: Record<string, unknown>;
}

export interface DeliveryReceiptProvenance {
  source: string;
  build: string;
  artifact: string;
  install: string;
  running: string;
  acceptance: string;
}

export interface DerivedDeliveryChainWithProvenance {
  chain: DeliveryIdentityChainResult;
  view: BoundedDeliveryStatusView;
  provenance: DeliveryReceiptProvenance;
}

export interface AuthorityDeliveryQueryInput {
  targetApp: string;
  platform: DeliveryPlatform;
  expectedBundleId: string;
  expectedDeviceId: string;
  source?: SourceIdentityObservation | 'unknown';
  executionJobs?: readonly ExecutionJobReceiptLike[];
  artifactAppPath?: string;
  build?: BuildInputObservation | 'unknown';
  artifact?: ArtifactIdentityObservation | 'unknown';
  install?: DeviceInstallObservation | 'unknown';
  running?: RunningAppObservation | 'unknown';
  acceptance?: AcceptanceObservation | 'unknown';
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function extractPlistString(xml: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xml.match(new RegExp(`<key>\\s*${escaped}\\s*</key>\\s*<string>([\\s\\S]*?)</string>`, 'i'));
  return match?.[1] ? decodeXmlEntities(match[1].trim()) : undefined;
}

export function parseInfoPlistBundleIdentity(xml: string, plistPath?: string): ParsedBundleIdentity | undefined {
  const bundleId = extractPlistString(xml, 'CFBundleIdentifier');
  const version = extractPlistString(xml, 'CFBundleShortVersionString');
  const buildNumber = extractPlistString(xml, 'CFBundleVersion');
  if (!bundleId || !version || !buildNumber) return undefined;
  const digest = createHash('sha256').update(xml, 'utf8').digest('hex').slice(0, 16);
  return {
    bundleId,
    version,
    buildNumber,
    plistDigest: `sha256:${digest}`,
    ...(plistPath ? { plistPath } : {}),
  };
}

export function readBundleIdentityFromAppPath(appPath: string): ParsedBundleIdentity | undefined {
  const candidates = [join(appPath, 'Contents', 'Info.plist'), join(appPath, 'Info.plist')];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const xml = readFileSync(candidate, 'utf8');
      const parsed = parseInfoPlistBundleIdentity(xml, candidate);
      if (parsed) return parsed;
    } catch {
      // Binary or unreadable plist stays explicitly unobserved rather than throwing.
    }
  }
  return undefined;
}

function jobTimestampMs(job: ExecutionJobReceiptLike): number {
  const raw = job.finishedAt ?? job.createdAt;
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function receiptFieldsFromJob(job: ExecutionJobReceiptLike): Record<string, unknown> {
  const result = asRecord(job.result) ?? {};
  const payload = asRecord(job.payload) ?? {};
  const args = asRecord(payload.arguments) ?? {};
  const delivery = asRecord(result.delivery) ?? asRecord(result.receipt) ?? {};
  return { ...args, ...result, ...delivery };
}

function jobMatchesTarget(fields: Record<string, unknown>, targetApp: string, expectedBundleId: string): boolean {
  const bundle = asString(fields.bundleId) ?? asString(fields.bundle_id);
  const app = asString(fields.targetApp) ?? asString(fields.app) ?? asString(fields.scheme);
  if (bundle && bundle === expectedBundleId) return true;
  if (app && app.toLowerCase() === targetApp.toLowerCase()) return true;
  return !bundle && !app;
}

export interface ExtractedJobDeliveryReceipts {
  build?: { observation: BuildInputObservation; jobId: string };
  artifact?: { observation: ArtifactIdentityObservation; jobId: string };
  install?: { observation: DeviceInstallObservation; jobId: string };
  running?: { observation: RunningAppObservation; jobId: string };
}

export function extractDeliveryObservationsFromExecutionJobs(
  jobs: readonly ExecutionJobReceiptLike[],
  target: { targetApp: string; platform: DeliveryPlatform; expectedBundleId: string },
): ExtractedJobDeliveryReceipts {
  const succeeded = jobs
    .filter((job) => job.status === 'succeeded')
    .sort((left, right) => jobTimestampMs(right) - jobTimestampMs(left));

  const extracted: ExtractedJobDeliveryReceipts = {};

  for (const job of succeeded) {
    const payload = asRecord(job.payload) ?? {};
    const operation = (asString(payload.operation) ?? '').toLowerCase();
    const fields = receiptFieldsFromJob(job);
    if (!jobMatchesTarget(fields, target.targetApp, target.expectedBundleId)) continue;

    const stage = (asString(fields.deliveryStage) ?? '').toLowerCase();
    const bundleId = asString(fields.bundleId) ?? asString(fields.bundle_id);
    const version = asString(fields.version) ?? asString(fields.shortVersion);
    const buildNumber = asString(fields.buildNumber) ?? asString(fields.build_number);
    const deviceId = asString(fields.deviceId) ?? asString(fields.device_id) ?? asString(fields.udid);
    const artifactDigest = asString(fields.artifactDigest) ?? asString(fields.digest);
    const sourceCommitSha = asString(fields.sourceCommitSha) ?? asString(fields.commitSha);
    const checkoutId = asString(fields.checkoutId) ?? asString(fields.checkout_id);

    if (!extracted.build && (stage === 'build' || /build|archive|xcodebuild/.test(operation))) {
      const configuration = asString(fields.configuration) ?? 'Debug';
      extracted.build = {
        jobId: job.id,
        observation: {
          targetApp: asString(fields.targetApp) ?? target.targetApp,
          platform: (asString(fields.platform) as DeliveryPlatform | undefined) ?? target.platform,
          configuration,
          ...(sourceCommitSha ? { sourceCommitSha } : {}),
          ...(checkoutId ? { checkoutId } : {}),
          ...(asBoolean(fields.dirtyAtBuild) !== undefined ? { dirtyAtBuild: asBoolean(fields.dirtyAtBuild) } : {}),
          ...(asString(fields.inputManifestDigest)
            ? { inputManifestDigest: asString(fields.inputManifestDigest) }
            : {}),
        },
      };
    }

    if (
      !extracted.artifact &&
      bundleId &&
      version &&
      buildNumber &&
      (stage === 'artifact' || stage === 'build' || /build|archive|artifact|package/.test(operation))
    ) {
      extracted.artifact = {
        jobId: job.id,
        observation: {
          artifactId: asString(fields.artifactId) ?? `job:${job.id}`,
          digest: artifactDigest ?? `job:${job.id}`,
          bundleId,
          version,
          buildNumber,
          ...(sourceCommitSha ? { sourceCommitSha } : {}),
          ...(checkoutId ? { checkoutId } : {}),
        },
      };
    }

    if (
      !extracted.install &&
      deviceId &&
      bundleId &&
      version &&
      buildNumber &&
      (stage === 'install' || /install|deploy/.test(operation))
    ) {
      extracted.install = {
        jobId: job.id,
        observation: {
          deviceId,
          ...(asString(fields.deviceName) ? { deviceName: asString(fields.deviceName) } : {}),
          bundleId,
          version,
          buildNumber,
          ...(artifactDigest ? { artifactDigest } : {}),
          ...(job.finishedAt ? { installedAt: job.finishedAt } : {}),
        },
      };
    }

    if (
      !extracted.running &&
      deviceId &&
      bundleId &&
      version &&
      buildNumber &&
      (stage === 'running' || /launch|run_app|running|inspect_running/.test(operation))
    ) {
      extracted.running = {
        jobId: job.id,
        observation: {
          deviceId,
          bundleId,
          version,
          buildNumber,
          ...(artifactDigest ? { artifactDigest } : {}),
          ...(asString(fields.processId) ? { processId: asString(fields.processId) } : {}),
          ...(job.finishedAt ? { observedAt: job.finishedAt } : {}),
        },
      };
    }
  }

  return extracted;
}

export function deriveDeliveryIdentityChainFromAuthorities(
  input: AuthorityDeliveryQueryInput,
): DerivedDeliveryChainWithProvenance {
  const fromJobs = input.executionJobs
    ? extractDeliveryObservationsFromExecutionJobs(input.executionJobs, {
        targetApp: input.targetApp,
        platform: input.platform,
        expectedBundleId: input.expectedBundleId,
      })
    : {};

  const plistIdentity = input.artifactAppPath ? readBundleIdentityFromAppPath(input.artifactAppPath) : undefined;

  const source = input.source;
  const sourceProvenance = source && source !== 'unknown' ? 'canonical_source' : 'unknown';

  const build = input.build ?? fromJobs.build?.observation ?? 'unknown';
  const buildProvenance =
    input.build && input.build !== 'unknown'
      ? 'caller_observation'
      : fromJobs.build
        ? `execution_job:${fromJobs.build.jobId}`
        : 'unknown';

  let artifact: ArtifactIdentityObservation | 'unknown' = 'unknown';
  let artifactProvenance = 'unknown';
  if (input.artifact && input.artifact !== 'unknown') {
    artifact = input.artifact;
    artifactProvenance = 'caller_observation';
  } else if (fromJobs.artifact) {
    artifact = fromJobs.artifact.observation;
    artifactProvenance = `execution_job:${fromJobs.artifact.jobId}`;
  } else if (plistIdentity) {
    artifact = {
      artifactId: plistIdentity.plistPath ?? input.artifactAppPath ?? 'app_bundle',
      digest: plistIdentity.plistDigest,
      bundleId: plistIdentity.bundleId,
      version: plistIdentity.version,
      buildNumber: plistIdentity.buildNumber,
      ...(fromJobs.build?.observation.sourceCommitSha
        ? { sourceCommitSha: fromJobs.build.observation.sourceCommitSha }
        : {}),
      ...(fromJobs.build?.observation.checkoutId ? { checkoutId: fromJobs.build.observation.checkoutId } : {}),
    };
    artifactProvenance = `app_bundle_plist:${plistIdentity.plistPath ?? input.artifactAppPath}`;
  }

  const install = input.install ?? fromJobs.install?.observation ?? 'unknown';
  const installProvenance =
    input.install && input.install !== 'unknown'
      ? 'caller_observation'
      : fromJobs.install
        ? `execution_job:${fromJobs.install.jobId}`
        : 'unknown';

  const running = input.running ?? fromJobs.running?.observation ?? 'unknown';
  const runningProvenance =
    input.running && input.running !== 'unknown'
      ? 'caller_observation'
      : fromJobs.running
        ? `execution_job:${fromJobs.running.jobId}`
        : 'unknown';

  const acceptance = input.acceptance ?? 'unknown';
  const acceptanceProvenance = acceptance && acceptance !== 'unknown' ? 'issue_acceptance' : 'unknown';

  const chain = deriveDeliveryIdentityChain({
    targetApp: input.targetApp,
    platform: input.platform,
    expectedBundleId: input.expectedBundleId,
    expectedDeviceId: input.expectedDeviceId,
    source: source ?? 'unknown',
    build,
    artifact,
    install,
    running,
    acceptance,
  });

  return {
    chain,
    view: summarizeDeliveryIdentityChain(chain),
    provenance: {
      source: sourceProvenance,
      build: buildProvenance,
      artifact: artifactProvenance,
      install: installProvenance,
      running: runningProvenance,
      acceptance: acceptanceProvenance,
    },
  };
}
