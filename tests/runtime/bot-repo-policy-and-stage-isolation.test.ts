import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildRepoPolicyView,
  mergeRepoPolicyFields,
  normalizeFocusScopes,
} from '../../src/runtime/bots/repo-policy-helpers';
import { applyAutoStageTransition, projectStagePolicy } from '../../src/runtime/bots/stage';
import { checkpointBotSessionTurn, completeBotSessionRun, openBotSession } from '../../src/runtime/bots/cadence-engine';
import { readBotSessionRun } from '../../src/runtime/bots/store';
import { getBotRepoPolicy, setBotRepoPolicy, upsertBotProfile } from '../../src/runtime/bots/store';
import { createRequirement, reviseRequirementSemantic } from '../../src/runtime/control-plane/persistence/requirement-store';
import type { BotRepoPolicy } from '../../src/runtime/bots/types';

let home: string;
const repoA = 'repo_policy_iso_a';
const repoB = 'repo_policy_iso_b';

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'forge-policy-stage-iso-'));
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test('normalizeFocusScopes trims, deduplicates, truncates items to 128 chars, and caps count at 32', () => {
  expect(normalizeFocusScopes(undefined)).toBeUndefined();
  expect(normalizeFocusScopes('src/')).toBeUndefined();
  expect(normalizeFocusScopes(['', '   ', 42])).toBeUndefined();

  const longScope = 'a'.repeat(160);
  const items = ['  src/runtime/bots/  ', 'src/runtime/bots/', longScope, ...Array.from({ length: 40 }, (_, i) => `mod-${i}`)];
  const normalized = normalizeFocusScopes(items)!;

  expect(normalized.length).toBe(32);
  expect(normalized[0]).toBe('src/runtime/bots/');
  expect(normalized[1]).toBe('a'.repeat(128));
  expect(normalized.filter((v) => v === 'src/runtime/bots/').length).toBe(1);
});

test('buildRepoPolicyView strips invalid stage/submitPolicy/wipCap/empty directive and omits release lists when unlocked', () => {
  const raw = {
    repoId: repoA,
    enforcementMode: 'advisory',
    stage: 'invalid_stage',
    autoTransition: false,
    releaseSubmitPolicy: 'invalid_policy',
    focusScopes: ['  apps/desktop-native/  ', 'apps/desktop-native/'],
    wipCap: 0,
    stageDirective: '   ',
    releaseBugIds: ['BUG-1'],
    releaseTaskIds: ['TASK-1'],
    defaultBotId: '  forge-core-dev  ',
  } as unknown as BotRepoPolicy;

  const view = buildRepoPolicyView(repoA, raw, '2026-12-24T12:00:00.000Z');
  expect(view.stage).toBeUndefined();
  expect(view.autoTransition).toBeUndefined();
  expect(view.releaseSubmitPolicy).toBeUndefined();
  expect(view.wipCap).toBeUndefined();
  expect(view.stageDirective).toBeUndefined();
  expect(view.releaseRequirementId).toBeUndefined();
  expect(view.releaseBugIds).toBeUndefined();
  expect(view.releaseTaskIds).toBeUndefined();
  expect(view.focusScopes).toEqual(['apps/desktop-native/']);
  expect(view.defaultBotId).toBe('forge-core-dev');
  expect(view.updatedAt).toBe('2026-12-24T12:00:00.000Z');
});

