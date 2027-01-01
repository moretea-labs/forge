import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  admitConductorDecision,
  buildOrchestrationSnapshot,
  collectDeliveryRealityFacts,
  collectGrowthRealityFacts,
  evaluateWorkflowSelfReview,
  setBotRepoPolicy,
  upsertBotProfile,
} from '../../src/runtime/bots';

function runGit(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Forge Test',
      GIT_AUTHOR_EMAIL: 'test@forge.local',
      GIT_COMMITTER_NAME: 'Forge Test',
      GIT_COMMITTER_EMAIL: 'test@forge.local',
    },
  });
}

describe('world-state-facts & periodic workflow self-review', () => {
  test('collects live git release lag, dirty files, growth reality, and triggers self-review signals', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-world-facts-'));
    const home = join(root, 'controller');
    const repoRoot = join(root, 'sample-app');
    mkdirSync(join(home, 'ledger'), { recursive: true });
    mkdirSync(repoRoot, { recursive: true });

    try {
      runGit(repoRoot, ['init', '-b', 'main']);
      writeFileSync(join(repoRoot, 'README.md'), '# Sample\n', 'utf8');
      runGit(repoRoot, ['add', 'README.md']);
      runGit(repoRoot, ['commit', '-m', 'init']);
      runGit(repoRoot, ['tag', 'v1.5.0']);

      for (let i = 1; i <= 26; i += 1) {
        writeFileSync(join(repoRoot, 'CHANGELOG.md'), `line ${i}\n`, 'utf8');
        runGit(repoRoot, ['add', 'CHANGELOG.md']);
        runGit(repoRoot, ['commit', '-m', `feat: slice ${i}`]);
      }

      for (let i = 1; i <= 16; i += 1) {
        writeFileSync(join(repoRoot, `dirty-${i}.txt`), `uncommitted ${i}\n`, 'utf8');
      }

      const repoId = 'repo_sample_leafspan';
      writeFileSync(
        join(home, 'ledger', 'portfolio-ledger.json'),
        JSON.stringify({
          schemaVersion: 1,
          products: [
            {
              productId: 'leafspan',
              repoId,
              git: {
                head: 'abc1234',
                dirtyCount: 16,
                latestTag: 'v1.5.0',
                latestTagDate: '2026-12-26T00:00:00Z',
                commitsSinceLatestTag: 26,
                commitsLast24h: 12,
              },
              ascSnapshot: {
                liveVersion: '1.5',
                state: 'READY_FOR_SALE',
                releaseDate: '2026-12-26T00:00:00Z',
                launchPromoted: false,
              },
            },
          ],
          launchSprintQueue: [{ productId: 'leafspan', version: '1.5' }],
        }),
        'utf8',
      );

      writeFileSync(
        join(home, 'ledger', 'publish-queue.json'),
        JSON.stringify({
          counts: { readyNow: 12 },
          channels: [
            {
              channel: 'xiaohongshu',
              loginStatus: 'attached_ready',
              autoExecuteWhenLoggedIn: true,
              dailyLimit: 1,
              used24h: 0,
              cooldownHoursLeft: 0,
            },
            {
              channel: 'x',
              loginStatus: 'attached_ready',
              autoExecuteWhenLoggedIn: true,
              dailyLimit: 1,
              used24h: 1,
              cooldownHoursLeft: 12,
            },
          ],
        }),
        'utf8',
      );

      const now = new Date('2027-01-01T12:00:00Z');
      writeFileSync(
        join(home, 'ledger', 'nurture-log.json'),
        JSON.stringify({
          entries: [
            {
              timestamp: '2027-01-01T06:00:00Z',
              actions: [
                { channel: 'x', type: 'publish_post_and_reply_link' },
                { channel: 'xiaohongshu', type: 'browse_and_like' },
              ],
            },
          ],
        }),
        'utf8',
      );

      writeFileSync(
        join(home, 'ledger', 'growth-ledger.json'),
        JSON.stringify({
          items: Array.from({ length: 8 }, (_, idx) => ({
            id: `learn-${idx}`,
            channel: 'copywriting_evolution',
            status: 'completed_learn_and_hypothesize',
          })),
        }),
        'utf8',
      );

      const delivery = collectDeliveryRealityFacts(home, repoId, { repoRoot, now });
      expect(delivery).toBeDefined();
      expect(delivery?.latestReleaseTag).toBe('v1.5.0');
      expect(delivery?.commitsSinceLastReleaseTag).toBe(26);
      expect(delivery?.dirtyFileCount).toBe(16);
      expect(delivery?.liveAppStoreVersion).toBe('1.5');
      expect(delivery?.launchPromoted).toBe(false);

      const growth = collectGrowthRealityFacts(home, { now });
      expect(growth).toBeDefined();
      expect(growth?.readyDraftsCount).toBe(12);
      expect(growth?.channelsReadyNow).toEqual(['xiaohongshu']);
      expect(growth?.externalPostsLast7d).toBe(1);
      expect(growth?.nurtureActionsLast7d).toBe(1);
      expect(growth?.pureLearningCount).toBe(8);
      expect(growth?.unpromotedLiveProducts).toEqual(['leafspan']);

      upsertBotProfile(home, {
        botId: 'product-builder',
        expectedRevision: 0,
        tier: 'assistant',
        name: 'Product Builder',
        roleSummary: 'Implements slices',
        systemInstructions: 'Build cleanly',
        metadata: { playbooks: ['implement', 'release'] },
      });

      setBotRepoPolicy(home, {
        repoId,
        enforcementMode: 'strict',
        delegationEnvelope: {
          mode: 'full_delegation',
          maxEffectClass: 'remote_write',
          allowParallelUnits: true,
          maxParallelUnits: 2,
          releasePolicy: 'auto_submit_patch',
          growthPolicy: { allowExternalPublish: true, maxDailyExternalActions: 6 },
        },
      });

      const calmHost = {
        cpuLoadRatio: 0.2,
        freeMemoryRatio: 0.5,
        heavyLocalBusy: false,
        writePressureHigh: false,
        sampledAt: now.toISOString(),
      };

      for (let i = 1; i <= 4; i += 1) {
        admitConductorDecision(home, {
          repoId,
          repoRoot,
          summary: `Round ${i} feature work`,
          units: [{ unitId: `u-${i}`, playbookId: 'implement', rationale: 'feature' }],
          hostPressure: calmHost,
          now: new Date(now.getTime() - (5 - i) * 60_000),
        });
      }

      const snap = buildOrchestrationSnapshot(home, repoId, { repoRoot, now, hostPressure: calmHost });
      expect(snap.deliveryFacts?.commitsSinceLastReleaseTag).toBe(26);
      expect(snap.growthReality?.readyDraftsCount).toBe(12);
      expect(snap.workflowSelfReview?.due).toBe(true);
      expect(snap.workflowSelfReview?.triggers.some((t) => t.startsWith('unreleased_commit_lag:'))).toBe(true);
      expect(snap.workflowSelfReview?.triggers.some((t) => t.startsWith('dirty_tree_backlog:'))).toBe(true);
      expect(snap.workflowSelfReview?.triggers.some((t) => t.startsWith('periodic_workflow_review_interval:'))).toBe(
        true,
      );
      expect(snap.workflowSelfReview?.triggers.some((t) => t.startsWith('growth_learning_execution_imbalance:'))).toBe(
        true,
      );
      expect(snap.autonomyReminders?.some((r) => r.includes('workflowSelfReview'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('workflow self-review stays quiet when delivery is fresh and reviewOutcome was recorded', () => {
    const review = evaluateWorkflowSelfReview({
      deliveryFacts: { commitsSinceLastReleaseTag: 3, daysSinceLastReleaseTag: 1, dirtyFileCount: 0 },
      recentDecisions: [],
    });
    expect(review.due).toBe(false);
    expect(review.triggers).toEqual([]);
  });
});
