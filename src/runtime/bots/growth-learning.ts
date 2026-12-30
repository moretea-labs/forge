import type { ControllerLearningSignalDraft } from '../context/automatic-learning';

/**
 * Separates continuous learning/training work from external growth mutations
 * (posting, replying, or editing ASO metadata).
 *
 * No fixed round-count threshold is enforced here: a BotRun may stay in `learn`
 * indefinitely to gather evidence, track rankings, and refine hypotheses, while
 * `act` and `evaluate` are entered explicitly when validation or execution is desired.
 */
export type GrowthWorkMode = 'learn' | 'act' | 'evaluate';

export type GrowthChannel = 'x' | 'aso' | 'community' | 'web' | 'cross_channel';
export type GrowthKnowledgeStage = 'hypothesis' | 'validated' | 'refuted';

export type GrowthActivityKind =
  | 'research_viral_posts'
  | 'track_keyword_rankings'
  | 'reverse_competitor_keywords'
  | 'synthesize_patterns'
  | 'consolidate_memory'
  | 'observe_post_metrics'
  | 'measure_rank_delta'
  | 'publish_post'
  | 'reply_comment'
  | 'update_aso_metadata';

const ACTIVITY_MODE_MAP: Readonly<Record<GrowthActivityKind, GrowthWorkMode>> = {
  research_viral_posts: 'learn',
  track_keyword_rankings: 'learn',
  reverse_competitor_keywords: 'learn',
  synthesize_patterns: 'learn',
  consolidate_memory: 'learn',
  observe_post_metrics: 'evaluate',
  measure_rank_delta: 'evaluate',
  publish_post: 'act',
  reply_comment: 'act',
  update_aso_metadata: 'act',
};

export const GROWTH_LEARNING_ACTIVITIES: readonly GrowthActivityKind[] = [
  'research_viral_posts',
  'track_keyword_rankings',
  'reverse_competitor_keywords',
  'synthesize_patterns',
  'consolidate_memory',
];

export const GROWTH_EVALUATION_ACTIVITIES: readonly GrowthActivityKind[] = [
  'observe_post_metrics',
  'measure_rank_delta',
];

export const GROWTH_MUTATION_ACTIVITIES: readonly GrowthActivityKind[] = [
  'publish_post',
  'reply_comment',
  'update_aso_metadata',
];

export function isGrowthMutationActivity(activity: GrowthActivityKind): boolean {
  return ACTIVITY_MODE_MAP[activity] === 'act';
}

export interface ResolveGrowthWorkModeInput {
  /** Explicitly requested mode for this round. Defaults to `learn`. */
  requestedMode?: GrowthWorkMode;
  /** True when an existing published post or ASO change has a due follow-up observation. */
  hasDueEvaluation?: boolean;
  /** Explicit allow flag required before any external mutation (`act`) is permitted. */
  allowExternalAction?: boolean;
}

export interface GrowthWorkModeDecision {
  mode: GrowthWorkMode;
  allowsExternalMutation: boolean;
  allowedActivities: readonly GrowthActivityKind[];
  reason: string;
}

/**
 * Resolves the safe working mode for a single growth/ASO Bot round.
 * Defaults to read-only `learn` so continuous BotRuns accumulate knowledge
 * instead of posting or mutating ASO metadata on every round.
 */
export function resolveGrowthWorkMode(input: ResolveGrowthWorkModeInput = {}): GrowthWorkModeDecision {
  if (input.requestedMode === 'act') {
    if (input.allowExternalAction) {
      return {
        mode: 'act',
        allowsExternalMutation: true,
        allowedActivities: GROWTH_MUTATION_ACTIVITIES,
        reason: 'explicit_external_action_authorized',
      };
    }
    return {
      mode: input.hasDueEvaluation ? 'evaluate' : 'learn',
      allowsExternalMutation: false,
      allowedActivities: input.hasDueEvaluation ? GROWTH_EVALUATION_ACTIVITIES : GROWTH_LEARNING_ACTIVITIES,
      reason: 'external_action_not_authorized_downgraded',
    };
  }

  if (input.requestedMode === 'evaluate' || (!input.requestedMode && input.hasDueEvaluation)) {
    return {
      mode: 'evaluate',
      allowsExternalMutation: false,
      allowedActivities: GROWTH_EVALUATION_ACTIVITIES,
      reason: input.requestedMode === 'evaluate' ? 'explicit_evaluation_mode' : 'due_outcome_followup',
    };
  }

  return {
    mode: 'learn',
    allowsExternalMutation: false,
    allowedActivities: GROWTH_LEARNING_ACTIVITIES,
    reason: 'default_learning_mode',
  };
}

export interface KeywordRankSnapshot {
  keyword: string;
  rank: number;
  appId: string;
  isOwnApp?: boolean;
  storefront?: string;
}

export interface CompetitorKeywordGap {
  keyword: string;
  storefront?: string;
  ownRank: number | null;
  topCompetitorAppIds: string[];
  bestCompetitorRank: number;
  gapScore: number;
}

/**
 * Reverse-engineers keyword opportunities from rank snapshots by identifying
 * keywords where competitors rank highly while the target app is absent or lower.
 */
