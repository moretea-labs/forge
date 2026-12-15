import { createHash } from 'node:crypto';

export type LearningFeedbackAxis = 'factual' | 'association' | 'quality';

export interface RankingFeatureVector {
  lexicalOverlap: number;
  scopeProximity: number;
  freshness: number;
  confidence: number;
  utility: number;
  positiveFeedbackRatio: number;
  negativeFeedbackRatio: number;
}

export interface DesensitizedRankingSample {
  schemaVersion: 1;
  sampleId: string;
  queryGroupHash: string;
  memoryHash: string;
  axis: LearningFeedbackAxis;
  label: 0 | 1;
  features: RankingFeatureVector;
  recordedAt: string;
}

export interface RankingWeights {
  lexicalOverlap: number;
  scopeProximity: number;
  freshness: number;
  confidence: number;
  utility: number;
  positiveFeedbackRatio: number;
  negativeFeedbackRatio: number;
}

export const BASELINE_RANKING_WEIGHTS: Readonly<RankingWeights> = {
  lexicalOverlap: 0.42,
  scopeProximity: 0.16,
  freshness: 0.10,
  confidence: 0.16,
  utility: 0.16,
  positiveFeedbackRatio: 0.12,
  negativeFeedbackRatio: -0.18,
};

export interface ShadowRankingEvaluation {
  pairCount: number;
  baselineAccuracy: number;
  candidateAccuracy: number;
  accuracyDelta: number;
  recommendedMode: 'baseline' | 'candidate';
  reason: string;
}

const SENSITIVE_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:\/Users\/|\/home\/|[A-Za-z]:\\)[^\s"'`]+/g,
  /\b(?:sk|pk|ghp|gho|github_pat|xoxb|xoxp)-[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
];

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function stableHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 20);
}

/**
 * Strips filesystem paths, credentials, and personal identifiers before hashing or logging.
 */
export function desensitizeFeedbackText(text: string): string {
  let cleaned = text.trim();
  for (const pattern of SENSITIVE_PATTERNS) {
    cleaned = cleaned.replace(pattern, '[REDACTED]');
  }
  return cleaned.slice(0, 256);
}

/**
 * Builds a desensitized training sample from a recall/feedback observation.
 * Raw queries, user identifiers, and file paths are never persisted in the sample.
 */
export function buildDesensitizedRankingSample(input: {
  queryKey: string;
  memoryAddress: string;
  axis: LearningFeedbackAxis;
  useful: boolean;
  features: Partial<RankingFeatureVector>;
  recordedAt?: string;
}): DesensitizedRankingSample {
  const queryGroupHash = stableHash(desensitizeFeedbackText(input.queryKey));
  const memoryHash = stableHash(desensitizeFeedbackText(input.memoryAddress));
  const recordedAt = input.recordedAt ?? new Date().toISOString();
  const features: RankingFeatureVector = {
    lexicalOverlap: clamp01(input.features.lexicalOverlap ?? 0),
    scopeProximity: clamp01(input.features.scopeProximity ?? 0.5),
    freshness: clamp01(input.features.freshness ?? 0.5),
    confidence: clamp01(input.features.confidence ?? 0.5),
    utility: clamp01(input.features.utility ?? 0.5),
    positiveFeedbackRatio: clamp01(input.features.positiveFeedbackRatio ?? 0),
    negativeFeedbackRatio: clamp01(input.features.negativeFeedbackRatio ?? 0),
  };
  return {
    schemaVersion: 1,
    sampleId: `rs_${stableHash(`${queryGroupHash}:${memoryHash}:${input.axis}:${recordedAt}`)}`,
    queryGroupHash,
    memoryHash,
    axis: input.axis,
    label: input.useful ? 1 : 0,
    features,
    recordedAt,
  };
}

export function scoreWithRankingWeights(
  features: RankingFeatureVector,
  weights: Readonly<RankingWeights> = BASELINE_RANKING_WEIGHTS,
): number {
  return (
    features.lexicalOverlap * weights.lexicalOverlap +
    features.scopeProximity * weights.scopeProximity +
    features.freshness * weights.freshness +
    features.confidence * weights.confidence +
    features.utility * weights.utility +
    features.positiveFeedbackRatio * weights.positiveFeedbackRatio +
    features.negativeFeedbackRatio * weights.negativeFeedbackRatio
  );
}