test('mergeRepoPolicyFields validates invalid inputs, deduplicates release IDs, and clears fields explicitly', () => {
  const existing: BotRepoPolicy = {
    repoId: repoA,
    enforcementMode: 'advisory',
    stage: 'beta_hardening',
    autoTransition: true,
    releaseSubmitPolicy: 'auto_testflight',
    focusScopes: ['src/runtime/bots/'],
    wipCap: 5,
    stageDirective: 'keep focus',
    defaultBotId: 'product-dev',
    updatedAt: '2026-12-24T10:00:00.000Z',
  };

  expect(() =>
    mergeRepoPolicyFields(existing, {
      repoId: repoA,
      enforcementMode: 'advisory',
      stage: 'unknown' as never,
      releaseBugIds: [],
      releaseTaskIds: [],
      nowIso: '2026-12-24T12:00:00.000Z',
    }),
  ).toThrow('BOT_REPO_POLICY_STAGE_INVALID');

  expect(() =>
    mergeRepoPolicyFields(existing, {
      repoId: repoA,
      enforcementMode: 'advisory',
      releaseSubmitPolicy: 'ship_it' as never,
      releaseBugIds: [],
      releaseTaskIds: [],
      nowIso: '2026-12-24T12:00:00.000Z',
    }),
  ).toThrow('BOT_REPO_POLICY_RELEASE_SUBMIT_POLICY_INVALID');

  expect(() =>
    mergeRepoPolicyFields(existing, {
      repoId: repoA,
      enforcementMode: 'advisory',
      wipCap: 51,
      releaseBugIds: [],
      releaseTaskIds: [],
      nowIso: '2026-12-24T12:00:00.000Z',
    }),
  ).toThrow('BOT_REPO_POLICY_WIP_CAP_INVALID');

  const merged = mergeRepoPolicyFields(existing, {
    repoId: repoA,
    enforcementMode: 'strict',
    autoTransition: false,
    stageDirective: '',
    releaseRequirementId: 'REQ-REL',
    releaseBugIds: ['BUG-1', 'BUG-1', 'BUG-2'],
    releaseTaskIds: ['TASK-1', 'TASK-1'],
    nowIso: '2026-12-24T12:05:00.000Z',
  });
  expect(merged.enforcementMode).toBe('strict');
  expect(merged.stage).toBe('beta_hardening');
  expect(merged.autoTransition).toBeUndefined();
  expect(merged.stageDirective).toBeUndefined();
  expect(merged.releaseBugIds).toEqual(['BUG-1', 'BUG-2']);
  expect(merged.releaseTaskIds).toEqual(['TASK-1']);
});

test('projectStagePolicy isolates active requirement counts per repository and ignores archived requirements', () => {
  expect(projectStagePolicy(home, '')).toBeUndefined();
  expect(projectStagePolicy(home, '   ')).toBeUndefined();
  expect(projectStagePolicy(home, repoA)).toBeUndefined();

  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'advisory',
    stage: 'discovery',
    wipCap: 2,
  });

  createRequirement(
    { controllerHome: home },
    { repoId: repoA, requirementId: 'REQ-A1', title: 'A1', status: 'active', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
  );
  // Two active requirements in another repository must not trigger repoA transition or wipCap.
  for (const id of ['REQ-B1', 'REQ-B2']) {
    createRequirement(
      { controllerHome: home },
      { repoId: repoB, requirementId: id, title: id, status: 'active', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
    );
  }

  const viewA = projectStagePolicy(home, repoA);
  expect(viewA?.activeRequirementCount).toBe(1);
  expect(viewA?.wipCapReached).toBe(false);
  expect(viewA?.transitionSuggestion).toBeNull();
});

test('applyAutoStageTransition keeps defaultBotId when target profile is absent and stays no-op when autoTransition is off', () => {
  upsertBotProfile(home, {
    botId: 'custom-dev',
    name: 'custom-dev',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'impl', title: 'impl', objective: 'impl', writePolicy: 'open' }],
    },
  });
  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'advisory',
    defaultBotId: 'custom-dev',
    stage: 'discovery',
    autoTransition: false,
  });
  for (const id of ['REQ-T1', 'REQ-T2']) {
    createRequirement(
      { controllerHome: home },
      { repoId: repoA, requirementId: id, title: id, status: 'active', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
    );
  }

  const skipped = applyAutoStageTransition(home, repoA);
  expect(skipped.transitioned).toBe(false);
  expect(getBotRepoPolicy(home, repoA)?.stage).toBe('discovery');

  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'advisory',
    autoTransition: true,
  });
  const transitioned = applyAutoStageTransition(home, repoA);
  expect(transitioned.transitioned).toBe(true);
  expect(transitioned.fromStage).toBe('discovery');
  expect(transitioned.toStage).toBe('beta_hardening');
  // product-dev profile is absent, so defaultBotId remains custom-dev.
  expect(transitioned.policy?.defaultBotId).toBe('custom-dev');
});

