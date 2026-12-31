import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeCompetitorKeywordGaps,
  buildGrowthLearningSignalDraft,
  isGrowthMutationActivity,
  resolveAssistantLaneDispatch,
  resolveGrowthWorkMode,
  resolveNextBotLaneDispatch,
  setBotRepoPolicy,
  upsertBotProfile,
} from '../../src/runtime/bots';
import { discoverStandaloneAssistantProjects } from '../../src/runtime/autopilot/executor-dispatch-lanes';
import { cognitiveTerms, recordCognitiveMemory } from '../../packages/kernel/cognition/api/index';
import {
  auditCognitiveMemory,
  cognitionMemoryStore,
  cognitionReadPort,
  pruneExpiredCognitiveMemoryIndexes,
} from '../../src/runtime/control-plane/persistence/cognition-store';
import { ensureControllerHome } from '../../src/effects/controller-home';
import { withControlPlaneReadDatabase } from '../../src/runtime/control-plane/persistence/sqlite-store';
import {
  pruneOldKeywordRankSnapshots,
  readKeywordRankHistory,
  recordKeywordRankSnapshots,
  reverseEngineerCompetitorKeywords,
  upsertTrackedKeywords,
} from '../../src/runtime/control-plane/persistence/growth-metrics-store';
import { executeBotControlAction } from '../../adapters/mcp/runtime-gateway/bot-control';
import { getCoreCapabilityExecutionSchema } from '../../src/runtime/control-plane/facade/capability-registry';

describe('Growth learning vs external action separation', () => {
  it('defaults continuous runs to learn mode and blocks unauthorized external mutations', () => {
    const def = resolveGrowthWorkMode();
    expect(def.mode).toBe('learn');
    expect(def.allowsExternalMutation).toBe(false);
    expect(def.allowedActivities.some(isGrowthMutationActivity)).toBe(false);

    const unauthorizedAct = resolveGrowthWorkMode({ requestedMode: 'act', allowExternalAction: false });
    expect(unauthorizedAct.mode).toBe('learn');
    expect(unauthorizedAct.allowsExternalMutation).toBe(false);

    const dueEval = resolveGrowthWorkMode({ hasDueEvaluation: true });
    expect(dueEval.mode).toBe('evaluate');
    expect(dueEval.allowsExternalMutation).toBe(false);

    const authorizedAct = resolveGrowthWorkMode({ requestedMode: 'act', allowExternalAction: true });
    expect(authorizedAct.mode).toBe('act');
    expect(authorizedAct.allowsExternalMutation).toBe(true);
    expect(authorizedAct.allowedActivities.every(isGrowthMutationActivity)).toBe(true);
  });

  it('reverse-engineers competitor keyword gaps from rank snapshots', () => {
    const gaps = analyzeCompetitorKeywordGaps([
      { keyword: 'voice notes', rank: 1, appId: 'comp_a', storefront: 'US' },
      { keyword: 'voice notes', rank: 3, appId: 'comp_b', storefront: 'US' },
      { keyword: 'voice notes', rank: 18, appId: 'own_app', isOwnApp: true, storefront: 'US' },
      { keyword: 'ai meeting recorder', rank: 2, appId: 'comp_a', storefront: 'US' },
      { keyword: 'quick memo', rank: 1, appId: 'own_app', isOwnApp: true, storefront: 'US' },
      { keyword: 'quick memo', rank: 4, appId: 'comp_b', storefront: 'US' },
    ]);

    expect(gaps.map((g) => g.keyword)).toEqual(['voice notes', 'ai meeting recorder']);
    expect(gaps[0]!.ownRank).toBe(18);
    expect(gaps[0]!.topCompetitorAppIds).toEqual(['comp_a', 'comp_b']);
    expect(gaps[1]!.ownRank).toBeNull();
  });

  it('tags hypothesis, validated, and refuted growth knowledge distinctly', () => {
    const hypothesis = buildGrowthLearningSignalDraft({
      scopeKind: 'workspace',
      channel: 'x',
      stage: 'hypothesis',
      summary: 'Short question hooks lift reply rate on developer tools posts.',
      concepts: ['hook', 'reply_rate'],
    });
    expect(hypothesis.facets).toContain('stage.hypothesis');
    expect(hypothesis.facets).toContain('channel.x');
    expect(hypothesis.valence).toBe('neutral');
    expect(hypothesis.admissionSource).toBe('system_inference');
    expect(hypothesis.portability).toBe('portable');

    const validated = buildGrowthLearningSignalDraft({
      scopeKind: 'project',
      channel: 'aso',
      stage: 'validated',
      summary: 'Adding subtitle keyword cluster increased impressions 18%.',
      concepts: ['aso', 'subtitle'],
      evidenceRefs: ['asc:report:2026-12'],
    });
    expect(validated.facets).toContain('stage.validated');
    expect(validated.valence).toBe('positive');
    expect(validated.confidence).toBeGreaterThan(hypothesis.confidence);

    const refuted = buildGrowthLearningSignalDraft({
      scopeKind: 'project',
      channel: 'x',
      stage: 'refuted',
      summary: 'Heavy hashtag lists suppressed link CTR.',
      concepts: ['hashtag', 'ctr'],
      counterEvidenceRefs: ['x:post:123'],
    });
    expect(refuted.facets).toContain('stage.refuted');
    expect(refuted.valence).toBe('negative');
  });
});

