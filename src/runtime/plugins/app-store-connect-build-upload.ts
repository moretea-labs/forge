import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { AssistantPluginError } from './errors';
import type { AssistantPluginActionDescriptor } from './types';

const scope = 'appstoreconnect.release.write';
export const UPLOAD_SIGNED_ARCHIVE: AssistantPluginActionDescriptor = {
  actionId: 'upload_signed_archive',
  title: 'Verify and upload signed iOS archive',
  description:
    'Use the configured ASC API key to upload an exact signed iOS archive to Apple. Dry run by default; uploading never submits for review. Check App Store Connect before retrying an unknown delivery.',
  readOnly: false,
  risk: 'remote_write',
  confirmation: 'strong_confirmation',
  requiredConfirmationText: 'upload-signed-archive',
  defaultTimeoutMs: 600_000,
  cancellable: false,
  idempotent: false,
  scopes: [scope],
  resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
  argumentsSchema: {
    type: 'object',
    properties: {
      app_id: { type: 'string' },
      version_id: { type: 'string' },
      archive_path: { type: 'string' },
      build_number: { type: 'string' },
      dry_run: { type: 'boolean' },
    },
    required: ['app_id', 'version_id', 'archive_path', 'build_number'],
    additionalProperties: false,
  },
};

type KeyRef = { privateKeyPath: string; keyId: string; issuerId: string };
type Row = {
  id?: string;
  type?: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: { id?: string } }>;
};
type Read = (
  path: string,
  query?: Record<string, string | number>,
) => Promise<{ data?: Row | Row[]; included?: Row[]; links?: { next?: string } }>;
type Run = (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
const runLocal: Run = async (file, args) =>
  promisify(execFile)(file, args, { timeout: 540_000, maxBuffer: 2 * 1024 * 1024 });
const reject = (message: string): never => {
  throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', message, { retryable: false });
};
const attr = (r: Row | Row[] | undefined) => (!Array.isArray(r) && r ? (r.attributes ?? {}) : {});
function required(args: Record<string, unknown>, key: string, pattern: RegExp): string {
  const value = args[key];
  return typeof value === 'string' && pattern.test(value) ? value : reject('Invalid ' + key + '.');
}
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}
export async function uploadSignedArchive(input: {
  args: Record<string, unknown>;
  repoRoot: string;
  authorizedRoots?: string[];
  teamId?: string;
  read: Read;
  auth: () => KeyRef;
  run?: Run;
}): Promise<Record<string, unknown>> {
  const { args, read } = input;
  const run = input.run ?? runLocal;
  const appId = required(args, 'app_id', /^\d{1,20}$/);
  const versionId = required(args, 'version_id', /^[a-zA-Z0-9-]{1,80}$/);
  const buildNumber = required(args, 'build_number', /^\d+(?:\.\d+){0,2}$/);
  const archivePath = required(args, 'archive_path', /^[^\0\r\n]{1,4096}$/);
  if (extname(archivePath) !== '.xcarchive') reject('Use a .xcarchive path inside an authorized checkout.');
  const roots: string[] = [];
  for (const candidate of input.authorizedRoots?.length ? input.authorizedRoots : [input.repoRoot]) {
    try {
      roots.push(await realpath(candidate));
    } catch {
      /* skip missing root */
    }
  }
  let archive: string;
  if (isAbsolute(archivePath)) {
    archive = await realpath(archivePath).catch(() => reject('Archive does not exist.'));
    if (!roots.some((r) => inside(r, archive)) || !(await stat(archive)).isDirectory())
      reject('Archive must be inside this checkout.');
  } else {
    const root = roots[0] ?? (await realpath(input.repoRoot));
    archive = await realpath(resolve(root, archivePath)).catch(() => reject('Archive does not exist.'));
    if (!inside(root, archive) || !(await stat(archive)).isDirectory()) reject('Archive must be inside this checkout.');
  }
  const info = async (path: string, key: string, format: 'raw' | 'json' = 'raw') =>
    (await run('/usr/bin/plutil', ['-extract', key, format, '-o', '-', path])).stdout.trim();
  const archivePlist = await realpath(join(archive, 'Info.plist'));
  if (!inside(archive, archivePlist)) reject('Archive Info.plist escapes the archive.');
  const path = await info(archivePlist, 'ApplicationProperties.ApplicationPath');
  if (typeof path !== 'string' || !/^Applications\/[^/]+\.app$/.test(path))
    reject('Archive must contain exactly one declared iOS application.');
  const application = await realpath(join(archive, 'Products', path));
  const applicationPlist = await realpath(join(application, 'Info.plist'));
  if (!inside(archive, application) || !inside(application, applicationPlist))
    reject('Invalid application path within the archive.');
  const [bundleId, versionString, localBuild, platforms] = await Promise.all([
    info(applicationPlist, 'CFBundleIdentifier'),
    info(applicationPlist, 'CFBundleShortVersionString'),
    info(applicationPlist, 'CFBundleVersion'),
    info(applicationPlist, 'CFBundleSupportedPlatforms', 'json'),
  ]);
  const supported = JSON.parse(platforms) as unknown;
  const app = await read('/v1/apps/' + appId);
  const versions = await read('/v1/apps/' + appId + '/appStoreVersions', {
    'filter[versionString]': versionString,
    'filter[platform]': 'IOS',
    limit: 25,
  });
  const target = Array.isArray(versions.data) ? versions.data.find((v) => v.id === versionId) : undefined;
  const va = attr(target);
  if (
    !target ||
    va.platform !== 'IOS' ||
    va.versionString !== versionString ||
    attr(app.data).bundleId !== bundleId ||
    localBuild !== buildNumber ||
    !Array.isArray(supported) ||
    !supported.includes('iPhoneOS')
  ) {
    reject('Archive bundle, platform, version or build number does not match the selected App Store version.');
  }
  if (typeof input.teamId !== 'string' || !/^[A-Z0-9]{10}$/.test(input.teamId))
    reject('A configured App Store team is required.');
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', application]);
  const signature = await run('/usr/bin/codesign', ['-d', '--verbose=4', application]);
  if (!signature.stderr.split(/\r?\n/).includes('TeamIdentifier=' + input.teamId))
    reject('Archive signature does not match the App Store team.');
  const identity = { appId, versionId, version: versionString, buildNumber, bundleId: bundleId };
  const builds = await read('/v1/builds', {
    'filter[app]': appId,
    'filter[version]': buildNumber,
    include: 'preReleaseVersion',
    limit: 100,
  });
  const buildRows =
    Array.isArray(builds.data) && !builds.links?.next
      ? builds.data
      : reject('Build lookup is incomplete; do not upload until reconciled.');
  for (const build of buildRows) {
    const relation = build.relationships?.preReleaseVersion?.data?.id;
    const pre = builds.included?.find((row) => row.type === 'preReleaseVersions' && row.id === relation);
    if (!pre) reject('Apple returned a matching build number without version provenance.');
    if (pre?.attributes?.version === identity.version && pre?.attributes?.platform === 'IOS') {
      return {
        ...identity,
        state: 'already_present',
        buildId: build.id,
        processingState: build.attributes?.processingState,
      };
    }
  }
  const uploads = await read('/v1/apps/' + appId + '/buildUploads', { limit: 100 });
  const uploadRows =
    Array.isArray(uploads.data) && !uploads.links?.next
      ? uploads.data
      : reject('Upload lookup is incomplete; reconcile before uploading.');
  const existing = uploadRows.find((row) => {
    const a = row.attributes;
    return (
      a?.cfBundleShortVersionString === identity.version && a?.cfBundleVersion === buildNumber && a?.platform === 'IOS'
    );
  });
  if (existing)
    return { ...identity, state: 'upload_exists', uploadId: existing.id, uploadState: existing.attributes?.state };
  if (args.dry_run !== false) return { ...identity, state: 'verified', dryRun: true };

  const credentials = input.auth();
  const temp = await mkdtemp(join(tmpdir(), 'forge-asc-archive-'));
  const plist = join(temp, 'ExportOptions.plist');
  try {
    await writeFile(
      plist,
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
        '<key>method</key><string>app-store-connect</string><key>destination</key><string>upload</string>' +
        '<key>signingStyle</key><string>automatic</string><key>manageAppVersionAndBuildNumber</key><false/>' +
        '<key>teamID</key><string>' +
        input.teamId +
        '</string></dict></plist>',
      { mode: 0o600 },
    );
    try {
      await run('/usr/bin/xcodebuild', [
        '-exportArchive',
        '-archivePath',
        archive,
        '-exportOptionsPlist',
        plist,
        '-exportPath',
        join(temp, 'export'),
        '-allowProvisioningUpdates',
        '-authenticationKeyPath',
        credentials.privateKeyPath,
        '-authenticationKeyID',
        credentials.keyId,
        '-authenticationKeyIssuerID',
        credentials.issuerId,
      ]);
    } catch {
      return {
        ...identity,
        state: 'delivery_unknown',
        retryable: false,
        nextAction: 'Reconcile App Store Connect build and upload records before retry.',
      };
    }
    return {
      ...identity,
      state: 'delivered_to_xcode',
      nextAction: 'Wait for the exact build to be VALID before associating or submitting.',
    };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