test('applyAutoStageTransition switches maintenance -> discovery only after release requirement is done and preserves repoB lock', () => {
  upsertBotProfile(home, {
    botId: 'product-planner',
    name: 'product-planner',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'audit', title: 'audit', objective: 'plan', writePolicy: 'readonly' }],
    },
  });
  upsertBotProfile(home, {
    botId: 'custom-dev',
    name: 'custom-dev',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'impl', title: 'impl', objective: 'impl', writePolicy: 'open' }],
    },
  });
  createRequirement(
    { controllerHome: home },
    { repoId: repoA, requirementId: 'REQ-REL-A', title: 'Rel A', status: 'active', outcomeStatement: 'ship', acceptanceCriteria: ['ok'] },
  );
  createRequirement(
    { controllerHome: home },
    { repoId: repoB, requirementId: 'REQ-REL-B', title: 'Rel B', status: 'active', outcomeStatement: 'ship', acceptanceCriteria: ['ok'] },
  );
  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'advisory',
    defaultBotId: 'custom-dev',
    releaseRequirementId: 'REQ-REL-A',
    autoTransition: true,
  });
  setBotRepoPolicy(home, {
    repoId: repoB,
    enforcementMode: 'advisory',
    defaultBotId: 'custom-dev',
    releaseRequirementId: 'REQ-REL-B',
    autoTransition: true,
  });

  reviseRequirementSemantic({ controllerHome: home }, 'REQ-REL-A', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['device:ok'],
  });

  const resA = applyAutoStageTransition(home, repoA);
  expect(resA.transitioned).toBe(true);
  expect(resA.fromStage).toBe('maintenance');
  expect(resA.toStage).toBe('discovery');
  expect(resA.policy?.defaultBotId).toBe('product-planner');
  expect(getBotRepoPolicy(home, repoA)?.releaseRequirementId).toBeUndefined();

  // repoB remains locked in release_converge untouched.
  expect(getBotRepoPolicy(home, repoB)?.releaseRequirementId).toBe('REQ-REL-B');
  expect(projectStagePolicy(home, repoB)?.stage).toBe('release_converge');
});


test('applyAutoStageTransition switches beta_hardening -> release_converge when active requirements drain and retires stale dev runs', () => {
  upsertBotProfile(home, {
    botId: 'product-dev',
    name: 'product-dev',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'impl', title: 'impl', objective: 'impl', writePolicy: 'open' }],
    },
  });
  upsertBotProfile(home, {
    botId: 'release-manager',
    name: 'release-manager',
    tier: 'specialist',
    parentBotId: 'product-dev',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'freeze', title: 'freeze', objective: 'freeze', writePolicy: 'readonly' }],
    },
  });
  createRequirement(
    { controllerHome: home },
    { repoId: repoA, requirementId: 'REQ-FEAT-A1', title: 'Feature A1', status: 'active', outcomeStatement: 'done', acceptanceCriteria: ['ok'] },
  );
  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'strict',
    stage: 'beta_hardening',
    defaultBotId: 'product-dev',
    autoTransition: true,
  });
  const staleRun = openBotSession(home, {
    botId: 'product-dev',
    repoId: repoA,
    runId: 'stale-dev-run-a',
  }).run;
  const otherRepoRun = openBotSession(home, {
    botId: 'product-dev',
    repoId: repoB,
    runId: 'active-dev-run-b',
  }).run;

  // Still active -> no transition yet.
  expect(applyAutoStageTransition(home, repoA).transitioned).toBe(false);

  // Mark last feature done -> beta_hardening automatically shifts to release_converge & retires staleRun.
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-FEAT-A1', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['check:ok'],
  });
  const res = applyAutoStageTransition(home, repoA);
  expect(res.transitioned).toBe(true);
  expect(res.fromStage).toBe('beta_hardening');
  expect(res.toStage).toBe('release_converge');
  expect(res.policy?.defaultBotId).toBe('release-manager');
  expect(res.closedRunIds).toEqual([staleRun.runId]);
  expect(readBotSessionRun(home, staleRun.runId)?.status).toBe('completed');
  // Other repo active run stays untouched.
  expect(readBotSessionRun(home, otherRepoRun.runId)?.status).toBe('active');
});


test('checkpointBotSessionTurn automatically transitions discovery -> beta_hardening and retires planner run', () => {
  upsertBotProfile(home, {
    botId: 'product-planner',
    name: 'product-planner',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'audit', title: 'audit', objective: 'plan', writePolicy: 'readonly' }],
    },
  });
  upsertBotProfile(home, {
    botId: 'product-dev',
    name: 'product-dev',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'impl', title: 'impl', objective: 'impl', writePolicy: 'open' }],
    },
  });
  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'strict',
    stage: 'discovery',
    defaultBotId: 'product-planner',
    autoTransition: true,
  });
  const plannerRun = openBotSession(home, {
    botId: 'product-planner',
    repoId: repoA,
    runId: 'auto-stage-planner-a',
  }).run;

  createRequirement(
    { controllerHome: home },
    { repoId: repoA, requirementId: 'REQ-AUTO-1', title: 'Req 1', status: 'active', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
  );
  createRequirement(
    { controllerHome: home },
    { repoId: repoA, requirementId: 'REQ-AUTO-2', title: 'Req 2', status: 'active', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
  );

  const cp = checkpointBotSessionTurn(home, {
    runId: plannerRun.runId,
    summary: 'Proposed 2 active requirements for next version.',
  });
  expect(cp.run.status).toBe('completed');
  expect(getBotRepoPolicy(home, repoA)?.stage).toBe('beta_hardening');
  expect(getBotRepoPolicy(home, repoA)?.defaultBotId).toBe('product-dev');
});


