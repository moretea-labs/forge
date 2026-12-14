import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  executeAscProductionReleaseAction,
  normalizeReleaseTagName,
  requiredAscProductionConfirmationPhrase,
  runDefaultReleaseAutoTag,
} from '../../src/runtime/plugins/app-store-connect-workflows.ts';

function makeTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-asc-autotag-'));
  const run = (args: string[]) => {
    const res = Bun.spawnSync(['git', ...args], { cwd: dir });
    if (res.exitCode !== 0) {
      throw new Error(new TextDecoder().decode(res.stderr));
    }
  };
  run(['init']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'user.name', 'Test User']);
  writeFileSync(join(dir, 'README.md'), '# Test\n');
  run(['add', 'README.md']);
  run(['commit', '-m', 'init']);
  return dir;
}

describe('App Store Connect production release auto-tagging', () => {
  test('normalizes SemVer release tag names', () => {
    expect(normalizeReleaseTagName('1.2')).toBe('v1.2.0');
    expect(normalizeReleaseTagName('v1.2.3')).toBe('v1.2.3');
    expect(() => normalizeReleaseTagName('not-a-version')).toThrow();
  });

  test('supports dry-run preview, real release tagging, and idempotent re-runs', async () => {
    const repo = makeTempGitRepo();
    try {
      const atomicExec = async () => ({ submitted: true });

      const preview = await executeAscProductionReleaseAction(atomicExec, {
        kind: 'submit_for_review',
        versionId: 'ver-123',
        atomicActionId: 'submit_for_review',
        atomicArgs: { review_submission_id: 'sub-1' },
        dryRun: true,
        autoTag: { repoPath: repo, version: '1.2', build: '5', platform: 'macos' },
      });
      expect(preview.autoTag?.ok).toBe(true);
      expect(preview.autoTag?.status).toBe('dry_run');
      expect(preview.autoTag?.tag).toBe('v1.2.0');

      const applied = await executeAscProductionReleaseAction(atomicExec, {
        kind: 'submit_for_review',
        versionId: 'ver-123',
        atomicActionId: 'submit_for_review',
        atomicArgs: { review_submission_id: 'sub-1' },
        dryRun: false,
        confirmProduction: true,
        confirmationPhrase: requiredAscProductionConfirmationPhrase('ver-123'),
        autoTag: { repoPath: repo, version: '1.2', build: '5', platform: 'macos' },
      });
      expect(applied.autoTag?.ok).toBe(true);
      expect(applied.autoTag?.status).toBe('created');
      expect(applied.autoTag?.tag).toBe('v1.2.0');

      const repeat = await runDefaultReleaseAutoTag({
        repoPath: repo,
        version: '1.2',
        build: '5',
        platform: 'macos',
        dryRun: false,
      });
      expect(repeat.ok).toBe(true);
      expect(repeat.status).toBe('already_tagged');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
