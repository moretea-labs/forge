import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { spawn, spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  activeRuntimeEntrypoint,
  activeRuntimeLaunchSpec,
  ensureForgeRuntimeLaunchAgentContract,
  forgeRuntimeServicePaths,
  renderForgeRuntimeLaunchAgent,
  readForgeRuntimeServiceConfig,
  syncForgeRuntimeActiveEntrypoint,
  validateForgeRuntimeServiceConfig,
  writeForgeRuntimeServiceConfig,
} from '../../src/runtime/root/service';
import { resolveForgeRuntimeServiceCommand } from '../../src/runtime/root/service-runner';
import { materializePackageRuntimeRelease } from '../../src/runtime/root/package-runtime-release';
import {
  activateScheduledPackageRuntimeService,
  installPackageRuntimeService,
  readPackageRuntimeActivationReceipt,
  renderPackageRuntimeActivationLaunchAgent,
  renderForgeRuntimeSystemdUserUnit,
  renderPackageRuntimeSystemdUserService,
  writePackageRuntimeSystemdUserService,
  systemdRuntimeInstallCommands,
  type PackageRuntimeActivationRequest,
} from '../../src/runtime/root/package-runtime-service';
import { ensureActiveRuntimeRelease, readRuntimeReleaseAuthority } from '../../src/runtime/root/release-store';
import {
  PACKAGE_CONNECTOR_LAUNCHD_BOOTOUT_OBSERVE_MS,
  PACKAGE_CONNECTOR_LAUNCHD_EXIT_TIMEOUT_SEC,
  ensurePackageConnectorService,
  packageConnectorEndpointStatusHealthy,
  packageConnectorLaunchSpec,
  packageConnectorReadinessEndpoint,
  packageConnectorServiceMatchesRelease,
  packageConnectorServicePaths,
  packageConnectorSystemdInstallCommands,
  readPackageConnectorServiceAuthority,
  renderPackageConnectorLaunchAgent,
  renderPackageConnectorSystemdUserUnit,
  syncPackageConnectorActiveEntrypoint,
  waitForPackageConnectorEndpointReady,
} from '../../src/runtime/root/package-connector-service';
import { retireConflictingForgeLaunchAgents } from '../../src/runtime/platform/launch-agents';
import { writeMcpServiceLocalConfig } from '../../adapters/mcp/auth';

const roots: string[] = [];
function fixture(): { root: string; home: string; repo: string; token: string } {
  const root = mkdtempSync(join(tmpdir(), 'forge-runtime-service-'));
  roots.push(root);
  const home = join(root, 'controller-home');
  const repo = join(root, 'repo');
  const token = join(root, 'auth-token.json');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(token, '{}\n');
  return { root, home, repo, token };
}

