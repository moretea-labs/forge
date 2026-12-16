import { join } from 'path';
import { repositoryControllerRoot } from '../../effects/controller-home';
import { selectRepositoryCheckout } from '../repositories/registry';
import {
  porcelainBranchIdentity,
  splitRepositoryGitStatus,
  type RepositoryGitStatusSnapshot,
} from '../repositories/structured-git';
import type { RepositoryRecord } from '../../core/repository/types';
import { runBoundedGit } from '../execution/thin-harness/async-process';
import { readJsonFile, sanitizeFileComponent, writeJsonAtomic } from '../shared/json-files';

export type GitDeliveryState = 'uncommitted' | 'committed_unpushed' | 'synced' | 'local_only';

export interface GitDeliverySummary {
  branch: string | null;
  head: string | null;
  upstream: string | null;
  dirtyCount: number;
  aheadCount: number;
  behindCount: number;
  deliveryState: GitDeliveryState;
  observedAt: string;
}

export interface RepositoryGitStatusSample extends RepositoryGitStatusSnapshot {
  sampleSource: 'live' | 'daemon-sample';
  sampledBy: 'scheduler' | 'caller';
  aheadCount?: number;
  behindCount?: number;
  dirtyCount?: number;
  deliveryState?: GitDeliveryState;
}

export function parsePorcelainAheadBehind(porcelain: string): { aheadCount: number; behindCount: number } {
  const firstLine = porcelain.split(/\r?\n/, 1)[0] ?? '';
  if (!firstLine.startsWith('## ')) return { aheadCount: 0, behindCount: 0 };
  const bracketMatch = firstLine.match(/\[([^\]]+)\]\s*$/);
  if (!bracketMatch) return { aheadCount: 0, behindCount: 0 };
  const aheadMatch = bracketMatch[1].match(/\bahead\s+(\d+)\b/);
  const behindMatch = bracketMatch[1].match(/\bbehind\s+(\d+)\b/);
  return {
    aheadCount: aheadMatch ? Number.parseInt(aheadMatch[1], 10) : 0,
    behindCount: behindMatch ? Number.parseInt(behindMatch[1], 10) : 0,
  };
}

export function deriveGitDeliverySummary(
  sample: Pick<
    RepositoryGitStatusSample,
    | 'branch'
    | 'head'
    | 'upstream'
    | 'porcelain'
    | 'clean'
    | 'staged'
    | 'unstaged'
    | 'untracked'
    | 'observedAt'
    | 'aheadCount'
    | 'behindCount'
  >,
): GitDeliverySummary {
  const parsed = parsePorcelainAheadBehind(sample.porcelain);
  const aheadCount = sample.aheadCount ?? parsed.aheadCount;
  const behindCount = sample.behindCount ?? parsed.behindCount;
  const dirtyCount = sample.staged.length + sample.unstaged.length + sample.untracked.length;
  const deliveryState: GitDeliveryState =
    !sample.clean || dirtyCount > 0
      ? 'uncommitted'
      : aheadCount > 0
        ? 'committed_unpushed'
        : sample.upstream
          ? 'synced'
          : 'local_only';
  return {
    branch: sample.branch,
    head: sample.head,
    upstream: sample.upstream,
    dirtyCount,
    aheadCount,
    behindCount,
    deliveryState,
    observedAt: sample.observedAt,
  };
}

function samplePath(controllerHome: string, repoId: string, checkoutId: string): string {
  return join(
    repositoryControllerRoot(controllerHome, repoId),
    'projections',
    'git-status',
    `${sanitizeFileComponent(checkoutId)}.json`,
  );
}

const GIT_STATUS_SAMPLE_TIMEOUT_MS = 5_000;
const GIT_STATUS_SAMPLE_MAX_BYTES = 512 * 1024;

async function gitSample(
  repository: RepositoryRecord,
  args: readonly string[],
  maxOutputBytes = GIT_STATUS_SAMPLE_MAX_BYTES,
) {
  return runBoundedGit(repository.canonicalRoot, args, {
    timeoutMs: GIT_STATUS_SAMPLE_TIMEOUT_MS,
    maxOutputBytes,
  });
}

