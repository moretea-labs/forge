#!/usr/bin/env node
/**
 * Forge Autonomous Commercial Portfolio Conductor
 *
 * Reads live Forge ledgers + bot delegation policies and produces an objective,
 * deterministic priority ranking across all commercial products so models/bots
 * can autonomously decide what to build, promote, or evolve next without
 * asking for per-action authorization.
 *
 * Writes snapshot to ~/.forge/controller/ledger/portfolio-priority.json
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const CONTROLLER_HOME = join(homedir(), '.forge', 'controller');

function readJson(path, fallback = {}) {
  try {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function scoreProduct(product, repoPolicy, inDispatchPool) {
  const asc = product.ascSnapshot || {};
  const isLive = asc.state === 'READY_FOR_SALE';
  const unpromoted = isLive && asc.launchPromoted === false;
  const reviews = Number(asc.reviewCount || 0);
  const fullDelegation = repoPolicy?.delegationEnvelope?.mode === 'full_delegation';

  let score = 0;
  const reasons = [];
  if (unpromoted) {
    score += 40;
    reasons.push('live_unpromoted_launch_sprint');
  }
  if (reviews > 0) {
    score += 20 + Math.min(reviews * 2, 15);
    reasons.push(`proven_social_proof_${reviews}_reviews`);
  }
  if (isLive) {
    score += 15;
    reasons.push('app_store_ready_for_sale');
  }
  if (inDispatchPool) {
    score += 5;
    reasons.push('in_active_dispatch_pool');
  }
  if (fullDelegation) {
    score += 5;
    reasons.push('full_delegation_active');
  }

  return {
    productId: product.productId,
    name: product.name,
    repoId: product.repoId,
    liveVersion: asc.liveVersion || null,
    state: asc.state || 'pre_launch',
    reviews,
    launchPromoted: Boolean(asc.launchPromoted),
    delegationMode: repoPolicy?.delegationEnvelope?.mode || 'unconfigured',
    releasePolicy: repoPolicy?.releaseSubmitPolicy || 'manual_only',
    inDispatchPool,
    priorityScore: score,
    recommendedFocus: unpromoted
      ? 'growth_and_conversion_sprint'
      : isLive
        ? 'iterate_and_monetize'
        : 'mvp_build_to_launch',
    reasons,
  };
}

function main() {
  const portfolio = readJson(join(CONTROLLER_HOME, 'ledger', 'portfolio-ledger.json'), { products: [] });
  const profiles = readJson(join(CONTROLLER_HOME, 'config', 'bots', 'profiles.json'), { repoPolicies: {} });
  const dispatch = readJson(join(CONTROLLER_HOME, 'executor-dispatch-state.json'), { sharedConfig: { selectedProjects: [] } });
  const selected = new Set(dispatch?.sharedConfig?.selectedProjects || []);
  const policies = profiles.repoPolicies || {};

  const ranked = (portfolio.products || []).map((p) => {
    const key = String(p.productId || '').toLowerCase();
    const inPool = [...selected].some((s) => s.toLowerCase().includes(key) || key.includes(s.toLowerCase().replace(/-/g, '')));
    return scoreProduct(p, policies[p.repoId], inPool);
  });

  // Include ShinkokuSnap seasonal commercial opportunity if not in ASC portfolio-ledger
  const ssRepoId = 'repo_local_3e861df1da87436b92c2bac0e6bb9ef3';
  if (!ranked.some((r) => r.repoId === ssRepoId)) {
    const daysToTaxSeason = Math.ceil((Date.parse('2027-02-16T00:00:00+09:00') - Date.now()) / 86_400_000);
    ranked.push({
      productId: 'shinkokusnap',
      name: 'ShinkokuSnap',
      repoId: ssRepoId,
      liveVersion: null,
      state: 'pre_mvp',
      reviews: 0,
      launchPromoted: false,
      delegationMode: policies[ssRepoId]?.delegationEnvelope?.mode || 'unconfigured',
      releasePolicy: policies[ssRepoId]?.releaseSubmitPolicy || 'manual_only',
      inDispatchPool: selected.has('shinkokusnap'),
      priorityScore: daysToTaxSeason <= 60 ? 55 : 30,
      recommendedFocus: 'seasonal_mvp_sprint_before_2027_02_16',
      reasons: [`days_to_japan_tax_season_${daysToTaxSeason}`, 'in_active_dispatch_pool', 'one_time_season_pass_2980_jpy'],
    });
  }

  ranked.sort((a, b) => b.priorityScore - a.priorityScore);

  const output = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    authority: 'full_delegation_autonomous',
    rankedPortfolio: ranked,
    nextRecommendedAction: ranked[0]
      ? `Prioritize ${ranked[0].name} (${ranked[0].recommendedFocus}, score=${ranked[0].priorityScore})`
      : 'No products found',
  };

  const outPath = join(CONTROLLER_HOME, 'ledger', 'portfolio-priority.json');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(output, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(output, null, 2));
}

main();
