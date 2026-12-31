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

function readJson(path, fallback = {}) {
  try {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function main() {
  const portfolio = readJson(join(CONTROLLER_HOME, 'ledger', 'portfolio-ledger.json'), { products: [] });
  const profiles = readJson(join(CONTROLLER_HOME, 'config', 'bots', 'profiles.json'), { repoPolicies: {} });
  const dispatch = readJson(join(CONTROLLER_HOME, 'executor-dispatch-state.json'), { sharedConfig: { selectedProjects: [] } });
  const selected = new Set(dispatch?.sharedConfig?.selectedProjects || []);
  const policies = profiles.repoPolicies || {};

  const products = (portfolio.products || []).map((p) => {
    const asc = p.ascSnapshot || {};
    const key = String(p.productId || '').toLowerCase();
    const inDispatchPool = [...selected].some(
      (s) => s.toLowerCase().includes(key) || key.includes(s.toLowerCase().replace(/-/g, '')),
    );
    const pol = policies[p.repoId] || {};
    return {
      productId: p.productId,
      name: p.name,
      repoId: p.repoId,
      liveVersion: asc.liveVersion || null,
      latestVersion: asc.latestVersion || null,
      appStoreState: asc.state || 'pre_launch',
      releaseDate: asc.releaseDate || null,
      reviewCount: Number(asc.reviewCount || 0),
      launchPromoted: asc.launchPromoted ?? null,
      delegationMode: pol.delegationEnvelope?.mode || 'unconfigured',
      releasePolicy: pol.releaseSubmitPolicy || 'manual_only',
      inDispatchPool,
    };
  });

  const ssRepoId = 'repo_local_3e861df1da87436b92c2bac0e6bb9ef3';
  if (!products.some((p) => p.repoId === ssRepoId)) {
    const daysToTaxSeason = Math.ceil((Date.parse('2027-02-16T00:00:00+09:00') - Date.now()) / 86_400_000);
    const pol = policies[ssRepoId] || {};
    products.push({
      productId: 'shinkokusnap',
      name: 'ShinkokuSnap',
      repoId: ssRepoId,
      liveVersion: null,
      latestVersion: null,
      appStoreState: 'pre_mvp',
      releaseDate: null,
      reviewCount: 0,
      launchPromoted: false,
      delegationMode: pol.delegationEnvelope?.mode || 'unconfigured',
      releasePolicy: pol.releaseSubmitPolicy || 'manual_only',
      inDispatchPool: selected.has('shinkokusnap'),
      notes: { japanTaxSeasonStart: '2027-02-16', daysUntilStart: daysToTaxSeason },
    });
  }

  const output = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    decisionAuthority: 'model_owned_no_cron',
    products,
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