export async function writeRepositoryGitStatusSample(
  controllerHome: string,
  repository: RepositoryRecord,
  sampledBy: RepositoryGitStatusSample['sampledBy'] = 'caller',
): Promise<RepositoryGitStatusSample> {
  const observedAt = new Date().toISOString();
  const [porcelainResult, headResult] = await Promise.all([
    gitSample(repository, [
      'status',
      '--porcelain=v1',
      '--branch',
      '--untracked-files=all',
      '--',
      '.',
      ':(exclude).ai/harness/**',
    ]),
    gitSample(repository, ['rev-parse', '--verify', 'HEAD'], 64 * 1024),
  ]);
  if (!porcelainResult.ok) {
    throw new Error(`GIT_STATUS_SAMPLE_FAILED: ${porcelainResult.stderr || `exit ${porcelainResult.exitCode}`}`);
  }
  const porcelain = porcelainResult.stdout;
  const split = splitRepositoryGitStatus(porcelain);
  // Reuse the live-status parser and layout: only one worktree scan per
  // scheduler sample. Unknown headers still resolve identity through Git.
  let identity = porcelainBranchIdentity(porcelain);
  if (!identity) {
    const [branchResult, upstreamResult] = await Promise.all([
      gitSample(repository, ['branch', '--show-current'], 64 * 1024),
      gitSample(repository, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], 64 * 1024),
    ]);
    identity = {
      branch: branchResult.ok ? branchResult.stdout.trim() || null : null,
      upstream: upstreamResult.ok ? upstreamResult.stdout.trim() || null : null,
    };
  }
  const clean = split.staged.length === 0 && split.unstaged.length === 0 && split.untracked.length === 0;
  const delivery = deriveGitDeliverySummary({
    branch: identity.branch,
    head: headResult.ok && headResult.stdout.trim() ? headResult.stdout.trim() : null,
    upstream: identity.upstream,
    porcelain,
    clean,
    ...split,
    observedAt,
  });
  const sample: RepositoryGitStatusSample = {
    repoId: repository.repoId,
    checkoutId: repository.activeCheckoutId,
    observedAt,
    staleAgeMs: 0,
    sampleSource: sampledBy === 'scheduler' ? 'daemon-sample' : 'live',
    sampledBy,
    branch: identity.branch,
    head: delivery.head,
    upstream: identity.upstream,
    porcelain,
    shortStatus: porcelain,
    ...split,
    clean,
    aheadCount: delivery.aheadCount,
    behindCount: delivery.behindCount,
    dirtyCount: delivery.dirtyCount,
    deliveryState: delivery.deliveryState,
  };
  writeJsonAtomic(samplePath(controllerHome, sample.repoId, sample.checkoutId), sample);
  return sample;
}

export function readRepositoryGitStatusSample(
  controllerHome: string,
  repoId: string,
  checkoutId: string,
): RepositoryGitStatusSample | undefined {
  try {
    const sample = readJsonFile<RepositoryGitStatusSample>(samplePath(controllerHome, repoId, checkoutId));
    const observedMs = Date.parse(sample.observedAt);
    return {
      ...sample,
      staleAgeMs: Number.isFinite(observedMs) ? Math.max(0, Date.now() - observedMs) : Number.POSITIVE_INFINITY,
    };
  } catch {
    return undefined;
  }
}

export async function sampleRepositoryGitStatusForRepositories(
  controllerHome: string,
  repositories: RepositoryRecord[],
): Promise<{ sampled: number; failed: Array<{ repoId: string; checkoutId: string; message: string }> }> {
  const outcomes = await Promise.all(
    repositories.map(async (repository) => {
      try {
        // Scheduler projections consume only the currently selected checkout.
        // Historical/parallel checkouts can be refreshed explicitly when selected;
        // sampling all of them turns stale registry history into Runtime hot-path work.
        await writeRepositoryGitStatusSample(
          controllerHome,
          selectRepositoryCheckout(repository, repository.activeCheckoutId),
          'scheduler',
        );
        return { ok: true as const, repository };
      } catch (error) {
        return {
          ok: false as const,
          repository,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );
  const failed = outcomes
    .filter((outcome): outcome is Extract<(typeof outcomes)[number], { ok: false }> => !outcome.ok)
    .map((outcome) => ({
      repoId: outcome.repository.repoId,
      checkoutId: outcome.repository.activeCheckoutId,
      message: outcome.message,
    }));
  return { sampled: outcomes.length - failed.length, failed };
}
