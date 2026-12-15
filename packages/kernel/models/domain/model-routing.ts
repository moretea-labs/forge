export type ModelWireProtocol = 'chat_completions' | 'responses' | 'anthropic_messages' | 'codex_app_server';
export type ModelWorkType = 'simple' | 'coding' | 'review' | 'planning' | 'research' | 'triage';
export type ModelQuotaState = 'available' | 'low' | 'exhausted' | 'unknown';
export type ModelAvailabilityState = 'ready' | 'degraded' | 'offline' | 'unknown';

export type CapabilityEvidenceValue =
  | 'unknown'
  | {
      declared?: number;
      observed?: number;
      sampleCount?: number;
    };

export interface ModelCapabilityProfile {
  reasoning?: CapabilityEvidenceValue;
  planning?: CapabilityEvidenceValue;
  coding?: CapabilityEvidenceValue;
  review?: CapabilityEvidenceValue;
  toolUse?: CapabilityEvidenceValue;
  persistence?: CapabilityEvidenceValue;
  reliability?: CapabilityEvidenceValue;
  vision?: boolean | 'unknown';
  contextWindow?: number | 'unknown';
  speed?: CapabilityEvidenceValue;
  cost?: CapabilityEvidenceValue;
  instructionFollowing?: CapabilityEvidenceValue;
}

export interface RoutableModelCandidate {
  providerId: string;
  modelId: string;
  protocol: ModelWireProtocol;
  endpoint: string;
  credentialBindingRef: string;
  quotaState: ModelQuotaState;
  availability: ModelAvailabilityState;
  capabilities: ModelCapabilityProfile;
}

export interface ModelSelectionDirective {
  providerId?: string;
  modelId: string;
  mode: 'strict_pin' | 'preference';
  fallbackModels?: Array<{ providerId?: string; modelId: string }>;
}

export interface ModelRoutingHardConstraints {
  requireVision?: boolean;
  requireToolUse?: boolean;
  minContextWindow?: number;
  allowedProviderIds?: string[];
  allowExhaustedQuota?: boolean;
  allowDegraded?: boolean;
}

export interface ModelRoutingRequest {
  workType: ModelWorkType;
  candidates: readonly RoutableModelCandidate[];
  hardConstraints?: ModelRoutingHardConstraints;
  explicitOneOffChoice?: ModelSelectionDirective;
  taskPreference?: ModelSelectionDirective;
  projectPreference?: ModelSelectionDirective;
  workTypePreference?: Partial<Record<ModelWorkType, ModelSelectionDirective>>;
  globalPreference?: ModelSelectionDirective;
  autoOptimizeFor?: 'balanced' | 'quality' | 'cost' | 'speed';
}

export type ModelRoutingPrecedenceLevel =
  | 'explicit_one_off'
  | 'task_preference'
  | 'project_preference'
  | 'work_type_preference'
  | 'global_preference'
  | 'auto_policy';

export interface ModelRoutingDecision {
  selected: RoutableModelCandidate;
  precedenceLevel: ModelRoutingPrecedenceLevel;
  selectionMode: 'strict_pin' | 'preference' | 'auto';
  multiModelOrchestrationRequired: false;
  reason: string;
  trace: {
    candidateCount: number;
    eligibleCount: number;
    rejected: Array<{ providerId: string; modelId: string; reason: string }>;
  };
}

function numericCapabilityScore(value: CapabilityEvidenceValue | undefined): number {
  if (!value || value === 'unknown') return 0.5;
  if (typeof value.observed === 'number' && (value.sampleCount ?? 0) > 0) {
    return Math.max(0, Math.min(1, value.observed));
  }
  if (typeof value.declared === 'number') {
    return Math.max(0, Math.min(1, value.declared));
  }
  return 0.5;
}

function candidateMatchesDirective(
  candidate: RoutableModelCandidate,
  directive: { providerId?: string; modelId: string },
): boolean {
  if (candidate.modelId !== directive.modelId) return false;
  if (directive.providerId && candidate.providerId !== directive.providerId) return false;
  return true;
}

