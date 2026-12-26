import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { uploadSignedArchive, UPLOAD_SIGNED_ARCHIVE } from '../../src/runtime/plugins/app-store-connect-build-upload';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function make() {
  const root = await mkdtemp(join(tmpdir(), 'asc-build-fixture-'));
  roots.push(root);
  const archive = join(root, 'Sample.xcarchive');
  const app = join(archive, 'Products/Applications/Sample.app');
  await mkdir(app, { recursive: true });
  await writeFile(join(archive, 'Info.plist'), '{}');
  await writeFile(join(app, 'Info.plist'), '{}');
  const calls: { file: string; args: string[] }[] = [];
  let authCalls = 0;
  const opts = {
    args: { app_id: '12345', version_id: 'version-1', build_number: '15', archive_path: 'Sample.xcarchive' } as Record<
      string,
      unknown
    >,
    repoRoot: root,
    teamId: 'TEAM123456',
    read: (async (path: string) => {
      if (path === '/v1/apps/12345') return { data: { id: '12345', attributes: { bundleId: 'org.example.Sample' } } };
      if (path === '/v1/apps/12345/appStoreVersions')
        return { data: [{ id: 'version-1', attributes: { versionString: '1.0.1', platform: 'IOS' } }] };
      return { data: [] };
    }) as Parameters<typeof uploadSignedArchive>[0]['read'],
    auth: () => {
      ++authCalls;
      return { privateKeyPath: '/not-a-real-key', keyId: 'test-key', issuerId: 'test-issuer' };
    },
    run: async (file: string, args: string[]) => {
      calls.push({ file, args });
      const fields: Record<string, string> = {
        'ApplicationProperties.ApplicationPath': 'Applications/Sample.app',
        CFBundleIdentifier: 'org.example.Sample',
        CFBundleSupportedPlatforms: '["iPhoneOS"]',
        CFBundleShortVersionString: '1.0.1',
        CFBundleVersion: '15',
      };
      const stdout = file.endsWith('/plutil') ? (fields[args[1] ?? ''] ?? '') : '';
      return { stdout, stderr: file.endsWith('/codesign') ? 'TeamIdentifier=TEAM123456\n' : '' };
    },
  };
  return { opts, root, archive, calls, authCalls: () => authCalls };
}
test('defaults to no upload and does not resolve credentials', async () => {
  const f = await make();
  const result = await uploadSignedArchive(f.opts);
  expect(UPLOAD_SIGNED_ARCHIVE.confirmation).toBe('strong_confirmation');
  expect(result).toMatchObject({ state: 'verified', buildNumber: '15', dryRun: true });
  expect(f.calls.some((c) => c.file.endsWith('xcodebuild'))).toBe(false);
  expect(f.authCalls()).toBe(0);
});
test('requires the selected build and App Store app to match', async () => {
  const f = await make();
  f.opts.args.build_number = '99';
  await expect(uploadSignedArchive(f.opts)).rejects.toThrow('does not match');
  expect(f.authCalls()).toBe(0);
});
test('rejects symlink archive outside repository', async () => {
  const f = await make();
  const sibling = await make();
  await symlink(sibling.archive, join(f.root, 'Escaped.xcarchive'));
  f.opts.args.archive_path = 'Escaped.xcarchive';
  await expect(uploadSignedArchive(f.opts)).rejects.toThrow('inside this checkout');
});
test('matches processed build before attempting upload', async () => {
  const f = await make();
  const old = f.opts.read;
  f.opts.read = async (p) =>
    p === '/v1/builds'
      ? {
          data: [
            {
              id: 'build15',
              attributes: { processingState: 'VALID' },
              relationships: { preReleaseVersion: { data: { id: 'v' } } },
            },
          ],
          included: [{ id: 'v', type: 'preReleaseVersions', attributes: { version: '1.0.1', platform: 'IOS' } }],
        }
      : old(p);
  f.opts.args.dry_run = false;
  expect(await uploadSignedArchive(f.opts)).toMatchObject({
    state: 'already_present',
    buildId: 'build15',
    processingState: 'VALID',
  });
  expect(f.authCalls()).toBe(0);
});
test('matches pending upload before Apple has produced a build', async () => {
  const f = await make();
  const old = f.opts.read;
  f.opts.read = async (p) =>
    p.endsWith('/buildUploads')
      ? {
          data: [
            {
              id: 'upload',
              attributes: {
                platform: 'IOS',
                cfBundleShortVersionString: '1.0.1',
                cfBundleVersion: '15',
                state: 'PROCESSING',
              },
            },
          ],
        }
      : old(p);
  f.opts.args.dry_run = false;
  expect(await uploadSignedArchive(f.opts)).toMatchObject({ state: 'upload_exists', uploadId: 'upload' });
  expect(f.authCalls()).toBe(0);
});
test('uploads using existing key by typed argv but never emits key or submits', async () => {
  const f = await make();
  f.opts.args.dry_run = false;
  const result = await uploadSignedArchive(f.opts);
  expect(result.state).toBe('delivered_to_xcode');
  expect(JSON.stringify(result)).not.toContain('test-key');
  expect(f.calls.find((c) => c.file.endsWith('xcodebuild'))?.args).toContain('-authenticationKeyPath');
  expect(f.authCalls()).toBe(1);
});
test('ambiguous export failure requires explicit reconciliation and is not retried', async () => {
  const f = await make();
  f.opts.args.dry_run = false;
  const old = f.opts.run;
  f.opts.run = async (file, args) => {
    if (file.endsWith('xcodebuild')) throw Error('raw diagnostic not safe to return');
    return old(file, args);
  };
  const result = await uploadSignedArchive(f.opts);
  expect(result).toMatchObject({ state: 'delivery_unknown', retryable: false });
  expect(JSON.stringify(result)).not.toContain('raw diagnostic');
  expect(f.authCalls()).toBe(1);
});

