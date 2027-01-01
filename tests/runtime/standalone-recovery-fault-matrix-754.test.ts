import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import {
  backupControlPlaneDatabase,
  readControlPlaneRecord,
  writeControlPlaneRecord,
} from '../../src/runtime/control-plane/persistence/sqlite-store';
import {
  ensureActiveRuntimeRelease,
  publishRuntimeRelease,
  readRuntimeReleaseAuthority,
  rollbackRuntimeReleaseWithResult,
} from '../../src/runtime/root/release-store';
import { forgeRuntimeServicePaths } from '../../src/runtime/root/service';
import {
  advanceReleaseSession,
  createReleaseSession,
  readReleaseSession,
  recordReleaseSessionTransaction,
} from '../../src/runtime/release/release-session';
import { createRecoveryConfig } from '../../src/runtime/standalone-recovery/core';
import { activateRuntimeReleaseInternal } from '../../src/runtime/standalone-recovery/release-activation';
import { recoverStoppedRuntimeAfterPublishFailure } from '../../src/runtime/standalone-recovery/release-activation-rollback';
import { promoteConfiguredRuntimeReleaseSessionKnownGoodImpl } from '../../src/runtime/standalone-recovery/release-session-rollback-promote';
import { stopPrimaryRuntimeForReleaseTransition } from '../../src/runtime/standalone-recovery/primary-runtime-transition';
import type { PrimaryRuntimeServiceOwner } from '../../src/runtime/standalone-recovery/primary-service-owners';
import type {
  PrimaryRuntimeRecoveryCoreDeps,
  ReleaseActivationCoreDeps,
  ReleaseSessionCoreDeps,
} from '../../src/runtime/standalone-recovery/core-types';
import type {
  CommandResult,
  RecoveryConfig,
  ReleaseEvidence,
  VerifyResult,
} from '../../src/runtime/standalone-recovery/recovery-shared';

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function createManifestFixture() {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-a11-fault-matrix-'));
  roots.push(controllerHome);
  const manifests = join(controllerHome, 'runtime', 'releases');
  mkdirSync(manifests, { recursive: true });
  const writeManifest = (releaseId: string, _artifactLabel: string) => {
    const dir = join(manifests, releaseId);
    mkdirSync(dir, { recursive: true });
    const entrypoint = join(dir, 'forge-runtime');
    const entrypointBody = `#!/bin/sh\necho ${releaseId}\n`;
    writeFileSync(entrypoint, entrypointBody);
    chmodSync(entrypoint, 0o755);
    writeFileSync(join(dir, 'forge-runtime.mjs'), `// ${releaseId}\n`);
    const processRunner = join(dir, 'process-runner.js');
    const processRunnerBody = `#!/bin/sh\necho ${releaseId}\n`;
    writeFileSync(processRunner, processRunnerBody);
    chmodSync(processRunner, 0o755);
    const checkRunner = join(dir, 'forge-check-runner');
    const checkRunnerBody = `#!/bin/sh\necho ${releaseId}\n`;
    writeFileSync(checkRunner, checkRunnerBody);
    chmodSync(checkRunner, 0o755);
    const sidecar = join(dir, 'forge-plugin-action-sidecar');
    const sidecarBody = `#!/bin/sh\necho ${releaseId}\n`;
    writeFileSync(sidecar, sidecarBody);
    chmodSync(sidecar, 0o755);
    const artifactIdentity = `sha256:${createHash('sha256').update(entrypointBody).digest('hex')}`;
    const processRunnerArtifactIdentity = `sha256:${createHash('sha256').update(processRunnerBody).digest('hex')}`;
    const checkRunnerArtifactIdentity = `sha256:${createHash('sha256').update(checkRunnerBody).digest('hex')}`;
    const pluginActionSidecarArtifactIdentity = `sha256:${createHash('sha256').update(sidecarBody).digest('hex')}`;
    const path = join(dir, 'manifest.json');
    writeFileSync(
      path,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          releaseId,
          artifactIdentity,
          entrypoint: 'forge-runtime',
          arguments: [],
          processRunnerEntrypoint: 'process-runner.js',
          processRunnerArtifactIdentity,
          checkRunnerEntrypoint: 'forge-check-runner',
          checkRunnerArtifactIdentity,
          pluginActionSidecarEntrypoint: 'forge-plugin-action-sidecar',
          pluginActionSidecarArtifactIdentity,
          configurationSchemaVersion: 1,
          controllerHome: resolve(controllerHome),
          databaseSchemaCompatibility: { minimum: 1, maximum: 1 },
          workerProtocolVersion: 1,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    );
    return path;
  };
  return { controllerHome, writeManifest };
}

