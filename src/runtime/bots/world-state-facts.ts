import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BotConductorDecisionRecord } from './conductor-units';
import { resolveRepoRootForBotRun } from './gate-telemetry';

export interface BotDeliveryRealityFacts {
  head?: string;
  dirtyFileCount?: number;
  latestReleaseTag?: string;
  commitsSinceLastReleaseTag?: number;
  daysSinceLastReleaseTag?: number;
  commitsLast24h?: number;
  liveAppStoreVersion?: string;
  appStoreState?: string;
  daysSinceAppStoreRelease?: number;
  launchPromoted?: boolean;
}

export interface BotGrowthRealityFacts {
  readyDraftsCount: number;
  channelsReadyNow: string[];
  externalPostsLast7d: number;
  nurtureActionsLast7d: number;
  pureLearningCount: number;
  publishedExternalCount: number;
  unpromotedLiveProducts: string[];
}

export interface BotWorkflowSelfReviewSignal {
  due: boolean;
  triggers: string[];
  reflectionPrompts: string[];
}

const GIT_TIMEOUT_MS = 1_500;
const DAY_MS = 86_400_000;
const RELEASE_TAG_RE = /^(?:v\d|tf-\d|release[-/])/i;

function readJsonSafe<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function runGitReadOnly(repoRoot: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['--no-optional-locks', ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_TIMEOUT_MS,
    }).trim();
  } catch {
    return null;
  }
}

function daysBetween(isoDate: string | undefined, nowMs: number): number | undefined {
  if (!isoDate) return undefined;
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.max(0, Math.round(((nowMs - parsed) / DAY_MS) * 10) / 10);
}

export function collectDeliveryRealityFacts(
  controllerHome: string,
  repoId: string,
  options: { repoRoot?: string; now?: Date } = {},
): BotDeliveryRealityFacts | undefined {
  const nowMs = (options.now ?? new Date()).getTime();
  const repoRoot = options.repoRoot?.trim() || resolveRepoRootForBotRun(controllerHome, repoId);
  const facts: BotDeliveryRealityFacts = {};

  if (repoRoot && existsSync(join(repoRoot, '.git'))) {
    const head = runGitReadOnly(repoRoot, ['rev-parse', '--short', 'HEAD']);
    if (head) facts.head = head;

    const statusOut = runGitReadOnly(repoRoot, ['status', '--porcelain']);
    if (statusOut !== null) {
      facts.dirtyFileCount = statusOut ? statusOut.split('\n').filter(Boolean).length : 0;
    }

    const recent24h = runGitReadOnly(repoRoot, ['rev-list', '--count', '--since=24.hours.ago', 'HEAD']);
    if (recent24h && /^\d+$/.test(recent24h)) {
      facts.commitsLast24h = Number.parseInt(recent24h, 10);
    }

    const tagsOut = runGitReadOnly(repoRoot, [
      'for-each-ref',
      '--sort=-creatordate',
      '--format=%(refname:short)\t%(creatordate:iso-strict)',
      'refs/tags',
    ]);
    if (tagsOut) {
      const lines = tagsOut.split('\n').filter(Boolean);
      const preferred = lines.find((line) => RELEASE_TAG_RE.test(line.split('\t')[0] || '')) ?? lines[0];
      if (preferred) {
        const [tagName, tagDate] = preferred.split('\t');
        if (tagName) {
          facts.latestReleaseTag = tagName;
          const countOut = runGitReadOnly(repoRoot, ['rev-list', '--count', `${tagName}..HEAD`]);
          if (countOut && /^\d+$/.test(countOut)) {
            facts.commitsSinceLastReleaseTag = Number.parseInt(countOut, 10);
          }
          const tagAge = daysBetween(tagDate, nowMs);
          if (tagAge !== undefined) facts.daysSinceLastReleaseTag = tagAge;
        }
      }
    }
  }

  const portfolio = readJsonSafe<{
    products?: Array<{
      productId?: string;
      repoId?: string;
      ascSnapshot?: {
        liveVersion?: string;
        latestVersion?: string;
        state?: string;
        releaseDate?: string;
        launchPromoted?: boolean;
      };
    }>;
  }>(join(controllerHome, 'ledger', 'portfolio-ledger.json'));

  const matchedProduct = portfolio?.products?.find((p) => p.repoId === repoId);
  if (matchedProduct?.ascSnapshot) {
    const asc = matchedProduct.ascSnapshot;
    if (asc.liveVersion || asc.latestVersion) {
      facts.liveAppStoreVersion = asc.liveVersion || asc.latestVersion;
    }
    if (asc.state) facts.appStoreState = asc.state;
    const ascAge = daysBetween(asc.releaseDate, nowMs);
    if (ascAge !== undefined) facts.daysSinceAppStoreRelease = ascAge;
    if (typeof asc.launchPromoted === 'boolean') facts.launchPromoted = asc.launchPromoted;
  }

  return Object.keys(facts).length > 0 ? facts : undefined;
}

