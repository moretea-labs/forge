import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { classifyFailure } from '../../src/runtime/recovery/classifier';
import {
  buildRuntimeLayeredHealth,
  classifyRuntimeReadinessSemantics,
  evaluateRuntimeHealth,
  type RuntimeHealthObservations,
} from '../../src/runtime/health';
import {
  projectionBlocksReadiness,
  projectionObservation,
  readRepositoryProjectionSnapshot,
  rebuildRepositoryProjection,
  type RepositoryRuntimeProjectionSnapshot,
} from '../../src/runtime/projections/materialized-view';
import { executionJobRoot } from '../../src/runtime/execution/jobs/store';
import type { ExecutionJob } from '../../src/runtime/execution/jobs/types';
import { flushMcpDiagnostics, recordMcpIncident, recordMcpTiming } from '../../src/runtime/diagnostics/mcp-timing';
import { maybeRegisterMcpIncidentRepair } from '../../src/runtime/diagnostics/incident-repair';
import { callRuntimeTool } from '../../adapters/mcp/runtime-gateway/runtime-tools';
import { controllerReadinessEvidence } from '../../adapters/mcp/runtime-gateway/runtime-readiness-observation';
import { summarizeControllerReadyPayload } from '../../adapters/mcp/runtime-gateway/runtime-observation-adapter';
import { result as mcpResult, serializeResultPayload } from '../../adapters/mcp/runtime-gateway/result-adapter';
import {
  authenticatedFacadeControllerIdentity,
  runtimeIdentitySnapshot,
} from '../../adapters/mcp/runtime-gateway/controller-authority-adapter';
import { createMcpToolContext as createMultiRepositoryContext } from '../../adapters/mcp/multi-repository';
import {
  resolveControllerAccessState,
  persistControllerAccessMode,
  configuredControllerAccessMode,
} from '../../adapters/mcp/access-mode';
import { createForgeMcpServer } from '../../adapters/mcp/server';
import { registerRepository } from '../../src/runtime/repositories/registry';
import { repositoryControllerRoot } from '../../src/effects/controller-home';
import { callRepositoryTool } from '../../src/runtime/control-plane/facade/repository-tool-dispatch';
import { buildRuntimeMaintenanceStatus } from '../../src/runtime/recovery';
import { writeJsonAtomic } from '../../src/runtime/shared/json-files';
import { acquireRuntimeOwnership, type RuntimeOwnershipHandle } from '../../src/runtime/root/ownership';
import {
  collectRuntimeSourceIdentity,
  rotateRuntimeGeneration,
} from '../../src/runtime/control-plane/runtime-generation';
import { observeRuntimeStatus, writeRuntimeStatusSnapshot } from '../../src/runtime/root/status';
import {
  collectRepositoryLifecycleAttention,
  repositoryLifecycleAttentionBlocksReadiness,
} from '../../src/runtime/control-plane/execution/repository-lifecycle-audit';
import { sampleRepositoryGitStatusForRepositories } from '../../src/runtime/projections/git-status-sampler';
import {
  clearGitIdentityCacheForTest,
  clearGitSnapshotCacheForTest,
  freshGitIdentity,
  freshGitIdentityAsync,
  gitIdentityPerformanceSnapshot,
  gitSnapshotAsync,
  gitSnapshotPerformanceSnapshot,
  invalidateRepositoryReadCaches,
} from '../../src/runtime/repositories/inspector';
import { createHandoffItem } from '../../src/runtime/control-plane/facade/handoff-inbox-store';
import { runHandoffInboxApplication } from '../../src/runtime/control-plane/facade/handoff-inbox-application';
import { PREFERRED_CONTROLLER_TOOL_NAMES } from '../../adapters/mcp/toolset-names';
import { FORGE_MCP_SCHEMA_VERSION, FORGE_TOOL_SURFACE, FORGE_VERSION } from '../../src/runtime/shared/runtime-config';
import {
  PROCESS_RUNNER_RELEASE_CANARY_CHILD_ARG,
  processRunnerReleaseCanaryChildCommand,
} from '../../src/runtime/execution/process-runtime/canary';

function observations(overrides: Partial<RuntimeHealthObservations> = {}): RuntimeHealthObservations {
  return {
    daemon: { status: 'ready', heartbeatAgeMs: 0 },
    scheduler: { status: 'ready', heartbeatAgeMs: 0 },
    workers: { queueDepth: 0, runningWorkers: 0, activeLeases: 0 },
    projection: { readable: true, persisted: true },
    localBridge: {
      enabled: false,
      requiredForReadiness: false,
      mode: 'disabled',
      endpointReachable: true,
      expectedSurface: true,
    },
    runtimeStorage: { readable: true, ready: true },
    ...overrides,
  };
}

function projectionSnapshot(): RepositoryRuntimeProjectionSnapshot {
  return {
    projection: {
      schemaVersion: 1,
      repoId: 'repo-1',
      generatedAt: new Date(0).toISOString(),
      revision: 1,
      releaseFrozen: false,
      activeJobs: [],
      queueDepth: 0,
      runningWorkers: 0,
      activeLeases: 0,
      currentAttention: [],
      attention: [],
    },
    stale: false,
    persisted: true,
  };
}

/**
 * Local-dev Forge home with one canonical Runtime owner/status projection and a
 * registered repository. The fixture exercises the same ownership contract as
 * the production Runtime instead of writing the retired daemon status shape.
 */
function controllerFixture(): { controllerHome: string; repoRoot: string; ownership: RuntimeOwnershipHandle } {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-obs-ch-'));
  const repoRoot = mkdtempSync(join(tmpdir(), 'forge-obs-repo-'));
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  mkdirSync(join(repoRoot, 'tasks'), { recursive: true });
  writeFileSync(join(repoRoot, 'src/example.ts'), 'export const value = 1;\n');
  writeFileSync(join(repoRoot, 'tasks/current.md'), '# Current\n');
  spawnSync('git', ['init', '-b', 'main'], { cwd: repoRoot, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.email', 'forge-test@example.invalid'], { cwd: repoRoot, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.name', 'Forge Test'], { cwd: repoRoot, stdio: 'ignore' });
  spawnSync('git', ['add', '.'], { cwd: repoRoot, stdio: 'ignore' });
  spawnSync('git', ['commit', '-m', 'fixture'], { cwd: repoRoot, stdio: 'ignore' });
  rotateRuntimeGeneration(controllerHome, collectRuntimeSourceIdentity(repoRoot));
  const now = new Date().toISOString();
  const runtimeInstanceId = 'runtime-observability';
  const ownership = acquireRuntimeOwnership(controllerHome, runtimeInstanceId);
  writeRuntimeStatusSnapshot(controllerHome, {
    schemaVersion: 1,
    runtimeInstanceId,
    pid: process.pid,
    releaseId: 'release-observability',
    artifactIdentity: 'artifact-observability',
    startedAt: now,
    updatedAt: now,
    readiness: {
      ready: true,
      reasonCodes: [],
      diagnostics: {
        database: { outcome: 'pass' },
        scheduler: { outcome: 'pass' },
        releaseCoherence: { outcome: 'pass' },
        mcpEndToEnd: { outcome: 'pass' },
      },
      observedAt: now,
    },
  });
  mkdirSync(join(controllerHome, 'scheduler'), { recursive: true });
  writeJsonAtomic(join(controllerHome, 'scheduler', 'state.json'), {
    schemaVersion: 1,
    updatedAt: now,
    loopStartedAt: now,
    lastHeartbeatAt: now,
    lastTickAt: now,
    lastDispatchAt: now,
    lastRepoDispatch: {},
  });
  return { controllerHome, repoRoot, ownership };
}