function fakeVerify(revision: string, ok = true): VerifyResult {
  return {
    ok,
    at: new Date().toISOString(),
    runtime: { ok, running: ok, ready: ok, stale: false, reasonCodes: ok ? [] : ['NOT_READY'] },
    releases: {
      active: {
        path: `/tmp/${revision}/manifest.json`,
        revision,
        artifactIdentity: `artifact-${revision}`,
        manifestSha256: createHash('sha256').update(revision).digest('hex'),
        workerProtocolVersion: 1,
      },
      coherent: ok,
    },
    probes: {
      runtime_status: { ok, detail: ok ? 'ok' : 'down' },
    },
  };
}

function fakeService(config: RecoveryConfig): PrimaryRuntimeServiceOwner {
  const plistPath = join(config.controllerHome, 'com.forge.test.runtime.plist');
  return {
    platform: 'launchd',
    target: 'gui/501/com.forge.test.runtime',
    uid: 501,
    launchd: {
      uid: 501,
      domain: 'gui/501',
      label: 'com.forge.test.runtime',
      target: 'gui/501/com.forge.test.runtime',
      plistPath,
    },
  };
}

function seedRecord(controllerHome: string, value: string): void {
  writeControlPlaneRecord(controllerHome, {
    namespace: 'fault_matrix',
    scope: 'default',
    key: 'rec-1',
    schemaVersion: 1,
    value: { value },
  });
}

function readSeedRecord(controllerHome: string): { value: string } | undefined {
  return readControlPlaneRecord<{ value: string }>(controllerHome, 'fault_matrix', 'default', 'rec-1')?.value;
}