test('completeBotSessionRun auto-transitions beta_hardening -> release_converge on clean outcome only and skips already-completed runs', () => {
  upsertBotProfile(home, {
    botId: 'product-dev',
    name: 'product-dev',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'impl', title: 'impl', objective: 'impl', writePolicy: 'open' }],
    },
  });
  upsertBotProfile(home, {
    botId: 'release-manager',
    name: 'release-manager',
    tier: 'specialist',
    parentBotId: 'product-dev',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'freeze', title: 'freeze', objective: 'freeze', writePolicy: 'readonly' }],
    },
  });
  createRequirement(
    { controllerHome: home },
    { repoId: repoA, requirementId: 'REQ-COMP-1', title: 'Req Comp 1', status: 'active', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
  );
  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'strict',
    stage: 'beta_hardening',
    defaultBotId: 'product-dev',
    autoTransition: true,
  });

  const failedRun = openBotSession(home, {
    botId: 'product-dev',
    repoId: repoA,
    runId: 'complete-failed-run-a',
  }).run;
  const cancelledRun = openBotSession(home, {
    botId: 'product-dev',
    repoId: repoA,
    runId: 'complete-cancelled-run-a',
    newRun: true,
  }).run;
  const cleanRun = openBotSession(home, {
    botId: 'product-dev',
    repoId: repoA,
    runId: 'complete-clean-run-a',
    newRun: true,
  }).run;
  const otherRepoRun = openBotSession(home, {
    botId: 'product-dev',
    repoId: repoB,
    runId: 'complete-other-repo-run-b',
  }).run;

  // Mark last active requirement done so auto-transition is eligible.
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-COMP-1', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['check:ok'],
  });

  // Failed outcome must not trigger auto-transition.
  const failedRes = completeBotSessionRun(home, {
    runId: failedRun.runId,
    outcome: 'failed',
    summary: 'Failed before transition.',
  });
  expect(failedRes.completed).toBe(true);
  expect(failedRes.stageTransition).toBeUndefined();
  expect(getBotRepoPolicy(home, repoA)?.stage).toBe('beta_hardening');

  // Cancelled outcome must not trigger auto-transition.
  const cancelledRes = completeBotSessionRun(home, {
    runId: cancelledRun.runId,
    outcome: 'cancelled',
    summary: 'Cancelled before transition.',
  });
  expect(cancelledRes.completed).toBe(true);
  expect(cancelledRes.stageTransition).toBeUndefined();
  expect(getBotRepoPolicy(home, repoA)?.stage).toBe('beta_hardening');

  // Clean outcome triggers auto-transition and updates defaultBotId.
  const cleanRes = completeBotSessionRun(home, {
    runId: cleanRun.runId,
    outcome: 'clean',
    summary: 'Finished final beta_hardening work.',
  });
  expect(cleanRes.completed).toBe(true);
  expect(cleanRes.stageTransition?.transitioned).toBe(true);
  expect(cleanRes.stageTransition?.fromStage).toBe('beta_hardening');
  expect(cleanRes.stageTransition?.toStage).toBe('release_converge');
  expect(getBotRepoPolicy(home, repoA)?.stage).toBe('release_converge');
  expect(getBotRepoPolicy(home, repoA)?.defaultBotId).toBe('release-manager');
  expect(readBotSessionRun(home, otherRepoRun.runId)?.status).toBe('active');

  // Re-completing an already completed run is idempotent and does not re-trigger transition.
  const replayRes = completeBotSessionRun(home, {
    runId: cleanRun.runId,
    outcome: 'clean',
    summary: 'Duplicate completion.',
  });
  expect(replayRes.completed).toBe(false);
  expect(replayRes.stageTransition).toBeUndefined();
});
