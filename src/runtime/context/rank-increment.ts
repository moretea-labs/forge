import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { availableParallelism, freemem, loadavg } from 'node:os';
import { join } from 'node:path';
import type { ScopeRef } from '../../../packages/kernel/identity/api/index';
import { RANK_SCHEMA } from '../../../packages/kernel/cognition/api/index';
import { runBoundedProcess } from '../shared/bounded-process';
import { promoteRanker, trainingBase, type RankComparison } from '../control-plane/persistence/cognitive-ranker';
import { readComparisons } from '../control-plane/persistence/cognitive-usage';

const trainerDigest = 'b65f15d40d70ca1f5abec4420720f1a62ee06ea8586ccf8f66017e48fdac89a3';
const active = new Set<string>();

export async function trainLocally(home: string, training: readonly RankComparison[], initial: readonly number[]) {
  const cwd = join(home, 'toolchains', 'cognitive');
  const source = await readFile(join(cwd, 'train-cognitive-head.py'), 'utf8');
  if (createHash('sha256').update(source).digest('hex') !== trainerDigest)
    throw new Error('COGNITION_TRAINER_INTEGRITY');
  const pairs = training.map((row) => [row.positive.features, row.negative.features]);
  // Run the verified bytes, never re-open the path. No project text, paths, identifiers or evaluation rows.
  const result = await runBoundedProcess(join(cwd, 'env', 'bin', 'python'), ['-I', '-c', source], {
    cwd,
    timeoutMs: 60000,
    maxOutputBytes: 4096,
    env: { PATH: '/usr/bin:/bin', OMP_NUM_THREADS: '1' },
    input: JSON.stringify({ schema: RANK_SCHEMA, initial, pairs, device: 'cpu' }),
  });
  if (!result.ok) throw new Error('COGNITION_TRAINER_UNAVAILABLE');
  const candidate = JSON.parse(result.stdout);
  if (!Number.isFinite(candidate.before) || !Number.isFinite(candidate.after) || candidate.after >= candidate.before)
    throw new Error('COGNITION_TRAINER_NO_GAIN');
  return { schema: candidate.schema, weights: candidate.weights };
}

export async function incrementRanker(home: string, scope: ScopeRef, actor: string, train = trainLocally) {
  const read = () => readComparisons(home, scope, actor, new Date().toISOString());
  const rows = read();
  if (rows.length < 24) return 'sparse';
  const base = trainingBase(home, scope);
  const training = rows.slice(0, -16),
    holdout = rows.slice(-16);
  const fingerprint = createHash('sha256').update(JSON.stringify(training)).digest('hex');
  if (base.digest === fingerprint) return 'unchanged';
  const candidate = await train(home, training, base.weights);
  // Allow appends while refusing stale/retracted samples and concurrent promotion.
  if (JSON.stringify(read().slice(0, rows.length)) !== JSON.stringify(rows)) return 'stale';
  promoteRanker(home, scope, base.revision, candidate, training, holdout);
  return 'promoted';
}

export function learnAfterFeedback(home: string, scope: ScopeRef, actor: string) {
  if (process.platform !== 'darwin' || scope.kind !== 'project') return;
  const key = JSON.stringify([home, scope.id]);
  if (active.has(key)) return;
  active.add(key);
  setImmediate(async () => {
    try {
      if (freemem() < 768 * 1024 ** 2 || loadavg()[0]! > availableParallelism()) return;
      await incrementRanker(home, scope, actor);
    } catch (error) {
      // Advisory training never changes settlement success or emits query data.
      const code =
        error instanceof Error && /^COGNITION_[A-Z_]+$/.test(error.message)
          ? error.message
          : 'COGNITION_TRAINER_FAILED';
      console.warn(code);
    } finally {
      active.delete(key);
    }
  }).unref();
}