function evaluateHardConstraints(
  candidate: RoutableModelCandidate,
  constraints: ModelRoutingHardConstraints = {},
): string | undefined {
  if (!constraints.allowExhaustedQuota && candidate.quotaState === 'exhausted') {
    return 'quota_exhausted';
  }
  if (candidate.availability === 'offline') {
    return 'provider_offline';
  }
  if (!constraints.allowDegraded && candidate.availability === 'degraded') {
    return 'provider_degraded';
  }
  if (
    constraints.allowedProviderIds &&
    constraints.allowedProviderIds.length > 0 &&
    !constraints.allowedProviderIds.includes(candidate.providerId)
  ) {
    return 'provider_not_allowed';
  }
  if (constraints.requireVision && candidate.capabilities.vision !== true) {
    return 'vision_required';
  }
  if (constraints.requireToolUse) {
    const toolScore = numericCapabilityScore(candidate.capabilities.toolUse);
    if (candidate.capabilities.toolUse === 'unknown' || toolScore <= 0) {
      return 'tool_use_required';
    }
  }
  if (
    typeof constraints.minContextWindow === 'number' &&
    (candidate.capabilities.contextWindow === 'unknown' ||
      candidate.capabilities.contextWindow === undefined ||
      candidate.capabilities.contextWindow < constraints.minContextWindow)
  ) {
    return 'context_window_insufficient';
  }
  return undefined;
}

function scoreCandidateForWorkType(
  candidate: RoutableModelCandidate,
  workType: ModelWorkType,
  optimizeFor: ModelRoutingRequest['autoOptimizeFor'] = 'balanced',
): number {
  const cap = candidate.capabilities;
  const quality =
    workType === 'coding'
      ? numericCapabilityScore(cap.coding) * 0.45 +
        numericCapabilityScore(cap.toolUse) * 0.25 +
        numericCapabilityScore(cap.reasoning) * 0.2 +
        numericCapabilityScore(cap.reliability) * 0.1
      : workType === 'review'
        ? numericCapabilityScore(cap.review) * 0.45 +
          numericCapabilityScore(cap.reasoning) * 0.35 +
          numericCapabilityScore(cap.instructionFollowing) * 0.2
        : workType === 'planning'
          ? numericCapabilityScore(cap.planning) * 0.45 +
            numericCapabilityScore(cap.reasoning) * 0.35 +
            numericCapabilityScore(cap.instructionFollowing) * 0.2
          : workType === 'simple'
            ? numericCapabilityScore(cap.speed) * 0.4 +
              numericCapabilityScore(cap.cost) * 0.35 +
              numericCapabilityScore(cap.instructionFollowing) * 0.25
            : numericCapabilityScore(cap.reasoning) * 0.35 +
              numericCapabilityScore(cap.toolUse) * 0.3 +
              numericCapabilityScore(cap.reliability) * 0.2 +
              numericCapabilityScore(cap.speed) * 0.15;

  const speed = numericCapabilityScore(cap.speed);
  const cost = numericCapabilityScore(cap.cost);
  const quotaBonus = candidate.quotaState === 'available' ? 0.05 : candidate.quotaState === 'low' ? -0.05 : 0;

  if (optimizeFor === 'quality') return quality * 0.85 + speed * 0.08 + cost * 0.07 + quotaBonus;
  if (optimizeFor === 'cost') return cost * 0.55 + quality * 0.3 + speed * 0.15 + quotaBonus;
  if (optimizeFor === 'speed') return speed * 0.55 + quality * 0.3 + cost * 0.15 + quotaBonus;
  if (workType === 'simple' || workType === 'triage') {
    return quality * 0.4 + speed * 0.3 + cost * 0.3 + quotaBonus;
  }
  return quality * 0.8 + speed * 0.1 + cost * 0.1 + quotaBonus;
}

