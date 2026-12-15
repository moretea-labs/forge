import assert from 'node:assert/strict';
import test from 'node:test';
import { readLocalDispatch, summarizeDispatchState } from '../../scripts/forge-dispatch-doctor.mjs';

const now = 200_000;
const worker = (slot, changes = {}) => ({
  executorType: 'chrome_gemini',
  executorId: 'private-executor',
  accountId: `private-account-${slot}`,
  authUserIndex: slot,
  lastSeenAt: now - 1_000,
  status: 'idle',
  ...changes,
});
const state = (workers, leases = []) => ({ ok: true, workers, leases });

test('legacy endpoint never certifies a Chrome account', () => {
  assert.deepEqual(summarizeDispatchState({ ok: true, projects: [] }, now), {
    outcome: 'worker_state_unsupported',
    executors: [],
  });
});

test('heartbeat is not dispatch confirmation and only opaque metadata leaves the probe', () => {
  const result = summarizeDispatchState(state([worker(0), worker(1)]), now);
  assert.equal(result.outcome, 'heartbeat_only');
  assert.deepEqual(
    result.executors[0].slots.map((entry) => entry.condition),
    ['idle_reported', 'idle_reported'],
  );
  assert.doesNotMatch(JSON.stringify(result), /private-/);
});

test('actual safety pause remains distinct from another profile working', () => {
  const result = summarizeDispatchState(
    state([
      worker(0, { status: 'security_paused' }),
      worker(1, { status: 'security_paused' }),
      worker(0, { executorId: 'another-profile', status: 'busy' }),
    ]),
    now,
  );
  assert.deepEqual(
    result.executors.map((group) => group.slots.map((entry) => entry.condition)),
    [
      ['security_paused', 'security_paused'],
      ['busy', 'missing'],
    ],
  );
});

test('stale and duplicate identity cannot become ready', () => {
  const old = summarizeDispatchState(state([worker(0, { lastSeenAt: now - 61_000 }), worker(1)]), now);
  assert.equal(old.executors[0].slots[0].condition, 'stale');
  const same = summarizeDispatchState(state([worker(0), worker(1, { accountId: worker(0).accountId })]), now);
  assert.deepEqual(
    same.executors[0].slots.map((entry) => entry.condition),
    ['ambiguous', 'ambiguous'],
  );
});

test('one owned active lease blocks an otherwise idle slot', () => {
  const result = summarizeDispatchState(
    state(
      [worker(0), worker(1)],
      [{ executorId: 'private-executor', authUserIndex: 1, status: 'active', expiresAt: now + 10_000 }],
    ),
    now,
  );
  assert.equal(result.executors[0].slots[1].condition, 'busy');
});

test('reads only known loopback endpoints and rejects redirects', async () => {
  const calls = [];
  const outcomes = await readLocalDispatch({
    now,
    fetchImpl: async (url, options) => {
      calls.push([url, options.method, options.redirect]);
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  assert.deepEqual(
    calls,
    [18769, 18766].map((port) => [`http://127.0.0.1:${port}/v1/dispatch/state`, 'GET', 'error']),
  );
  assert.ok(outcomes.every((value) => value.outcome === 'worker_state_unsupported'));
});