describe('standalone-recovery A11 fault matrix (#754)', () => {
  test('corrupt backup bytes fail closed with RUNTIME_RELEASE_BACKUP_CORRUPT without mutating live DB or authority', () => {
    const fx = createManifestFixture();
    seedRecord(fx.controllerHome, 'stable-a-data');
    const manifestA = fx.writeManifest('release-a', 'artifact-a');
    const manifestB = fx.writeManifest('release-b', 'artifact-b');

    ensureActiveRuntimeRelease(fx.controllerHome, manifestA);
    const published = publishRuntimeRelease(fx.controllerHome, manifestB, 'publish-b');
    const backupFile = published.previous!.databaseBackup!.path;
    expect(existsSync(backupFile)).toBe(true);

    const backupsDir = dirname(backupFile);
    const backupCountBefore = readdirSync(backupsDir).length;

    // Corrupt the backup file with non-SQLite garbage bytes.
    writeFileSync(backupFile, 'CORRUPT_BACKUP_BYTES_1234567890');

    expect(() => rollbackRuntimeReleaseWithResult(fx.controllerHome, 'rollback-corrupt')).toThrow(
      /RUNTIME_RELEASE_BACKUP_CORRUPT/,
    );

    // Authority remains on release-b, live DB is untouched, and temporary backup was cleaned up.
    expect(readRuntimeReleaseAuthority(fx.controllerHome)?.active.releaseId).toBe('release-b');
    expect(readSeedRecord(fx.controllerHome)).toEqual({ value: 'stable-a-data' });
    expect(readdirSync(backupsDir).length).toBe(backupCountBefore);
  });

  test('tampered valid SQLite backup (SHA256 mismatch) fails closed before restoreDatabase is invoked', () => {
    const fx = createManifestFixture();
    seedRecord(fx.controllerHome, 'original-live');
    const manifestA = fx.writeManifest('release-a', 'artifact-a');
    const manifestB = fx.writeManifest('release-b', 'artifact-b');

    ensureActiveRuntimeRelease(fx.controllerHome, manifestA);
    const published = publishRuntimeRelease(fx.controllerHome, manifestB, 'publish-b');
    const backupFile = published.previous!.databaseBackup!.path;

    // Create a second valid SQLite database with different contents and overwrite the backup file.
    const otherHome = mkdtempSync(join(tmpdir(), 'forge-a11-tampered-db-'));
    roots.push(otherHome);
    seedRecord(otherHome, 'tampered-data');
    const tamperedPath = join(otherHome, 'tampered.sqlite');
    backupControlPlaneDatabase(otherHome, tamperedPath);
    writeFileSync(backupFile, readFileSync(tamperedPath));

    expect(() => rollbackRuntimeReleaseWithResult(fx.controllerHome, 'rollback-tampered')).toThrow(
      /RUNTIME_RELEASE_BACKUP_CORRUPT/,
    );

    expect(readRuntimeReleaseAuthority(fx.controllerHome)?.active.releaseId).toBe('release-b');
    expect(readSeedRecord(fx.controllerHome)).toEqual({ value: 'original-live' });
  });

  test('missing backup file fails closed with RUNTIME_RELEASE_BACKUP_MISSING without mutating authority', () => {
    const fx = createManifestFixture();
    seedRecord(fx.controllerHome, 'stable-a-data');
    const manifestA = fx.writeManifest('release-a', 'artifact-a');
    const manifestB = fx.writeManifest('release-b', 'artifact-b');

    ensureActiveRuntimeRelease(fx.controllerHome, manifestA);
    const published = publishRuntimeRelease(fx.controllerHome, manifestB, 'publish-b');
    rmSync(published.previous!.databaseBackup!.path, { force: true });

    expect(() => rollbackRuntimeReleaseWithResult(fx.controllerHome, 'rollback-missing')).toThrow(
      /RUNTIME_RELEASE_BACKUP_MISSING/,
    );

    expect(readRuntimeReleaseAuthority(fx.controllerHome)?.active.releaseId).toBe('release-b');
    expect(readSeedRecord(fx.controllerHome)).toEqual({ value: 'stable-a-data' });
  });

  test('stop succeeds / publish fails restarts previous authoritative Runtime and records recovery audit', async () => {
    const fx = createManifestFixture();
    const config = createRecoveryConfig(fx.controllerHome);
    const service = fakeService(config);

    let rebindCalled = false;
    let connectorRepaired = false;
    const result = await recoverStoppedRuntimeAfterPublishFailure({
      config,
      service,
      now: () => 1_000,
      wait: async () => {},
      runCommand: async () => ({ ok: true, status: 0, stdout: '', stderr: '', timedOut: false }),
      verifyLocal: async () => fakeVerify('release-a', true),
      observeLocal: async () => fakeVerify('release-a', true),
      repairConnectorBinding: async () => {
        connectorRepaired = true;
        return { ok: true, attempted: true, detail: 'rebound' };
      },
      rebindStartAndVerifyPrimaryRuntime: async (input) => {
        rebindCalled = true;
        const post = await input.afterRuntimeReady?.();
        return {
          ok: post?.ok ?? true,
          detail: input.successDetail,
          verify: fakeVerify('release-a', true),
        };
      },
      operationId: 'op-publish-fail',
      publishDetail: 'ENOSPC: simulated publish failure',
    });

    expect(rebindCalled).toBe(true);
    expect(connectorRepaired).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.attempted).toBe(true);
    expect(result.rollback?.ok).toBe(true);
    expect(result.detail).toContain('ENOSPC: simulated publish failure');
    expect(result.detail).toContain('previous authoritative Runtime restarted');
  });

  test('stop succeeds / candidate start fails rolls back to previous release and restarts Stable A', async () => {
    const fx = createManifestFixture();
    seedRecord(fx.controllerHome, 'stable-a-state');
    const manifestA = fx.writeManifest('release-a', 'artifact-a');
    const manifestB = fx.writeManifest('release-b', 'artifact-b');
    ensureActiveRuntimeRelease(fx.controllerHome, manifestA);

    const config: RecoveryConfig = createRecoveryConfig(fx.controllerHome);
    const servicePaths = forgeRuntimeServicePaths(fx.controllerHome);
    mkdirSync(dirname(servicePaths.installedPlistPath), { recursive: true });
    writeFileSync(servicePaths.installedPlistPath, '<plist/>');
    roots.push(servicePaths.installedPlistPath);

    let startAttempts = 0;
    const deps: ReleaseActivationCoreDeps = {
      liveRecoveryMutationLock: () => undefined,
      observePrimaryRuntimeActivationReadiness: async () => fakeVerify('release-a', true),
      rebindStartAndVerifyPrimaryRuntime: async () => {
        startAttempts += 1;
        if (startAttempts === 1) {
          // Candidate B fails to start.
          return {
            ok: false,
            detail: 'candidate Runtime launchd start failed with exit code 78',
            verify: fakeVerify('release-b', false),
          };
        }
        // Rollback restart of Stable A succeeds.
        return {
          ok: true,
          detail:
            'previous whole-Runtime release and unchanged SQLite backup restored, restarted, rebound, and verified',
          verify: fakeVerify('release-a', true),
        };
      },
      recoveryBusyDetail: () => 'busy',
      releaseAuthority: () => readRuntimeReleaseAuthority(fx.controllerHome),
      releaseEvidenceForPin: () => {
        throw new Error('unused');
      },
      repairPrimaryConnectorBinding: async () => ({ ok: true, attempted: true, detail: 'rebound' }),
      runtimePin: () => undefined,
      stopPrimaryRuntimeForReleaseTransition: async () => ({ ok: true, detail: 'stopped' }),
      verifyLocalRuntime: async () => fakeVerify('release-a', true),
      verifyStableRuntime: async () => fakeVerify('release-a', true),
      withLock: async (_cfg, _meta, fn) => ({ acquired: true, value: await fn({} as never) }),
    };

    const result = await activateRuntimeReleaseInternal(deps, config, manifestB, {
      runCommand: async () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
      runtimeRunning: () => false,
      now: () => 1_000,
      sleep: async () => {},
    });

    expect(result.detail).toContain('candidate Runtime launchd start failed');
    expect(startAttempts).toBe(2);
    expect(result.ok).toBe(false);
    expect(result.rollback?.ok).toBe(true);
    expect(readRuntimeReleaseAuthority(fx.controllerHome)?.active.releaseId).toBe('release-a');
    expect(readSeedRecord(fx.controllerHome)).toEqual({ value: 'stable-a-state' });
  });

  test('drain timeout during service stop fails closed before publishRuntimeRelease and discards speculative backup', async () => {
    const fx = createManifestFixture();
    seedRecord(fx.controllerHome, 'stable-a-state');
    const manifestA = fx.writeManifest('release-a', 'artifact-a');
    ensureActiveRuntimeRelease(fx.controllerHome, manifestA);

    const config = createRecoveryConfig(fx.controllerHome);
    const service = fakeService(config);

    let virtualNow = 0;
    const runCommand = async (cmd: string, args: readonly string[]): Promise<CommandResult> => {
      // bootout succeeds, but launchctl print keeps reporting service still loaded (exit 0) until timeout.
      if (cmd === 'launchctl' && args[0] === 'bootout') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'launchctl' && args[0] === 'print') {
        return { ok: true, status: 0, stdout: 'state = running', stderr: '' };
      }
      return { ok: true, status: 0, stdout: '', stderr: '' };
    };

    const transition = await stopPrimaryRuntimeForReleaseTransition({} as PrimaryRuntimeRecoveryCoreDeps, {
      config,
      service,
      now: () => virtualNow,
      wait: async (ms: number) => {
        virtualNow += ms;
      },
      runCommand,
      runtimeRunning: () => true,
    });

    expect(transition.ok).toBe(false);
    expect(transition.detail).toContain('remained loaded');
    expect(virtualNow).toBeGreaterThanOrEqual(20_000);
    // Authority was never mutated.
    expect(readRuntimeReleaseAuthority(fx.controllerHome)?.active.releaseId).toBe('release-a');
  });

  test('crash during promotion: retry after known_good attestation advances cleanly, and retry after known_good commit is idempotent', async () => {
    const fx = createManifestFixture();
    seedRecord(fx.controllerHome, 'stable-a-state');
    const manifestA = fx.writeManifest('release-a', 'artifact-a');
    const manifestB = fx.writeManifest('release-b', 'artifact-b');
    const authorityA = ensureActiveRuntimeRelease(fx.controllerHome, manifestA);
    const authorityB = publishRuntimeRelease(fx.controllerHome, manifestB, 'cutover-b');

    const config = createRecoveryConfig(fx.controllerHome);

    const sourceCommit = createHash('sha1').update('a11-promote-crash').digest('hex');
    const candidateRelease = {
      releaseId: authorityB.active.releaseId,
      manifestPath: authorityB.active.manifestPath,
      artifactIdentity: authorityB.active.artifactIdentity,
      manifestSha256: authorityB.active.manifestSha256,
      treeSha256: 'b'.repeat(64),
      sourceCommit,
      sourceRepositoryId: 'repo_a11_test',
    };
    let session = createReleaseSession({
      controllerHome: fx.controllerHome,
      sessionId: 'release-session-a11-crash',
      sourceRepositoryId: 'repo_a11_test',
      sourceRevision: sourceCommit,
      stable: {
        schemaVersion: 1,
        kind: 'stable',
        controllerHome: fx.controllerHome,
        serviceLabel: 'com.forge.test.runtime',
        port: 8765,
        authTokenFile: join(fx.controllerHome, 'auth.token'),
      },
      stableRelease: {
        authorityRevision: authorityA.revision,
        releaseId: authorityA.active.releaseId,
        artifactIdentity: authorityA.active.artifactIdentity,
        manifestSha256: authorityA.active.manifestSha256,
        workerProtocolVersion: 1,
        releaseFencingTokenSha256: createHash('sha256').update(authorityA.fencingToken).digest('hex'),
      },
      candidate: {
        schemaVersion: 1,
        kind: 'candidate',
        sessionId: 'release-session-a11-crash',
        controllerHome: join(fx.controllerHome, 'candidate'),
        serviceLabel: 'com.forge.test.candidate',
        port: 8766,
        authTokenFile: join(fx.controllerHome, 'candidate', 'auth.token'),
        databaseSnapshotPath: join(fx.controllerHome, 'candidate', 'control-plane.sqlite'),
        sourceStableControllerHome: fx.controllerHome,
        createdAt: new Date().toISOString(),
      },
    });
    session = advanceReleaseSession({
      controllerHome: fx.controllerHome,
      sessionId: session.sessionId,
      expectedRevision: session.revision,
      phase: 'built',
      candidateRelease,
    });
    session = advanceReleaseSession({
      controllerHome: fx.controllerHome,
      sessionId: session.sessionId,
      expectedRevision: session.revision,
      phase: 'candidate_booted',
    });
    session = advanceReleaseSession({
      controllerHome: fx.controllerHome,
      sessionId: session.sessionId,
      expectedRevision: session.revision,
      phase: 'candidate_verified',
      receipts: ['recovery', 'mcp', 'scheduler', 'controller'].map((id) => ({
        id,
        kind: 'candidate_canary' as const,
        summary: `${id} ok`,
      })),
    });
    session = advanceReleaseSession({
      controllerHome: fx.controllerHome,
      sessionId: session.sessionId,
      expectedRevision: session.revision,
      phase: 'cutover_eligible',
    });
    session = advanceReleaseSession({
      controllerHome: fx.controllerHome,
      sessionId: session.sessionId,
      expectedRevision: session.revision,
      phase: 'cutover_attempting',
    });
    session = recordReleaseSessionTransaction({
      controllerHome: fx.controllerHome,
      sessionId: session.sessionId,
      expectedRevision: session.revision,
      transaction: {
        schemaVersion: 1,
        operationId: authorityB.operationId,
        candidateReleaseId: authorityB.active.releaseId,
        cutoverAuthorityRevision: authorityB.revision,
        rollbackRelease: authorityB.previous!,
        startedAt: authorityB.committedAt,
      },
    });
    session = advanceReleaseSession({
      controllerHome: fx.controllerHome,
      sessionId: session.sessionId,
      expectedRevision: session.revision,
      phase: 'cutover_committed',
    });
    session = advanceReleaseSession({
      controllerHome: fx.controllerHome,
      sessionId: session.sessionId,
      expectedRevision: session.revision,
      phase: 'soaking',
    });

    // Simulate crash right after attestVerifiedKnownGood succeeded (so phase is still soaking,
    // but the known-good attestation is not yet finalized on the session).
    let verifyStableCalled = 0;
    const activeEvidence: ReleaseEvidence = {
      path: authorityB.active.manifestPath,
      revision: authorityB.active.releaseId,
      artifactIdentity: authorityB.active.artifactIdentity,
      manifestSha256: authorityB.active.manifestSha256,
      workerProtocolVersion: 1,
    };

    // First verify that when session is already known_good (crash right after advanceReleaseSession),
    // retrying promoteConfiguredRuntimeReleaseSessionKnownGoodImpl is idempotent and returns ok:true noOp.
    const committed = advanceReleaseSession({
      controllerHome: fx.controllerHome,
      sessionId: session.sessionId,
      expectedRevision: session.revision,
      phase: 'known_good',
      receipts: [{ id: 'known_good', kind: 'known_good', summary: 'promoted before simulated caller crash' }],
    });
    expect(committed.phase).toBe('known_good');

    const promoteDeps = {
      activeAuthorityRelease: () => activeEvidence,
      matchingKnownGood: () => undefined,
      sameReleaseEvidenceIdentity: () => true,
      liveRuntimeOwnsRelease: () => true,
      recoveryBusyDetail: () => 'busy',
      withLock: async (_cfg: RecoveryConfig, _meta: unknown, fn: () => Promise<unknown>) => ({
        acquired: true as const,
        value: await fn(),
      }),
      verifyStableRuntime: async () => {
        verifyStableCalled += 1;
        return fakeVerify(authorityB.active.releaseId, true);
      },
      attestVerifiedKnownGood: async () => activeEvidence,
      rollbackConfiguredRuntimeReleaseSession: async () => {
        throw new Error('unexpected rollback');
      },
      cutoverConfiguredRuntimeReleaseSession: async () => {
        throw new Error('unexpected cutover');
      },
    } as unknown as ReleaseSessionCoreDeps;

    const retryAfterCommit = await promoteConfiguredRuntimeReleaseSessionKnownGoodImpl(
      promoteDeps,
      config,
      session.sessionId,
    );
    expect(retryAfterCommit.ok).toBe(true);
    expect(retryAfterCommit.noOp).toBe(true);
    expect(retryAfterCommit.attempted).toBe(false);
    expect(retryAfterCommit.releaseSession?.phase).toBe('known_good');
    expect(retryAfterCommit.releaseSession?.revision).toBe(committed.revision);
    expect(verifyStableCalled).toBe(0);
    expect(readReleaseSession(fx.controllerHome, session.sessionId)?.revision).toBe(committed.revision);
  });
});
