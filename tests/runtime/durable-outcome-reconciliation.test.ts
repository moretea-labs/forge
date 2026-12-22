import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { durationAwareInteractiveWaitMs } from '../../src/runtime/execution/process-runtime/interactive-admission';
import { harnessOverheadMs, LatencyTrace } from '../../src/runtime/execution/thin-harness/latency-trace';
import {
  beginFastRequest,
  completeFastRequest,
  hashRequestInput,
} from '../../src/runtime/execution/thin-harness/request-ledger';
import { repositoryControllerRoot } from '../../src/effects/controller-home';
import { createHash } from 'node:crypto';
import { readSchedulerWakeSignal } from '../../src/runtime/control-plane/global-scheduler/wake-signal';
import { createProcessRecord, tryCompleteProcessRecord } from '../../src/runtime/execution/process-runtime/store';
import type { ManagedProcessRecord } from '../../src/runtime/execution/process-runtime/types';

const roots: string[] = [];

function tempControllerHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'forge-durable-outcome-'));
  roots.push(root);
  return root;
}

function ledgerEntryFile(controllerHome: string, repoId: string, checkoutId: string, requestId: string): string {
  const key = createHash('sha256').update(`${checkoutId}\0${requestId}`).digest('hex').slice(0, 40);
  return join(repositoryControllerRoot(controllerHome, repoId), 'fast-request-ledger', `${key}.json`);
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('Durable outcome reconciliation across interrupted streams', () => {
  test('bounds interactive wait while preserving explicit immediate-handle callers', () => {
    expect(durationAwareInteractiveWaitMs(['bun', 'run', 'check:main'], undefined)).toBe(250);
    expect(durationAwareInteractiveWaitMs(['bun', 'run', 'check:main'], 0)).toBe(0);
    expect(durationAwareInteractiveWaitMs(['echo', 'ok'], 500)).toBe(500);
    expect(durationAwareInteractiveWaitMs(['bun', 'test'], -10)).toBe(0);
  });

  test('resolves interrupted retry to the same committed terminal result without duplicate mutation', () => {
    const controllerHome = tempControllerHome();
    const repoId = 'repo-durable';
    const checkoutId = 'checkout-main';
    const requestId = 'req-stream-interrupt-1';
    const inputHash = hashRequestInput({ op: 'commit', path: 'README.md' });

    const first = beginFastRequest({
      controllerHome,
      repoId,
      checkoutId,
      requestId,
      inputHash,
      operation: 'edit',
      owner: 'writer-1',
    });
    expect(first.kind).toBe('acquired');
    expect(first.entry.status).toBe('executing');

    // Duplicate retry while the first call is still executing must not acquire a second writer.
    const inFlightRetry = beginFastRequest({
      controllerHome,
      repoId,
      checkoutId,
      requestId,
      inputHash,
      operation: 'edit',
      owner: 'writer-retry',
    });
    expect(inFlightRetry.kind).toBe('in_progress');
    expect(inFlightRetry.entry.entryId).toBe(first.entry.entryId);

    // First operation commits terminal success.
    const done = completeFastRequest(controllerHome, first.entry, {
      status: 'succeeded',
      resultSummary: 'committed:abc123',
    });
    expect(done.ok).toBe(true);
    expect(done.entry?.status).toBe('succeeded');

    // Post-interruption retry with the same requestId and inputHash replays the exact committed outcome.
    const replay = beginFastRequest({
      controllerHome,
      repoId,
      checkoutId,
      requestId,
      inputHash,
      operation: 'edit',
      owner: 'writer-reconnect',
    });
    expect(replay.kind).toBe('replay');
    expect(replay.entry.entryId).toBe(first.entry.entryId);
    expect(replay.entry.resultSummary).toBe('committed:abc123');

    // A late failure from a dropped stream must never overwrite a committed succeeded entry.
    const lateFailure = completeFastRequest(controllerHome, first.entry, {
      status: 'failed',
      error: 'stream_disconnected',
    });
    expect(lateFailure.ok).toBe(false);
    expect(lateFailure.code).toBe('LEDGER_STALE_OWNER');
    expect(lateFailure.entry?.status).toBe('succeeded');
  });

  test('fails closed on inputHash mismatch and expired active entries instead of auto-replaying', () => {
    const controllerHome = tempControllerHome();
    const repoId = 'repo-durable';
    const checkoutId = 'checkout-main';
    const requestId = 'req-stale-1';
    const inputHash = hashRequestInput({ op: 'publish' });

    const first = beginFastRequest({
      controllerHome,
      repoId,
      checkoutId,
      requestId,
      inputHash,
      operation: 'release',
      owner: 'owner-1',
    });
    expect(first.kind).toBe('acquired');

    const conflict = beginFastRequest({
      controllerHome,
      repoId,
      checkoutId,
      requestId,
      inputHash: hashRequestInput({ op: 'publish-different' }),
      operation: 'release',
      owner: 'owner-2',
    });
    expect(conflict.kind).toBe('conflict');

    // Simulate an entry left active past expiry (e.g. abrupt process/transport loss).
    const file = ledgerEntryFile(controllerHome, repoId, checkoutId, requestId);
    const persisted = JSON.parse(readFileSync(file, 'utf8'));
    persisted.expiresAt = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(file, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');

    const stale = beginFastRequest({
      controllerHome,
      repoId,
      checkoutId,
      requestId,
      inputHash,
      operation: 'release',
      owner: 'owner-3',
    });
    expect(stale.kind).toBe('unknown');
    expect(stale.entry.status).toBe('unknown');
  });

  test('tracks execution latency separately from routing, policy, snapshot, and receipt overhead', () => {
    const trace = new LatencyTrace('fast');
    trace.add('routingMs', 12);
    trace.add('policyMs', 8);
    trace.add('snapshotMs', 15);
    trace.add('executionMs', 120);
    trace.add('receiptMs', 5);

    const breakdown = trace.snapshot();
    expect(breakdown.routingMs).toBe(12);
    expect(breakdown.policyMs).toBe(8);
    expect(breakdown.snapshotMs).toBe(15);
    expect(breakdown.executionMs).toBe(120);
    expect(breakdown.receiptMs).toBe(5);
    expect(breakdown.operationExecutionMs).toBe(120);
    expect(harnessOverheadMs({ ...breakdown, totalMs: 160 })).toBe(40);
  });
});

describe('Process terminal scheduler wake signal', () => {
  test('wakes the scheduler wake signal once when a check Process reaches terminal state', () => {
    const controllerHome = tempControllerHome();
    const repoId = 'repo-durable-wake';
    const now = new Date().toISOString();
    const makeRecord = (processId: string, surface: 'check' | 'command'): ManagedProcessRecord => ({
      schemaVersion: 1,
      processId,
      repoId,
      controllerHome,
      status: 'running',
      route: 'managed',
      command: { kind: 'argv', executable: 'echo', args: ['ok'], cwd: controllerHome },
      resourceClaims: [],
      interactiveWaitMs: 250,
      timeoutMs: 30_000,
      maxOutputBytes: 64 * 1024,
      startedAt: now,
      updatedAt: now,
      terminalFenceToken: 1,
      origin: { surface, ...(surface === 'check' ? { checkId: 'check:type' } : {}) },
    });

    const initialWake = readSchedulerWakeSignal(controllerHome);
    createProcessRecord(makeRecord('proc-non-check-1', 'command'));
    const nonCheckDone = tryCompleteProcessRecord(controllerHome, repoId, 'proc-non-check-1', 1, {
      status: 'succeeded',
      exitCode: 0,
    });
    expect(nonCheckDone.ok).toBe(true);
    expect(readSchedulerWakeSignal(controllerHome).revision).toBe(initialWake.revision);

    createProcessRecord(makeRecord('proc-check-1', 'check'));
    const checkDone = tryCompleteProcessRecord(controllerHome, repoId, 'proc-check-1', 1, {
      status: 'succeeded',
      exitCode: 0,
    });
    expect(checkDone.ok).toBe(true);
    const woken = readSchedulerWakeSignal(controllerHome);
    expect(woken.revision).toBe(initialWake.revision + 1);
    expect(woken.reason).toBe('check-process-terminal:proc-check-1');

    // Duplicate terminal CAS must not re-bump the scheduler wake revision.
    const duplicate = tryCompleteProcessRecord(controllerHome, repoId, 'proc-check-1', 1, {
      status: 'failed',
      exitCode: 1,
    });
    expect(duplicate.ok).toBe(false);
    expect(duplicate.reason).toBe('already_terminal');
    expect(readSchedulerWakeSignal(controllerHome).revision).toBe(woken.revision);
  });
});
