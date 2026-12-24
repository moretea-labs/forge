import { describe, expect, it } from 'bun:test';
import {
  buildRepoPolicyView,
  mergeRepoPolicyFields,
  normalizeFocusScopes,
} from '../../src/runtime/bots/repo-policy-helpers';
import type { BotRepoPolicy } from '../../src/runtime/bots/types';

const REPO_ID = 'repo_policy_helpers_edge';
const NOW_ISO = '2026-12-24T13:20:00.000Z';

describe('repo-policy-helpers edge cases', () => {
  it('sanitizes out-of-range persisted existing.wipCap in mergeRepoPolicyFields when input.wipCap is omitted', () => {
    for (const badWipCap of [0, -3, 51, 999, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const existing = {
        repoId: REPO_ID,
        enforcementMode: 'advisory',
        wipCap: badWipCap,
        updatedAt: '2026-12-24T12:00:00.000Z',
      } as unknown as BotRepoPolicy;

      const merged = mergeRepoPolicyFields(existing, {
        repoId: REPO_ID,
        enforcementMode: 'advisory',
        releaseBugIds: [],
        releaseTaskIds: [],
        nowIso: NOW_ISO,
      });

      expect(merged.wipCap).toBeUndefined();
    }
  });

  it('enforces wipCap integer bounds [1, 50] on merge input', () => {
    const minMerged = mergeRepoPolicyFields(undefined, {
      repoId: REPO_ID,
      enforcementMode: 'advisory',
      wipCap: 1,
      releaseBugIds: [],
      releaseTaskIds: [],
      nowIso: NOW_ISO,
    });
    expect(minMerged.wipCap).toBe(1);

    const maxMerged = mergeRepoPolicyFields(minMerged, {
      repoId: REPO_ID,
      enforcementMode: 'advisory',
      wipCap: 50,
      releaseBugIds: [],
      releaseTaskIds: [],
      nowIso: NOW_ISO,
    });
    expect(maxMerged.wipCap).toBe(50);

    for (const invalid of [0, -1, 51, 1.5, Number.NaN]) {
      expect(() =>
        mergeRepoPolicyFields(undefined, {
          repoId: REPO_ID,
          enforcementMode: 'advisory',
          wipCap: invalid,
          releaseBugIds: [],
          releaseTaskIds: [],
          nowIso: NOW_ISO,
        }),
      ).toThrow('BOT_REPO_POLICY_WIP_CAP_INVALID');
    }
  });

  it('clears optional fields when explicit null is passed to mergeRepoPolicyFields', () => {
    const existing: BotRepoPolicy = {
      repoId: REPO_ID,
      enforcementMode: 'strict',
      stage: 'beta_hardening',
      autoTransition: true,
      releaseSubmitPolicy: 'auto_submit_patch',
      focusScopes: ['src/runtime/bots/'],
      wipCap: 10,
      stageDirective: 'tighten beta',
      defaultBotId: 'feature-builder',
      updatedAt: '2026-12-24T12:00:00.000Z',
    };

    const cleared = mergeRepoPolicyFields(existing, {
      repoId: REPO_ID,
      enforcementMode: 'advisory',
      stage: null,
      autoTransition: null,
      releaseSubmitPolicy: null,
      focusScopes: null,
      wipCap: null,
      stageDirective: null,
      releaseBugIds: ['BUG-1'],
      releaseTaskIds: ['TASK-1'],
      nowIso: NOW_ISO,
    });

    expect(cleared.enforcementMode).toBe('advisory');
    expect(cleared.stage).toBeUndefined();
    expect(cleared.autoTransition).toBeUndefined();
    expect(cleared.releaseSubmitPolicy).toBeUndefined();
    expect(cleared.focusScopes).toBeUndefined();
    expect(cleared.wipCap).toBeUndefined();
    expect(cleared.stageDirective).toBeUndefined();
    expect(cleared.releaseRequirementId).toBeUndefined();
    expect(cleared.releaseBugIds).toBeUndefined();
    expect(cleared.releaseTaskIds).toBeUndefined();
    expect(cleared.updatedAt).toBe(NOW_ISO);
  });

  it('sanitizes invalid existing stage, releaseSubmitPolicy, and whitespace stageDirective on merge', () => {
    const corrupted = {
      repoId: REPO_ID,
      enforcementMode: 'advisory',
      stage: 'bogus_stage',
      releaseSubmitPolicy: 'bogus_policy',
      stageDirective: '   \t\n  ',
      focusScopes: ['  apps/desktop-native/  ', '', 'apps/desktop-native/'],
      updatedAt: '2026-12-24T12:00:00.000Z',
    } as unknown as BotRepoPolicy;

    const merged = mergeRepoPolicyFields(corrupted, {
      repoId: REPO_ID,
      enforcementMode: 'advisory',
      releaseBugIds: [],
      releaseTaskIds: [],
      nowIso: NOW_ISO,
    });

    expect(merged.stage).toBeUndefined();
    expect(merged.releaseSubmitPolicy).toBeUndefined();
    expect(merged.stageDirective).toBeUndefined();
    expect(merged.focusScopes).toEqual(['apps/desktop-native/']);
  });

  it('truncates stageDirective to 500 chars and preserves existing updatedAt in buildRepoPolicyView', () => {
    const longDirective = `  ${'x'.repeat(540)}  `;
    const view = buildRepoPolicyView(
      REPO_ID,
      {
        repoId: REPO_ID,
        enforcementMode: 'strict',
        stage: 'release_converge',
        wipCap: 50,
        stageDirective: longDirective,
        releaseRequirementId: 'REQ-REL-1',
        releaseBugIds: ['BUG-1'],
        releaseTaskIds: ['TASK-1'],
        updatedAt: '2026-12-24T10:00:00.000Z',
      },
      NOW_ISO,
    );

    expect(view.wipCap).toBe(50);
    expect(view.stageDirective?.length).toBe(500);
    expect(view.updatedAt).toBe('2026-12-24T10:00:00.000Z');
    expect(view.releaseRequirementId).toBe('REQ-REL-1');
    expect(view.releaseBugIds).toEqual(['BUG-1']);
    expect(view.releaseTaskIds).toEqual(['TASK-1']);
    expect(normalizeFocusScopes(['  a  ', 'b'])).toEqual(['a', 'b']);
  });

  it('rejects out-of-range wipCap in buildRepoPolicyView while accepting 1 and 50', () => {
    const base: BotRepoPolicy = {
      repoId: REPO_ID,
      enforcementMode: 'advisory',
      updatedAt: NOW_ISO,
    };

    expect(buildRepoPolicyView(REPO_ID, { ...base, wipCap: 1 }, NOW_ISO).wipCap).toBe(1);
    expect(buildRepoPolicyView(REPO_ID, { ...base, wipCap: 50 }, NOW_ISO).wipCap).toBe(50);
    expect(buildRepoPolicyView(REPO_ID, { ...base, wipCap: 0 }, NOW_ISO).wipCap).toBeUndefined();
    expect(buildRepoPolicyView(REPO_ID, { ...base, wipCap: 51 }, NOW_ISO).wipCap).toBeUndefined();
    expect(buildRepoPolicyView(REPO_ID, { ...base, wipCap: 1.5 }, NOW_ISO).wipCap).toBeUndefined();
  });
});
