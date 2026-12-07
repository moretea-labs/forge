import { describe, expect, test } from 'bun:test';
import {
  canSwitchModelSafely,
  recordModelOutcomeEvidence,
  routeModelCandidate,
  type RoutableModelCandidate,
} from '../../src/runtime/autopilot/model-routing';

const CANDIDATES: RoutableModelCandidate[] = [
  {
    providerId: 'provider-a',
    modelId: 'fast-mini',
    protocol: 'responses',
    endpoint: 'https://api.provider-a.test/v1',
    credentialBindingRef: 'cred_a',
    quotaState: 'available',
    availability: 'ready',
    capabilities: {
      coding: { declared: 0.65 },
      reasoning: { declared: 0.6 },
      speed: { declared: 0.95, observed: 0.96, sampleCount: 12 },
      cost: { declared: 0.95 },
      toolUse: { declared: 0.85 },
      vision: false,
      contextWindow: 128_000,
    },
  },
  {
    providerId: 'provider-b',
    modelId: 'deep-coder',
    protocol: 'chat_completions',
    endpoint: 'https://api.provider-b.test/v1',
    credentialBindingRef: 'cred_b',
    quotaState: 'available',
    availability: 'ready',
    capabilities: {
      coding: { declared: 0.95, observed: 0.93, sampleCount: 20 },
      reasoning: { declared: 0.92 },
      speed: { declared: 0.55 },
      cost: { declared: 0.45 },
      toolUse: { declared: 0.95 },
      vision: true,
      contextWindow: 256_000,
    },
  },
];

describe('Intelligent Model Routing (#743)', () => {
  test('enforces precedence, hard constraints, strict pin vs fallback, and simple-work economy', () => {
    const simple = routeModelCandidate({
      workType: 'simple',
      candidates: CANDIDATES,
    });
    expect(simple.selected.modelId).toBe('fast-mini');
    expect(simple.multiModelOrchestrationRequired).toBe(false);

    const coding = routeModelCandidate({
      workType: 'coding',
      candidates: CANDIDATES,
    });
    expect(coding.selected.modelId).toBe('deep-coder');
    expect(coding.precedenceLevel).toBe('auto_policy');

    const oneOff = routeModelCandidate({
      workType: 'coding',
      candidates: CANDIDATES,
      globalPreference: { modelId: 'deep-coder', mode: 'preference' },
      explicitOneOffChoice: { modelId: 'fast-mini', mode: 'strict_pin' },
    });
    expect(oneOff.selected.modelId).toBe('fast-mini');
    expect(oneOff.precedenceLevel).toBe('explicit_one_off');

    expect(() =>
      routeModelCandidate({
        workType: 'coding',
        candidates: CANDIDATES,
        hardConstraints: { requireVision: true },
        explicitOneOffChoice: { modelId: 'fast-mini', mode: 'strict_pin' },
      }),
    ).toThrow('MODEL_ROUTING_PIN_UNSATISFIABLE');

    const fallback = routeModelCandidate({
      workType: 'coding',
      candidates: CANDIDATES,
      hardConstraints: { requireVision: true },
      projectPreference: {
        modelId: 'fast-mini',
        mode: 'preference',
        fallbackModels: [{ modelId: 'deep-coder' }],
      },
    });
    expect(fallback.selected.modelId).toBe('deep-coder');
    expect(fallback.precedenceLevel).toBe('project_preference');
  });

  test('guards safe model switching and updates observed capability evidence from real outcomes', () => {
    expect(canSwitchModelSafely({ atExecutionBoundary: true, hasUnknownExternalEffects: true })).toEqual({
      allowed: false,
      reason: 'UNKNOWN_EXTERNAL_EFFECTS_RECONCILE_REQUIRED',
    });
    expect(canSwitchModelSafely({ atExecutionBoundary: false, hasUnknownExternalEffects: false })).toEqual({
      allowed: false,
      reason: 'NOT_AT_EXECUTION_BOUNDARY',
    });
    expect(canSwitchModelSafely({ atExecutionBoundary: true, hasUnknownExternalEffects: false })).toEqual({
      allowed: true,
    });

    const updated = recordModelOutcomeEvidence({ coding: { declared: 0.7 } }, { dimension: 'coding', score: 0.9 });
    expect(updated.coding).toEqual({ declared: 0.7, observed: 0.9, sampleCount: 1 });
  });
});