const PURE_LEARNING_CHANNEL_RE = /learn|copywriting_evolution|research|checkpoint_and_evolve|profile_evolution/i;
const EXTERNAL_POST_ACTION_RE = /publish|post|answer|thread/i;
const NURTURE_ACTION_RE = /browse|like|upvote|reply|comment|group_discovery|audit/i;

export function collectGrowthRealityFacts(
  controllerHome: string,
  options: { now?: Date } = {},
): BotGrowthRealityFacts | undefined {
  const nowMs = (options.now ?? new Date()).getTime();
  const sevenDaysAgoMs = nowMs - 7 * DAY_MS;
  const ledgerDir = join(controllerHome, 'ledger');

  const publishQueue = readJsonSafe<{
    counts?: { readyNow?: number };
    channels?: Array<{
      channel?: string;
      loginStatus?: string;
      autoExecuteWhenLoggedIn?: boolean;
      dailyLimit?: number;
      used24h?: number;
      cooldownHoursLeft?: number;
    }>;
  }>(join(ledgerDir, 'publish-queue.json'));

  const nurtureLog = readJsonSafe<{
    entries?: Array<{
      timestamp?: string;
      at?: string;
      action?: string;
      actions?: Array<{ type?: string }>;
    }>;
  }>(join(ledgerDir, 'nurture-log.json'));

  const growthLedger = readJsonSafe<{
    items?: Array<{
      channel?: string;
      status?: string;
    }>;
  }>(join(ledgerDir, 'growth-ledger.json'));

  const portfolio = readJsonSafe<{
    launchSprintQueue?: Array<{ productId?: string }>;
  }>(join(ledgerDir, 'portfolio-ledger.json'));

  if (!publishQueue && !nurtureLog && !growthLedger && !portfolio) {
    return undefined;
  }

  const readyDraftsCount = Number(publishQueue?.counts?.readyNow ?? 0);
  const channelsReadyNow = (publishQueue?.channels ?? [])
    .filter(
      (c) =>
        c.channel &&
        c.autoExecuteWhenLoggedIn === true &&
        (c.loginStatus === 'attached_ready' || c.loginStatus === 'logged_in' || c.loginStatus === 'authenticated') &&
        Number(c.used24h ?? 0) < Number(c.dailyLimit ?? 1) &&
        Number(c.cooldownHoursLeft ?? 0) <= 0,
    )
    .map((c) => c.channel!);

  let externalPostsLast7d = 0;
  let nurtureActionsLast7d = 0;
  for (const entry of nurtureLog?.entries ?? []) {
    const ts = Date.parse(entry.timestamp || entry.at || '');
    if (!Number.isFinite(ts) || ts < sevenDaysAgoMs) continue;
    if (Array.isArray(entry.actions) && entry.actions.length > 0) {
      for (const act of entry.actions) {
        const t = String(act.type || '');
        if (EXTERNAL_POST_ACTION_RE.test(t)) externalPostsLast7d += 1;
        else if (NURTURE_ACTION_RE.test(t)) nurtureActionsLast7d += 1;
      }
    } else if (entry.action) {
      if (EXTERNAL_POST_ACTION_RE.test(entry.action)) externalPostsLast7d += 1;
      else if (NURTURE_ACTION_RE.test(entry.action)) nurtureActionsLast7d += 1;
    }
  }

  let pureLearningCount = 0;
  let publishedExternalCount = 0;
  for (const item of growthLedger?.items ?? []) {
    const status = String(item.status || '');
    const channel = String(item.channel || '');
    if (status === 'published' || status === 'posted' || status === 'live') {
      publishedExternalCount += 1;
    } else if (status === 'completed_learn_and_hypothesize' || PURE_LEARNING_CHANNEL_RE.test(channel)) {
      pureLearningCount += 1;
    }
  }

  const unpromotedLiveProducts = (portfolio?.launchSprintQueue ?? [])
    .map((q) => String(q.productId || '').trim())
    .filter(Boolean);

  return {
    readyDraftsCount,
    channelsReadyNow,
    externalPostsLast7d,
    nurtureActionsLast7d,
    pureLearningCount,
    publishedExternalCount,
    unpromotedLiveProducts,
  };
}

