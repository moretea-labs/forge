import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { AssistantPluginError } from './errors';
import type { AssistantPluginActionDescriptor } from './types';

const scope = 'appstoreconnect.release.write';
export const UPLOAD_SIGNED_ARCHIVE: AssistantPluginActionDescriptor = {
  actionId: 'upload_signed_archive',
  title: 'Verify and upload signed iOS archive or macOS package',
  description:
    'Use the configured ASC API key to upload an exact signed iOS .xcarchive or macOS .pkg to Apple. Dry run by default; uploading never submits for review. Check App Store Connect before retrying an unknown delivery.',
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
type Run = (
  file: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;
const runLocal: Run = async (file, args, options) =>
  promisify(execFile)(file, args, {
    timeout: 540_000,
    maxBuffer: 2 * 1024 * 1024,
    ...(options?.env ? { env: { ...process.env, ...options.env } } : {}),
  });
function reject(message: string): never {
  throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', message, { retryable: false });
}
const attr = (r: Row | Row[] | undefined) => (!Array.isArray(r) && r ? (r.attributes ?? {}) : {});
function required(args: Record<string, unknown>, key: string, pattern: RegExp): string {
  const value = args[key];
  return typeof value === 'string' && pattern.test(value) ? value : reject('Invalid ' + key + '.');
}
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}
function xmlAttr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}="([^"]+)"`).exec(tag);
  return match?.[1];
}
function parsePkgBundleMetadata(xml: string): { bundleId?: string; versionString?: string; localBuild?: string } {
  const bundleMatch = /<bundle\b[^>]*\bCFBundleShortVersionString="[^"]+"[^>]*>/.exec(xml);
  if (!bundleMatch) return {};
  const tag = bundleMatch[0];
  return {
    bundleId: xmlAttr(tag, 'id'),
    versionString: xmlAttr(tag, 'CFBundleShortVersionString'),
    localBuild: xmlAttr(tag, 'CFBundleVersion'),
  };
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
  const ext = extname(archivePath);
  if (ext !== '.xcarchive' && ext !== '.pkg') reject('Use a .xcarchive or .pkg path inside an authorized checkout.');
  const isPkg = ext === '.pkg';
  const expectedPlatform = isPkg ? 'MAC_OS' : 'IOS';
  const roots: string[] = [];
  for (const candidate of input.authorizedRoots?.length ? input.authorizedRoots : [input.repoRoot]) {
    try {
      roots.push(await realpath(candidate));
    } catch {
      /* skip missing root */
    }
  }
  let artifact: string;
  if (isAbsolute(archivePath)) {
    artifact = await realpath(archivePath).catch(() => reject('Archive does not exist.'));
    if (!roots.some((r) => inside(r, artifact))) reject('Archive must be inside this checkout.');
  } else {
    const root = roots[0] ?? (await realpath(input.repoRoot));
    artifact = await realpath(resolve(root, archivePath)).catch(() => reject('Archive does not exist.'));
    if (!inside(root, artifact)) reject('Archive must be inside this checkout.');
  }
  const artifactStat = await stat(artifact);
  if (isPkg ? !artifactStat.isFile() : !artifactStat.isDirectory())
    reject(isPkg ? 'Package must be a regular .pkg file.' : 'Archive must be inside this checkout.');
  if (typeof input.teamId !== 'string' || !/^[A-Z0-9]{10}$/.test(input.teamId))
    reject('A configured App Store team is required.');

  let bundleId: string;
  let versionString: string;
  let localBuild: string;
  let supported: unknown = isPkg ? ['MacOSX'] : [];

  if (isPkg) {
    const signature = await run('/usr/sbin/pkgutil', ['--check-signature', artifact]);
    if (
      !signature.stdout.includes('3rd Party Mac Developer Installer:') ||
      !signature.stdout.includes('(' + input.teamId + ')')
    ) {
      reject('Package signature does not match the App Store team.');
    }
    const expandTemp = await mkdtemp(join(tmpdir(), 'forge-asc-pkg-'));
    try {
      const expandedDir = join(expandTemp, 'expanded');
      await run('/usr/sbin/pkgutil', ['--expand', artifact, expandedDir]);
      const distributionXml = await readFile(join(expandedDir, 'Distribution'), 'utf8').catch(() => '');
      const parsed = parsePkgBundleMetadata(distributionXml);
      if (!parsed.bundleId || !parsed.versionString || !parsed.localBuild)
        reject('Package Distribution metadata is missing bundle identifier, version, or build number.');
      bundleId = parsed.bundleId;
      versionString = parsed.versionString;
      localBuild = parsed.localBuild;
    } finally {
      await rm(expandTemp, { recursive: true, force: true });
    }
  } else {
    const info = async (path: string, key: string, format: 'raw' | 'json' = 'raw') =>
      (await run('/usr/bin/plutil', ['-extract', key, format, '-o', '-', path])).stdout.trim();
    const archivePlist = await realpath(join(artifact, 'Info.plist'));
    if (!inside(artifact, archivePlist)) reject('Archive Info.plist escapes the archive.');
    const path = await info(archivePlist, 'ApplicationProperties.ApplicationPath');
    if (typeof path !== 'string' || !/^Applications\/[^/]+\.app$/.test(path))
      reject('Archive must contain exactly one declared iOS application.');
    const application = await realpath(join(artifact, 'Products', path));
    const applicationPlist = await realpath(join(application, 'Info.plist'));
    if (!inside(artifact, application) || !inside(application, applicationPlist))
      reject('Invalid application path within the archive.');
    const [bId, vStr, lBuild, platforms] = await Promise.all([
      info(applicationPlist, 'CFBundleIdentifier'),
      info(applicationPlist, 'CFBundleShortVersionString'),
      info(applicationPlist, 'CFBundleVersion'),
      info(applicationPlist, 'CFBundleSupportedPlatforms', 'json'),
    ]);
    bundleId = bId;
    versionString = vStr;
    localBuild = lBuild;
    supported = JSON.parse(platforms) as unknown;
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', application]);
    const signature = await run('/usr/bin/codesign', ['-d', '--verbose=4', application]);
    if (!signature.stderr.split(/\r?\n/).includes('TeamIdentifier=' + input.teamId))
      reject('Archive signature does not match the App Store team.');
  }

  const app = await read('/v1/apps/' + appId);
  const versions = await read('/v1/apps/' + appId + '/appStoreVersions', {
    'filter[versionString]': versionString,
    'filter[platform]': expectedPlatform,
    limit: 25,
  });
  const target = Array.isArray(versions.data) ? versions.data.find((v) => v.id === versionId) : undefined;
  const va = attr(target);
  if (
    !target ||
    va.platform !== expectedPlatform ||
    va.versionString !== versionString ||
    attr(app.data).bundleId !== bundleId ||
    localBuild !== buildNumber ||
    !Array.isArray(supported) ||
    !supported.includes(isPkg ? 'MacOSX' : 'iPhoneOS')
  ) {
    reject('Archive bundle, platform, version or build number does not match the selected App Store version.');
  }
  const identity = { appId, versionId, version: versionString, buildNumber, bundleId, platform: expectedPlatform };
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
    if (pre?.attributes?.version === identity.version && pre?.attributes?.platform === expectedPlatform) {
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
      a?.cfBundleShortVersionString === identity.version &&
      a?.cfBundleVersion === buildNumber &&
      a?.platform === expectedPlatform
    );
  });
  if (existing)
    return { ...identity, state: 'upload_exists', uploadId: existing.id, uploadState: existing.attributes?.state };
  if (args.dry_run !== false) return { ...identity, state: 'verified', dryRun: true };

  const credentials = input.auth();
  const temp = await mkdtemp(join(tmpdir(), isPkg ? 'forge-asc-pkg-upload-' : 'forge-asc-archive-'));
  try {
    if (isPkg) {
      const keyLink = join(temp, 'AuthKey_' + credentials.keyId + '.p8');
      await symlink(credentials.privateKeyPath, keyLink);
      try {
        await run(
          '/usr/bin/xcrun',
          [
            'altool',
            '--upload-package',
            artifact,
            '--type',
            'macos',
            '--api-key',
            credentials.keyId,
            '--api-issuer',
            credentials.issuerId,
          ],
          { env: { API_PRIVATE_KEYS_DIR: temp } },
        );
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
        state: 'delivered_to_altool',
        nextAction: 'Wait for the exact build to be VALID before associating or submitting.',
      };
    }
    const plist = join(temp, 'ExportOptions.plist');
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
        artifact,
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
