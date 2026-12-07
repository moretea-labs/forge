import { describe, expect, test } from 'bun:test';
import {
  buildQuickContinuationPrompt,
  buildQuickInitialGoalPrompt,
  classifyQuickWorkerRequirement,
  quickGoalStarted,
  stateDigest,
  type QuickWorkerRequirementState,
} from '../../scripts/quick-goal-worker';

const state: QuickWorkerRequirementState = {
  requirementId: 'REQ-QUICK',
  repoId: 'repo-1',
  revision: 3,
  status: 'active',
  state: 'open',
  title: 'Continue implementation',
  outcomeStatement: 'Deliver the implementation and evidence.',
  acceptanceCriteria: ['Implementation complete', 'Focused tests pass'],
  progressSummary: 'First slice landed.',
  remainingWork: ['Finish second slice', 'Run tests'],
  acceptedEvidenceRefs: ['commit:abc'],
  needsAttention: false,
  decision: 'continue',
};

describe('Quick goal worker authority boundary', () => {
  test('only Forge canonical terminal states stop the worker', () => {
    expect(
      classifyQuickWorkerRequirement({
        status: 'done',
        state: 'completed',
        remainingWork: [],
        acceptedEvidenceRefs: ['commit:done'],
      }),
    ).toBe('complete');
    expect(
      classifyQuickWorkerRequirement({
        status: 'done',
        state: 'completed',
        remainingWork: ['still open'],
        acceptedEvidenceRefs: ['commit:partial'],
      }),
    ).toBe('continue');
    expect(
      classifyQuickWorkerRequirement({
        status: 'waiting_for_user',
        state: 'open',
        remainingWork: ['needs decision'],
        acceptedEvidenceRefs: [],
      }),
    ).toBe('blocked');
    expect(
      classifyQuickWorkerRequirement({
        status: 'active',
        state: 'open',
        remainingWork: [],
        acceptedEvidenceRefs: [],
        needsAttention: true,
      }),
    ).toBe('blocked');
    expect(
      classifyQuickWorkerRequirement({
        status: 'cancelled',
        state: 'cancelled',
        remainingWork: [],
        acceptedEvidenceRefs: [],
      }),
    ).toBe('cancelled');
  });

  test('initial goal makes Forge completion authority explicit', () => {
    const prompt = buildQuickInitialGoalPrompt({ repoId: 'repo-1', requirementId: 'REQ-QUICK', state });
    expect(prompt.startsWith('/goal')).toBe(true);
    expect(prompt).toContain('Forge MCP');
    expect(prompt).toContain('idle');
    expect(prompt).toContain('remainingWork');
    expect(prompt).toContain('REQ-QUICK');
  });

  test('continuation refuses to treat an idle round as completion and detects stagnation', () => {
    const prompt = buildQuickContinuationPrompt({
      repoId: 'repo-1',
      requirementId: 'REQ-QUICK',
      state,
      previousState: { ...state },
    });
    expect(prompt.startsWith('/goal')).toBe(true);
    expect(prompt).toContain('idle');
    expect(prompt).toContain('没有变化');
    expect(prompt).toContain('不要只重复分析或总结');
  });

  test('transport recovery continuation tells Quick not to replay unknown effects', () => {
    const prompt = buildQuickContinuationPrompt({
      repoId: 'repo-1',
      requirementId: 'REQ-QUICK',
      state,
      previousState: state,
      transportRecovered: true,
    });
    expect(prompt).toContain('不要重放上一轮未知副作用');
    expect(prompt).toContain('Forge MCP');
  });
  test('recognizes Quick background goal acknowledgment without treating prose completion as authority', () => {
    expect(quickGoalStarted('Goal underway:\ncontinue this requirement')).toBe(true);
    expect(quickGoalStarted('I think this requirement is done')).toBe(false);
  });

  test('canonical digest changes only when Forge progress state changes', () => {
    expect(stateDigest(state)).toBe(stateDigest({ ...state }));
    expect(stateDigest(state)).not.toBe(stateDigest({ ...state, revision: state.revision + 1 }));
    expect(stateDigest(state)).not.toBe(stateDigest({ ...state, remainingWork: ['different'] }));
  });
});