describe('Cognitive expiry pruning and parallel readonly discovery', () => {
  it('soft-retracts expired memories and prunes their derived concept/term indexes', () => {
    const home = mkdtempSync(join(tmpdir(), 'forge-cognition-prune-'));
    try {
      ensureControllerHome(home);
      const scope = { schemaVersion: 1, kind: 'project', id: 'repo_prune' } as const;
      const store = cognitionMemoryStore(home);
      const authority = {
        assertMemoryWrite() {},
        assertEdgeWrite() {},
        evidenceAvailable: () => true,
      };
      const pastValid = '2026-11-01T00:00:00.000Z';
      const pastExpiry = '2026-12-01T00:00:00.000Z';
      const futureExpiry = '2027-06-01T00:00:00.000Z';
      const now = '2026-12-30T00:00:00.000Z';

      recordCognitiveMemory(store, authority, {
        id: 'mem_expired',
        scope,
        facets: ['knowledge'],
        canonicalText: 'temporary viral trend hashtag alpha',
        concepts: ['trend.alpha'],
        provenance: { sourceKind: 'controller', sourceId: 's1', recordedAt: pastValid, evidenceRefs: ['e1'] },
        confidence: 0.6,
        utility: 0.5,
        tier: 'warm',
        validFrom: pastValid,
        expiresAt: pastExpiry,
        counterEvidenceRefs: [],
      });
      recordCognitiveMemory(store, authority, {
        id: 'mem_active',
        scope,
        facets: ['knowledge'],
        canonicalText: 'durable aso keyword principle beta',
        concepts: ['aso.beta'],
        provenance: { sourceKind: 'controller', sourceId: 's2', recordedAt: pastValid, evidenceRefs: ['e2'] },
        confidence: 0.8,
        utility: 0.8,
        tier: 'warm',
        validFrom: pastValid,
        expiresAt: futureExpiry,
        counterEvidenceRefs: [],
      });

      const pruned = pruneExpiredCognitiveMemoryIndexes(home, now, 32);
      expect(pruned.retractedCount).toBe(1);
      expect(pruned.prunedIndexEntries).toBeGreaterThan(0);

      const active = auditCognitiveMemory(home, {
        scopes: [scope],
        includeRetracted: false,
        collapseDerived: false,
        limit: 10,
        offset: 0,
      });
      expect(active.items.map((item) => item.memory.id)).toEqual(['mem_active']);

      const counts = withControlPlaneReadDatabase(home, (db) => {
        const conceptRow = db
          .prepare(`SELECT COUNT(*) AS cnt FROM cognition_concept_index WHERE memory_id = 'mem_expired'`)
          .get() as { cnt: number };
        const termRow = db
          .prepare(`SELECT COUNT(*) AS cnt FROM cognition_term_index WHERE memory_id = 'mem_expired'`)
          .get() as { cnt: number };
        return { concepts: conceptRow.cnt, terms: termRow.cnt };
      });
      expect(counts).toEqual({ concepts: 0, terms: 0 });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('allows up to two concurrent discover lanes and caps at two', () => {
    const home = mkdtempSync(join(tmpdir(), 'forge-lane-parallel-discover-'));
    try {
      const repoId = 'repo_parallel_disc';
      upsertBotProfile(home, {
        botId: 'product-discoverer',
        name: 'Product Discoverer',
        tier: 'assistant',
        lifecycle: 'pinned',
        defaultRepoId: repoId,
        cadencePolicy: {
          schemaVersion: 2,
          phases: [{ id: 'discover', title: 'Discover', objective: 'Discover', writePolicy: 'readonly', maxTurns: 3 }],
        },
      });
      setBotRepoPolicy(home, {
        repoId,
        enforcementMode: 'strict',
        stage: 'build',
        defaultBotId: 'product-discoverer',
        wipCap: 3,
        discoveryBacklogCap: 6,
      });

      const onePeer = resolveNextBotLaneDispatch(home, repoId, 'Parallel App', {
        peerLanes: ['discover'],
      });
      expect(onePeer?.lane).toBe('discover');

      const twoPeers = resolveNextBotLaneDispatch(home, repoId, 'Parallel App', {
        peerLanes: ['discover', 'discover'],
      });
      expect(twoPeers?.lane).not.toBe('discover');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('Structured ASO keyword rank time-series store', () => {
  it('tracks keyword history, reverse-engineers top competitor keywords, and prunes old snapshots', () => {
    const home = mkdtempSync(join(tmpdir(), 'forge-growth-metrics-'));
    try {
      ensureControllerHome(home);
      const scopeId = 'repo_aso_app';

      expect(
        upsertTrackedKeywords(home, scopeId, [
          { keyword: 'Voice Notes', storefront: 'us', locale: 'en-US', cluster: 'capture' },
          { keyword: 'Meeting Recorder', storefront: 'us', locale: 'en-US', cluster: 'meeting' },
        ]),
      ).toBe(2);

      const inserted = recordKeywordRankSnapshots(home, scopeId, [
        { keyword: 'voice notes', storefront: 'US', observedDate: '2026-09-01', appId: 'comp_a', rank: 2 },
        {
          keyword: 'voice notes',
          storefront: 'US',
          observedDate: '2026-12-20',
          appId: 'own_app',
          isOwnApp: true,
          rank: 15,
        },
        { keyword: 'voice notes', storefront: 'US', observedDate: '2026-12-20', appId: 'comp_a', rank: 1 },
        {
          keyword: 'voice notes',
          storefront: 'US',
          observedDate: '2026-12-28',
          appId: 'own_app',
          isOwnApp: true,
          rank: 9,
        },
        { keyword: 'voice notes', storefront: 'US', observedDate: '2026-12-28', appId: 'comp_a', rank: 2 },
        { keyword: 'meeting recorder', storefront: 'US', observedDate: '2026-12-28', appId: 'comp_a', rank: 3 },
        { keyword: 'meeting recorder', storefront: 'US', observedDate: '2026-12-28', appId: 'comp_b', rank: 12 },
      ]);
      expect(inserted).toBe(7);

      const history = readKeywordRankHistory(home, {
        scopeId,
        storefront: 'US',
        keyword: 'voice notes',
      });
      expect(history).toHaveLength(3);
      expect(history[1]!.ownRank).toBe(15);
      expect(history[2]!.ownRank).toBe(9);
      expect(history[2]!.rankDeltaFromPrev).toBe(6);
      expect(history[2]!.bestCompetitorAppId).toBe('comp_a');

      const competitors = reverseEngineerCompetitorKeywords(home, {
        scopeId,
        storefront: 'US',
        sinceDate: '2026-12-01',
        topRankCutoff: 15,
      });
      expect(competitors[0]!.appId).toBe('comp_a');
      expect(competitors[0]!.keywordCount).toBe(2);
      expect(competitors[0]!.top10Count).toBe(2);
      expect(competitors[0]!.keywords.find((k) => k.keyword === 'voice notes')?.ownLatestRank).toBe(9);
      expect(competitors[0]!.keywords.find((k) => k.keyword === 'meeting recorder')?.ownLatestRank).toBeNull();

      const pruned = pruneOldKeywordRankSnapshots(home, '2026-10-01', 100);
      expect(pruned.deletedCount).toBe(1);

      const historyAfterPrune = readKeywordRankHistory(home, {
        scopeId,
        storefront: 'US',
        keyword: 'voice notes',
      });
      expect(historyAfterPrune).toHaveLength(2);
      expect(historyAfterPrune.map((h) => h.observedDate)).toEqual(['2026-12-20', '2026-12-28']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('exposes growth learning and ASO rank actions cleanly through bot.control', () => {
    const schema = getCoreCapabilityExecutionSchema('bot.control') as { actions?: Record<string, unknown> };
    expect(schema?.actions?.growth_mode).toBeDefined();
    expect(schema?.actions?.growth_keywords_upsert).toBeDefined();
    expect(schema?.actions?.growth_ranks_record).toBeDefined();
    expect(schema?.actions?.growth_rank_history).toBeDefined();
    expect(schema?.actions?.growth_competitor_keywords).toBeDefined();

    const home = mkdtempSync(join(tmpdir(), 'forge-bot-control-growth-'));
    const parse = (res: ReturnType<typeof executeBotControlAction>) =>
      JSON.parse((res.content[0] as { type: 'text'; text: string }).text);
    try {
      ensureControllerHome(home);
      const modeRes = parse(executeBotControlAction(home, 'growth_mode', {}));
      expect(modeRes.mode).toBe('learn');
      expect(modeRes.allowsExternalMutation).toBe(false);

      const upsertRes = parse(
        executeBotControlAction(home, 'growth_keywords_upsert', {
          scope_id: 'repo_mcp_growth',
          keywords: [{ keyword: 'focus timer', storefront: 'US', cluster: 'productivity' }],
        }),
      );
      expect(upsertRes.upsertedCount).toBe(1);

      const recordRes = parse(
        executeBotControlAction(home, 'growth_ranks_record', {
          scope_id: 'repo_mcp_growth',
          snapshots: [
            { keyword: 'focus timer', storefront: 'US', observed_date: '2026-12-29', app_id: 'comp_x', rank: 2 },
            {
              keyword: 'focus timer',
              storefront: 'US',
              observed_date: '2026-12-29',
              app_id: 'own_app',
              is_own_app: true,
              rank: 11,
            },
          ],
        }),
      );
      expect(recordRes.recordedCount).toBe(2);

      const historyRes = parse(
        executeBotControlAction(home, 'growth_rank_history', {
          scope_id: 'repo_mcp_growth',
          storefront: 'US',
          keyword: 'focus timer',
        }),
      );
      expect(historyRes.history).toHaveLength(1);
      expect(historyRes.history[0].ownRank).toBe(11);

      const compRes = parse(
        executeBotControlAction(home, 'growth_competitor_keywords', {
          scope_id: 'repo_mcp_growth',
          storefront: 'US',
          since_date: '2026-12-01',
        }),
      );
      expect(compRes.competitors[0].appId).toBe('comp_x');
      expect(compRes.competitors[0].keywords[0].ownLatestRank).toBe(11);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('filters Chinese stop bigrams and prunes superseded memories from active recall', () => {
    const terms = cognitiveTerms('我们可以进行推广策略分析，但是需要使用关键词排名');
    expect(terms.has('我们')).toBe(false);
    expect(terms.has('可以')).toBe(false);
    expect(terms.has('进行')).toBe(false);
    expect(terms.has('但是')).toBe(false);
    expect(terms.has('需要')).toBe(false);
    expect(terms.has('使用')).toBe(false);
    expect(terms.has('推广')).toBe(true);
    expect(terms.has('策略')).toBe(true);
    expect(terms.has('关键')).toBe(true);
    expect(terms.has('排名')).toBe(true);

    const home = mkdtempSync(join(tmpdir(), 'forge-cognition-supersede-'));
    try {
      ensureControllerHome(home);
      const scope = { schemaVersion: 1, kind: 'project', id: 'repo_sup' } as const;
      const store = cognitionMemoryStore(home);
      const authority = {
        assertMemoryWrite() {},
        assertEdgeWrite() {},
        evidenceAvailable: () => true,
      };
      const now = '2026-12-30T00:00:00.000Z';

      recordCognitiveMemory(store, authority, {
        id: 'rule_v1',
        scope,
        facets: ['knowledge'],
        canonicalText: '旧版 X 推广策略：多发标签提升曝光',
        concepts: ['x.hashtags'],
        provenance: { sourceKind: 'controller', sourceId: 's1', recordedAt: now, evidenceRefs: ['e1'] },
        confidence: 0.6,
        utility: 0.6,
        tier: 'warm',
        validFrom: now,
        counterEvidenceRefs: [],
      });

      recordCognitiveMemory(store, authority, {
        id: 'rule_v2',
        scope,
        facets: ['knowledge'],
        canonicalText: '新版 X 推广策略：精简标签并用提问开头',
        concepts: ['x.hashtags'],
        provenance: { sourceKind: 'controller', sourceId: 's2', recordedAt: now, evidenceRefs: ['e2'] },
        confidence: 0.85,
        utility: 0.85,
        tier: 'warm',
        validFrom: now,
        supersedesId: 'rule_v1',
        counterEvidenceRefs: [],
      });

      const read = cognitionReadPort(home);
      const byConcept = read.exactByConcept([scope], ['x.hashtags'], 10, now);
      expect(byConcept.map((m) => m.id)).toEqual(['rule_v2']);

      const byLexical = read.lexical([scope], ['推广', '策略'], 10, now);
      expect(byLexical.map((m) => m.id)).toEqual(['rule_v2']);

      const oldIndexCounts = withControlPlaneReadDatabase(home, (db) => {
        const c = db
          .prepare(`SELECT COUNT(*) AS cnt FROM cognition_concept_index WHERE memory_id = 'rule_v1'`)
          .get() as { cnt: number };
        const t = db.prepare(`SELECT COUNT(*) AS cnt FROM cognition_term_index WHERE memory_id = 'rule_v1'`).get() as {
          cnt: number;
        };
        return { concepts: c.cnt, terms: t.cnt };
      });
      expect(oldIndexCounts).toEqual({ concepts: 0, terms: 0 });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('schedules growth-operator into a concurrent zero_build_readonly growth lane for bound published apps', () => {
    const home = mkdtempSync(join(tmpdir(), 'forge-growth-lane-'));
    try {
      ensureControllerHome(home);
      const repoId = 'repo_published_app';
      upsertBotProfile(home, {
        botId: 'mocha',
        name: 'Mocha',
        tier: 'assistant',
        lifecycle: 'pinned',
        roleSummary: 'Primary coordinator assistant',
        systemInstructions: 'Coordinate specialists across products.',
      });
      upsertBotProfile(home, {
        botId: 'product-builder',
        name: 'Product Builder',
        tier: 'specialist',
        parentBotId: 'mocha',
        lifecycle: 'reusable',
        roleSummary: 'Builder',
        systemInstructions: 'Build features.',
      });
      upsertBotProfile(home, {
        botId: 'growth-operator',
        name: 'Growth Operator',
        tier: 'specialist',
        parentBotId: 'mocha',
        lifecycle: 'pinned',
        roleSummary: 'Growth and ASO learning operator',
        systemInstructions: 'Learn viral patterns, track ASO rankings, and publish safely.',
        boundWorkspaceIds: [repoId],
      });
      setBotRepoPolicy(home, {
        repoId,
        stage: 'build',
        defaultBotId: 'product-builder',
        enforcementMode: 'advisory',
      });

      const concurrent = resolveNextBotLaneDispatch(home, repoId, 'Published App', {
        peerLanes: ['implement'],
      });
      expect(concurrent).not.toBeNull();
      expect(concurrent?.lane).toBe('growth');
      expect(concurrent?.botId).toBe('growth-operator');
      expect(concurrent?.resourceProfile).toBe('zero_build_readonly');
      expect(concurrent?.prompt).toContain('growth_ranks_record');
      expect(concurrent?.prompt).toContain('growth_competitor_keywords');

      setBotRepoPolicy(home, {
        repoId,
        stage: 'build',
        defaultBotId: 'growth-operator',
        enforcementMode: 'advisory',
      });
      const primary = resolveNextBotLaneDispatch(home, repoId, 'Growth Hub');
      expect(primary?.lane).toBe('growth');
      expect(primary?.botId).toBe('growth-operator');
      expect(primary?.reason).toBe('primary_growth_lane');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('dispatches repo-less standalone assistant tasks for growth and general assistants', () => {
    const home = mkdtempSync(join(tmpdir(), 'forge-assistant-lane-'));
    try {
      ensureControllerHome(home);
      upsertBotProfile(home, {
        botId: 'mocha',
        name: 'Mocha',
        tier: 'assistant',
        lifecycle: 'pinned',
        roleSummary: 'Primary coordinator assistant',
        systemInstructions: 'Coordinate specialists and standalone assistant tasks.',
      });
      upsertBotProfile(home, {
        botId: 'growth-operator',
        name: 'Growth Operator',
        tier: 'assistant',
        lifecycle: 'pinned',
        roleSummary: 'Cross-product growth assistant',
        systemInstructions: 'Learn and promote across all published products.',
      });
      upsertBotProfile(home, {
        botId: 'research-assistant',
        name: 'Research Assistant',
        tier: 'assistant',
        lifecycle: 'pinned',
        roleSummary: 'General assistant',
        systemInstructions: 'Synthesize notes across topics.',
      });

      const growth = resolveAssistantLaneDispatch(home, 'Cross-Product Growth', 'growth-operator');
      expect(growth?.lane).toBe('growth');
      expect(growth?.resourceProfile).toBe('zero_build_readonly');
      expect(growth?.reason).toBe('standalone_growth_assistant_task');
      expect(growth?.prompt).toContain('learning_feedback');
      expect(growth?.prompt).toContain('targetPhaseId');
      expect(growth?.prompt).toContain('Cross-product growth assistant');
      expect(growth?.prompt).not.toContain('TempoVela');

      const general = resolveAssistantLaneDispatch(home, 'Personal Research', 'research-assistant');
      expect(general?.lane).toBe('assistant');
      expect(general?.resourceProfile).toBe('zero_build_readonly');
      expect(general?.reason).toBe('standalone_assistant_task');
      expect(general?.prompt).toContain('rh_context');

      // Standalone repo-less assistant discovery excludes repo-bound/dev bots and includes repo-less assistants
      const discovered = discoverStandaloneAssistantProjects(home);
      expect(discovered.map((p) => p.botId).sort()).toEqual(['growth-operator', 'research-assistant']);
      expect(discovered.find((p) => p.botId === 'growth-operator')?.repositoryId).toBeUndefined();
      expect(discovered.find((p) => p.botId === 'growth-operator')?.priority).toBe(15);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
