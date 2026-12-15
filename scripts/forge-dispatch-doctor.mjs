import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const validStatuses = new Set(['idle', 'busy', 'paused', 'security_paused', 'quota_cooldown']);
const fingerprint = (value) => createHash('sha256').update(value).digest('hex').slice(0, 12);

export function summarizeDispatchState(state, now = Date.now()) {
  if (state?.ok !== true) return { outcome: 'unavailable', executors: [] };
  if (!Array.isArray(state.workers)) return { outcome: 'worker_state_unsupported', executors: [] };
  const byExecutor = new Map();
  for (const worker of state.workers) {
    if (
      worker?.executorType !== 'chrome_gemini' ||
      typeof worker.executorId !== 'string' ||
      !worker.executorId ||
      ![0, 1].includes(worker.authUserIndex)
    )
      continue;
    const workers = byExecutor.get(worker.executorId) ?? [];
    workers.push(worker);
    byExecutor.set(worker.executorId, workers);
  }
  const leases = Array.isArray(state.leases) ? state.leases : null;
  const executors = [...byExecutor].map(([executorId, workers]) => {
    const selected = [0, 1].map((slot) => workers.filter((worker) => worker.authUserIndex === slot));
    const sameAccount =
      selected.every((list) => list.length === 1) && selected[0][0].accountId === selected[1][0].accountId;
    const slots = selected.map((matches, slot) => {
      if (matches.length !== 1 || sameAccount) {
        return { slot, condition: matches.length === 0 ? 'missing' : 'ambiguous' };
      }
      const worker = matches[0];
      if (typeof worker.accountId !== 'string' || !worker.accountId) return { slot, condition: 'ambiguous' };
      const age = now - worker.lastSeenAt;
      if (!Number.isFinite(age) || age < -5_000 || age > 60_000) return { slot, condition: 'stale' };
      if (!validStatuses.has(worker.status) || !leases) return { slot, condition: 'unverified' };
      if (worker.status !== 'idle') return { slot, condition: worker.status };
      const active = leases.some(
        (lease) =>
          lease?.executorId === executorId &&
          (lease.authUserIndex === slot || lease.accountId === worker.accountId) &&
          lease.status === 'active' &&
          lease.expiresAt > now,
      );
      return { slot, condition: active ? 'busy' : 'idle_reported' };
    });
    return { executorFingerprint: fingerprint(executorId), slots };
  });
  return { outcome: 'heartbeat_only', executors };
}

export async function readLocalDispatch({ fetchImpl = fetch, now = Date.now() } = {}) {
  return Promise.all(
    [18769, 18766].map(async (port) => {
      try {
        const response = await fetchImpl(`http://127.0.0.1:${port}/v1/dispatch/state`, {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(3000),
        });
        const result = summarizeDispatchState(response.ok ? await response.json() : null, now);
        return { port, ...result };
      } catch {
        return { port, outcome: 'unavailable', executors: [] };
      }
    }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await readLocalDispatch(), null, 2));
}