function buildTrainingPairs(
  samples: readonly DesensitizedRankingSample[],
): Array<{ pos: DesensitizedRankingSample; neg: DesensitizedRankingSample }> {
  const byGroup = new Map<string, DesensitizedRankingSample[]>();
  for (const sample of samples) {
    // Only association and quality axes train retrieval ranking; factual errors stay separate.
    if (sample.axis === 'factual') continue;
    const list = byGroup.get(sample.queryGroupHash) ?? [];
    list.push(sample);
    byGroup.set(sample.queryGroupHash, list);
  }
  const pairs: Array<{ pos: DesensitizedRankingSample; neg: DesensitizedRankingSample }> = [];
  for (const group of byGroup.values()) {
    const positives = group.filter((item) => item.label === 1);
    const negatives = group.filter((item) => item.label === 0);
    for (const pos of positives) {
      for (const neg of negatives) {
        pairs.push({ pos, neg });
      }
    }
  }
  return pairs;
}

const WEIGHT_KEYS: ReadonlyArray<keyof RankingWeights> = [
  'lexicalOverlap',
  'scopeProximity',
  'freshness',
  'confidence',
  'utility',
  'positiveFeedbackRatio',
  'negativeFeedbackRatio',
];

/**
 * Lightweight pairwise logistic ranker (L4-L6 foundation) using softplus loss
 * with L2 regularization anchored to BASELINE_RANKING_WEIGHTS for safe drift control.
 */
export function trainPairwiseRankingWeights(
  samples: readonly DesensitizedRankingSample[],
  options?: { learningRate?: number; l2?: number; epochs?: number },
): RankingWeights {
  const pairs = buildTrainingPairs(samples);
  const weights: RankingWeights = { ...BASELINE_RANKING_WEIGHTS };
  if (pairs.length === 0) return weights;

  const learningRate = options?.learningRate ?? 0.08;
  const l2 = options?.l2 ?? 0.02;
  const epochs = Math.max(1, Math.min(80, options?.epochs ?? 25));

  for (let epoch = 0; epoch < epochs; epoch += 1) {
    for (const { pos, neg } of pairs) {
      const margin = scoreWithRankingWeights(neg.features, weights) - scoreWithRankingWeights(pos.features, weights);
      const sigmoid = 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, margin))));
      for (const key of WEIGHT_KEYS) {
        const diff = pos.features[key] - neg.features[key];
        const reg = l2 * (weights[key] - BASELINE_RANKING_WEIGHTS[key]);
        const updated = weights[key] + learningRate * (sigmoid * diff - reg);
        weights[key] = Number(Math.max(-1, Math.min(1.5, updated)).toFixed(6));
      }
    }
  }
  return weights;
}

/**
 * Evaluates candidate weights against baseline weights on replay pairs (shadow mode)
 * and automatically recommends rollback/fallback to baseline if insufficient data or degraded.
 */
export function evaluateShadowRanking(input: {
  replaySamples: readonly DesensitizedRankingSample[];
  candidateWeights: Readonly<RankingWeights>;
  minPairs?: number;
  minImprovement?: number;
}): ShadowRankingEvaluation {
  const pairs = buildTrainingPairs(input.replaySamples);
  const minPairs = input.minPairs ?? 12;
  const minImprovement = input.minImprovement ?? 0.02;

  if (pairs.length === 0) {
    return {
      pairCount: 0,
      baselineAccuracy: 0,
      candidateAccuracy: 0,
      accuracyDelta: 0,
      recommendedMode: 'baseline',
      reason: 'insufficient_replay_pairs',
    };
  }

  let baselineCorrect = 0;
  let candidateCorrect = 0;
  for (const { pos, neg } of pairs) {
    if (scoreWithRankingWeights(pos.features, BASELINE_RANKING_WEIGHTS) > scoreWithRankingWeights(neg.features, BASELINE_RANKING_WEIGHTS)) {
      baselineCorrect += 1;
    }
    if (scoreWithRankingWeights(pos.features, input.candidateWeights) > scoreWithRankingWeights(neg.features, input.candidateWeights)) {
      candidateCorrect += 1;
    }
  }

  const baselineAccuracy = Number((baselineCorrect / pairs.length).toFixed(4));
  const candidateAccuracy = Number((candidateCorrect / pairs.length).toFixed(4));
  const accuracyDelta = Number((candidateAccuracy - baselineAccuracy).toFixed(4));

  if (pairs.length < minPairs) {
    return {
      pairCount: pairs.length,
      baselineAccuracy,
      candidateAccuracy,
      accuracyDelta,
      recommendedMode: 'baseline',
      reason: `replay_pairs_below_minimum(${pairs.length}<${minPairs})`,
    };
  }
  if (accuracyDelta < minImprovement) {
    return {
      pairCount: pairs.length,
      baselineAccuracy,
      candidateAccuracy,
      accuracyDelta,
      recommendedMode: 'baseline',
      reason: `candidate_improvement_below_threshold(${accuracyDelta}<${minImprovement})`,
    };
  }
  return {
    pairCount: pairs.length,
    baselineAccuracy,
    candidateAccuracy,
    accuracyDelta,
    recommendedMode: 'candidate',
    reason: 'candidate_outperformed_baseline_in_shadow_replay',
  };
}