export function routeModelCandidate(request: ModelRoutingRequest): ModelRoutingDecision {
  const rejected: Array<{ providerId: string; modelId: string; reason: string }> = [];
  const eligible: RoutableModelCandidate[] = [];

  for (const candidate of request.candidates) {
    const failure = evaluateHardConstraints(candidate, request.hardConstraints);
    if (failure) {
      rejected.push({ providerId: candidate.providerId, modelId: candidate.modelId, reason: failure });
    } else {
      eligible.push(candidate);
    }
  }

  if (eligible.length === 0) {
    throw new Error('MODEL_ROUTING_NO_ELIGIBLE_CANDIDATES');
  }

  const orderedDirectives: Array<{
    level: Exclude<ModelRoutingPrecedenceLevel, 'auto_policy'>;
    directive?: ModelSelectionDirective;
  }> = [
    { level: 'explicit_one_off', directive: request.explicitOneOffChoice },
    { level: 'task_preference', directive: request.taskPreference },
    { level: 'project_preference', directive: request.projectPreference },
    { level: 'work_type_preference', directive: request.workTypePreference?.[request.workType] },
    { level: 'global_preference', directive: request.globalPreference },
  ];

  for (const { level, directive } of orderedDirectives) {
    if (!directive) continue;
    const directMatch = eligible.find((candidate) => candidateMatchesDirective(candidate, directive));
    if (directMatch) {
      return {
        selected: directMatch,
        precedenceLevel: level,
        selectionMode: directive.mode,
        multiModelOrchestrationRequired: false,
        reason: `Selected ${directMatch.providerId}/${directMatch.modelId} via ${level} (${directive.mode}).`,
        trace: {
          candidateCount: request.candidates.length,
          eligibleCount: eligible.length,
          rejected,
        },
      };
    }

    if (directive.mode === 'strict_pin') {
      throw new Error(
        `MODEL_ROUTING_PIN_UNSATISFIABLE: ${directive.providerId ? `${directive.providerId}/` : ''}${directive.modelId} at ${level}`,
      );
    }

    for (const fallback of directive.fallbackModels ?? []) {
      const fallbackMatch = eligible.find((candidate) => candidateMatchesDirective(candidate, fallback));
      if (fallbackMatch) {
        return {
          selected: fallbackMatch,
          precedenceLevel: level,
          selectionMode: 'preference',
          multiModelOrchestrationRequired: false,
          reason: `Preferred model unavailable at ${level}; fell back to ${fallbackMatch.providerId}/${fallbackMatch.modelId}.`,
          trace: {
            candidateCount: request.candidates.length,
            eligibleCount: eligible.length,
            rejected,
          },
        };
      }
    }
  }

  const ranked = [...eligible].sort(
    (left, right) =>
      scoreCandidateForWorkType(right, request.workType, request.autoOptimizeFor) -
        scoreCandidateForWorkType(left, request.workType, request.autoOptimizeFor) ||
      left.providerId.localeCompare(right.providerId) ||
      left.modelId.localeCompare(right.modelId),
  );
  const winner = ranked[0]!;
  return {
    selected: winner,
    precedenceLevel: 'auto_policy',
    selectionMode: 'auto',
    multiModelOrchestrationRequired: false,
    reason: `Auto-routed ${winner.providerId}/${winner.modelId} for workType=${request.workType} (${request.autoOptimizeFor ?? 'balanced'}).`,
    trace: {
      candidateCount: request.candidates.length,
      eligibleCount: eligible.length,
      rejected,
    },
  };
}

export function canSwitchModelSafely(input: { atExecutionBoundary: boolean; hasUnknownExternalEffects: boolean }): {
  allowed: boolean;
  reason?: string;
} {
  if (input.hasUnknownExternalEffects) {
    return { allowed: false, reason: 'UNKNOWN_EXTERNAL_EFFECTS_RECONCILE_REQUIRED' };
  }
  if (!input.atExecutionBoundary) {
    return { allowed: false, reason: 'NOT_AT_EXECUTION_BOUNDARY' };
  }
  return { allowed: true };
}

export function recordModelOutcomeEvidence(
  profile: ModelCapabilityProfile,
  outcome: {
    dimension: 'coding' | 'review' | 'planning' | 'reasoning' | 'speed' | 'cost' | 'reliability';
    score: number;
  },
): ModelCapabilityProfile {
  const boundedScore = Math.max(0, Math.min(1, outcome.score));
  const current = profile[outcome.dimension];
  const prevObserved =
    current && current !== 'unknown' && typeof current.observed === 'number' ? current.observed : undefined;
  const prevCount =
    current && current !== 'unknown' && typeof current.sampleCount === 'number' ? current.sampleCount : 0;
  const nextCount = prevCount + 1;
  const nextObserved =
    prevObserved === undefined ? boundedScore : (prevObserved * prevCount + boundedScore) / nextCount;
  const declared = current && current !== 'unknown' ? current.declared : undefined;
  return {
    ...profile,
    [outcome.dimension]: {
      ...(declared !== undefined ? { declared } : {}),
      observed: Number(nextObserved.toFixed(4)),
      sampleCount: nextCount,
    },
  };
}