export function evaluateWorkflowSelfReview(input: {
  deliveryFacts?: BotDeliveryRealityFacts;
  growthReality?: BotGrowthRealityFacts;
  recentDecisions: readonly BotConductorDecisionRecord[];
  includeGrowthAudit?: boolean;
}): BotWorkflowSelfReviewSignal {
  const triggers: string[] = [];
  const reflectionPrompts: string[] = [];

  const commitsSinceRelease = input.deliveryFacts?.commitsSinceLastReleaseTag;
  const daysSinceRelease =
    input.deliveryFacts?.daysSinceAppStoreRelease ?? input.deliveryFacts?.daysSinceLastReleaseTag;
  const dirtyCount = input.deliveryFacts?.dirtyFileCount;

  if (
    (commitsSinceRelease !== undefined && commitsSinceRelease >= 25) ||
    (commitsSinceRelease !== undefined &&
      commitsSinceRelease >= 10 &&
      daysSinceRelease !== undefined &&
      daysSinceRelease >= 5)
  ) {
    triggers.push(
      `unreleased_commit_lag:${commitsSinceRelease}_commits_since_${input.deliveryFacts?.latestReleaseTag ?? 'last_release'}`,
    );
    reflectionPrompts.push(
      `Already accumulated ${commitsSinceRelease} unreleased commits${daysSinceRelease !== undefined ? ` (${daysSinceRelease}d since last release)` : ''}. Pause and evaluate whether switching to the release playbook delivers more user value than adding another feature.`,
    );
  }

  if (dirtyCount !== undefined && dirtyCount >= 15) {
    triggers.push(`dirty_tree_backlog:${dirtyCount}_files`);
    reflectionPrompts.push(
      `Working tree has ${dirtyCount} uncommitted files, which blocks clean verification and release convergence. Prioritize converging and committing/cleaning before expanding scope.`,
    );
  }

  const lastFive = input.recentDecisions.slice(0, 5);
  const recentHasRelease = lastFive.some((d) =>
    d.admittedUnits.some((u) => u.lane === 'release' || u.playbookId === 'release'),
  );
  if (lastFive.length >= 5 && !recentHasRelease && commitsSinceRelease !== undefined && commitsSinceRelease >= 20) {
    triggers.push('consecutive_non_shipping_decisions:5');
  }

  const lastFour = input.recentDecisions.slice(0, 4);
  if (lastFour.length >= 4 && lastFour.every((d) => !d.reviewOutcome?.trim())) {
    triggers.push('periodic_workflow_review_interval:4_decisions_without_review');
    reflectionPrompts.push(
      'Periodic workflow self-audit due: inspect whether recent rounds drifted into low-resistance busywork instead of highest-leverage user-visible outcomes, and update your playbooks/profile (evolve_profile / upsert_playbook) or phase choice if needed.',
    );
  }

  if (input.includeGrowthAudit && input.growthReality) {
    const gr = input.growthReality;
    if (gr.pureLearningCount >= 5 && gr.readyDraftsCount >= 3 && gr.externalPostsLast7d < 5) {
      triggers.push(
        `growth_learning_execution_imbalance:learning=${gr.pureLearningCount},readyDrafts=${gr.readyDraftsCount},posts7d=${gr.externalPostsLast7d}`,
      );
      reflectionPrompts.push(
        `Growth has ${gr.readyDraftsCount} ready drafts (channels ready: ${gr.channelsReadyNow.join(', ') || 'check cooldowns'}) and only ${gr.externalPostsLast7d} external posts in 7d vs ${gr.pureLearningCount} internal learning records. Shift from appending JSON research to real channel operations, causal outcome modeling, and reusable scoring/attribution scripts.`,
      );
    }
    if (gr.unpromotedLiveProducts.length > 0) {
      triggers.push(`unpromoted_live_releases:${gr.unpromotedLiveProducts.join(',')}`);
    }
  }

  if (triggers.length > 0 && reflectionPrompts.length === 0) {
    reflectionPrompts.push(
      'Re-audit your current workflow and phase selection against real external outcomes (shipped releases, real user reach, and verified conversion), and evolve playbooks or causal models instead of repeating low-impact routines.',
    );
  }

  return {
    due: triggers.length > 0,
    triggers,
    reflectionPrompts,
  };
}