test('verifies and uploads a signed macOS .pkg via altool with API_PRIVATE_KEYS_DIR', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-asc-pkg-test-'));
  const pkg = join(root, 'Sample-macOS.pkg');
  await writeFile(pkg, 'fake-pkg');
  const calls: { file: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  let authCalls = 0;
  const result = await uploadSignedArchive({
    args: {
      app_id: '12345',
      version_id: 'mac-version-1',
      build_number: '16',
      archive_path: 'Sample-macOS.pkg',
      dry_run: false,
    },
    repoRoot: root,
    teamId: 'TEAM123456',
    read: (async (path: string) => {
      if (path === '/v1/apps/12345') return { data: { id: '12345', attributes: { bundleId: 'org.example.Sample' } } };
      if (path === '/v1/apps/12345/appStoreVersions')
        return { data: [{ id: 'mac-version-1', attributes: { versionString: '1.5', platform: 'MAC_OS' } }] };
      return { data: [] };
    }) as Parameters<typeof uploadSignedArchive>[0]['read'],
    auth: () => {
      ++authCalls;
      return { privateKeyPath: '/tmp/AuthKey_test.p8', keyId: 'test-key', issuerId: 'test-issuer' };
    },
    run: async (file, args, options) => {
      calls.push({ file, args, env: options?.env });
      if (file.endsWith('/pkgutil') && args[0] === '--check-signature') {
        return {
          stdout: '   1. 3rd Party Mac Developer Installer: Example (TEAM123456)\n',
          stderr: '',
        };
      }
      if (file.endsWith('/pkgutil') && args[0] === '--expand') {
        const dest = args[2]!;
        await mkdir(dest, { recursive: true });
        await writeFile(
          join(dest, 'Distribution'),
          '<installer-gui-script><bundle CFBundleShortVersionString="1.5" CFBundleVersion="16" id="org.example.Sample" path="Sample.app"/></installer-gui-script>',
        );
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  });
  expect(result).toMatchObject({
    state: 'delivered_to_altool',
    platform: 'MAC_OS',
    version: '1.5',
    buildNumber: '16',
  });
  expect(JSON.stringify(result)).not.toContain('test-key');
  const altool = calls.find((c) => c.file.endsWith('/xcrun'));
  expect(altool?.args).toContain('altool');
  expect(altool?.args).toContain('--upload-package');
  expect(altool?.args).toContain('--type');
  expect(altool?.args).toContain('macos');
  expect(altool?.env?.API_PRIVATE_KEYS_DIR).toBeTruthy();
  expect(authCalls).toBe(1);
});

test('rejects macOS .pkg with mismatched installer team signature', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-asc-pkg-bad-'));
  const pkg = join(root, 'Sample-macOS.pkg');
  await writeFile(pkg, 'fake-pkg');
  await expect(
    uploadSignedArchive({
      args: {
        app_id: '12345',
        version_id: 'mac-version-1',
        build_number: '16',
        archive_path: 'Sample-macOS.pkg',
      },
      repoRoot: root,
      teamId: 'TEAM123456',
      read: (async () => ({ data: [] })) as Parameters<typeof uploadSignedArchive>[0]['read'],
      auth: () => {
        throw Error('must not call auth');
      },
      run: async () => ({
        stdout: '   1. 3rd Party Mac Developer Installer: Other (OTHER00000)\n',
        stderr: '',
      }),
    }),
  ).rejects.toThrow('Package signature does not match');
});
