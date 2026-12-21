import { describe, expect, test } from 'bun:test';
import { describeConsoleError, mapHandoffCard, mapPluginCard, summarizeChangedFiles } from '../../src/cli/local-bridge/facade-api';

describe('console i18n key protocol', () => {
  test('describeConsoleError emits stable titleKey, explanationKey, and bounded detailText', () => {
    const err = describeConsoleError('controller_unavailable', '  socket ECONNREFUSED  ');
    expect(err.errorClass).toBe('controller_unavailable');
    expect(err.titleKey).toBe('console.error.controller_unavailable.title');
    expect(err.explanationKey).toBe('console.error.controller_unavailable.explanation');
    expect(err.detailText).toBe('socket ECONNREFUSED');
    expect(err.explanation).toContain('socket ECONNREFUSED');
    expect(err.nextActionKeys).toEqual(err.nextActions.map((_, i) => `console.error.controller_unavailable.nextAction.${i}`));
  });

  test('describeConsoleError normalizes unknown errorClass to unknown_failure keys', () => {
    const err = describeConsoleError('nonexistent_error_code' as never, 'undefined');
    expect(err.titleKey).toBe('console.error.unknown_failure.title');
    expect(err.explanationKey).toBe('console.error.unknown_failure.explanation');
    expect(err.detailText).toBeUndefined();
    expect(err.nextActionKeys).toEqual(err.nextActions.map((_, i) => `console.error.unknown_failure.nextAction.${i}`));
  });

  test('summarizeChangedFiles emits statusLabelKey and parameterized summaryLabelKey', () => {
    const summary = summarizeChangedFiles(['A src/new.ts', 'M src/app.ts', 'D src/old.ts']);
    expect(summary).toBeDefined();
    expect(summary?.summaryLabelKey).toBe('console.diff.summary');
    expect(summary?.summaryLabelParams).toEqual({ total: 3, modified: 1, added: 1, deleted: 1 });
    expect(summary?.files.map((f) => f.statusLabelKey)).toEqual([
      'console.diff.status.added',
      'console.diff.status.modified',
      'console.diff.status.deleted',
    ]);
  });

  test('mapHandoffCard emits decision, severity, and status i18n keys', () => {
    const card = mapHandoffCard({
      id: 'h1',
      title: 'Need approval',
      reason: 'policy',
      summary: 'Run risky command',
      blockingDecision: 'Approve?',
      recommendedDecision: 'Review',
      recommendedContinuationPrompt: 'Continue',
      recommendedPrompt: 'Continue',
      severity: 'blocked',
      status: 'pending',
      creationReason: 'destructive_action_requires_confirmation',
      currentState: { statusSummary: 'Blocked' },
      evidenceRefs: [],
      suggestedNextActions: [],
    } as never);
    expect(card.severityLabelKey).toBe('console.handoff.severity.blocked');
    expect(card.statusLabelKey).toBe('console.handoff.status.pending');
    expect(card.decision.typeLabelKey).toBe('console.handoff.decision.approval_destructive.typeLabel');
    expect(card.decision.necessityExplanationKey).toBe('console.handoff.decision.approval_destructive.necessityExplanation');
    expect(card.decision.primaryActionLabelKey).toBe('console.handoff.decision.approval_destructive.primaryActionLabel');
  });

  test('mapPluginCard emits status, description, nextStep, risk, and confirmation keys', () => {
    const card = mapPluginCard({
      pluginId: 'github',
      displayName: 'GitHub',
      provider: 'github',
      enabled: true,
      health: { ready: true, state: 'ok', errors: [], warnings: [] },
      lifecycle: { state: 'active' },
      capabilities: [],
      actions: [
        {
          actionId: 'list_prs',
          title: 'List PRs',
          risk: 'readonly',
          confirmation: 'none',
          readOnly: true,
        },
      ],
    } as never);
    expect(card.statusLabelKey).toBe('console.plugin.status.ready');
    expect(card.descriptionKey).toBe('console.plugin.actionCount');
    expect(card.descriptionParams).toEqual({ count: 1, provider: 'github' });
    expect(card.nextStepKey).toBe('console.plugin.nextStep.ready');
    expect(card.actions[0]?.riskLabelKey).toBe('console.plugin.risk.readonly');
    expect(card.actions[0]?.confirmationLabelKey).toBe('console.plugin.confirmation.none');
  });
});