function writePackageRuntimeCanaryFixture(packageRoot: string, supportsCurrentCanary = true): void {
  const executionRoot = join(packageRoot, 'src', 'runtime', 'execution', 'process-runtime');
  const cliRoot = join(packageRoot, 'src', 'cli');
  const runtimeCliRoot = join(cliRoot, 'runtime');
  const pluginSidecarRoot = join(packageRoot, 'src', 'cli', 'github');
  mkdirSync(executionRoot, { recursive: true });
  mkdirSync(cliRoot, { recursive: true });
  mkdirSync(runtimeCliRoot, { recursive: true });
  mkdirSync(pluginSidecarRoot, { recursive: true });
  const canaryOnly = supportsCurrentCanary
    ? [
        `if (process.argv.includes('--forge-release-canary-child')) {`,
        `  process.exit(0);`,
        `}`,
        `process.exit(2);`,
        '',
      ].join('\n')
    : `process.exit(process.argv.includes('--forge-release-canary-child') ? 17 : 2);\n`;
  writeFileSync(join(executionRoot, 'process-runner-entry.ts'), canaryOnly);
  writeFileSync(join(executionRoot, 'check-runner-sidecar.ts'), canaryOnly);
  writeFileSync(join(pluginSidecarRoot, 'plugin-action-sidecar.ts'), canaryOnly);
  writeFileSync(join(runtimeCliRoot, 'entry.ts'), 'process.exit(0);\n');
  writeFileSync(
    join(cliRoot, 'index.ts'),
    "if (process.argv.slice(2).join(' ') === 'mcp serve --help') process.exit(0);\nprocess.exit(4);\n",
  );
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('Forge Runtime service', () => {
  test('derives one stable launchd service identity from Controller Home', () => {
    const fx = fixture();
    const first = forgeRuntimeServicePaths(fx.home);
    const second = forgeRuntimeServicePaths(fx.home);
    expect(first.label).toBe(second.label);
    expect(first.label.startsWith('com.moretea.forge.runtime.')).toBe(true);
    expect(first.configPath).toBe(join(fx.home, 'runtime', 'service', 'config.json'));
    expect(first.activeEntrypointPath).toBe(join(fx.home, 'runtime', 'service', 'active-forge-runtime'));
  });

  test('renders launchd auto-start and abnormal-exit restart contract', () => {
    const fx = fixture();
    const paths = forgeRuntimeServicePaths(fx.home);
    const bootstrap = renderForgeRuntimeLaunchAgent({
      paths,
      nodeExecutable: '/usr/local/bin/node',
      runnerPath: '/package/bin/forge-runtime-service.mjs',
    });
    expect(bootstrap).toContain('<key>RunAtLoad</key>');
    expect(bootstrap).toContain('<key>KeepAlive</key>');
    expect(bootstrap).toContain('<key>SuccessfulExit</key>');
    expect(bootstrap).toContain('<false/>');
    expect(bootstrap).toContain('--controller-home');
    expect(bootstrap).toContain('--config');
    expect(bootstrap).toContain('forge-runtime-service.mjs');

    const release = renderForgeRuntimeLaunchAgent({
      paths,
      activeEntrypointPath: paths.activeEntrypointPath,
      runtimeArgs: ['--controller-home', fx.home, '--repo', fx.repo],
      environment: { FORGE_CONTROLLER_HOME: fx.home },
    });
    expect(release).toContain(paths.activeEntrypointPath);
    expect(release).toContain('<string>--repo</string>');
    expect(release).toContain('<key>EnvironmentVariables</key>');
    expect(release).not.toContain('forge-runtime-service.mjs');
    expect(release).not.toContain('<string>--config</string>');
  });

  test('pins launchd persistence to active immutable release once authority exists', () => {
    const fx = fixture();
    const paths = forgeRuntimeServicePaths(fx.home);
    const releaseRoot = join(fx.home, 'runtime', 'releases', 'release-a');
    const entry = join(releaseRoot, 'forge-runtime');
    const cliEntry = join(releaseRoot, 'forge-cli');
    const manifestPath = join(releaseRoot, 'manifest.json');
    const packageRoot = join(releaseRoot, 'package');
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(entry, 'binary');
    writeFileSync(cliEntry, 'cli');
    writeFileSync(
      join(packageRoot, 'package.json'),
      `${JSON.stringify({ name: '@moretea-labs/forge', version: '1.7.2-test' })}\n`,
    );
    writeFileSync(
      manifestPath,
      `${JSON.stringify({
        schemaVersion: 1,
        releaseId: 'release-a',
        entrypoint: 'forge-runtime',
        diagnosticEntrypoint: 'forge-cli',
        diagnosticArtifactIdentity: `sha256:${'b'.repeat(64)}`,
        packageRoot: 'package',
        packageArtifactIdentity: `sha256:${'a'.repeat(64)}`,
        controllerHome: fx.home,
        artifactIdentity: 'sha256:test',
        releaseRevision: 'release-revision-a',
        sourceCommit: 'source-a',
        cleanWorkspace: true,
        arguments: [],
        configurationSchemaVersion: 1,
        databaseSchemaCompatibility: { minimum: 1, maximum: 1 },
        workerProtocolVersion: 1,
        createdAt: new Date().toISOString(),
      })}\n`,
    );
    ensureActiveRuntimeRelease(fx.home, manifestPath, 'forge-runtime-service-test');

    mkdirSync(paths.serviceRoot, { recursive: true });
    writeFileSync(
      paths.configPath,
      `${JSON.stringify({
        schemaVersion: 1,
        controllerHome: fx.home,
        repositoryRoot: fx.repo,
        host: '127.0.0.1',
        port: 8765,
        outboundProxy: { mode: 'direct' },
        authTokenFile: fx.token,
      })}\n`,
    );

    expect(activeRuntimeEntrypoint(fx.home)).toBe(entry);
    expect(activeRuntimeLaunchSpec(fx.home)?.environment.FORGE_BUILD_VERSION).toBe('1.7.2-test');
    expect(activeRuntimeLaunchSpec(fx.home)?.environment.FORGE_RUNTIME_GATEWAY_JSON_RESPONSES).toBe('1');
    if (process.platform === 'darwin') {
      const environment = activeRuntimeLaunchSpec(fx.home)!.environment;
      expect(environment.HTTP_PROXY).toBeUndefined();
      expect(environment.HTTPS_PROXY).toBeUndefined();
      expect(environment.FORGE_RUNTIME_OUTBOUND_PROXY_POLICY_JSON).toBe('{"mode":"direct"}');
    }
    expect(resolveForgeRuntimeServiceCommand(fx.home, paths.configPath).env.FORGE_RUNTIME_GATEWAY_JSON_RESPONSES).toBe(
      '1',
    );
    // The previous installed Runtime requires these derived fields during rollback.
    const args = activeRuntimeLaunchSpec(fx.home)!.args;
    const topology = JSON.parse(args[args.indexOf('--deployment-topology') + 1]!);
    expect(topology.components).toEqual({ workflowSupervisor: true, workflowSupervisorNativeBrowser: true });
    const synced = syncForgeRuntimeActiveEntrypoint(fx.home);
    expect(synced.target).toBe(entry);
    expect(lstatSync(paths.activeEntrypointPath).isSymbolicLink()).toBe(false);
    expect(lstatSync(paths.activeEntrypointPath).isFile()).toBe(true);
    expect(readFileSync(paths.activeEntrypointPath, 'utf8')).toBe(readFileSync(entry, 'utf8'));
    expect(syncForgeRuntimeActiveEntrypoint(fx.home).changed).toBe(false);
    const ensured = ensureForgeRuntimeLaunchAgentContract({ controllerHome: fx.home });
    expect(ensured.mode).toBe('release');
    expect(existsSync(paths.installedPlistPath)).toBe(false);
    const plist = readFileSync(paths.sourcePlistPath, 'utf8');
    expect(plist).toContain(paths.activeEntrypointPath);
    expect(plist).toContain('<string>--repo</string>');
    expect(plist).toContain(`<string>${fx.repo}</string>`);
    expect(plist).toContain('<string>--release-manifest</string>');
    expect(plist).toContain(`<string>${manifestPath}</string>`);
    expect(plist).toContain('<string>--host</string>');
    expect(plist).toContain('<string>127.0.0.1</string>');
    expect(plist).toContain('<string>--port</string>');
    expect(plist).toContain('<string>8765</string>');
    expect(plist).toContain('<string>--auth-token-file</string>');
    expect(plist).toContain(`<string>${fx.token}</string>`);
    expect(plist).toContain('<key>FORGE_CONTROLLER_RUNTIME_SOURCE_ROOT</key>');
    expect(plist).toContain('<key>FORGE_CLI_EXECUTABLE</key>');
    expect(plist).toContain(`<string>${cliEntry}</string>`);
    expect(plist).toContain(`<string>${releaseRoot}</string>`);
    expect(plist).toContain('<key>FORGE_RELEASE_ID</key>');
    expect(plist).toContain('<string>release-a</string>');
    expect(plist).toContain('<key>FORGE_BUILD_VERSION</key>');
    expect(plist).toContain('<string>1.7.2-test</string>');
    expect(plist).toContain('<key>FORGE_RELEASE_REVISION</key>');
    expect(plist).toContain('<string>release-revision-a</string>');
    expect(plist).toContain('<key>FORGE_RELEASE_SOURCE_COMMIT</key>');
    expect(plist).toContain('<string>source-a</string>');
    expect(plist).toContain('<key>FORGE_RUNTIME_GATEWAY_JSON_RESPONSES</key>');
    expect(plist).toContain('<string>1</string>');
    expect(plist).not.toContain('<string>--config</string>');
    expect(plist).not.toContain('forge-runtime-service.mjs');
  });

  test('fails closed when an attested package snapshot has no usable product version', () => {
    const fx = fixture();
    const paths = forgeRuntimeServicePaths(fx.home);
    const releaseRoot = join(fx.home, 'runtime', 'releases', 'release-invalid-version');
    const packageRoot = join(releaseRoot, 'package');
    const entry = join(releaseRoot, 'forge-runtime');
    const manifestPath = join(releaseRoot, 'manifest.json');
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(entry, 'binary');
    writeFileSync(join(packageRoot, 'package.json'), `${JSON.stringify({ name: '@moretea-labs/forge' })}\n`);
    writeFileSync(
      manifestPath,
      `${JSON.stringify({
        schemaVersion: 1,
        releaseId: 'release-invalid-version',
        entrypoint: 'forge-runtime',
        packageRoot: 'package',
        packageArtifactIdentity: `sha256:${'a'.repeat(64)}`,
        controllerHome: fx.home,
        artifactIdentity: 'sha256:test',
        arguments: [],
        configurationSchemaVersion: 1,
        databaseSchemaCompatibility: { minimum: 1, maximum: 1 },
        workerProtocolVersion: 1,
        createdAt: new Date().toISOString(),
      })}\n`,
    );
    writeFileSync(
      join(fx.home, 'runtime', 'releases', 'authority.json'),
      `${JSON.stringify({
        schemaVersion: 2,
        status: 'committed',
        active: { releaseId: 'release-invalid-version', manifestPath, artifactIdentity: 'sha256:test' },
      })}\n`,
    );
    mkdirSync(paths.serviceRoot, { recursive: true });
    writeFileSync(
      paths.configPath,
      `${JSON.stringify({
        schemaVersion: 1,
        controllerHome: fx.home,
        host: '127.0.0.1',
        port: 8765,
        authTokenFile: fx.token,
      })}\n`,
    );

    expect(() => activeRuntimeLaunchSpec(fx.home)).toThrow('FORGE_RUNTIME_RELEASE_PACKAGE_VERSION_INVALID');
  });

  test('migrates the legacy symlink and keeps one physical Runtime path across release switches', () => {
    const fx = fixture();
    const paths = forgeRuntimeServicePaths(fx.home);
    const releasesRoot = join(fx.home, 'runtime', 'releases');
    const authorityPath = join(releasesRoot, 'authority.json');
    const activate = (releaseId: string, bytes: string) => {
      const releaseRoot = join(releasesRoot, releaseId);
      const entry = join(releaseRoot, 'forge-runtime');
      const manifestPath = join(releaseRoot, 'manifest.json');
      mkdirSync(releaseRoot, { recursive: true });
      writeFileSync(entry, bytes, { mode: 0o755 });
      writeFileSync(
        manifestPath,
        `${JSON.stringify({
          schemaVersion: 1,
          releaseId,
          entrypoint: 'forge-runtime',
          controllerHome: fx.home,
          artifactIdentity: `sha256:${releaseId}`,
          arguments: [],
          configurationSchemaVersion: 1,
          databaseSchemaCompatibility: { minimum: 1, maximum: 1 },
          workerProtocolVersion: 1,
          createdAt: new Date().toISOString(),
        })}\n`,
      );
      writeFileSync(
        authorityPath,
        `${JSON.stringify({
          schemaVersion: 2,
          status: 'committed',
          active: { releaseId, manifestPath, artifactIdentity: `sha256:${releaseId}` },
        })}\n`,
      );
      return entry;
    };

    const releaseA = activate('release-a', 'runtime-a');
    mkdirSync(paths.serviceRoot, { recursive: true });
    symlinkSync(releaseA, paths.activeEntrypointPath);
    expect(lstatSync(paths.activeEntrypointPath).isSymbolicLink()).toBe(true);

    const migrated = syncForgeRuntimeActiveEntrypoint(fx.home);
    expect(migrated).toEqual({ path: paths.activeEntrypointPath, target: releaseA, changed: true });
    expect(lstatSync(paths.activeEntrypointPath).isFile()).toBe(true);
    expect(lstatSync(paths.activeEntrypointPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(paths.activeEntrypointPath, 'utf8')).toBe('runtime-a');
    expect(syncForgeRuntimeActiveEntrypoint(fx.home).changed).toBe(false);

    const releaseB = activate('release-b', 'runtime-b');
    const switched = syncForgeRuntimeActiveEntrypoint(fx.home);
    expect(switched).toEqual({ path: paths.activeEntrypointPath, target: releaseB, changed: true });
    expect(lstatSync(paths.activeEntrypointPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(paths.activeEntrypointPath, 'utf8')).toBe('runtime-b');

    rmSync(authorityPath, { force: true });
    expect(syncForgeRuntimeActiveEntrypoint(fx.home)).toEqual({ path: paths.activeEntrypointPath, changed: true });
    expect(existsSync(paths.activeEntrypointPath)).toBe(false);
    expect(syncForgeRuntimeActiveEntrypoint(fx.home)).toEqual({ path: paths.activeEntrypointPath, changed: false });
  });

  test('does not materialize or reconcile a standalone Browser Automation helper from legacy manifest fields', () => {
    const fx = fixture();
    const releaseRoot = join(fx.home, 'runtime', 'releases', 'release-legacy-helper');
    const entry = join(releaseRoot, 'forge-runtime');
    const manifestPath = join(releaseRoot, 'manifest.json');
    mkdirSync(releaseRoot, { recursive: true });
    writeFileSync(entry, 'runtime');
    writeFileSync(
      manifestPath,
      `${JSON.stringify({
        schemaVersion: 1,
        releaseId: 'release-legacy-helper',
        entrypoint: 'forge-runtime',
        controllerHome: fx.home,
        artifactIdentity: 'sha256:runtime',
        arguments: [],
        configurationSchemaVersion: 1,
        databaseSchemaCompatibility: { minimum: 1, maximum: 1 },
        workerProtocolVersion: 1,
        createdAt: new Date().toISOString(),
        browserAutomationHelperEntrypoint: 'browser-automation-helper',
        browserAutomationHelperArtifactIdentity: `sha256:${'a'.repeat(64)}`,
        browserAutomationHelperContractIdentity: `sha256:${'b'.repeat(64)}`,
      })}\n`,
    );
    writeFileSync(
      join(fx.home, 'runtime', 'releases', 'authority.json'),
      `${JSON.stringify({
        schemaVersion: 2,
        status: 'committed',
        active: { releaseId: 'release-legacy-helper', manifestPath, artifactIdentity: 'sha256:runtime' },
      })}\n`,
    );
    const paths = forgeRuntimeServicePaths(fx.home);
    mkdirSync(paths.serviceRoot, { recursive: true });
    writeFileSync(
      paths.configPath,
      `${JSON.stringify({ schemaVersion: 1, controllerHome: fx.home, repositoryRoot: fx.repo, host: '127.0.0.1', port: 8765, authTokenFile: fx.token })}\n`,
    );
    expect(ensureForgeRuntimeLaunchAgentContract({ controllerHome: fx.home }).mode).toBe('release');
    expect(existsSync(paths.installedPlistPath)).toBe(false);
    expect(readFileSync(paths.sourcePlistPath, 'utf8')).not.toContain('browser-automation-helper');
  });

  test('materializes an npm/package Runtime release without Git or Bun compilation and snapshots package drift', () => {
    const fx = fixture(),
      packageRoot = join(fx.root, 'package');
    for (const dir of ['src/runtime/root', 'src/runtime/shared', 'bin', 'assets', 'scripts'])
      mkdirSync(join(packageRoot, dir), { recursive: true });
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@moretea-labs/forge', version: '9.9.9-test' }),
    );
    writeFileSync(join(packageRoot, 'src', 'runtime.ts'), 'export const runtime = 1;\n');
    writeFileSync(join(packageRoot, 'src', 'runtime', 'root', 'entry.ts'), 'process.exit(0);\n');
    writeFileSync(
      join(packageRoot, 'src', 'runtime', 'shared', 'node-ts-loader.mjs'),
      'export async function load(url, context, nextLoad) { return nextLoad(url, context); }\n',
    );
    writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(99);\n');
    writePackageRuntimeCanaryFixture(packageRoot);
    const release = materializePackageRuntimeRelease({
      controllerHome: fx.home,
      packageRoot,
      operationId: 'package-test',
    });
    expect(release.releaseId).toStartWith('package-9.9.9-test-');
    expect(activeRuntimeEntrypoint(fx.home)).toBe(release.entrypointPath);
    const manifestBytes = readFileSync(release.manifestPath, 'utf8');
    const manifest = JSON.parse(manifestBytes);
    expect(manifest.releaseRevision).toBe(`package:9.9.9-test:${release.packageFingerprint}`);
    expect(manifest.sourceCommit).toBeUndefined();
    const repeated = materializePackageRuntimeRelease({
      controllerHome: fx.home,
      packageRoot,
      operationId: 'package-test-repeat',
    });
    expect(repeated.releaseId).toBe(release.releaseId);
    expect(readFileSync(repeated.manifestPath, 'utf8')).toBe(manifestBytes);
    const launcherBytes = readFileSync(release.entrypointPath, 'utf8');
    expect(launcherBytes).toContain('process.versions?.bun');
    expect(launcherBytes).not.toContain('FORGE_FORCE_NODE');
    const launchdEnvironment = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
    const launched = spawnSync(release.entrypointPath, [], { encoding: 'utf8', env: launchdEnvironment });
    expect(launched.status).toBe(0);
    // launchd executes the TCC-stable byte mirror rather than the immutable
    // release entrypoint. The mirror must retain the release-root binding,
    // otherwise it looks for package-files.json beside itself in runtime/service.
    const stableEntrypoint = syncForgeRuntimeActiveEntrypoint(fx.home).path;
    const stableLaunched = spawnSync(stableEntrypoint, [], {
      encoding: 'utf8',
      env: { ...launchdEnvironment, FORGE_RELEASE_PATH: release.releaseRoot },
    });
    expect(stableLaunched.status).toBe(0);
    writeFileSync(join(packageRoot, 'src', 'runtime.ts'), 'export const runtime = 2;\n');
    const unchanged = spawnSync(release.entrypointPath, [], { encoding: 'utf8', env: launchdEnvironment });
    expect(unchanged.status).toBe(0);
    expect(readFileSync(join(release.packageRoot, 'src', 'runtime.ts'), 'utf8')).toBe('export const runtime = 1;\n');
    const changed = materializePackageRuntimeRelease({
      controllerHome: fx.home,
      packageRoot,
      operationId: 'package-test-changed',
    });
    expect(changed.releaseId).not.toBe(release.releaseId);
    expect(readFileSync(join(changed.packageRoot, 'src', 'runtime.ts'), 'utf8')).toBe('export const runtime = 2;\n');
  });

  test('does not let the package wrapper bypass a stale Process Runtime canary', () => {
    const fx = fixture(),
      packageRoot = join(fx.root, 'package-legacy-canary');
    for (const dir of ['src/runtime/root', 'src/runtime/shared', 'bin', 'assets', 'scripts'])
      mkdirSync(join(packageRoot, dir), { recursive: true });
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@moretea-labs/forge', version: '1.7.2-legacy-canary' }),
    );
    writeFileSync(join(packageRoot, 'src', 'runtime', 'root', 'entry.ts'), 'process.exit(0);\n');
    writeFileSync(
      join(packageRoot, 'src', 'runtime', 'shared', 'node-ts-loader.mjs'),
      'export async function load(url, context, nextLoad) { return nextLoad(url, context); }\n',
    );
    writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(99);\n');
    writePackageRuntimeCanaryFixture(packageRoot, false);

    expect(() =>
      materializePackageRuntimeRelease({ controllerHome: fx.home, packageRoot, operationId: 'package-legacy-canary' }),
    ).toThrow('RUNTIME_RELEASE_EXECUTION_CANARY_FAILED: process_runner');
    expect(
      existsSync(join(fx.home, 'runtime', 'releases')) ? readdirSync(join(fx.home, 'runtime', 'releases')) : [],
    ).toEqual([]);
  });

  test('does not duplicate a systemd process-group shutdown signal', async () => {
    if (process.platform !== 'linux') return;
    const fx = fixture(),
      packageRoot = join(fx.root, 'package-systemd-signal');
    for (const dir of ['src/runtime/root', 'src/runtime/shared', 'bin', 'assets', 'scripts'])
      mkdirSync(join(packageRoot, dir), { recursive: true });
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@moretea-labs/forge', version: '9.9.9-test' }),
    );
    writeFileSync(
      join(packageRoot, 'src', 'runtime', 'shared', 'node-ts-loader.mjs'),
      'export async function load(url, context, nextLoad) { return nextLoad(url, context); }\n',
    );
    writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(99);\n');
    writePackageRuntimeCanaryFixture(packageRoot);
    writeFileSync(
      join(packageRoot, 'src', 'cli', 'runtime', 'entry.ts'),
      [
        `process.stdout.write('ready\\n');`,
        `process.once('SIGTERM', () => setTimeout(() => process.exit(0), 75));`,
        `setInterval(() => undefined, 1_000);`,
        '',
      ].join('\n'),
    );
    const release = materializePackageRuntimeRelease({
      controllerHome: fx.home,
      packageRoot,
      operationId: 'package-systemd-signal',
    });
    const launched = spawn(release.entrypointPath, [], {
      detached: true,
      env: { ...process.env, INVOCATION_ID: 'forge-systemd-test' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let childStdout = '';
    let childStderr = '';
    let ready = false;
    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
      launched.once('exit', (code, signal) => resolveExit({ code, signal }));
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(
        () =>
          rejectReady(
            new Error(
              `package Runtime child did not become ready (pid=${launched.pid ?? 'unknown'}, stdout=${JSON.stringify(childStdout)}, stderr=${JSON.stringify(childStderr)})`,
            ),
          ),
        5_000,
      );
      launched.once('error', (error) => {
        clearTimeout(timer);
        rejectReady(error);
      });
      launched.once('exit', (code, signal) => {
        if (ready) return;
        clearTimeout(timer);
        rejectReady(
          new Error(
            `package Runtime child exited before ready (code=${code}, signal=${signal}, stdout=${JSON.stringify(childStdout)}, stderr=${JSON.stringify(childStderr)})`,
          ),
        );
      });
      launched.stdout?.on('data', (chunk) => {
        childStdout += String(chunk);
        if (ready || !childStdout.includes('ready')) return;
        ready = true;
        clearTimeout(timer);
        resolveReady();
      });
      launched.stderr?.on('data', (chunk) => {
        childStderr += String(chunk);
      });
    });
    process.kill(-launched.pid!, 'SIGTERM');
    const exit = await exitPromise;
    expect(exit).toEqual({ code: 0, signal: null });
  });

  test('fails closed instead of repairing bytes inside an existing package release directory', () => {
    const fx = fixture(),
      packageRoot = join(fx.root, 'package');
    for (const dir of ['src', 'bin', 'assets', 'scripts']) mkdirSync(join(packageRoot, dir), { recursive: true });
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@moretea-labs/forge', version: '9.9.9-test' }),
    );
    writeFileSync(join(packageRoot, 'src', 'runtime.ts'), 'export const runtime = 1;\n');
    writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(0);\n');
    writePackageRuntimeCanaryFixture(packageRoot);
    const release = materializePackageRuntimeRelease({
      controllerHome: fx.home,
      packageRoot,
      operationId: 'immutable-first',
    });
    const corrupted = readFileSync(release.manifestPath, 'utf8').replace(
      '"cleanWorkspace": true',
      '"cleanWorkspace": false',
    );
    writeFileSync(release.manifestPath, corrupted);
    expect(() =>
      materializePackageRuntimeRelease({ controllerHome: fx.home, packageRoot, operationId: 'immutable-repeat' }),
    ).toThrow('PACKAGE_RUNTIME_RELEASE_IMMUTABILITY_VIOLATION');
    expect(readFileSync(release.manifestPath, 'utf8')).toBe(corrupted);
  });

  test('schedules launchd activation outside the installing Runtime lifecycle and persists the final receipt', async () => {
    const fx = fixture(),
      packageRoot = join(fx.root, 'package-self-update');
    for (const dir of ['src', 'bin', 'assets', 'scripts']) mkdirSync(join(packageRoot, dir), { recursive: true });
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@moretea-labs/forge', version: '9.9.9-test' }),
    );
    writeFileSync(join(packageRoot, 'src', 'runtime.ts'), 'export const runtime = 2;\n');
    writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(0);\n');
    writePackageRuntimeCanaryFixture(packageRoot);

    writeMcpServiceLocalConfig(fx.home, { chatgpt: { localEndpoint: 'http://127.0.0.1:8767/mcp' } });
    let scheduled: PackageRuntimeActivationRequest | undefined;
    let installAttempts = 0;
    let connectorAttempts = 0;
    const result = await installPackageRuntimeService(
      {
        controllerHome: fx.home,
        packageRoot,
        authTokenFile: fx.token,
        platform: 'darwin',
        refreshConnector: false,
      },
      {
        scheduleDarwinActivation: async (request) => {
          scheduled = request;
          return { label: 'com.moretea.forge.runtime-activation.test', servicePath: join(fx.root, 'activation.plist') };
        },
        installDarwinService: async () => {
          installAttempts += 1;
          return forgeRuntimeServicePaths(fx.home);
        },
        ensureConnectorService: async (input) => {
          connectorAttempts += 1;
          expect(input.executable).toBe(scheduled?.nodeExecutable);
          return { endpoint: 'http://127.0.0.1:8767/mcp', mode: 'launchd', persistent: true };
        },
      },
    );

    expect(result.status).toBe('activation_scheduled');
    expect(installAttempts).toBe(0);
    expect(connectorAttempts).toBe(0);
    expect(scheduled).toBeDefined();
    expect(scheduled?.connectorEndpoint).toBe('http://127.0.0.1:8767/mcp');
    expect(readPackageRuntimeActivationReceipt(result.activation!.receiptPath)?.status).toBe('activation_scheduled');
    const helperPlist = renderPackageRuntimeActivationLaunchAgent(scheduled!);
    expect(helperPlist).toContain(`<string>${scheduled!.nodeExecutable}</string>`);
    expect(helperPlist).toContain(`<string>${join(scheduled!.release.packageRoot, 'src', 'cli', 'index.ts')}</string>`);
    expect(helperPlist).not.toContain(`${join(scheduled!.release.packageRoot, 'bin', 'forge.mjs')}</string>`);

    await activateScheduledPackageRuntimeService(scheduled!, {
      installDarwinService: async () => {
        installAttempts += 1;
        return forgeRuntimeServicePaths(fx.home);
      },
      ensureConnectorService: async () => {
        connectorAttempts += 1;
        return { endpoint: 'http://127.0.0.1:8767/mcp', mode: 'launchd', persistent: true };
      },
      waitForInstallerExit: async () => {},
      cleanupActivationHelper: async () => {},
    });

    expect(installAttempts).toBe(1);
    expect(connectorAttempts).toBe(1);
    const receipt = readPackageRuntimeActivationReceipt(result.activation!.receiptPath);
    expect(receipt?.status).toBe('activated');
    expect(receipt?.releaseId).toBe(result.release.releaseId);
  });

  test('restores the prior immutable Connector binding when candidate Connector cutover fails', async () => {
    const fx = fixture();
    const priorPackageRoot = join(fx.root, 'package-prior');
    const candidatePackageRoot = join(fx.root, 'package-candidate');
    for (const packageRoot of [priorPackageRoot, candidatePackageRoot]) {
      for (const dir of ['src', 'bin', 'assets', 'scripts']) mkdirSync(join(packageRoot, dir), { recursive: true });
      writeFileSync(
        join(packageRoot, 'package.json'),
        JSON.stringify({
          name: '@moretea-labs/forge',
          version: packageRoot === priorPackageRoot ? '9.9.8-test' : '9.9.9-test',
        }),
      );
      writeFileSync(
        join(packageRoot, 'src', 'runtime.ts'),
        `export const runtime = '${packageRoot === priorPackageRoot ? 'prior' : 'candidate'}';\n`,
      );
      writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(0);\n');
      writePackageRuntimeCanaryFixture(packageRoot);
    }
    const priorRelease = materializePackageRuntimeRelease({
      controllerHome: fx.home,
      packageRoot: priorPackageRoot,
      operationId: 'prior-runtime',
    });
    writeForgeRuntimeServiceConfig({
      schemaVersion: 1,
      controllerHome: fx.home,
      repositoryRoot: priorRelease.packageRoot,
      host: '127.0.0.1',
      port: 8765,
      authTokenFile: fx.token,
    });
    syncForgeRuntimeActiveEntrypoint(fx.home);
    writeMcpServiceLocalConfig(fx.home, { chatgpt: { localEndpoint: 'http://127.0.0.1:8767/mcp' } });

    let scheduled: PackageRuntimeActivationRequest | undefined;
    const result = await installPackageRuntimeService(
      {
        controllerHome: fx.home,
        packageRoot: candidatePackageRoot,
        authTokenFile: fx.token,
        platform: 'darwin',
      },
      {
        scheduleDarwinActivation: async (request) => {
          scheduled = request;
          return { label: request.helperLabel, servicePath: request.helperInstalledPlistPath };
        },
        installDarwinService: async () => forgeRuntimeServicePaths(fx.home),
      },
    );
    expect(result.status).toBe('activation_scheduled');
    expect(scheduled?.priorAuthorityPresent).toBe(true);

    const connectorCalls: Array<{ releaseId: string; refresh?: boolean; executable?: string }> = [];
    await expect(
      activateScheduledPackageRuntimeService(scheduled!, {
        installDarwinService: async () => forgeRuntimeServicePaths(fx.home),
        ensureConnectorService: async (input) => {
          connectorCalls.push({
            releaseId: input.release.releaseId,
            refresh: input.refresh,
            executable: input.executable,
          });
          if (input.release.releaseId === result.release.releaseId)
            throw new Error('FORGE_PACKAGE_CONNECTOR_ENDPOINT_NOT_READY: synthetic');
          return {
            endpoint: input.endpoint,
            mode: 'launchd',
            persistent: true,
            releaseId: input.release.releaseId,
            releaseRoot: input.release.releaseRoot,
          };
        },
        waitForInstallerExit: async () => {},
        cleanupActivationHelper: async () => {},
      }),
    ).rejects.toThrow('FORGE_PACKAGE_RUNTIME_ACTIVATION_FAILED_ROLLED_BACK');

    expect(connectorCalls).toEqual([
      { releaseId: result.release.releaseId, refresh: false, executable: scheduled?.nodeExecutable },
      { releaseId: priorRelease.releaseId, refresh: true, executable: scheduled?.nodeExecutable },
    ]);
    expect(readRuntimeReleaseAuthority(fx.home)?.active.releaseId).toBe(priorRelease.releaseId);
    const receipt = readPackageRuntimeActivationReceipt(result.activation!.receiptPath);
    expect(receipt?.status).toBe('failed+rollback');
    expect(receipt?.rollbackSucceeded).toBe(true);
  });

  test('persists failed+rollback when detached activation fails after scheduling', async () => {
    const fx = fixture(),
      packageRoot = join(fx.root, 'package-detached-failure');
    for (const dir of ['src', 'bin', 'assets', 'scripts']) mkdirSync(join(packageRoot, dir), { recursive: true });
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@moretea-labs/forge', version: '9.9.9-test' }),
    );
    writeFileSync(join(packageRoot, 'src', 'runtime.ts'), 'export const runtime = 3;\n');
    writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(0);\n');
    writePackageRuntimeCanaryFixture(packageRoot);

    writeMcpServiceLocalConfig(fx.home, { chatgpt: { localEndpoint: 'http://127.0.0.1:8767/mcp' } });
    let scheduled: PackageRuntimeActivationRequest | undefined;
    let connectorAttempts = 0;
    const result = await installPackageRuntimeService(
      {
        controllerHome: fx.home,
        packageRoot,
        authTokenFile: fx.token,
        platform: 'darwin',
        refreshConnector: false,
      },
      {
        scheduleDarwinActivation: async (request) => {
          scheduled = request;
          return { label: request.helperLabel, servicePath: request.helperInstalledPlistPath };
        },
        installDarwinService: async () => forgeRuntimeServicePaths(fx.home),
      },
    );

    expect(connectorAttempts).toBe(0);
    await expect(
      activateScheduledPackageRuntimeService(scheduled!, {
        installDarwinService: async () => {
          throw new Error('synthetic detached activation failure');
        },
        ensureConnectorService: async () => {
          connectorAttempts += 1;
          return { endpoint: 'http://127.0.0.1:8767/mcp', mode: 'launchd', persistent: true };
        },
        waitForInstallerExit: async () => {},
        cleanupActivationHelper: async () => {},
      }),
    ).rejects.toThrow('FORGE_PACKAGE_RUNTIME_ACTIVATION_FAILED_ROLLED_BACK');

    expect(connectorAttempts).toBe(0);
    const receipt = readPackageRuntimeActivationReceipt(result.activation!.receiptPath);
    expect(receipt?.status).toBe('failed+rollback');
    expect(receipt?.rollbackSucceeded).toBe(true);
    expect(receipt?.error).toContain('synthetic detached activation failure');
    expect(readRuntimeReleaseAuthority(fx.home)).toBeUndefined();
  });

  test('removes a first package publication when service activation fails', async () => {
    const fx = fixture(),
      packageRoot = join(fx.root, 'package');
    for (const dir of ['src', 'bin', 'assets', 'scripts']) mkdirSync(join(packageRoot, dir), { recursive: true });
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@moretea-labs/forge', version: '9.9.9-test' }),
    );
    writeFileSync(join(packageRoot, 'src', 'runtime.ts'), 'export const runtime = 1;\n');
    writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(0);\n');
    writePackageRuntimeCanaryFixture(packageRoot);
    const paths = forgeRuntimeServicePaths(fx.home);
    let installAttempts = 0;
    await expect(
      installPackageRuntimeService(
        {
          controllerHome: fx.home,
          packageRoot,
          authTokenFile: fx.token,
          platform: 'darwin',
          refreshConnector: false,
        },
        {
          installDarwinService: async () => {
            installAttempts += 1;
            throw new Error('synthetic launchd activation failure');
          },
        },
      ),
    ).rejects.toThrow('synthetic launchd activation failure');
    expect(installAttempts).toBe(1);
    expect(readRuntimeReleaseAuthority(fx.home)).toBeUndefined();
    expect(existsSync(paths.configPath)).toBe(false);
    expect(existsSync(paths.activeEntrypointPath)).toBe(false);
  });

  test('restores the previous package authority, config, and service after activation failure', async () => {
    const fx = fixture();
    const makePackage = (name: string, runtimeValue: number) => {
      const packageRoot = join(fx.root, name);
      for (const dir of ['src', 'bin', 'assets', 'scripts']) mkdirSync(join(packageRoot, dir), { recursive: true });
      writeFileSync(
        join(packageRoot, 'package.json'),
        JSON.stringify({ name: '@moretea-labs/forge', version: '9.9.9-test' }),
      );
      writeFileSync(join(packageRoot, 'src', 'runtime.ts'), `export const runtime = ${runtimeValue};\n`);
      writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(0);\n');
      writePackageRuntimeCanaryFixture(packageRoot);
      return packageRoot;
    };
    const priorPackageRoot = makePackage('package-prior', 1);
    const candidatePackageRoot = makePackage('package-candidate', 2);
    const priorRelease = materializePackageRuntimeRelease({
      controllerHome: fx.home,
      packageRoot: priorPackageRoot,
      operationId: 'prior-package',
    });
    writeForgeRuntimeServiceConfig({
      schemaVersion: 1,
      controllerHome: fx.home,
      repositoryRoot: priorPackageRoot,
      host: '127.0.0.1',
      port: 8765,
      authTokenFile: fx.token,
    });
    syncForgeRuntimeActiveEntrypoint(fx.home);
    const paths = forgeRuntimeServicePaths(fx.home);
    const priorConfigBytes = readFileSync(paths.configPath, 'utf8');
    let installAttempts = 0;
    await expect(
      installPackageRuntimeService(
        {
          controllerHome: fx.home,
          packageRoot: candidatePackageRoot,
          authTokenFile: fx.token,
          platform: 'darwin',
          refreshConnector: false,
        },
        {
          installDarwinService: async () => {
            installAttempts += 1;
            if (installAttempts === 1) throw new Error('synthetic candidate launchd failure');
            return forgeRuntimeServicePaths(fx.home);
          },
        },
      ),
    ).rejects.toThrow('synthetic candidate launchd failure');
    expect(installAttempts).toBe(2);
    const authority = readRuntimeReleaseAuthority(fx.home);
    expect(authority?.active.releaseId).toBe(priorRelease.releaseId);
    expect(authority?.previous?.releaseId).not.toBe(priorRelease.releaseId);
    expect(activeRuntimeEntrypoint(fx.home)).toBe(priorRelease.entrypointPath);
    expect(lstatSync(paths.activeEntrypointPath).isSymbolicLink()).toBe(false);
    expect(lstatSync(paths.activeEntrypointPath).isFile()).toBe(true);
    expect(readFileSync(paths.activeEntrypointPath)).toEqual(readFileSync(priorRelease.entrypointPath));
    expect(readFileSync(paths.configPath, 'utf8')).toBe(priorConfigBytes);
  });

  test('renders a persistent OAuth connector separate from the bearer-only Runtime port', () => {
    const fx = fixture(),
      packageRoot = join(fx.root, 'package');
    for (const dir of ['src/cli', 'src/runtime/shared', 'bin', 'assets', 'scripts'])
      mkdirSync(join(packageRoot, dir), { recursive: true });
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@moretea-labs/forge', version: '9.9.9-test' }),
    );
    writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(0);\n');
    writePackageRuntimeCanaryFixture(packageRoot);
    writeFileSync(join(packageRoot, 'src', 'cli', 'index.ts'), '');
    writeFileSync(join(packageRoot, 'src', 'runtime', 'shared', 'node-ts-loader.mjs'), '');
    const release = materializePackageRuntimeRelease({
      controllerHome: fx.home,
      packageRoot,
      operationId: 'connector-test',
    });
    const launch = packageConnectorLaunchSpec({
      release,
      controllerHome: fx.home,
      endpoint: 'http://127.0.0.1:8767/mcp',
      executable: '/usr/local/bin/node',
    });
    expect(launch.port).toBe(8767);
    expect(launch.args.slice(0, 3)).toEqual([
      '--loader',
      join(release.packageRoot, 'src', 'runtime', 'shared', 'node-ts-loader.mjs'),
      join(release.packageRoot, 'src', 'cli', 'index.ts'),
    ]);
    expect(launch.args.join(' ')).toContain('mcp serve');
    expect(launch.args).not.toContain('--repo');
    expect(launch.args.join(' ')).toContain('--port 8767');
    expect(launch.args.join(' ')).toContain('--auth oauth');
    expect(launch.environment.FORGE_CONTROLLER_LIFECYCLE_OWNER).toBe('1');
    expect(launch.environment.FORGE_BUILD_VERSION).toBe('9.9.9-test');
    const recoveryBindingLaunch = packageConnectorLaunchSpec({
      release: { releaseId: release.releaseId, releaseRoot: release.releaseRoot, packageRoot: release.packageRoot },
      controllerHome: fx.home,
      endpoint: 'http://127.0.0.1:8767/mcp',
      executable: '/usr/local/bin/node',
    });
    expect(recoveryBindingLaunch.environment.FORGE_BUILD_VERSION).toBe('9.9.9-test');
    const paths = packageConnectorServicePaths(fx.home, fx.root);
    const plist = renderPackageConnectorLaunchAgent({ paths, launch });
    expect(plist).toContain('<key>FORGE_BUILD_VERSION</key>');
    expect(plist).toContain('<string>9.9.9-test</string>');
    expect(plist).toContain('<key>RunAtLoad</key>');
    // 30s POST drain + 1s final error flush must precede launchd SIGKILL.
    const exitGrace = /<key>ExitTimeOut<\/key>\s*<integer>(\d+)<\/integer>/.exec(plist);
    expect(Number(exitGrace?.[1] ?? 0)).toBeGreaterThan(31);
    expect(PACKAGE_CONNECTOR_LAUNCHD_EXIT_TIMEOUT_SEC).toBe(Number(exitGrace?.[1]));
    expect(PACKAGE_CONNECTOR_LAUNCHD_BOOTOUT_OBSERVE_MS).toBeGreaterThan(
      PACKAGE_CONNECTOR_LAUNCHD_EXIT_TIMEOUT_SEC * 1_000,
    );
    expect(plist).toContain('<key>KeepAlive</key>');
    expect(plist).toContain('<string>8767</string>');
    expect(plist).toContain('<string>oauth</string>');
    const unit = renderPackageConnectorSystemdUserUnit({ launch });
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('FORGE_BUILD_VERSION=9.9.9-test');
    expect(unit).toContain('8767');
  });

  test('uses the actual Connector executable identity instead of inheriting the installer runtime kind', () => {
    const fx = fixture(),
      packageRoot = join(fx.root, 'package');
    for (const dir of ['src/cli', 'src/runtime/shared', 'bin', 'assets', 'scripts'])
      mkdirSync(join(packageRoot, dir), { recursive: true });
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@moretea-labs/forge', version: '9.9.9-test' }),
    );
    writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(0);\n');
    writePackageRuntimeCanaryFixture(packageRoot);
    writeFileSync(join(packageRoot, 'src', 'cli', 'index.ts'), '');
    writeFileSync(join(packageRoot, 'src', 'runtime', 'shared', 'node-ts-loader.mjs'), '');
    const release = materializePackageRuntimeRelease({
      controllerHome: fx.home,
      packageRoot,
      operationId: 'connector-executable-identity-test',
    });
    const endpoint = 'http://127.0.0.1:8767/mcp';
    const cliEntry = join(release.packageRoot, 'src', 'cli', 'index.ts');
    const loader = join(release.packageRoot, 'src', 'runtime', 'shared', 'node-ts-loader.mjs');

    const explicitNode = packageConnectorLaunchSpec({
      release,
      controllerHome: fx.home,
      endpoint,
      executable: '/usr/local/bin/node',
    });
    expect(explicitNode.args.slice(0, 3)).toEqual(['--loader', loader, cliEntry]);

    const explicitBun = packageConnectorLaunchSpec({
      release,
      controllerHome: fx.home,
      endpoint,
      executable: '/usr/local/bin/bun',
    });
    expect(explicitBun.args[0]).toBe(cliEntry);
    expect(explicitBun.args).not.toContain('--loader');

    if (process.versions.bun) {
      const currentBun = packageConnectorLaunchSpec({
        release,
        controllerHome: fx.home,
        endpoint,
        executable: process.execPath,
      });
      expect(currentBun.args[0]).toBe(cliEntry);
      expect(currentBun.args).not.toContain('--loader');
    }
  });

  test('uses no local MCP auth only when an instance explicitly selects Secure Tunnel auth', () => {
    const fx = fixture(),
      packageRoot = join(fx.root, 'package');
    for (const dir of ['src/cli', 'src/runtime/shared', 'bin', 'assets', 'scripts'])
      mkdirSync(join(packageRoot, dir), { recursive: true });
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@moretea-labs/forge', version: '9.9.9-test' }),
    );
    writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(0);\n');
    writePackageRuntimeCanaryFixture(packageRoot);
    writeFileSync(join(packageRoot, 'src', 'cli', 'index.ts'), '');
    writeFileSync(join(packageRoot, 'src', 'runtime', 'shared', 'node-ts-loader.mjs'), '');
    writeMcpServiceLocalConfig(fx.home, {
      auth: { mode: 'none' },
      identity: { forgeInstanceId: 'forge-wsl' },
      chatgpt: {},
    });
    const release = materializePackageRuntimeRelease({
      controllerHome: fx.home,
      packageRoot,
      operationId: 'connector-secure-tunnel-auth-test',
    });
    const launch = packageConnectorLaunchSpec({
      release,
      controllerHome: fx.home,
      endpoint: 'http://127.0.0.1:8767/mcp',
    });
    expect(launch.authMode).toBe('none');
    expect(launch.args.join(' ')).toContain('--auth none');
    expect(renderPackageConnectorSystemdUserUnit({ launch })).toContain(
      'Description=Forge ChatGPT Secure Tunnel Connector',
    );
  });

  test('binds a persisted Forge instance identity into the durable OAuth Connector', () => {
    const fx = fixture(),
      packageRoot = join(fx.root, 'package');
    for (const dir of ['src/cli', 'src/runtime/shared', 'bin', 'assets', 'scripts'])
      mkdirSync(join(packageRoot, dir), { recursive: true });
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@moretea-labs/forge', version: '9.9.9-test' }),
    );
    writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(0);\n');
    writePackageRuntimeCanaryFixture(packageRoot);
    writeFileSync(join(packageRoot, 'src', 'cli', 'index.ts'), '');
    writeFileSync(join(packageRoot, 'src', 'runtime', 'shared', 'node-ts-loader.mjs'), '');
    writeMcpServiceLocalConfig(fx.home, { identity: { forgeInstanceId: 'forge-wsl' }, chatgpt: {} });
    const release = materializePackageRuntimeRelease({
      controllerHome: fx.home,
      packageRoot,
      operationId: 'connector-instance-id-test',
    });
    const launch = packageConnectorLaunchSpec({
      release,
      controllerHome: fx.home,
      endpoint: 'http://127.0.0.1:8767/mcp',
    });
    expect(launch.environment.FORGE_MCP_INSTANCE_ID).toBe('forge-wsl');
    expect(renderPackageConnectorSystemdUserUnit({ launch })).toContain('FORGE_MCP_INSTANCE_ID=forge-wsl');
  });

  test('restarts a rewritten systemd Connector unit so its active process receives the new release environment', () => {
    expect(packageConnectorSystemdInstallCommands('com.moretea.forge.mcp-gateway.test.service')).toEqual([
      ['--user', 'daemon-reload'],
      ['--user', 'enable', 'com.moretea.forge.mcp-gateway.test.service'],
      ['--user', 'restart', 'com.moretea.forge.mcp-gateway.test.service'],
    ]);
  });

  test('classifies only expected MCP/OAuth connector responses as healthy', () => {
    expect(packageConnectorEndpointStatusHealthy(200)).toBe(true);
    expect(packageConnectorEndpointStatusHealthy(401)).toBe(true);
    expect(packageConnectorEndpointStatusHealthy(200, 'none')).toBe(true);
    expect(packageConnectorEndpointStatusHealthy(401, 'none')).toBe(false);
    expect(packageConnectorEndpointStatusHealthy(404)).toBe(false);
    expect(packageConnectorEndpointStatusHealthy(500)).toBe(false);
    expect(packageConnectorEndpointStatusHealthy(502)).toBe(false);
  });

  test('uses the transport readiness surface instead of an unauthenticated MCP session request', () => {
    expect(packageConnectorReadinessEndpoint('http://127.0.0.1:8767/mcp')).toBe(
      'http://127.0.0.1:8767/transport-ready',
    );
    expect(() =>
      packageConnectorReadinessEndpoint('http://user:pass@127.0.0.1:8767/mcp'),
    ).toThrow(/FORGE_PACKAGE_CONNECTOR_ENDPOINT_INVALID/);
    expect(() =>
      packageConnectorReadinessEndpoint('https://127.0.0.1:8767/mcp'),
    ).toThrow(/FORGE_PACKAGE_CONNECTOR_ENDPOINT_INVALID/);
    expect(() =>
      packageConnectorReadinessEndpoint('http://localhost.:8767/mcp'),
    ).toThrow(/FORGE_PACKAGE_CONNECTOR_ENDPOINT_INVALID/);
    expect(() =>
      packageConnectorReadinessEndpoint('http://example.com:8767/mcp'),
    ).toThrow(/FORGE_PACKAGE_CONNECTOR_ENDPOINT_INVALID/);

    const stubRelease = {
      releaseId: 'rel-stub',
      releaseRoot: '/tmp/forge-rel-stub',
      packageRoot: '/tmp/forge-rel-stub/package',
    };
    for (const badEndpoint of [
      'http://user:pass@127.0.0.1:8767/mcp',
      'https://127.0.0.1:8767/mcp',
      'http://localhost.:8767/mcp',
      'http://example.com:8767/mcp',
    ]) {
      expect(() =>
        packageConnectorLaunchSpec({
          release: stubRelease,
          controllerHome: '/tmp/forge-home-stub',
          endpoint: badEndpoint,
        }),
      ).toThrow(/FORGE_PACKAGE_CONNECTOR_ENDPOINT_INVALID/);
    }
  });

  test('waits for the package Connector OAuth listener before declaring cutover ready', async () => {
    let probes = 0;
    let now = 0;
    const ready = await waitForPackageConnectorEndpointReady('http://127.0.0.1:8767/mcp', {
      timeoutMs: 500,
      pollIntervalMs: 100,
      now: () => now,
      wait: async (ms) => {
        now += ms;
      },
      probeEndpoint: async () => {
        probes += 1;
        return probes >= 3;
      },
    });
    expect(ready).toBe(true);
    expect(probes).toBe(3);
    expect(now).toBe(200);

    probes = 0;
    now = 0;
    const timedOut = await waitForPackageConnectorEndpointReady('http://127.0.0.1:8767/mcp', {
      timeoutMs: 200,
      pollIntervalMs: 100,
      now: () => now,
      wait: async (ms) => {
        now += ms;
      },
      probeEndpoint: async () => {
        probes += 1;
        return false;
      },
    });
    expect(timedOut).toBe(false);
    expect(probes).toBe(3);
  });

  test('reuses a healthy persistent public Gateway without rewriting its service or authority', async () => {
    const fx = fixture(),
      packageRoot = join(fx.root, 'package');
    for (const dir of ['src/cli', 'src/runtime/shared', 'bin', 'assets', 'scripts'])
      mkdirSync(join(packageRoot, dir), { recursive: true });
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@moretea-labs/forge', version: '9.9.9-test' }),
    );
    writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(0);\n');
    writePackageRuntimeCanaryFixture(packageRoot);
    writeFileSync(join(packageRoot, 'src', 'cli', 'index.ts'), '');
    writeFileSync(join(packageRoot, 'src', 'runtime', 'shared', 'node-ts-loader.mjs'), '');
    const release = materializePackageRuntimeRelease({
      controllerHome: fx.home,
      packageRoot,
      operationId: 'connector-reuse-test',
    });
    const paths = packageConnectorServicePaths(fx.home, fx.root);
    mkdirSync(paths.serviceRoot, { recursive: true });
    mkdirSync(join(fx.root, 'Library', 'LaunchAgents'), { recursive: true });
    const launch = packageConnectorLaunchSpec({
      release,
      controllerHome: fx.home,
      endpoint: 'http://127.0.0.1:8767/mcp',
    });
    writeFileSync(paths.installedPlistPath, renderPackageConnectorLaunchAgent({ paths, launch }));
    const installedAt = '2026-08-18T00:00:00.000Z';
    writeFileSync(
      paths.authorityPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          endpoint: 'http://127.0.0.1:8767/mcp',
          releaseId: release.releaseId,
          releaseRoot: release.releaseRoot,
          packageRoot: release.packageRoot,
          mode: 'launchd',
          persistent: true,
          servicePath: paths.installedPlistPath,
          installedAt,
        },
        null,
        2,
      )}\n`,
    );
    const before = readFileSync(paths.authorityPath, 'utf8');
    let probes = 0;
    const result = await ensurePackageConnectorService({
      release,
      controllerHome: fx.home,
      endpoint: 'http://127.0.0.1:8767/mcp',
      platform: 'darwin',
      env: { HOME: fx.root },
      probeEndpoint: async () => {
        probes += 1;
        return true;
      },
    });
    expect(result.reused).toBe(true);
    expect(result.releaseId).toBe(release.releaseId);
    expect(result.releaseRoot).toBe(release.releaseRoot);
    expect(probes).toBe(1);
    expect(readFileSync(paths.authorityPath, 'utf8')).toBe(before);
    expect(readPackageConnectorServiceAuthority(fx.home)?.installedAt).toBe(installedAt);
    expect(existsSync(paths.sourcePlistPath)).toBe(false);
  });

  test('rebinds an unchanged attested Connector release without restarting the persistent listener', async () => {
    const fx = fixture();
    const endpoint = 'http://127.0.0.1:8767/mcp';
    const paths = packageConnectorServicePaths(fx.home, fx.root);
    mkdirSync(join(fx.root, 'Library', 'LaunchAgents'), { recursive: true });

    const makeRelease = (releaseId: string, bytes: string) => {
      const releaseRoot = join(fx.home, 'runtime', 'releases', releaseId);
      const packageRoot = join(releaseRoot, 'package');
      mkdirSync(packageRoot, { recursive: true });
      const connectorPath = join(releaseRoot, 'forge-mcp-gateway');
      writeFileSync(connectorPath, bytes);
      chmodSync(connectorPath, 0o700);
      return {
        releaseId,
        releaseRoot,
        packageRoot,
        connectorEntrypoint: 'forge-mcp-gateway' as const,
        connectorArtifactIdentity: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      };
    };

    const first = makeRelease('release-connector-a', 'same-connector-binary');
    const firstProjection = syncPackageConnectorActiveEntrypoint({
      release: first,
      controllerHome: fx.home,
      accountHome: fx.root,
    });
    expect(firstProjection.changed).toBe(true);
    expect(firstProjection.path).toBe(paths.activeEntrypointPath);
    const firstLaunch = packageConnectorLaunchSpec({ release: first, controllerHome: fx.home, endpoint });
    expect(firstLaunch.executable).toBe(paths.activeEntrypointPath);
    writeFileSync(paths.installedPlistPath, renderPackageConnectorLaunchAgent({ paths, launch: firstLaunch }));
    const installedAt = '2026-09-27T00:00:00.000Z';
    writeFileSync(
      paths.authorityPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          endpoint,
          releaseId: first.releaseId,
          releaseRoot: first.releaseRoot,
          packageRoot: first.packageRoot,
          mode: 'launchd',
          persistent: true,
          servicePath: paths.installedPlistPath,
          connectorArtifactIdentity: first.connectorArtifactIdentity,
          installedAt,
        },
        null,
        2,
      )}\n`,
    );

    const second = makeRelease('release-connector-b', 'same-connector-binary');
    expect(
      packageConnectorServiceMatchesRelease({
        authority: readPackageConnectorServiceAuthority(fx.home)!,
        release: second,
        controllerHome: fx.home,
        endpoint,
        platform: 'darwin',
        env: { HOME: fx.root },
      }),
    ).toBe(true);
    const result = await ensurePackageConnectorService({
      release: second,
      controllerHome: fx.home,
      endpoint,
      platform: 'darwin',
      env: { HOME: fx.root },
      probeEndpoint: async () => true,
    });
    expect(result.reused).toBe(true);
    expect(result.rebound).toBe(true);
    expect(result.releaseId).toBe(second.releaseId);
    expect(existsSync(paths.sourcePlistPath)).toBe(false);
    const rebound = readPackageConnectorServiceAuthority(fx.home)!;
    expect(rebound.releaseId).toBe(second.releaseId);
    expect(rebound.releaseRoot).toBe(second.releaseRoot);
    expect(rebound.connectorArtifactIdentity).toBe(second.connectorArtifactIdentity);
    expect(rebound.installedAt).toBe(installedAt);
    expect(readFileSync(paths.activeEntrypointPath, 'utf8')).toBe('same-connector-binary');
  });

  test('requires Connector reinstall when the attested Connector artifact changes behind the stable launch path', () => {
    const fx = fixture();
    const endpoint = 'http://127.0.0.1:8767/mcp';
    const paths = packageConnectorServicePaths(fx.home, fx.root);
    mkdirSync(join(fx.root, 'Library', 'LaunchAgents'), { recursive: true });
    const releaseRoot = join(fx.home, 'runtime', 'releases', 'release-connector-old');
    const packageRoot = join(releaseRoot, 'package');
    mkdirSync(packageRoot, { recursive: true });
    const oldBytes = 'old-connector-binary';
    writeFileSync(join(releaseRoot, 'forge-mcp-gateway'), oldBytes);
    chmodSync(join(releaseRoot, 'forge-mcp-gateway'), 0o700);
    const oldRelease = {
      releaseId: 'release-connector-old',
      releaseRoot,
      packageRoot,
      connectorEntrypoint: 'forge-mcp-gateway' as const,
      connectorArtifactIdentity: `sha256:${createHash('sha256').update(oldBytes).digest('hex')}`,
    };
    syncPackageConnectorActiveEntrypoint({ release: oldRelease, controllerHome: fx.home, accountHome: fx.root });
    const oldLaunch = packageConnectorLaunchSpec({ release: oldRelease, controllerHome: fx.home, endpoint });
    writeFileSync(paths.installedPlistPath, renderPackageConnectorLaunchAgent({ paths, launch: oldLaunch }));
    const authority = {
      schemaVersion: 1 as const,
      endpoint,
      releaseId: oldRelease.releaseId,
      releaseRoot: oldRelease.releaseRoot,
      packageRoot: oldRelease.packageRoot,
      mode: 'launchd' as const,
      persistent: true,
      servicePath: paths.installedPlistPath,
      connectorArtifactIdentity: oldRelease.connectorArtifactIdentity,
      installedAt: '2026-09-27T00:00:00.000Z',
    };

    const newRoot = join(fx.home, 'runtime', 'releases', 'release-connector-new');
    const newPackageRoot = join(newRoot, 'package');
    mkdirSync(newPackageRoot, { recursive: true });
    const newBytes = 'new-connector-binary';
    writeFileSync(join(newRoot, 'forge-mcp-gateway'), newBytes);
    chmodSync(join(newRoot, 'forge-mcp-gateway'), 0o700);
    const changedRelease = {
      releaseId: 'release-connector-new',
      releaseRoot: newRoot,
      packageRoot: newPackageRoot,
      connectorEntrypoint: 'forge-mcp-gateway' as const,
      connectorArtifactIdentity: `sha256:${createHash('sha256').update(newBytes).digest('hex')}`,
    };
    expect(packageConnectorLaunchSpec({ release: changedRelease, controllerHome: fx.home, endpoint }).executable).toBe(
      paths.activeEntrypointPath,
    );
    expect(
      packageConnectorServiceMatchesRelease({
        authority,
        release: changedRelease,
        controllerHome: fx.home,
        endpoint,
        platform: 'darwin',
        env: { HOME: fx.root },
      }),
    ).toBe(false);
  });

  test('rejects a healthy connector whose launch spec does not match its immutable package release', () => {
    const fx = fixture(),
      packageRoot = join(fx.root, 'package');
    for (const dir of ['src/cli', 'src/runtime/shared', 'bin', 'assets', 'scripts'])
      mkdirSync(join(packageRoot, dir), { recursive: true });
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@moretea-labs/forge', version: '9.9.9-test' }),
    );
    writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(0);\n');
    writePackageRuntimeCanaryFixture(packageRoot);
    writeFileSync(join(packageRoot, 'src', 'cli', 'index.ts'), '');
    writeFileSync(join(packageRoot, 'src', 'runtime', 'shared', 'node-ts-loader.mjs'), '');
    const release = materializePackageRuntimeRelease({
      controllerHome: fx.home,
      packageRoot,
      operationId: 'connector-spec-test',
    });
    const endpoint = 'http://127.0.0.1:8767/mcp';
    const paths = packageConnectorServicePaths(fx.home, fx.root);
    mkdirSync(join(fx.root, 'Library', 'LaunchAgents'), { recursive: true });
    const authority = {
      schemaVersion: 1 as const,
      endpoint,
      releaseId: release.releaseId,
      releaseRoot: release.releaseRoot,
      packageRoot: release.packageRoot,
      mode: 'launchd' as const,
      persistent: true,
      servicePath: paths.installedPlistPath,
      installedAt: new Date().toISOString(),
    };
    writeFileSync(paths.installedPlistPath, '<plist><string>/mutable/source/src/cli/index.ts</string></plist>\n');
    expect(
      packageConnectorServiceMatchesRelease({
        authority,
        release,
        controllerHome: fx.home,
        endpoint,
        platform: 'darwin',
        env: { HOME: fx.root },
      }),
    ).toBe(false);
    const launch = packageConnectorLaunchSpec({ release, controllerHome: fx.home, endpoint });
    writeFileSync(paths.installedPlistPath, renderPackageConnectorLaunchAgent({ paths, launch }));
    expect(
      packageConnectorServiceMatchesRelease({
        authority,
        release,
        controllerHome: fx.home,
        endpoint,
        platform: 'darwin',
        env: { HOME: fx.root },
      }),
    ).toBe(true);
  });

  test('retires a stale Forge connector owner on the same port before reboot can reload it', async () => {
    const fx = fixture();
    const launchAgents = join(fx.root, 'Library', 'LaunchAgents');
    mkdirSync(launchAgents, { recursive: true });
    const staleLabel = 'com.moretea.forge.mcp-gateway';
    const stalePlist = join(launchAgents, `${staleLabel}.plist`);
    writeFileSync(
      stalePlist,
      `<?xml version="1.0"?><plist><dict>
      <key>Label</key><string>${staleLabel}</string>
      <key>ProgramArguments</key><array>
        <string>/usr/local/bin/forge</string><string>mcp</string><string>serve</string>
        <string>--port</string><string>8767</string><string>--auth</string><string>oauth</string>
      </array>
    </dict></plist>`,
    );
    const differentPort = join(launchAgents, 'com.moretea.forge.mcp-gateway.other.plist');
    writeFileSync(
      differentPort,
      readFileSync(stalePlist, 'utf8')
        .replaceAll(staleLabel, 'com.moretea.forge.mcp-gateway.other')
        .replace('8767', '9767'),
    );
    const calls: string[] = [];
    const retired = await retireConflictingForgeLaunchAgents(
      {
        accountHome: fx.root,
        desiredLabel: 'com.moretea.forge.mcp-gateway.current',
        labelPrefix: 'com.moretea.forge.mcp-gateway',
        port: 8767,
        requiredArguments: ['mcp', 'serve', '--auth', 'oauth'],
      },
      {
        now: () => 1234,
        bootout: async ({ label }) => {
          calls.push(label);
          return { ok: true, attempts: 1, serviceTarget: `gui/501/${label}`, diagnostics: [] };
        },
      },
    );
    expect(calls).toEqual([staleLabel]);
    expect(retired).toEqual([
      {
        label: staleLabel,
        plistPath: stalePlist,
        backupPath: join(launchAgents, '.forge-retired', `${staleLabel}.1234.plist`),
      },
    ]);
    expect(existsSync(stalePlist)).toBe(false);
    expect(existsSync(retired[0]!.backupPath)).toBe(true);
    expect(existsSync(differentPort)).toBe(true);
  });

  test('fails closed without moving a conflicting Forge owner when bootout fails', async () => {
    const fx = fixture();
    const launchAgents = join(fx.root, 'Library', 'LaunchAgents');
    mkdirSync(launchAgents, { recursive: true });
    const label = 'com.moretea.forge.runtime.stale';
    const plist = join(launchAgents, `${label}.plist`);
    writeFileSync(
      plist,
      `<?xml version="1.0"?><plist><dict>
      <key>Label</key><string>${label}</string>
      <key>ProgramArguments</key><array>
        <string>/tmp/forge-runtime</string><string>--controller-home</string><string>/tmp/stale</string>
        <string>--port</string><string>8765</string>
      </array>
    </dict></plist>`,
    );
    await expect(
      retireConflictingForgeLaunchAgents(
        {
          accountHome: fx.root,
          desiredLabel: 'com.moretea.forge.runtime.current',
          labelPrefix: 'com.moretea.forge.runtime.',
          port: 8765,
          requiredArguments: ['--controller-home'],
        },
        {
          bootout: async () => ({ ok: false, attempts: 1, serviceTarget: 'gui/501/stale', diagnostics: ['busy'] }),
        },
      ),
    ).rejects.toThrow('FORGE_LAUNCH_AGENT_CONFLICT_RETIRE_FAILED');
    expect(existsSync(plist)).toBe(true);
  });

  test('renders a systemd user owner with restart and release environment', () => {
    const unit = renderForgeRuntimeSystemdUserUnit({
      executable: '/var/tmp/forge-user/.forge/runtime/service/active-forge-runtime',
      args: ['--port', '8765'],
      environment: { FORGE_RELEASE_ID: 'package-test', FORGE_CONTROLLER_HOME: '/var/tmp/forge-user/.forge' },
    });
    for (const expected of [
      'WantedBy=default.target',
      'Restart=on-failure',
      'ExecStart="/var/tmp/forge-user/.forge/runtime/service/active-forge-runtime" "--port" "8765"',
      'Environment="FORGE_RELEASE_ID=package-test"',
    ])
      expect(unit).toContain(expected);
  });

  test('uses one canonical release-specific systemd unit writer for package Runtime lifecycle', () => {
    const fx = fixture(),
      packageRoot = join(fx.root, 'package-systemd-unit');
    const previousHome = process.env.HOME;
    process.env.HOME = fx.root;
    try {
      for (const dir of ['src/runtime/root', 'src/runtime/shared', 'bin', 'assets', 'scripts'])
        mkdirSync(join(packageRoot, dir), { recursive: true });
      writeFileSync(
        join(packageRoot, 'package.json'),
        JSON.stringify({ name: '@moretea-labs/forge', version: '9.9.9-test' }),
      );
      writeFileSync(join(packageRoot, 'src', 'runtime', 'root', 'entry.ts'), 'process.exit(0);\n');
      writeFileSync(
        join(packageRoot, 'src', 'runtime', 'shared', 'node-ts-loader.mjs'),
        'export async function load(url, context, nextLoad) { return nextLoad(url, context); }\n',
      );
      writeFileSync(join(packageRoot, 'bin', 'forge-runtime.mjs'), 'process.exit(99);\n');
      writePackageRuntimeCanaryFixture(packageRoot);
      const release = materializePackageRuntimeRelease({
        controllerHome: fx.home,
        packageRoot,
        operationId: 'package-systemd-unit',
      });
      writeForgeRuntimeServiceConfig({
        schemaVersion: 1,
        controllerHome: fx.home,
        host: '127.0.0.1',
        port: 8765,
        authTokenFile: fx.token,
      });
      const path = writePackageRuntimeSystemdUserService(fx.home);
      const unit = readFileSync(path, 'utf8');
      expect(unit).toBe(renderPackageRuntimeSystemdUserService(fx.home));
      expect(unit).toContain(release.releaseId);
      expect(unit).toContain(release.entrypointPath);
      expect(unit).not.toContain(' --repo ');
      expect(unit).not.toContain(`\"--repo\"`);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  test('restarts an already-active systemd runtime after replacing its unit', () => {
    expect(systemdRuntimeInstallCommands('com.moretea.forge.runtime.test.service')).toEqual([
      ['--user', 'daemon-reload'],
      ['--user', 'enable', 'com.moretea.forge.runtime.test.service'],
      ['--user', 'restart', 'com.moretea.forge.runtime.test.service'],
    ]);
  });
  test('materialized launch omits a missing development repository overlay while strict config reads reject it', () => {
    const fx = fixture();
    const paths = forgeRuntimeServicePaths(fx.home);
    const missingRepo = join(fx.root, 'deleted-development-worktree');
    const releaseRoot = join(fx.home, 'runtime', 'releases', 'release-stale-overlay');
    mkdirSync(releaseRoot, { recursive: true });
    const entry = join(releaseRoot, 'forge-runtime');
    const manifestPath = join(releaseRoot, 'manifest.json');
    writeFileSync(entry, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(
      manifestPath,
      `${JSON.stringify({
        schemaVersion: 1,
        releaseId: 'release-stale-overlay',
        entrypoint: 'forge-runtime',
        controllerHome: fx.home,
        artifactIdentity: 'sha256:stale-overlay',
        releaseRevision: 'release-stale-overlay-revision',
        sourceCommit: 'stale-overlay-source',
        cleanWorkspace: true,
        arguments: [],
        configurationSchemaVersion: 1,
        databaseSchemaCompatibility: { minimum: 1, maximum: 1 },
        workerProtocolVersion: 1,
        createdAt: new Date().toISOString(),
      })}\n`,
    );
    mkdirSync(join(fx.home, 'runtime', 'releases'), { recursive: true });
    writeFileSync(
      join(fx.home, 'runtime', 'releases', 'authority.json'),
      `${JSON.stringify({
        schemaVersion: 2,
        status: 'committed',
        active: { releaseId: 'release-stale-overlay', manifestPath, artifactIdentity: 'sha256:stale-overlay' },
      })}\n`,
    );
    mkdirSync(paths.serviceRoot, { recursive: true });
    writeFileSync(
      paths.configPath,
      `${JSON.stringify({
        schemaVersion: 1,
        controllerHome: fx.home,
        repositoryRoot: missingRepo,
        host: '127.0.0.1',
        port: 8765,
        authTokenFile: fx.token,
      })}\n`,
    );

    expect(() => readForgeRuntimeServiceConfig(paths.configPath)).toThrow(
      `FORGE_RUNTIME_SERVICE_REPOSITORY_MISSING: ${missingRepo}`,
    );
    expect(
      readForgeRuntimeServiceConfig(paths.configPath, { missingRepositoryRoot: 'omit' }).repositoryRoot,
    ).toBeUndefined();
    const launch = activeRuntimeLaunchSpec(fx.home);
    expect(launch?.args).not.toContain('--repo');
    expect(launch?.args).toContain('--release-manifest');
  });

  test('validates explicit outbound proxy policy in the persisted Runtime service config', () => {
    const fx = fixture();
    const config = validateForgeRuntimeServiceConfig({
      schemaVersion: 1,
      controllerHome: fx.home,
      host: '127.0.0.1',
      port: 8765,
      authTokenFile: fx.token,
      outboundProxy: {
        mode: 'explicit',
        httpProxy: 'http://127.0.0.1:7890',
        httpsProxy: 'http://127.0.0.1:7890',
        noProxy: 'internal.local',
      },
    });

    expect(config.outboundProxy).toEqual({
      mode: 'explicit',
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
      noProxy: 'internal.local,localhost,127.0.0.1,::1',
    });
    expect(() =>
      validateForgeRuntimeServiceConfig({
        schemaVersion: 1,
        controllerHome: fx.home,
        host: '127.0.0.1',
        port: 8765,
        authTokenFile: fx.token,
        outboundProxy: { mode: 'explicit' },
      }),
    ).toThrow('FORGE_RUNTIME_OUTBOUND_PROXY_ENDPOINT_REQUIRED');
  });

  test('validates the service config before installation', () => {
    const fx = fixture();
    const config = validateForgeRuntimeServiceConfig({
      schemaVersion: 1,
      controllerHome: fx.home,
      repositoryRoot: fx.repo,
      host: '127.0.0.1',
      port: 8765,
      authTokenFile: fx.token,
    });
    expect(config.controllerHome).toBe(fx.home);
    expect(config.repositoryRoot).toBe(fx.repo);
    expect(config.authTokenFile).toBe(fx.token);
    const packageConfig = validateForgeRuntimeServiceConfig({
      schemaVersion: 1,
      controllerHome: fx.home,
      host: '127.0.0.1',
      port: 8765,
      authTokenFile: fx.token,
    });
    expect(packageConfig.repositoryRoot).toBeUndefined();
  });
});