export function analyzeCompetitorKeywordGaps(
  snapshots: readonly KeywordRankSnapshot[],
  options?: { topRankCutoff?: number; limit?: number },
): CompetitorKeywordGap[] {
  const cutoff = Math.max(1, Math.trunc(options?.topRankCutoff ?? 10));
  const limit = Math.max(1, Math.min(100, Math.trunc(options?.limit ?? 20)));

  const grouped = new Map<string, { keyword: string; storefront?: string; rows: KeywordRankSnapshot[] }>();
  for (const raw of snapshots) {
    const keyword = raw.keyword.trim().toLowerCase();
    const appId = raw.appId.trim();
    if (!keyword || !appId || !Number.isFinite(raw.rank) || raw.rank < 1) continue;
    const storefront = raw.storefront?.trim().toUpperCase();
    const groupKey = `${storefront ?? ''}:${keyword}`;
    const existing = grouped.get(groupKey);
    const normalized: KeywordRankSnapshot = {
      keyword,
      rank: Math.trunc(raw.rank),
      appId,
      ...(raw.isOwnApp ? { isOwnApp: true } : {}),
      ...(storefront ? { storefront } : {}),
    };
    if (existing) {
      existing.rows.push(normalized);
    } else {
      grouped.set(groupKey, { keyword, ...(storefront ? { storefront } : {}), rows: [normalized] });
    }
  }

  const gaps: CompetitorKeywordGap[] = [];
  for (const group of grouped.values()) {
    let ownRank: number | null = null;
    const competitorBest = new Map<string, number>();

    for (const row of group.rows) {
      if (row.isOwnApp) {
        ownRank = ownRank === null ? row.rank : Math.min(ownRank, row.rank);
      } else if (row.rank <= cutoff) {
        const prev = competitorBest.get(row.appId);
        if (prev === undefined || row.rank < prev) {
          competitorBest.set(row.appId, row.rank);
        }
      }
    }

    if (competitorBest.size === 0) continue;
    const sortedCompetitors = [...competitorBest.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
    const bestCompetitorRank = sortedCompetitors[0]![1];
    if (ownRank !== null && ownRank <= bestCompetitorRank) continue;

    const competitorDensity = Math.min(5, sortedCompetitors.length);
    const rankAdvantage = ownRank === null ? cutoff + 5 : Math.min(cutoff + 5, ownRank - bestCompetitorRank);
    const gapScore = Number((competitorDensity * 10 + rankAdvantage + (cutoff + 1 - bestCompetitorRank)).toFixed(2));

    gaps.push({
      keyword: group.keyword,
      ...(group.storefront ? { storefront: group.storefront } : {}),
      ownRank,
      topCompetitorAppIds: sortedCompetitors.map(([appId]) => appId).slice(0, 5),
      bestCompetitorRank,
      gapScore,
    });
  }

  gaps.sort((a, b) => b.gapScore - a.gapScore || a.keyword.localeCompare(b.keyword));
  return gaps.slice(0, limit);
}

export interface BuildGrowthLearningSignalInput {
  scopeKind: ControllerLearningSignalDraft['scopeKind'];
  channel: GrowthChannel;
  stage: GrowthKnowledgeStage;
  summary: string;
  concepts: string[];
  evidenceRefs?: string[];
  counterEvidenceRefs?: string[];
  portability?: ControllerLearningSignalDraft['portability'];
  expiresAt?: string;
  confidence?: number;
  utility?: number;
}

/**
 * Builds a structured ControllerLearningSignalDraft for growth/ASO insights,
 * keeping unverified hypotheses cleanly separated from empirically validated rules.
 */
export function buildGrowthLearningSignalDraft(input: BuildGrowthLearningSignalInput): ControllerLearningSignalDraft {
  const clamp01 = (v: number) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.5));
  const defaultConfidence = input.stage === 'validated' ? 0.8 : input.stage === 'refuted' ? 0.75 : 0.4;
  const defaultUtility = input.stage === 'validated' ? 0.85 : input.stage === 'refuted' ? 0.6 : 0.5;
  const valence: ControllerLearningSignalDraft['valence'] =
    input.stage === 'validated' ? 'positive' : input.stage === 'refuted' ? 'negative' : 'neutral';
  const portability = input.portability ?? (input.scopeKind === 'workspace' ? 'portable' : 'local');
  const uniqueConcepts = [...new Set(input.concepts.map((c) => c.trim().toLowerCase()).filter(Boolean))].slice(0, 32);

  return {
    scopeKind: input.scopeKind,
    kind: `growth.${input.channel}.${input.stage}`,
    valence,
    summary: input.summary.trim().replace(/\s+/g, ' ').slice(0, 2000),
    concepts: uniqueConcepts.length > 0 ? uniqueConcepts : [`growth.${input.channel}`],
    facets: [
      'knowledge',
      `channel.${input.channel}`,
      `stage.${input.stage}`,
      ...(input.stage === 'hypothesis' ? ['admission.advisory'] : []),
    ],
    admissionSource: input.stage === 'hypothesis' ? 'system_inference' : 'controller_observation',
    portability,
    salience: input.stage === 'validated' ? 0.8 : 0.55,
    confidence: clamp01(input.confidence ?? defaultConfidence),
    utility: clamp01(input.utility ?? defaultUtility),
    evidenceRefs: [...new Set((input.evidenceRefs ?? []).map((r) => r.trim()).filter(Boolean))].slice(0, 16),
    counterEvidenceRefs: [...new Set((input.counterEvidenceRefs ?? []).map((r) => r.trim()).filter(Boolean))].slice(
      0,
      16,
    ),
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
  };
}
