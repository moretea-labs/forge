#!/usr/bin/env node
/**
 * Forge Objective Portfolio Facts Collector (Model-Owned Decisions)
 *
 * Collects objective commercial portfolio facts from live Forge ledgers and
 * bot delegation policies so the MODEL (not a hardcoded rule or cron job)
 * can decide cross-product priority, promotion, development, and Forge upgrades.
 *
 * Writes objective snapshot to ~/.forge/controller/ledger/portfolio-signals.json
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const CONTROLLER_HOME = join(homedir(), '.forge', 'controller');

const DISPATCH_ALIASES = {
  avela: ['avela', 'avela-ios-android', 'yaozhunshi'],
  tempovela: ['tempovela', 'pulsemetronomeapp', 'pulse'],
  leafspan: ['leafspan', 'personal-knowledge-system', 'pks'],
  shenbaobao: ['shenbaobao', 'shen-bao-bao', 'touxi-riji-app'],
  shinkokusnap: ['shinkokusnap', 'shinkoku-snap'],
};

function readJson(path, fallback = {}) {
  try {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function daysSince(isoDate, nowMs) {
  if (!isoDate) return null;
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.round(((nowMs - parsed) / 86_400_000) * 10) / 10);
}

function main() {
  const nowMs = Date.now();
  const portfolio = readJson(join(CONTROLLER_HOME, 'ledger', 'portfolio-ledger.json'), { products: [] });
  const publishQueue = readJson(join(CONTROLLER_HOME, 'ledger', 'publish-queue.json'), {});
  const profiles = readJson(join(CONTROLLER_HOME, 'config', 'bots', 'profiles.json'), { repoPolicies: {} });
  const dispatch = readJson(join(CONTROLLER_HOME, 'executor-dispatch-state.json'), {
    sharedConfig: { selectedProjects: [] },
  });
  const selected = new Set((dispatch?.sharedConfig?.selectedProjects || []).map((s) => String(s).toLowerCase()));
  const policies = profiles.repoPolicies || {};

  const products = (portfolio.products || []).map((p) => {
    const asc = p.ascSnapshot || {};
    const git = p.git || {};
    const key = String(p.productId || '').toLowerCase();
    const aliases = DISPATCH_ALIASES[key] || [key];
    const inDispatchPool = [...selected].some((s) => aliases.some((a) => s === a || s.includes(a)));
    const pol = policies[p.repoId] || {};
    return {
      productId: p.productId,
      name: p.name,
      repoId: p.repoId,
      liveVersion: asc.liveVersion || null,
      latestVersion: asc.latestVersion || null,
      appStoreState: asc.state || 'pre_launch',
      releaseDate: asc.releaseDate || null,
      daysSinceRelease: daysSince(asc.releaseDate || git.latestTagDate, nowMs),
      latestTag: git.latestTag || null,
      commitsSinceLatestTag: typeof git.commitsSinceLatestTag === 'number' ? git.commitsSinceLatestTag : null,
      commitsLast24h: typeof git.commitsLast24h === 'number' ? git.commitsLast24h : null,
      dirtyCount: typeof git.dirtyCount === 'number' ? git.dirtyCount : null,
      reviewCount: Number(asc.reviewCount || 0),
      launchPromoted: asc.launchPromoted ?? null,
      delegationMode: pol.delegationEnvelope?.mode || 'unconfigured',
      releasePolicy: pol.releaseSubmitPolicy || 'manual_only',
      inDispatchPool,
    };
  });

  const ssRepoId = 'repo_local_3e861df1da87436b92c2bac0e6bb9ef3';
  if (!products.some((p) => p.repoId === ssRepoId)) {
    const daysToTaxSeason = Math.ceil((Date.parse('2027-02-16T00:00:00+09:00') - nowMs) / 86_400_000);
    const pol = policies[ssRepoId] || {};
    products.push({
      productId: 'shinkokusnap',
      name: 'ShinkokuSnap',
      repoId: ssRepoId,
      liveVersion: null,
      latestVersion: null,
      appStoreState: 'pre_mvp',
      releaseDate: null,
      daysSinceRelease: null,
      latestTag: null,
      commitsSinceLatestTag: null,
      commitsLast24h: null,
      dirtyCount: null,
      reviewCount: 0,
      launchPromoted: false,
      delegationMode: pol.delegationEnvelope?.mode || 'unconfigured',
      releasePolicy: pol.releaseSubmitPolicy || 'manual_only',
      inDispatchPool: selected.has('shinkokusnap'),
      notes: { japanTaxSeasonStart: '2027-02-16', daysUntilStart: daysToTaxSeason },
    });
  }

  const channelsReadyNow = (publishQueue.channels || [])
    .filter(
      (c) =>
        c.autoExecuteWhenLoggedIn &&
        (c.loginStatus === 'attached_ready' || c.loginStatus === 'logged_in') &&
        Number(c.used24h || 0) < Number(c.dailyLimit || 1) &&
        Number(c.cooldownHoursLeft || 0) <= 0,
    )
    .map((c) => c.channel);

  const output = {
    schemaVersion: 2,
    generatedAt: new Date(nowMs).toISOString(),
    decisionAuthority: 'model_owned_no_cron',
    products,
    growthReality: {
      readyDraftsCount: Number(publishQueue?.counts?.readyNow || 0),
      cooldownDraftsCount: Number(publishQueue?.counts?.cooldown || 0),
      channelsReadyNow,
      unpromotedLiveProducts: (portfolio.launchSprintQueue || []).map((q) => q.productId).filter(Boolean),
    },
    forgeSelfEvolution: {
      repoId: 'repo_123b7cf58b6b17b5cbe46a56',
      delegationMode: policies.repo_123b7cf58b6b17b5cbe46a56?.delegationEnvelope?.mode || 'unconfigured',
      upgradeCheckCommand: 'node scripts/forge-auto-upgrade.mjs --status',
      upgradeApplyCommand: 'node scripts/forge-auto-upgrade.mjs --apply',
    },
  };

  const outPath = join(CONTROLLER_HOME, 'ledger', 'portfolio-signals.json');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(output, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(output, null, 2));
}

main();