describe('runtime observability', () => {
  test('serializes structured MCP responses once and reuses the exact UTF-8 byte count', () => {
    const payload = {
      responseMeta: { structuredPayloadBytes: 0 },
      label: 'context snowman ☃',
      nested: { value: 42 },
    };
    const serialized = serializeResultPayload(payload);
    expect(serialized.byteLength).toBe(Buffer.byteLength(serialized.text, 'utf8'));
    expect(payload.responseMeta.structuredPayloadBytes).toBe(serialized.byteLength);
    expect(JSON.parse(serialized.text)).toEqual(payload);
    const response = mcpResult(payload, false, serialized.text);
    expect(response.content[0]).toMatchObject({ type: 'text', text: serialized.text });
    expect(response.structuredContent).toEqual(payload);
  });
  test('transport-session rollover is an explicit recovery capability rather than implicit authority', () => {
    const ctx = {
      principalId: 'principal-a',
      sessionId: 'mcp-new-transport',
      controllerInstanceId: 'runtime-a',
      controllerType: 'chatgpt' as const,
    } as any;

    expect(() =>
      authenticatedFacadeControllerIdentity(ctx, {
        session_id: 'mcp-old-transport',
      }),
    ).toThrow('CONTROLLER_TRANSPORT_SESSION_ROLLOVER_NOT_ALLOWED');

    const recovered = authenticatedFacadeControllerIdentity(
      ctx,
      {
        session_id: 'mcp-old-transport',
      },
      { allowTransportSessionRollover: true },
    );
    expect(recovered).toMatchObject({
      principalId: 'principal-a',
      sessionId: 'mcp-new-transport',
      transportSessionId: 'mcp-new-transport',
      controllerAuthorityId: 'mcp-old-transport',
      authorityViaSessionCompatibility: true,
    });

    const explicitCapability = authenticatedFacadeControllerIdentity(ctx, {
      controller_authority_id: 'ctrl-durable-authority',
    });
    expect(explicitCapability).toMatchObject({
      sessionId: 'mcp-new-transport',
      controllerAuthorityId: 'ctrl-durable-authority',
    });
  });
  test('keeps legacy terminal execution attention in history without resurrecting it as a current release blocker', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-terminal-attention-ch-'));
    const repoId = 'repo-terminal-attention';
    try {
      const timestamp = new Date().toISOString();
      const legacy: ExecutionJob = {
        schemaVersion: 1,
        revision: 1,
        jobId: 'legacy-human-attention',
        repoId,
        type: 'check',
        status: 'human_attention_required',
        priority: 'P2',
        requestId: 'request-legacy-human-attention',
        semanticKey: 'test:legacy-human-attention',
        payload: { operation: 'run_check', target: 'mcp-tool' },
        origin: { surface: 'system', actor: 'test' },
        resourceClaims: [],
        dependencies: [],
        leaseRefs: [],
        createdAt: timestamp,
        updatedAt: timestamp,
        queuedAt: timestamp,
        attempt: 1,
        maxAttempts: 1,
        error: {
          code: 'LEGACY_ATTENTION',
          message: 'legacy terminal record intentionally omits finishedAt',
          retryable: false,
        },
      };
      const records = join(executionJobRoot(controllerHome, repoId), 'records');
      mkdirSync(records, { recursive: true });
      writeFileSync(join(records, `${legacy.jobId}.json`), `${JSON.stringify(legacy)}\n`, 'utf8');

      const snapshot = readRepositoryProjectionSnapshot(controllerHome, repoId);
      expect(snapshot.projection.attention).toContainEqual(
        expect.objectContaining({
          jobId: legacy.jobId,
          status: 'human_attention_required',
        }),
      );
      expect(snapshot.projection.currentAttention).not.toContainEqual(expect.objectContaining({ jobId: legacy.jobId }));
      const health = evaluateRuntimeHealth(
        observations({
          workers: {
            queueDepth: snapshot.projection.queueDepth,
            runningWorkers: snapshot.projection.runningWorkers,
            activeLeases: snapshot.projection.activeLeases,
            activeAttentionCount: snapshot.projection.currentAttention.length,
          },
        }),
      );
      expect(health.activeBlockers.map((item) => item.code)).not.toContain('ACTIVE_JOB_ATTENTION_REQUIRED');
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('keeps isolated Work lifecycle debt out of shared Runtime readiness', () => {
    expect(repositoryLifecycleAttentionBlocksReadiness({ status: 'work_active' })).toBe(false);
    expect(repositoryLifecycleAttentionBlocksReadiness({ status: 'active_work_handle_missing' })).toBe(false);
    expect(repositoryLifecycleAttentionBlocksReadiness({ status: 'active_worktree_missing' })).toBe(false);
    expect(repositoryLifecycleAttentionBlocksReadiness({ status: 'terminal_work_cleanup_unsettled' })).toBe(false);
    expect(repositoryLifecycleAttentionBlocksReadiness({ status: 'branch_not_integrated' })).toBe(false);
    expect(repositoryLifecycleAttentionBlocksReadiness({ status: 'linked_worktree_unregistered' })).toBe(false);
    expect(repositoryLifecycleAttentionBlocksReadiness({ status: 'dirty_linked_worktree_unregistered' })).toBe(false);
    expect(repositoryLifecycleAttentionBlocksReadiness({ status: 'active_checkout_missing' })).toBe(true);
  });

  test('derives lifecycle attention for dirty unregistered worktrees and unintegrated Work branches', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-lifecycle-audit-ch-'));
    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-lifecycle-audit-repo-'));
    const worktreeRoot = join(tmpdir(), `forge-lifecycle-audit-worktree-${process.pid}-${Date.now()}`);
    try {
      spawnSync('git', ['init', '-b', 'main'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['config', 'user.email', 'forge-test@example.invalid'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['config', 'user.name', 'Forge Test'], { cwd: repoRoot, stdio: 'ignore' });
      writeFileSync(join(repoRoot, 'README.md'), 'base\n');
      spawnSync('git', ['add', '.'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['commit', '-m', 'base'], { cwd: repoRoot, stdio: 'ignore' });
      const repository = registerRepository({ path: repoRoot, controllerHome, defaultBranch: 'main' });
      const added = spawnSync('git', ['worktree', 'add', '-b', 'work/orphan-audit', worktreeRoot], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      expect(added.status).toBe(0);
      writeFileSync(join(worktreeRoot, 'delivered.txt'), 'unique\n');
      spawnSync('git', ['add', 'delivered.txt'], { cwd: worktreeRoot, stdio: 'ignore' });
      spawnSync('git', ['commit', '-m', 'unique work'], { cwd: worktreeRoot, stdio: 'ignore' });
      writeFileSync(join(worktreeRoot, 'unfinished.txt'), 'dirty\n');

      const findings = collectRepositoryLifecycleAttention(controllerHome, repository);
      expect(findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: 'dirty_linked_worktree_unregistered' }),
          expect.objectContaining({ status: 'branch_not_integrated' }),
        ]),
      );
      rebuildRepositoryProjection(controllerHome, repository.repoId);
      const projection = readRepositoryProjectionSnapshot(controllerHome, repository.repoId).projection;
      expect(projection.currentAttention).not.toContainEqual(
        expect.objectContaining({ status: 'dirty_linked_worktree_unregistered' }),
      );
      expect(projection.attention).toContainEqual(
        expect.objectContaining({ status: 'dirty_linked_worktree_unregistered' }),
      );
      expect(projection.currentAttention).not.toContainEqual(
        expect.objectContaining({ status: 'branch_not_integrated' }),
      );
      expect(projection.attention).toContainEqual(expect.objectContaining({ status: 'branch_not_integrated' }));
      const health = evaluateRuntimeHealth(
        observations({
          workers: {
            queueDepth: projection.queueDepth,
            runningWorkers: projection.runningWorkers,
            activeLeases: projection.activeLeases,
            activeAttentionCount: projection.currentAttention.length,
          },
        }),
      );
      expect(health.activeBlockers.map((item) => item.code)).not.toContain('ACTIVE_JOB_ATTENTION_REQUIRED');
    } finally {
      spawnSync('git', ['worktree', 'remove', '--force', worktreeRoot], { cwd: repoRoot, stdio: 'ignore' });
      rmSync(worktreeRoot, { recursive: true, force: true });
      rmSync(controllerHome, { recursive: true, force: true });
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('keeps materialized lifecycle attention on projection hot reads without invoking Git', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-hot-projection-ch-'));
    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-hot-projection-repo-'));
    const fakeBin = mkdtempSync(join(tmpdir(), 'forge-hot-projection-bin-'));
    const marker = join(fakeBin, 'git-invoked.marker');
    const originalPath = process.env.PATH;
    const originalMarker = process.env.FORGE_TEST_GIT_MARKER;
    try {
      spawnSync('git', ['init', '-b', 'main'], { cwd: repoRoot, stdio: 'ignore' });
      const repository = registerRepository({ path: repoRoot, controllerHome, defaultBranch: 'main' });
      const lifecycleAttention = {
        jobId: 'lifecycle:test:materialized',
        status: 'terminal_work_cleanup_unsettled',
        message: 'materialized lifecycle fixture',
      };
      writeJsonAtomic(
        join(repositoryControllerRoot(controllerHome, repository.repoId), 'projections', 'runtime.json'),
        {
          schemaVersion: 1,
          repoId: repository.repoId,
          generatedAt: new Date().toISOString(),
          revision: 1,
          releaseFrozen: false,
          activeJobs: [],
          queueDepth: 0,
          runningWorkers: 0,
          activeLeases: 0,
          currentAttention: [lifecycleAttention],
          attention: [lifecycleAttention],
        },
      );
      const fakeGit = join(fakeBin, 'git');
      writeFileSync(
        fakeGit,
        `#!/usr/bin/env bash\nset -eu\nprintf 'git\\n' >> "$FORGE_TEST_GIT_MARKER"\nsleep 0.1\nexit 0\n`,
        'utf8',
      );
      chmodSync(fakeGit, 0o755);
      process.env.FORGE_TEST_GIT_MARKER = marker;
      process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;

      const projection = readRepositoryProjectionSnapshot(controllerHome, repository.repoId).projection;
      expect(projection.currentAttention).not.toContainEqual(lifecycleAttention);
      expect(projection.attention).toContainEqual(lifecycleAttention);
      expect(existsSync(marker)).toBe(false);
    } finally {
      process.env.PATH = originalPath;
      if (originalMarker === undefined) delete process.env.FORGE_TEST_GIT_MARKER;
      else process.env.FORGE_TEST_GIT_MARKER = originalMarker;
      rmSync(fakeBin, { recursive: true, force: true });
      rmSync(controllerHome, { recursive: true, force: true });
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('scheduler Git sampling yields the event loop while bounded Git subprocesses run', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-async-git-sample-ch-'));
    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-async-git-sample-repo-'));
    const fakeBin = mkdtempSync(join(tmpdir(), 'forge-async-git-sample-bin-'));
    const marker = join(fakeBin, 'git-invoked.marker');
    const originalPath = process.env.PATH;
    const originalMarker = process.env.FORGE_TEST_GIT_MARKER;
    try {
      spawnSync('git', ['init', '-b', 'main'], { cwd: repoRoot, stdio: 'ignore' });
      const repository = registerRepository({ path: repoRoot, controllerHome, defaultBranch: 'main' });
      const fakeGit = join(fakeBin, 'git');
      writeFileSync(
        fakeGit,
        `#!/usr/bin/env bash\nset -eu\nprintf 'git\\n' >> "$FORGE_TEST_GIT_MARKER"\nsleep 0.12\ncmd="\${3:-}"\ncase "$cmd" in\n  status) printf '## main\\n' ;;\n  branch) printf 'main\\n' ;;\n  rev-parse)\n    if [[ "\${4:-}" == '--verify' ]]; then printf '0123456789012345678901234567890123456789\\n'; else printf 'origin/main\\n'; fi ;;\nesac\nexit 0\n`,
        'utf8',
      );
      chmodSync(fakeGit, 0o755);
      process.env.FORGE_TEST_GIT_MARKER = marker;
      process.env.PATH = `${fakeBin}:${originalPath ?? ''}`;

      let timerFired = false;
      const timer = setTimeout(() => {
        timerFired = true;
      }, 20);
      const result = await sampleRepositoryGitStatusForRepositories(controllerHome, [repository]);
      clearTimeout(timer);
      expect(result.sampled).toBe(1);
      expect(result.failed).toEqual([]);
      expect(timerFired).toBe(true);
      expect(existsSync(marker)).toBe(true);
    } finally {
      process.env.PATH = originalPath;
      if (originalMarker === undefined) delete process.env.FORGE_TEST_GIT_MARKER;
      else process.env.FORGE_TEST_GIT_MARKER = originalMarker;
      rmSync(fakeBin, { recursive: true, force: true });
      rmSync(controllerHome, { recursive: true, force: true });
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('uses the active canonical release branch for patch-equivalence instead of repository.defaultBranch', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-lifecycle-cherry-ch-'));
    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-lifecycle-cherry-repo-'));
    try {
      spawnSync('git', ['init', '-b', 'main'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['config', 'user.email', 'forge-test@example.invalid'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['config', 'user.name', 'Forge Test'], { cwd: repoRoot, stdio: 'ignore' });
      writeFileSync(join(repoRoot, 'README.md'), 'base\n');
      spawnSync('git', ['add', '.'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['commit', '-m', 'base'], { cwd: repoRoot, stdio: 'ignore' });
      const repository = registerRepository({ path: repoRoot, controllerHome, defaultBranch: 'main' });
      expect(repository.defaultBranch).toBe('main');

      spawnSync('git', ['switch', '-c', 'work/patch-equivalent'], { cwd: repoRoot, stdio: 'ignore' });
      writeFileSync(join(repoRoot, 'delivered.txt'), 'delivered\n');
      spawnSync('git', ['add', 'delivered.txt'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['commit', '-m', 'delivered patch'], { cwd: repoRoot, stdio: 'ignore' });
      const deliveredCommit = spawnSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).stdout.trim();
      spawnSync('git', ['switch', '-c', 'release/v2', 'main'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['cherry-pick', deliveredCommit], { cwd: repoRoot, stdio: 'ignore' });

      spawnSync('git', ['switch', '-c', 'work/unique-patch', 'main'], { cwd: repoRoot, stdio: 'ignore' });
      writeFileSync(join(repoRoot, 'unique.txt'), 'unique\n');
      spawnSync('git', ['add', 'unique.txt'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['commit', '-m', 'unique patch'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['switch', 'release/v2'], { cwd: repoRoot, stdio: 'ignore' });

      const findings = collectRepositoryLifecycleAttention(controllerHome, repository);
      expect(findings).not.toContainEqual(
        expect.objectContaining({
          jobId: 'lifecycle:branch_not_integrated:work/patch-equivalent',
        }),
      );
      expect(findings).toContainEqual(
        expect.objectContaining({
          jobId: 'lifecycle:branch_not_integrated:work/unique-patch',
        }),
      );
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('ignores clean integrated unregistered worktrees while keeping dirty or unique worktrees blocking', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-lifecycle-linked-ch-'));
    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-lifecycle-linked-repo-'));
    const equivalentRoot = join(tmpdir(), `forge-lifecycle-linked-equivalent-${process.pid}-${Date.now()}`);
    const detachedRoot = join(tmpdir(), `forge-lifecycle-linked-detached-${process.pid}-${Date.now()}`);
    const uniqueRoot = join(tmpdir(), `forge-lifecycle-linked-unique-${process.pid}-${Date.now()}`);
    try {
      spawnSync('git', ['init', '-b', 'main'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['config', 'user.email', 'forge-test@example.invalid'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['config', 'user.name', 'Forge Test'], { cwd: repoRoot, stdio: 'ignore' });
      writeFileSync(join(repoRoot, 'README.md'), 'base\n');
      spawnSync('git', ['add', '.'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['commit', '-m', 'base'], { cwd: repoRoot, stdio: 'ignore' });
      const baseCommit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).stdout.trim();
      const repository = registerRepository({ path: repoRoot, controllerHome, defaultBranch: 'main' });

      spawnSync('git', ['switch', '-c', 'work/linked-equivalent'], { cwd: repoRoot, stdio: 'ignore' });
      writeFileSync(join(repoRoot, 'delivered.txt'), 'delivered\n');
      spawnSync('git', ['add', 'delivered.txt'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['commit', '-m', 'delivered patch'], { cwd: repoRoot, stdio: 'ignore' });
      const deliveredCommit = spawnSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).stdout.trim();
      spawnSync('git', ['switch', '-c', 'release/v2', 'main'], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['cherry-pick', deliveredCommit], { cwd: repoRoot, stdio: 'ignore' });
      expect(
        spawnSync('git', ['worktree', 'add', equivalentRoot, 'work/linked-equivalent'], { cwd: repoRoot }).status,
      ).toBe(0);
      expect(
        spawnSync('git', ['worktree', 'add', '--detach', detachedRoot, baseCommit], { cwd: repoRoot }).status,
      ).toBe(0);
      expect(
        spawnSync('git', ['worktree', 'add', '-b', 'work/linked-unique', uniqueRoot, 'main'], { cwd: repoRoot }).status,
      ).toBe(0);
      writeFileSync(join(uniqueRoot, 'unique.txt'), 'unique\n');
      spawnSync('git', ['add', 'unique.txt'], { cwd: uniqueRoot, stdio: 'ignore' });
      spawnSync('git', ['commit', '-m', 'unique linked patch'], { cwd: uniqueRoot, stdio: 'ignore' });

      const cleanFindings = collectRepositoryLifecycleAttention(controllerHome, repository);
      expect(cleanFindings).not.toContainEqual(
        expect.objectContaining({
          jobId: 'lifecycle:linked_worktree_unregistered:work/linked-equivalent',
        }),
      );
      expect(
        cleanFindings.some(
          (finding) => finding.status === 'linked_worktree_unregistered' && finding.message.includes(detachedRoot),
        ),
      ).toBe(false);
      expect(cleanFindings).toContainEqual(
        expect.objectContaining({
          jobId: 'lifecycle:linked_worktree_unregistered:work/linked-unique',
        }),
      );

      writeFileSync(join(equivalentRoot, 'unfinished.txt'), 'dirty\n');
      const dirtyFindings = collectRepositoryLifecycleAttention(controllerHome, repository);
      expect(dirtyFindings).toContainEqual(
        expect.objectContaining({
          jobId: 'lifecycle:dirty_linked_worktree_unregistered:work/linked-equivalent',
        }),
      );
    } finally {
      spawnSync('git', ['worktree', 'remove', '--force', equivalentRoot], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['worktree', 'remove', '--force', detachedRoot], { cwd: repoRoot, stdio: 'ignore' });
      spawnSync('git', ['worktree', 'remove', '--force', uniqueRoot], { cwd: repoRoot, stdio: 'ignore' });
      rmSync(equivalentRoot, { recursive: true, force: true });
      rmSync(detachedRoot, { recursive: true, force: true });
      rmSync(uniqueRoot, { recursive: true, force: true });
      rmSync(controllerHome, { recursive: true, force: true });
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('keeps readiness true while exposing an unknown external endpoint', () => {
    const health = evaluateRuntimeHealth(
      observations({
        externalReachability: { status: 'unknown', detail: 'public endpoint probe is not configured' },
      }),
    );

    expect(health.ready).toBe(true);
    expect(health.components.externalReachability).toMatchObject({ state: 'warning', ready: true });
    expect(health.warnings.map((item) => item.code)).toContain('EXTERNAL_ENDPOINT_UNKNOWN');
  });

  test('blocks readiness for a known unhealthy external endpoint', () => {
    const health = evaluateRuntimeHealth(
      observations({
        externalReachability: { status: 'unhealthy', detail: 'probe_timeout' },
      }),
    );

    expect(health.ready).toBe(false);
    expect(health.activeBlockers.map((item) => item.code)).toContain('EXTERNAL_ENDPOINT_UNHEALTHY');
  });

  test('keeps optional Local Bridge health unknown without turning it into a readiness blocker', () => {
    const health = evaluateRuntimeHealth(
      observations({
        localBridge: {
          enabled: true,
          requiredForReadiness: false,
          mode: 'embedded',
          endpoint: 'http://127.0.0.1:8766',
          endpointReachable: true,
          expectedSurface: true,
          observed: false,
        },
      }),
    );
    expect(health.ready).toBe(true);
    expect(health.components.localBridge).toMatchObject({ state: 'warning', ready: true });
    expect(health.warnings.map((item) => item.code)).toContain('LOCAL_BRIDGE_STATUS_UNKNOWN');
  });

  test('keeps unknown optional Local Bridge state unknown in compact status', () => {
    const summary = summarizeControllerReadyPayload({
      localBridge: {
        running: null,
        health: {
          ready: true,
          state: 'warning',
          warnings: [{ code: 'LOCAL_BRIDGE_STATUS_UNKNOWN' }],
        },
      },
    });
    expect((summary.activity as Record<string, unknown>).localBridgeReady).toBeNull();
  });

  test('fails closed when a required Local Bridge readiness observation is unknown', () => {
    const health = evaluateRuntimeHealth(
      observations({
        localBridge: {
          enabled: true,
          requiredForReadiness: true,
          mode: 'standalone',
          endpoint: 'http://127.0.0.1:8766',
          endpointReachable: true,
          expectedSurface: true,
          observed: false,
        },
      }),
    );
    expect(health.ready).toBe(false);
    expect(health.activeBlockers.map((item) => item.code)).toContain('LOCAL_BRIDGE_STATUS_UNKNOWN');
  });

  test('readiness probes Local Bridge only when the configured surface is required', async () => {
    const { controllerHome, repoRoot, ownership } = controllerFixture();
    try {
      const ctx = createMultiRepositoryContext({
        repo: repoRoot,
        profile: 'controller',
        controllerHome,
        runtimeSourceRoot: repoRoot,
      });
      const repository = ctx.explicitRepository;
      expect(repository).toBeTruthy();
      const configPath = join(controllerHome, 'mcp', 'mcp.local.json');
      mkdirSync(join(controllerHome, 'mcp'), { recursive: true });
      writeFileSync(
        configPath,
        JSON.stringify({
          localController: { enabled: true, mode: 'embedded', host: '127.0.0.1', port: 8766 },
        }),
      );
      const probeCalls: string[] = [];
      const localBridgeProbe = async (endpoint: string | undefined) => {
        probeCalls.push(endpoint ?? '');
        return {
          status: 'ok',
          toolSurface: FORGE_TOOL_SURFACE,
          schemaVersion: FORGE_MCP_SCHEMA_VERSION,
          version: FORGE_VERSION,
        };
      };

      const optional = await controllerReadinessEvidence(ctx, repository!, {}, { localBridgeProbe });
      expect(probeCalls).toHaveLength(0);
      expect(optional.localBridge?.running).toBeNull();
      expect(optional.health.components.localBridge.state).toBe('warning');

      writeFileSync(
        configPath,
        JSON.stringify({
          localController: { enabled: true, mode: 'standalone', host: '127.0.0.1', port: 8766 },
        }),
      );
      const required = await controllerReadinessEvidence(ctx, repository!, {}, { localBridgeProbe });
      expect(probeCalls).toEqual(['http://127.0.0.1:8766/']);
      expect(required.localBridge?.running).toBe(true);
      expect(required.health.components.localBridge.activeBlockers).toHaveLength(0);
    } finally {
      ownership.release();
      rmSync(controllerHome, { recursive: true, force: true });
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('reuses one Runtime observation for readiness and identity projection', async () => {
    const { controllerHome, repoRoot, ownership } = controllerFixture();
    try {
      const ctx = createMultiRepositoryContext({
        repo: repoRoot,
        profile: 'controller',
        controllerHome,
        runtimeSourceRoot: repoRoot,
      });
      const observation = observeRuntimeStatus(controllerHome);
      const readiness = await controllerReadinessEvidence(
        ctx,
        ctx.explicitRepository!,
        {},
        {
          runtimeObservation: observation,
        },
      );
      const identity = runtimeIdentitySnapshot(ctx, observation);
      expect(readiness.daemon.instanceId).toBe(identity.runtimeInstanceId);
      expect(identity.running).toBe(observation.running);
      expect(identity.ready).toBe(observation.ready);
    } finally {
      ownership.release();
      rmSync(controllerHome, { recursive: true, force: true });
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('controller_ready remains ready without a configured public endpoint', async () => {
    const { controllerHome, repoRoot, ownership } = controllerFixture();
    try {
      const ctx = createMultiRepositoryContext({
        repo: repoRoot,
        profile: 'controller',
        controllerHome,
        runtimeSourceRoot: repoRoot,
      });
      const result = await callRuntimeTool(ctx, 'controller_ready', {});
      expect(result).toBeTruthy();
      const payload = JSON.parse(result!.content[0].text) as Record<string, unknown>;

      expect(payload.ready).toBe(true);
      const reasonCodes = payload.reasonCodes as string[];
      expect(reasonCodes).not.toContain('PUBLIC_STABLE_ENDPOINT_UNHEALTHY');
    } finally {
      ownership.release();
      rmSync(controllerHome, { recursive: true, force: true });
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('readiness accepts fresh native projections independently of worker count', () => {
    const snapshot = projectionSnapshot();
    for (const runningWorkers of [0, 2]) {
      const native = { ...snapshot, projection: { ...snapshot.projection, runningWorkers } };
      expect(projectionBlocksReadiness(native)).toBe(false);
      const health = evaluateRuntimeHealth(observations({ projection: projectionObservation(native) }));
      expect(health.ready).toBe(true);
    }
  });

  test('still blocks a stale projection when live execution invariants are at risk', () => {
    const snapshot = projectionSnapshot();
    const staleActiveSnapshot: RepositoryRuntimeProjectionSnapshot = {
      ...snapshot,
      stale: true,
      dirtySinceAt: new Date(Date.now() - 60_000).toISOString(),
      sourceRevisionChanged: true,
      projection: {
        ...snapshot.projection,
        activeJobs: [
          {
            jobId: 'job-live',
            type: 'agent-run',
            status: 'running',
            priority: 'P1',
            updatedAt: new Date().toISOString(),
            workerPid: process.pid,
          },
        ],
        runningWorkers: 1,
      },
    };

    expect(projectionBlocksReadiness(staleActiveSnapshot)).toBe(true);
  });

  test('classifies bounded probe aborts separately from generic runtime failures', () => {
    expect(classifyFailure('probe_timeout: operation was aborted')).toBe('transient_probe_timeout');
    expect(classifyFailure('worker quit unexpectedly')).toBe('agent_runtime_failure');
  });

  test('persists request-level MCP timing and incident records with the same trace identity', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-observability-'));
    try {
      const traceId = 'trace-fixture';
      const requestId = 'request-fixture';
      recordMcpTiming(controllerHome, {
        tool: 'controller_ready',
        traceId,
        requestId,
        layer: 'public_gateway',
        startedAt: '2026-08-14T13:00:00.000Z',
        hostConversationSessionId: 'chat-session-fixture',
        outcome: 'error',
        errorCode: 'PUBLIC_STABLE_ENDPOINT_UNHEALTHY',
        repoId: 'repo-fixture',
        processId: 'proc-fixture',
        route: 'process_managed',
        totalToolDurationMs: 12,
      });
      recordMcpIncident(controllerHome, {
        traceId,
        requestId,
        tool: 'controller_ready',
        kind: 'tool_error',
        code: 'PUBLIC_STABLE_ENDPOINT_UNHEALTHY',
        message: 'fixture',
      });
      await flushMcpDiagnostics(controllerHome);
      const timing = JSON.parse(readFileSync(join(controllerHome, 'audit', 'mcp-timings.jsonl'), 'utf8')) as Record<
        string,
        unknown
      >;
      const incident = JSON.parse(readFileSync(join(controllerHome, 'audit', 'mcp-incidents.jsonl'), 'utf8')) as Record<
        string,
        unknown
      >;
      expect(timing).toMatchObject({
        traceId,
        requestId,
        layer: 'public_gateway',
        startedAt: '2026-08-14T13:00:00.000Z',
        hostConversationSessionId: 'chat-session-fixture',
        outcome: 'error',
        repoId: 'repo-fixture',
        processId: 'proc-fixture',
        route: 'process_managed',
      });
      expect(incident).toMatchObject({ traceId, requestId, code: 'PUBLIC_STABLE_ENDPOINT_UNHEALTHY' });
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('does not promote recurrent incidents when Runtime source authority cannot be proven', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-incident-unmapped-controller-'));
    try {
      let latest;
      for (let index = 1; index <= 3; index += 1) {
        const incident = {
          traceId: `trace-unmapped-${index}`,
          requestId: `request-unmapped-${index}`,
          tool: 'rh_status',
          kind: 'exception' as const,
          code: 'MCP_REQUEST_EXCEPTION',
          message: 'Connection failed while contacting Canonical Runtime',
        };
        recordMcpIncident(controllerHome, incident);
        latest = maybeRegisterMcpIncidentRepair({
          controllerHome,
          runtimeSourceRoot: join(controllerHome, 'unknown-release'),
          incident,
        });
      }
      expect(latest).toMatchObject({ eligible: true, recurrent: true });
      expect(latest?.reason).toContain('source authority');
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('serves one complete tools/list with unified terminal and typed capability dispatch', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-core-tools-'));
    const commandRepoRoot = mkdtempSync(join(tmpdir(), 'forge-command-tool-'));
    const listNames = async () => {
      const server = createForgeMcpServer({ controllerHome, profile: 'controller' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'runtime-tools-default', version: '1.0.0' }, { capabilities: {} });
      let toolListChanged = 0;
      client.setNotificationHandler('notifications/tools/list_changed', () => {
        toolListChanged += 1;
      });
      await client.connect(clientTransport);
      try {
        expect(client.getServerVersion()?.version).toBe(FORGE_VERSION);
        expect(client.getServerCapabilities()?.tools?.listChanged).toBe(true);
        expect(toolListChanged).toBe(1);
        return (await client.listTools()).tools.map((tool) => tool.name);
      } finally {
        await client.close();
        await server.close();
      }
    };
    try {
      // Legacy core-only configuration must retain Request permission when
      // retiring the schema selector. This is part of the existing public ABI test.
      const legacyControllerHome = mkdtempSync(join(tmpdir(), 'forge-one-tool-surface-access-'));
      try {
        mkdirSync(join(legacyControllerHome, 'mcp'), { recursive: true });
        writeFileSync(join(legacyControllerHome, 'mcp', 'mcp.local.json'), JSON.stringify({ toolset: 'core' }));
        expect(configuredControllerAccessMode({ accessMode: 'request' })).toBe('request');
        const before = resolveControllerAccessState({ controllerHome: legacyControllerHome });
        expect(before.effectiveAccessMode).toBe('request');
        expect(before.effectiveToolset).toBe('full');
        const persisted = persistControllerAccessMode(legacyControllerHome, 'request');
        expect(persisted.state.effectiveToolset).toBe('full');
        expect(persisted.state.effectiveAccessMode).toBe('request');
        expect('toolset' in persisted.config).toBe(false);
        expect('toolsetExplicit' in persisted.config).toBe(false);
      } finally {
        rmSync(legacyControllerHome, { recursive: true, force: true });
      }

      const defaultNames = await listNames();
      expect(defaultNames).toEqual([...PREFERRED_CONTROLLER_TOOL_NAMES]);
      expect(defaultNames).toHaveLength(PREFERRED_CONTROLLER_TOOL_NAMES.length);
      expect(defaultNames).toEqual(
        expect.arrayContaining(['rh_access', 'rh_status', 'rh_inbox', 'rh_context', 'capability_execute']),
      );
      expect(defaultNames).not.toContain('rh_project');
      expect(defaultNames).toContain('execute_command');
      expect(defaultNames).not.toContain('repository_command_execute');
      expect(defaultNames).not.toContain('repository_manage');
      expect(defaultNames).not.toContain('runtime_performance_diagnostics');
      expect(defaultNames).not.toContain('controller_capabilities');
      expect(defaultNames).not.toContain('process_exec');
      expect(defaultNames).not.toContain('work_execute');
      expect(defaultNames).not.toEqual(
        expect.arrayContaining([
          'apply_patch',
          'git_diff_paths',
          'git_stage_paths',
          'git_commit_paths',
          'repository_change_verify',
        ]),
      );

      // The same canonical registry is used by independent MCP sessions.
      const fullServer = createForgeMcpServer({ controllerHome, profile: 'controller' });
      const [fullClientTransport, fullServerTransport] = InMemoryTransport.createLinkedPair();
      await fullServer.connect(fullServerTransport);
      const fullClient = new Client({ name: 'runtime-tools-full', version: '1.0.0' }, { capabilities: {} });
      await fullClient.connect(fullClientTransport);
      try {
        const fullNames = (await fullClient.listTools()).tools.map((tool) => tool.name);
        expect(fullNames).toEqual(defaultNames);
        expect(fullNames).not.toEqual(
          expect.arrayContaining([
            'apply_patch',
            'git_diff_paths',
            'git_stage_paths',
            'git_commit_paths',
            'repository_change_verify',
          ]),
        );
        expect(fullNames).not.toEqual(
          expect.arrayContaining([
            'begin_edit_session',
            'get_edit_session',
            'list_edit_sessions',
            'get_edit_session_diff',
            'create_edit_savepoint',
            'verify_edit_session',
            'rollback_edit_session',
            'finalize_edit_session',
          ]),
        );
        expect(fullNames).toContain('execute_command');
        expect(fullNames).not.toContain('repository_command_execute');
        expect(fullNames).not.toContain('process_exec');
        expect(fullNames).not.toContain('work_execute');
        const hostCall = await fullClient.callTool({
          name: 'execute_command',
          arguments: { scope: 'host', command: ['echo', 'ungranted-host'] },
        });
        expect(hostCall.isError).toBe(true);
        // The public MCP boundary refuses host execution without an authenticated
        // principal, before resolving the instance target or considering Grants.
        expect(JSON.stringify(hostCall.structuredContent)).toContain('HOST_PROCESS_PRINCIPAL_REQUIRED');
        // Exercise the public MCP schema/dispatch all the way through Process
        // Runtime. Ordinary repository commands need neither a Work nor a Plan.
        const initialized = spawnSync('git', ['init', '-b', 'main', commandRepoRoot], { encoding: 'utf8' });
        expect(initialized.status).toBe(0);
        spawnSync('git', ['-C', commandRepoRoot, 'config', 'user.name', 'Test']);
        spawnSync('git', ['-C', commandRepoRoot, 'config', 'user.email', 'test@example.com']);
        writeFileSync(join(commandRepoRoot, 'README.md'), 'command tool fixture\n');
        spawnSync('git', ['-C', commandRepoRoot, 'add', '.']);
        expect(spawnSync('git', ['-C', commandRepoRoot, 'commit', '-m', 'init']).status).toBe(0);
        const repo = registerRepository({ path: commandRepoRoot, controllerHome });
        const previewCall = await fullClient.callTool({
          name: 'execute_command',
          arguments: { repo_id: repo.repoId, command: ['git', 'status', '--short'], dry_run: true },
        });
        expect(previewCall.isError).not.toBe(true);
        expect(previewCall.structuredContent).toMatchObject({ status: 'preview' });
        const commandCall = await fullClient.callTool({
          name: 'execute_command',
          arguments: { repo_id: repo.repoId, command: ['git', 'status', '--short'], timeout_ms: 10000 },
        });
        expect(commandCall.isError).not.toBe(true);
        expect(commandCall.structuredContent).toMatchObject({ accepted: true });
        const accessStateCall = await fullClient.callTool({
          name: 'rh_access',
          arguments: { repo_id: repo.repoId },
        });
        const accessState = accessStateCall.structuredContent as { toolGroups?: string[] } | undefined;
        expect(accessState?.toolGroups ?? []).not.toContain('direct_edit_sessions');
      } finally {
        await fullClient.close();
        await fullServer.close();
      }
    } finally {
      rmSync(commandRepoRoot, { recursive: true, force: true });
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('writes the same trace identity into response metadata and incident records', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-trace-'));
    const server = createForgeMcpServer({ controllerHome, profile: 'controller' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'runtime-observability', version: '1.0.0' }, { capabilities: {} });
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({
        name: 'no_such_runtime_tool',
        arguments: {},
        _meta: { 'openai/session': 'chat-session-trace' },
      });
      const structured = result.structuredContent as Record<string, unknown> | undefined;
      const meta = structured?.responseMeta as Record<string, unknown> | undefined;
      expect(meta?.traceId).toBeTruthy();
      const traceId = String(meta!.traceId);
      await flushMcpDiagnostics(controllerHome);
      const incidents = readFileSync(join(controllerHome, 'audit', 'mcp-incidents.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { traceId: string; code: string });
      expect(incidents.some((entry) => entry.traceId === traceId && entry.code === 'TOOL_NOT_FOUND')).toBe(true);
      const timings = readFileSync(join(controllerHome, 'audit', 'mcp-timings.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              traceId: string;
              requestId?: string;
              layer?: string;
              startedAt?: string;
              hostConversationSessionId?: string;
            },
        );
      const timing = timings.find((entry) => entry.traceId === traceId);
      expect(timing).toMatchObject({ layer: 'public_gateway' });
      expect(timing?.requestId).toBe(String(meta?.requestId ?? ''));
      expect(timing?.hostConversationSessionId).toBe('chat-session-trace');
      expect(Number.isNaN(Date.parse(timing?.startedAt ?? ''))).toBe(false);
    } finally {
      await client.close();
      await server.close();
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('handoff resolve persists the decision without rearming automatic model continuation', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-handoff-application-port-'));
    const store = { controllerHome, repoId: 'repo-handoff-port' };
    try {
      createHandoffItem(store, {
        id: 'HND-APPLICATION-PORT',
        repoId: store.repoId,
        title: 'Resolve through application port',
        severity: 'needs_review',
        creationReason: 'ambiguous_outcome',
        reason: 'Fixture decision is pending.',
        summary: 'Fixture handoff for dependency inversion.',
        currentState: { repoId: store.repoId, statusSummary: 'waiting' },
        attemptedActions: [],
        evidenceRefs: [],
        recommendedDecision: 'Resolve fixture.',
        recommendedPrompt: 'Resolve fixture.',
        suggestedNextActions: [],
      });
      const result = await runHandoffInboxApplication({
        operation: 'resolve',
        store,
        handoffId: 'HND-APPLICATION-PORT',
        decision: 'continue exact work',
        resolver: 'test-controller',
      });

      expect(result).toMatchObject({
        operation: 'resolve',
        item: { id: 'HND-APPLICATION-PORT', status: 'resolved' },
        continuationOccurrences: [],
      });
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('release canary targets the candidate Process Runner instead of the running Runtime executable', () => {
    const runnerPath = join(tmpdir(), 'candidate-release', 'process-runner.js');
    const command = processRunnerReleaseCanaryChildCommand(runnerPath);

    expect(command).toEqual({
      executable: runnerPath,
      args: [PROCESS_RUNNER_RELEASE_CANARY_CHILD_ARG],
    });
    expect(command.executable).not.toBe(process.execPath);
  });

  describe('layered runtime health and execution disposition', () => {
    test('maps an external transport outage to WAITING_TRANSPORT without blocking local execution', () => {
      const health = evaluateRuntimeHealth({
        ...observations(),
        externalEndpoint: { status: 'unhealthy', detail: 'OpenAI tunnel control plane EOF' },
      });
      const layered = buildRuntimeLayeredHealth(health);

      expect(classifyRuntimeReadinessSemantics(health).executionReady).toBe(true);
      expect(layered.disposition).toBe('WAITING_TRANSPORT');
      expect(layered.layers.transport).toMatchObject({
        id: 'L3_TRANSPORT',
        state: 'degraded',
        blocking: true,
      });
      expect(layered.layers.machine.blocking).toBe(false);
    });

    test('maps a network outage to L2 WAITING_TRANSPORT', () => {
      const health = evaluateRuntimeHealth({
        ...observations(),
        network: { status: 'unhealthy', detail: 'proxy/DNS path unavailable' },
      });
      const layered = buildRuntimeLayeredHealth(health);

      expect(classifyRuntimeReadinessSemantics(health).executionReady).toBe(true);
      expect(layered.disposition).toBe('WAITING_TRANSPORT');
      expect(layered.layers.network).toMatchObject({
        id: 'L2_NETWORK',
        state: 'degraded',
        blocking: true,
      });
    });

    test('maps a runtime failure to BLOCKED at the machine layer', () => {
      const health = evaluateRuntimeHealth({
        ...observations(),
        daemon: { status: 'not_ready', error: 'runtime down' },
      });
      const layered = buildRuntimeLayeredHealth(health);

      expect(layered.disposition).toBe('BLOCKED');
      expect(layered.layers.machine).toMatchObject({
        id: 'L1_MACHINE',
        state: 'degraded',
        blocking: true,
      });
    });

    test('keeps nonblocking application degradation as DEGRADED', () => {
      const health = evaluateRuntimeHealth({
        ...observations(),
        scheduler: { status: 'degraded', heartbeatAgeMs: 100 },
      });
      const layered = buildRuntimeLayeredHealth(health);

      expect(layered.disposition).toBe('DEGRADED');
      expect(layered.layers.application).toMatchObject({
        id: 'L4_APPLICATION',
        state: 'warning',
        blocking: false,
      });
    });
  });

  describe('executionReady / maintenanceHealthy / releaseReady semantics', () => {
    test('maintenance debt never downgrades execution readiness', () => {
      const health = evaluateRuntimeHealth(observations());
      expect(health.ready).toBe(true);
      expect(classifyRuntimeReadinessSemantics(health, { maintenanceHealthy: false })).toMatchObject({
        executionReady: true,
        maintenanceHealthy: false,
        releaseReady: true,
      });
    });

    test('durable queue debt downgrades release readiness but not ordinary execution', () => {
      const health = evaluateRuntimeHealth({
        ...observations(),
        workers: { queueDepth: 2, runningWorkers: 0, activeLeases: 0, activeAttentionCount: 0 },
      });
      expect(health.ready).toBe(false);
      const semantics = classifyRuntimeReadinessSemantics(health);
      expect(semantics.executionReady).toBe(true);
      expect(semantics.releaseReady).toBe(false);
    });

    test('real execution failures still downgrade execution readiness', () => {
      const health = evaluateRuntimeHealth({
        ...observations(),
        daemon: { status: 'not_ready', error: 'runtime down' },
      });
      expect(health.ready).toBe(false);
      const semantics = classifyRuntimeReadinessSemantics(health);
      expect(semantics.executionReady).toBe(false);
      expect(semantics.releaseReady).toBe(false);
    });

    test('stale legacy metadata does not block ordinary read and command execution', async () => {
      const root = mkdtempSync(join(tmpdir(), 'forge-readiness-semantics-'));
      try {
        const controllerHome = join(root, 'controller-home');
        const repoRoot = join(root, 'repo');
        mkdirSync(controllerHome, { recursive: true });
        mkdirSync(repoRoot, { recursive: true });
        const git = (args: string[]) => {
          const result = spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf-8' });
          if (result.status !== 0) throw new Error(result.stderr);
        };
        git(['init', '-b', 'main']);
        git(['config', 'user.email', 'forge@example.invalid']);
        git(['config', 'user.name', 'Forge Test']);
        writeFileSync(join(repoRoot, 'README.md'), '# fixture\n');
        git(['add', '.']);
        git(['commit', '-qm', 'initial']);

        const repository = registerRepository({ path: repoRoot, controllerHome });
        mkdirSync(join(repoRoot, '.ai', 'harness', 'local-jobs', 'stale-job'), { recursive: true });
        const maintenance = buildRuntimeMaintenanceStatus(repository, controllerHome, { maxCandidates: 10 });
        expect(maintenance.candidates.length).toBeGreaterThan(0);
        expect(maintenance.readyForExecution).toBe(false);

        const ctx = createMultiRepositoryContext({ repo: repoRoot, profile: 'controller', controllerHome });
        const read = await callRepositoryTool(
          controllerHome,
          'read_repository_file',
          {
            repo_id: repository.repoId,
            path: 'README.md',
          },
          ctx,
        );
        expect(read).toBeTruthy();
        expect(JSON.parse(read?.content[0]?.text ?? '{}').content).toContain('fixture');

        const command = await callRepositoryTool(controllerHome, 'execute_command', {
          repo_id: repository.repoId,
          command: ['git', 'status', '--short'],
          timeout_ms: 5_000,
        });
        expect(command?.isError).not.toBe(true);
        expect(JSON.parse(command?.content[0]?.text ?? '{}').accepted).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

function runGitSnapshotTestCommand(repoRoot: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trimEnd();
}

function configureGitSnapshotTestRepository(repoRoot: string): void {
  runGitSnapshotTestCommand(repoRoot, ['init', '-b', 'main']);
  runGitSnapshotTestCommand(repoRoot, ['config', 'user.name', 'Test']);
  runGitSnapshotTestCommand(repoRoot, ['config', 'user.email', 'test@example.com']);
}

describe('asynchronous Git snapshot hot path', () => {
  test('async Git identity preserves the content fingerprint and derives short status from the same sample', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-git-identity-async-'));
    try {
      configureGitSnapshotTestRepository(repoRoot);
      writeFileSync(join(repoRoot, 'README.md'), 'base\n');
      runGitSnapshotTestCommand(repoRoot, ['add', 'README.md']);
      runGitSnapshotTestCommand(repoRoot, ['commit', '-m', 'init']);
      writeFileSync(join(repoRoot, 'README.md'), 'modified content\n');
      writeFileSync(join(repoRoot, 'new-file.txt'), 'untracked content\n');

      const expectedStatus = runGitSnapshotTestCommand(repoRoot, ['status', '--short', '--branch']);
      clearGitIdentityCacheForTest();
      const syncIdentity = freshGitIdentity(repoRoot);
      clearGitIdentityCacheForTest();
      const asyncIdentity = await freshGitIdentityAsync(repoRoot);

      expect(asyncIdentity.head).toBe(syncIdentity.head);
      expect(asyncIdentity.branch).toBe(syncIdentity.branch);
      expect(asyncIdentity.dirty).toBe(true);
      expect(asyncIdentity.workingTreeFingerprint).toBe(syncIdentity.workingTreeFingerprint);
      expect(asyncIdentity.snapshotStatus).toBe(expectedStatus);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      clearGitIdentityCacheForTest();
    }
  });

  test('concurrent cold snapshots share one identity sample and session cache survives global TTL eviction', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-git-snapshot-async-'));
    try {
      configureGitSnapshotTestRepository(repoRoot);
      writeFileSync(join(repoRoot, 'README.md'), 'clean\n');
      runGitSnapshotTestCommand(repoRoot, ['add', 'README.md']);
      runGitSnapshotTestCommand(repoRoot, ['commit', '-m', 'init']);
      clearGitIdentityCacheForTest();
      clearGitSnapshotCacheForTest();

      const session = { sessionId: 'git-snapshot-session', repoId: 'test-repo', checkoutId: 'test-checkout' };
      const snapshots = await Promise.all(Array.from({ length: 8 }, () => gitSnapshotAsync(repoRoot, session)));
      const expectedStatus = runGitSnapshotTestCommand(repoRoot, ['status', '--short', '--branch']);
      expect(snapshots.every((snapshot) => snapshot.dirty === false && snapshot.branch === 'main')).toBe(true);
      expect(snapshots[0]?.status).toBe(expectedStatus);
      expect(gitSnapshotPerformanceSnapshot()).toEqual({ cacheHits: 7, refreshes: 1, subprocesses: 0 });
      expect(gitIdentityPerformanceSnapshot().subprocesses).toBe(1);

      clearGitSnapshotCacheForTest();
      const sessionHit = await gitSnapshotAsync(repoRoot, session);
      expect(sessionHit).toEqual(snapshots[0]);
      expect(gitSnapshotPerformanceSnapshot()).toEqual({ cacheHits: 1, refreshes: 0, subprocesses: 0 });

      writeFileSync(join(repoRoot, 'README.md'), 'dirty\n');
      invalidateRepositoryReadCaches(repoRoot);
      const dirty = await gitSnapshotAsync(repoRoot, session);
      expect(dirty.dirty).toBe(true);
      expect(dirty.diffStat).toContain('README.md');
      expect(gitSnapshotPerformanceSnapshot().subprocesses).toBe(1);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      clearGitIdentityCacheForTest();
      clearGitSnapshotCacheForTest();
    }
  });

  test('porcelain-v2 projection preserves upstream, ahead, rename, unstaged and untracked states', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'forge-git-status-projection-'));
    const repoRoot = join(workspace, 'work');
    const bareRoot = join(workspace, 'remote.git');
    try {
      mkdirSync(repoRoot, { recursive: true });
      runGitSnapshotTestCommand(workspace, ['init', '--bare', bareRoot]);
      configureGitSnapshotTestRepository(repoRoot);
      writeFileSync(join(repoRoot, 'old.txt'), 'base\n');
      runGitSnapshotTestCommand(repoRoot, ['add', 'old.txt']);
      runGitSnapshotTestCommand(repoRoot, ['commit', '-m', 'init']);
      runGitSnapshotTestCommand(repoRoot, ['remote', 'add', 'origin', bareRoot]);
      runGitSnapshotTestCommand(repoRoot, ['push', '-u', 'origin', 'main']);
      writeFileSync(join(repoRoot, 'ahead.txt'), 'ahead\n');
      runGitSnapshotTestCommand(repoRoot, ['add', 'ahead.txt']);
      runGitSnapshotTestCommand(repoRoot, ['commit', '-m', 'ahead of upstream']);

      runGitSnapshotTestCommand(repoRoot, ['mv', 'old.txt', 'new.txt']);
      runGitSnapshotTestCommand(repoRoot, ['add', 'new.txt']);
      writeFileSync(join(repoRoot, 'new.txt'), 'modified after staging\n');
      writeFileSync(join(repoRoot, 'untracked.txt'), 'untracked\n');

      const expectedStatus = runGitSnapshotTestCommand(repoRoot, ['status', '--short', '--branch']);
      clearGitIdentityCacheForTest();
      clearGitSnapshotCacheForTest();
      const snapshot = await gitSnapshotAsync(repoRoot);

      expect(snapshot.status).toBe(expectedStatus);
      expect(snapshot.status).toContain('## main...origin/main [ahead 1]');
      expect(snapshot.status).toContain('RM old.txt -> new.txt');
      expect(snapshot.status).toContain('?? untracked.txt');
      expect(snapshot.dirty).toBe(true);
      expect(snapshot.diffStat).toContain('new.txt');
      expect(gitSnapshotPerformanceSnapshot().subprocesses).toBe(1);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
      clearGitIdentityCacheForTest();
      clearGitSnapshotCacheForTest();
    }
  });

  test('ambiguous paths fall back to Git short status rather than changing quoting semantics', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-git-status-quoted-path-'));
    try {
      configureGitSnapshotTestRepository(repoRoot);
      writeFileSync(join(repoRoot, 'README.md'), 'base\n');
      runGitSnapshotTestCommand(repoRoot, ['add', 'README.md']);
      runGitSnapshotTestCommand(repoRoot, ['commit', '-m', 'init']);
      writeFileSync(join(repoRoot, 'file with spaces.txt'), 'untracked\n');

      const expectedStatus = runGitSnapshotTestCommand(repoRoot, ['status', '--short', '--branch']);
      clearGitIdentityCacheForTest();
      clearGitSnapshotCacheForTest();
      const snapshot = await gitSnapshotAsync(repoRoot);

      expect(snapshot.status).toBe(expectedStatus);
      expect(snapshot.status).toContain('?? "file with spaces.txt"');
      expect(gitSnapshotPerformanceSnapshot().subprocesses).toBe(1);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      clearGitIdentityCacheForTest();
      clearGitSnapshotCacheForTest();
    }
  });
});
