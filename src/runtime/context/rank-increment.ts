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
const FEATURE_DIM = 6;

function clampWeight(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number(Math.max(-2, Math.min(2, value)).toFixed(6));
}

function softplus(x: number): number {
  if (x > 20) return x;
  if (x < -20) return Math.exp(x);
  return Math.log1p(Math.exp(x));
}

function pairwiseLoss(
  pairs: ReadonlyArray<readonly [readonly number[], readonly number[]]>,
  weights: readonly number[],
  initial: readonly number[],
  l2: number,
): number {
  if (!pairs.length) return 0;
  let total = 0;
  for (const [pos, neg] of pairs) {
    let raw = 0;
    for (let j = 0; j < FEATURE_DIM; j += 1) raw += (pos[j]! - neg[j]!) * weights[j]!;
    total += softplus(-raw);
  }
  let reg = 0;
  for (let j = 0; j < FEATURE_DIM; j += 1) {
    const d = weights[j]! - initial[j]!;
    reg += d * d;
  }
  return total / pairs.length + 0.5 * l2 * reg;
}

/**
 * Pure TypeScript trainer for the 6-dim cognitive-overlap-v1 linear head.
 * Uses pairwise logistic loss with L2 regularization anchored to initial weights
 * so Forge keeps learning locally without requiring an external Python toolchain.
 */
export function trainCognitiveHeadLocally(
  training: readonly RankComparison[],
  initial: readonly number[],
  options?: { learningRate?: number; l2?: number; epochs?: number },
): { schema: string; weights: number[]; before: number; after: number } {
  const init = Array.from({ length: FEATURE_DIM }, (_, j) => clampWeight(initial[j] ?? 0));
  const pairs = training.map((row) => [row.positive.features, row.negative.features] as const);
  if (!pairs.length) {
    return { schema: RANK_SCHEMA, weights: init, before: 0, after: 0 };
  }
  const lr = options?.learningRate ?? 0.25;
  const l2 = options?.l2 ?? 0.05;
  const epochs = Math.max(1, Math.min(200, Math.trunc(options?.epochs ?? 80)));
  const before = pairwiseLoss(pairs, init, init, l2);
  const weights = [...init];

  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const grad = new Array<number>(FEATURE_DIM).fill(0);
    for (const [pos, neg] of pairs) {
      let raw = 0;
      for (let j = 0; j < FEATURE_DIM; j += 1) raw += (pos[j]! - neg[j]!) * weights[j]!;
      const pNeg = 1 / (1 + Math.exp(Math.max(-20, Math.min(20, raw))));
      for (let j = 0; j < FEATURE_DIM; j += 1) {
        grad[j] = grad[j]! - pNeg * (pos[j]! - neg[j]!);
      }
    }
    for (let j = 0; j < FEATURE_DIM; j += 1) {
      const g = grad[j]! / pairs.length + l2 * (weights[j]! - init[j]!);
      weights[j] = clampWeight(weights[j]! - lr * g);
    }
  }

  const after = pairwiseLoss(pairs, weights, init, l2);
  return { schema: RANK_SCHEMA, weights, before, after };
}

export async function trainLocally(home: string, training: readonly RankComparison[], initial: readonly number[]) {
  const cwd = join(home, 'toolchains', 'cognitive');
  let source: string | undefined;
  try {
    source = await readFile(join(cwd, 'train-cognitive-head.py'), 'utf8');
  } catch {
    source = undefined;
  }

  if (source !== undefined) {
    if (createHash('sha256').update(source).digest('hex') !== trainerDigest) {
      throw new Error('COGNITION_TRAINER_INTEGRITY');
    }
    const pairs = training.map((row) => [row.positive.features, row.negative.features]);
    // Run the verified bytes, never re-open the path. No project text, paths, identifiers or evaluation rows.
    const result = await runBoundedProcess(join(cwd, 'env', 'bin', 'python'), ['-I', '-c', source], {
      cwd,
      timeoutMs: 60000,
      maxOutputBytes: 4096,
      env: { PATH: '/usr/bin:/bin', OMP_NUM_THREADS: '1' },
      input: JSON.stringify({ schema: RANK_SCHEMA, initial, pairs, device: 'cpu' }),
    });
    if (result.ok) {
      const candidate = JSON.parse(result.stdout);
      if (!Number.isFinite(candidate.before) || !Number.isFinite(candidate.after) || candidate.after >= candidate.before)
        throw new Error('COGNITION_TRAINER_NO_GAIN');
      return { schema: candidate.schema, weights: candidate.weights };
    }
  }

  // Fallback to pure TypeScript trainer when the optional Python toolchain is absent or unavailable.
  const candidate = trainCognitiveHeadLocally(training, initial);
  if (!Number.isFinite(candidate.before) || !Number.isFinite(candidate.after) || candidate.after >= candidate.before) {
    throw new Error('COGNITION_TRAINER_NO_GAIN');
  }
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
  if (scope.kind !== 'project' && scope.kind !== 'workspace') return;
  const key = JSON.stringify([home, scope.kind, scope.id]);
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
