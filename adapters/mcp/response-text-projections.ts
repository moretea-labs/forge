function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function sliceUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return text.slice(0, low);
}

function compactStringList(value: unknown, maxItems: number, maxItemBytes: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .slice(0, maxItems)
    .map((entry) => sliceUtf8(entry, maxItemBytes));
  return out.length > 0 ? out : undefined;
}

/**
 * Compact projection for `rh_inbox` (UserRequest / Handoff list) payloads so
 * >16KB responses keep actionable item summaries instead of collapsing to empty.
 */
export function compactInboxProjection(
  structuredContent: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const data = asRecord(structuredContent.data);
  const rawItems = Array.isArray(data?.items)
    ? data.items
    : Array.isArray(structuredContent.items)
      ? structuredContent.items
      : undefined;
  if (!rawItems) return undefined;
  const isInboxLike = rawItems.some((entry) => {
    const rec = asRecord(entry);
    return Boolean(
      rec &&
        (typeof rec.requestId === 'string' ||
          typeof rec.handoffId === 'string' ||
          typeof rec.actionRequired === 'string'),
    );
  });
  if (!isInboxLike) return undefined;

  const items = rawItems
    .map((entry) => {
      const rec = asRecord(entry);
      if (!rec) return undefined;
      const out: Record<string, unknown> = {};
      for (const key of ['requestId', 'handoffId', 'repoId', 'status', 'actionRequired', 'updatedAt']) {
        if (typeof rec[key] === 'string' && rec[key]) out[key] = rec[key];
      }
      if (typeof rec.title === 'string' && rec.title) out.title = sliceUtf8(rec.title, 120);
      if (typeof rec.summary === 'string' && rec.summary) out.summary = sliceUtf8(rec.summary, 160);
      return Object.keys(out).length > 0 ? out : undefined;
    })
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .slice(0, 30);

  return {
    items,
    itemCount: rawItems.length,
    ...(typeof data?.totalCount === 'number' ? { totalCount: data.totalCount } : {}),
    ...(typeof data?.truncated === 'boolean' ? { truncated: data.truncated } : {}),
    ...(typeof data?.scope === 'string' ? { scope: data.scope } : {}),
  };
}

function compactConductorUnit(entry: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(entry);
  if (!rec) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of ['unitId', 'playbookId', 'workMode', 'lane', 'botId', 'priority', 'status']) {
    if (typeof rec[key] === 'string' && rec[key]) out[key] = rec[key];
  }
  if (typeof rec.requirementId === 'string' || rec.requirementId === null) out.requirementId = rec.requirementId;
  if (typeof rec.rationale === 'string' && rec.rationale) out.rationale = sliceUtf8(rec.rationale, 140);
  const outcome = asRecord(rec.outcome);
  if (outcome && typeof outcome.verdict === 'string') {
    out.outcome = {
      verdict: outcome.verdict,
      ...(typeof outcome.summary === 'string' ? { summary: sliceUtf8(outcome.summary, 140) } : {}),
      ...(typeof outcome.userVisibleValue === 'boolean' ? { userVisibleValue: outcome.userVisibleValue } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function compactConductorSuggestion(value: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(value);
  if (!rec) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of [
    'lane',
    'resourceProfile',
    'botId',
    'source',
    'playbookId',
    'conductorDecisionId',
    'conductorUnitId',
  ]) {
    if (typeof rec[key] === 'string' && rec[key]) out[key] = rec[key];
  }
  if (typeof rec.targetRequirementId === 'string' || rec.targetRequirementId === null) {
    out.targetRequirementId = rec.targetRequirementId;
  }
  if (typeof rec.reason === 'string' && rec.reason) out.reason = sliceUtf8(rec.reason, 180);
  return Object.keys(out).length > 0 ? out : undefined;
}

function compactConductorDecision(entry: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(entry);
  if (!rec || typeof rec.decisionId !== 'string') return undefined;
  const admitted = Array.isArray(rec.admittedUnits)
    ? rec.admittedUnits
        .map((unit) => compactConductorUnit(unit))
        .filter((unit): unit is Record<string, unknown> => Boolean(unit))
        .slice(0, 8)
    : undefined;
  const outcome = asRecord(rec.outcome);
  return {
    decisionId: rec.decisionId,
    ...(typeof rec.decidedAt === 'string' ? { decidedAt: rec.decidedAt } : {}),
    ...(typeof rec.decidedBy === 'string' ? { decidedBy: rec.decidedBy } : {}),
    ...(typeof rec.orchestrationMode === 'string' ? { orchestrationMode: rec.orchestrationMode } : {}),
    ...(typeof rec.summary === 'string' ? { summary: sliceUtf8(rec.summary, 200) } : {}),
    ...(typeof rec.reviewOutcome === 'string' ? { reviewOutcome: sliceUtf8(rec.reviewOutcome, 140) } : {}),
    ...(typeof rec.verdict === 'string' ? { verdict: rec.verdict } : {}),
    ...(admitted && admitted.length > 0 ? { admittedUnits: admitted } : {}),
    ...(typeof rec.admittedCount === 'number' ? { admittedCount: rec.admittedCount } : {}),
    ...(Array.isArray(rec.rejectedUnits) && rec.rejectedUnits.length > 0
      ? { rejectedUnitCount: rec.rejectedUnits.length }
      : typeof rec.rejectedCount === 'number'
        ? { rejectedCount: rec.rejectedCount }
        : {}),
    ...(Array.isArray(rec.escalations) && rec.escalations.length > 0
      ? { escalationCount: rec.escalations.length }
      : {}),
    ...(outcome && typeof outcome.verdict === 'string'
      ? {
          outcome: {
            verdict: outcome.verdict,
            ...(typeof outcome.recordedAt === 'string' ? { recordedAt: outcome.recordedAt } : {}),
            ...(typeof outcome.summary === 'string' ? { summary: sliceUtf8(outcome.summary, 160) } : {}),
            ...(typeof outcome.userVisibleValue === 'boolean' ? { userVisibleValue: outcome.userVisibleValue } : {}),
          },
        }
      : {}),
  };
}

function compactOrchestrationSnapshot(value: unknown): Record<string, unknown> | undefined {
  const snap = asRecord(value);
  if (!snap) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of ['repoId', 'orchestrationMode', 'stage', 'defaultBotId']) {
    if (typeof snap[key] === 'string' && snap[key]) out[key] = snap[key];
  }
  if (typeof snap.stageDirective === 'string' && snap.stageDirective) {
    out.stageDirective = sliceUtf8(snap.stageDirective, 240);
  }
  if (asRecord(snap.releaseFacts)) out.releaseFacts = snap.releaseFacts;
  if (asRecord(snap.funnelSummary)) out.funnelSummary = snap.funnelSummary;
  if (asRecord(snap.hostPressure)) out.hostPressure = snap.hostPressure;
  if (asRecord(snap.outcomeMetrics)) out.outcomeMetrics = snap.outcomeMetrics;
  const envelope = asRecord(snap.delegationEnvelope);
  if (envelope) {
    const compactEnvelope: Record<string, unknown> = {};
    for (const key of [
      'autonomyLevel',
      'maxParallelUnits',
      'expiresAt',
      'source',
      'allowRelease',
      'allowExternalActions',
    ]) {
      if (envelope[key] !== undefined) compactEnvelope[key] = envelope[key];
    }
    if (Array.isArray(envelope.allowedWorkModes))
      compactEnvelope.allowedWorkModes = envelope.allowedWorkModes.slice(0, 12);
    if (Object.keys(compactEnvelope).length > 0) out.delegationEnvelope = compactEnvelope;
  }
  if (Array.isArray(snap.availablePlaybooks)) {
    const playbooks = snap.availablePlaybooks
      .map((entry): Record<string, unknown> | undefined => {
        const rec = asRecord(entry);
        if (!rec || typeof rec.id !== 'string') return undefined;
        return {
          id: rec.id,
          ...(typeof rec.title === 'string' ? { title: sliceUtf8(rec.title, 80) } : {}),
          ...(typeof rec.workMode === 'string' ? { workMode: rec.workMode } : {}),
          ...(typeof rec.effectClass === 'string' ? { effectClass: rec.effectClass } : {}),
          ...(typeof rec.resourceProfile === 'string' ? { resourceProfile: rec.resourceProfile } : {}),
        };
      })
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .slice(0, 20);
    if (playbooks.length > 0) {
      out.availablePlaybooks = playbooks;
      out.availablePlaybookCount = snap.availablePlaybooks.length;
    }
  }
  if (Array.isArray(snap.activeRuns)) {
    const activeRuns = snap.activeRuns
      .map((entry): Record<string, unknown> | undefined => {
        const rec = asRecord(entry);
        if (!rec || typeof rec.runId !== 'string') return undefined;
        return {
          runId: rec.runId,
          ...(typeof rec.botId === 'string' ? { botId: rec.botId } : {}),
          ...(typeof rec.status === 'string' ? { status: rec.status } : {}),
          ...(typeof rec.activePhaseId === 'string' ? { activePhaseId: rec.activePhaseId } : {}),
          ...(typeof rec.activeRequirementId === 'string' || rec.activeRequirementId === null
            ? { activeRequirementId: rec.activeRequirementId }
            : {}),
          ...(typeof rec.phaseTurns === 'number' ? { phaseTurns: rec.phaseTurns } : {}),
          ...(typeof rec.updatedAt === 'string' ? { updatedAt: rec.updatedAt } : {}),
        };
      })
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .slice(0, 10);
    if (activeRuns.length > 0) out.activeRuns = activeRuns;
  }
  if (Array.isArray(snap.topOpenRequirements)) {
    const reqs = snap.topOpenRequirements
      .map((entry): Record<string, unknown> | undefined => {
        const rec = asRecord(entry);
        if (!rec || typeof rec.requirementId !== 'string') return undefined;
        return {
          requirementId: rec.requirementId,
          ...(typeof rec.title === 'string' ? { title: sliceUtf8(rec.title, 120) } : {}),
          ...(typeof rec.status === 'string' ? { status: rec.status } : {}),
          ...(typeof rec.priority === 'string' ? { priority: rec.priority } : {}),
          ...(typeof rec.triageStage === 'string' ? { triageStage: rec.triageStage } : {}),
          ...(typeof rec.remainingWorkCount === 'number' ? { remainingWorkCount: rec.remainingWorkCount } : {}),
        };
      })
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .slice(0, 12);
    if (reqs.length > 0) out.topOpenRequirements = reqs;
  }
  const activePlan = asRecord(snap.activeConductorPlan);
  if (activePlan && typeof activePlan.decisionId === 'string') {
    const admittedUnits = Array.isArray(activePlan.admittedUnits)
      ? activePlan.admittedUnits
          .map((unit) => compactConductorUnit(unit))
          .filter((unit): unit is Record<string, unknown> => Boolean(unit))
          .slice(0, 8)
      : undefined;
    out.activeConductorPlan = {
      decisionId: activePlan.decisionId,
      ...(typeof activePlan.decidedAt === 'string' ? { decidedAt: activePlan.decidedAt } : {}),
      ...(typeof activePlan.summary === 'string' ? { summary: sliceUtf8(activePlan.summary, 200) } : {}),
      ...(admittedUnits && admittedUnits.length > 0 ? { admittedUnits } : {}),
    };
  }
  if (Array.isArray(snap.recentDecisions)) {
    const recent = snap.recentDecisions
      .map((entry) => compactConductorDecision(entry))
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .slice(0, 8);
    if (recent.length > 0) out.recentDecisions = recent;
  }
  const recommendedNext = compactConductorSuggestion(snap.recommendedNext);
  if (recommendedNext) out.recommendedNext = recommendedNext;
  const fallbackSuggestion = compactConductorSuggestion(snap.fallbackSuggestion);
  if (fallbackSuggestion) out.fallbackSuggestion = fallbackSuggestion;
  const staleHints = compactStringList(snap.policyStaleHints, 6, 140);
  if (staleHints) out.policyStaleHints = staleHints;
  const reminders = compactStringList(snap.autonomyReminders, 6, 140);
  if (reminders) out.autonomyReminders = reminders;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Compact projection for `bot.control(orchestration_snapshot | conductor_history)`
 * payloads so >16KB responses keep snapshot state, decisions, and outcomeMetrics.
 */
export function compactBotConductorProjection(
  structuredContent: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const projection: Record<string, unknown> = {};
  const snapshot = compactOrchestrationSnapshot(structuredContent.snapshot);
  if (snapshot) projection.snapshot = snapshot;
  const orchestrationSnapshot = compactOrchestrationSnapshot(structuredContent.orchestrationSnapshot);
  if (orchestrationSnapshot) projection.orchestrationSnapshot = orchestrationSnapshot;
  if (Array.isArray(structuredContent.decisions)) {
    const decisions = structuredContent.decisions
      .map((entry) => compactConductorDecision(entry))
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .slice(0, 20);
    projection.decisions = decisions;
    projection.decisionCount = structuredContent.decisions.length;
  }
  if (asRecord(structuredContent.outcomeMetrics)) {
    projection.outcomeMetrics = structuredContent.outcomeMetrics;
  }
  return Object.keys(projection).length > 0 ? projection : undefined;
}

/**
 * Compact projection for `requirement_list` and `requirement_get` payloads
 * (top-level or `data.*`) preserving canonical fields under budget.
 */
export function compactRequirementsProjection(
  structuredContent: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const data = asRecord(structuredContent.data);
  const rawReqs = Array.isArray(structuredContent.requirements)
    ? structuredContent.requirements
    : Array.isArray(data?.requirements)
      ? data.requirements
      : undefined;
  if (rawReqs) {
    const container = Array.isArray(structuredContent.requirements) ? structuredContent : data!;
    const requirements = rawReqs
      .map((entry) => {
        const rec = asRecord(entry);
        if (!rec) return undefined;
        const id =
          typeof rec.requirementId === 'string' ? rec.requirementId : typeof rec.id === 'string' ? rec.id : undefined;
        if (!id) return undefined;
        const out: Record<string, unknown> = { requirementId: id };
        if (typeof rec.title === 'string' && rec.title) out.title = sliceUtf8(rec.title, 140);
        if (typeof rec.status === 'string' && rec.status) out.status = rec.status;
        else if (typeof rec.state === 'string' && rec.state) out.status = rec.state;
        if (typeof rec.priority === 'string' && rec.priority) out.priority = rec.priority;
        if (typeof rec.triageStage === 'string' && rec.triageStage) out.triageStage = rec.triageStage;
        if (typeof rec.remainingWorkCount === 'number') out.remainingWorkCount = rec.remainingWorkCount;
        if (typeof rec.updatedAt === 'string' && rec.updatedAt) out.updatedAt = rec.updatedAt;
        return out;
      })
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .slice(0, 40);

    return {
      requirements,
      requirementCount: rawReqs.length,
      ...(typeof container.limit === 'number' ? { limit: container.limit } : {}),
      ...(typeof container.offset === 'number' ? { offset: container.offset } : {}),
      ...(typeof container.hasMore === 'boolean' ? { hasMore: container.hasMore } : {}),
      ...(typeof container.requirementsTruncated === 'boolean'
        ? { requirementsTruncated: container.requirementsTruncated }
        : {}),
    };
  }

  const rawReq = asRecord(structuredContent.requirement) ?? asRecord(data?.requirement);
  if (!rawReq) return undefined;
  const id =
    typeof rawReq.requirementId === 'string'
      ? rawReq.requirementId
      : typeof rawReq.id === 'string'
        ? rawReq.id
        : undefined;
  if (!id) return undefined;
  const requirement: Record<string, unknown> = { requirementId: id };
  if (typeof rawReq.title === 'string' && rawReq.title) requirement.title = sliceUtf8(rawReq.title, 200);
  if (typeof rawReq.status === 'string' && rawReq.status) requirement.status = rawReq.status;
  if (typeof rawReq.state === 'string' && rawReq.state) requirement.state = rawReq.state;
  for (const key of ['priority', 'triageStage', 'repoId', 'projectId', 'updatedAt']) {
    if (typeof rawReq[key] === 'string' && rawReq[key]) requirement[key] = rawReq[key];
  }
  for (const key of ['revision', 'specRevision']) {
    if (typeof rawReq[key] === 'number') requirement[key] = rawReq[key];
  }
  if (typeof rawReq.outcomeStatement === 'string' && rawReq.outcomeStatement) {
    requirement.outcomeStatement = sliceUtf8(rawReq.outcomeStatement, 1600);
  }
  if (typeof rawReq.progressSummary === 'string' && rawReq.progressSummary) {
    requirement.progressSummary = sliceUtf8(rawReq.progressSummary, 1000);
  }
  const acceptanceCriteria = compactStringList(rawReq.acceptanceCriteria, 20, 180);
  if (acceptanceCriteria) requirement.acceptanceCriteria = acceptanceCriteria;
  const remainingWork = compactStringList(rawReq.remainingWork, 20, 180);
  if (remainingWork) requirement.remainingWork = remainingWork;
  const acceptedEvidenceRefs = compactStringList(rawReq.acceptedEvidenceRefs, 20, 160);
  if (acceptedEvidenceRefs) requirement.acceptedEvidenceRefs = acceptedEvidenceRefs;
  const requiredDeliveryReferences = compactStringList(rawReq.requiredDeliveryReferences, 12, 160);
  if (requiredDeliveryReferences) requirement.requiredDeliveryReferences = requiredDeliveryReferences;
  const dependsOnRequirementIds = compactStringList(rawReq.dependsOnRequirementIds, 12, 120);
  if (dependsOnRequirementIds) requirement.dependsOnRequirementIds = dependsOnRequirementIds;
  const blockingDependencyIds = compactStringList(rawReq.blockingDependencyIds, 12, 120);
  if (blockingDependencyIds) requirement.blockingDependencyIds = blockingDependencyIds;

  const container = asRecord(structuredContent.requirement) ? structuredContent : data!;
  const ancestry = asRecord(container.ancestry);
  const rootReq = asRecord(ancestry?.rootRequirement);
  const progress = asRecord(container.progress);
  return {
    requirement,
    ...(ancestry
      ? {
          ancestry: {
            ...(typeof ancestry.isRoot === 'boolean' ? { isRoot: ancestry.isRoot } : {}),
            ...(typeof rootReq?.requirementId === 'string' ? { rootRequirementId: rootReq.requirementId } : {}),
          },
        }
      : {}),
    ...(progress && typeof progress.source === 'string'
      ? {
          progress: {
            source: progress.source,
            ...(typeof progress.summary === 'string' && progress.summary
              ? { summary: sliceUtf8(progress.summary, 400) }
              : {}),
            ...(Array.isArray(progress.remainingWork) ? { remainingWorkCount: progress.remainingWork.length } : {}),
            ...(Array.isArray(progress.acceptedEvidenceRefs)
              ? { acceptedEvidenceCount: progress.acceptedEvidenceRefs.length }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * Progressively halves list fields inside `rh_inbox`, `requirement_list`/`requirement_get`,
 * `bot.control` conductor projections, and `rh_context` so tight budgets preserve core items.
 */
export function shrinkStructuredProjectionToBudget(
  baseSummary: Record<string, unknown>,
  projection: Record<string, unknown>,
  effectiveBudget: number,
): string | undefined {
  const tryEncode = (candidate: Record<string, unknown>): string | undefined => {
    const encoded = JSON.stringify({ ...baseSummary, ...candidate });
    return Buffer.byteLength(encoded, 'utf8') <= effectiveBudget ? encoded : undefined;
  };

  for (const key of ['items', 'requirements', 'decisions'] as const) {
    const arr = projection[key];
    if (!Array.isArray(arr) || arr.length === 0) continue;
    let slice = [...arr];
    while (slice.length > 0) {
      slice = slice.slice(0, Math.floor(slice.length / 2));
      if (slice.length === 0) break;
      const encoded = tryEncode({ ...projection, [key]: slice, truncatedSlice: true });
      if (encoded) return encoded;
    }
  }

  for (const snapKey of ['snapshot', 'orchestrationSnapshot'] as const) {
    const snap = asRecord(projection[snapKey]);
    if (!snap) continue;
    const candidateSnap: Record<string, unknown> = { ...snap };
    for (const arrKey of [
      'availablePlaybooks',
      'topOpenRequirements',
      'recentDecisions',
      'activeRuns',
      'policyStaleHints',
      'autonomyReminders',
    ] as const) {
      const arr = candidateSnap[arrKey];
      if (!Array.isArray(arr) || arr.length === 0) continue;
      let slice = [...arr];
      while (slice.length > 0) {
        slice = slice.slice(0, Math.floor(slice.length / 2));
        if (slice.length > 0) candidateSnap[arrKey] = slice;
        else delete candidateSnap[arrKey];
        const encoded = tryEncode({ ...projection, [snapKey]: candidateSnap, truncatedSlice: true });
        if (encoded) return encoded;
      }
    }
    for (const dropKey of [
      'availablePlaybooks',
      'recentDecisions',
      'policyStaleHints',
      'autonomyReminders',
      'fallbackSuggestion',
      'delegationEnvelope',
      'hostPressure',
      'releaseFacts',
      'stageDirective',
      'activeConductorPlan',
      'activeRuns',
      'topOpenRequirements',
    ] as const) {
      if (!(dropKey in candidateSnap)) continue;
      delete candidateSnap[dropKey];
      const encoded = tryEncode({ ...projection, [snapKey]: candidateSnap, truncatedSlice: true });
      if (encoded) return encoded;
    }
  }

  const req = asRecord(projection.requirement);
  if (req) {
    const candidateProj: Record<string, unknown> = { ...projection };
    const candidateReq: Record<string, unknown> = { ...req };
    for (const dropTop of ['ancestry', 'progress'] as const) {
      if (dropTop in candidateProj) {
        delete candidateProj[dropTop];
        const encoded = tryEncode({ ...candidateProj, requirement: candidateReq, truncatedSlice: true });
        if (encoded) return encoded;
      }
    }
    for (const arrKey of [
      'acceptedEvidenceRefs',
      'requiredDeliveryReferences',
      'remainingWork',
      'acceptanceCriteria',
    ] as const) {
      const arr = candidateReq[arrKey];
      if (!Array.isArray(arr) || arr.length === 0) continue;
      let slice = [...arr];
      while (slice.length > 0) {
        slice = slice.slice(0, Math.floor(slice.length / 2));
        if (slice.length > 0) candidateReq[arrKey] = slice;
        else delete candidateReq[arrKey];
        const encoded = tryEncode({ ...candidateProj, requirement: candidateReq, truncatedSlice: true });
        if (encoded) return encoded;
      }
    }
    if (typeof candidateReq.progressSummary === 'string') {
      candidateReq.progressSummary = sliceUtf8(candidateReq.progressSummary, 240);
      const encoded = tryEncode({ ...candidateProj, requirement: candidateReq, truncatedSlice: true });
      if (encoded) return encoded;
      delete candidateReq.progressSummary;
      const encoded2 = tryEncode({ ...candidateProj, requirement: candidateReq, truncatedSlice: true });
      if (encoded2) return encoded2;
    }
    if (typeof candidateReq.outcomeStatement === 'string') {
      const fullOutcome = candidateReq.outcomeStatement;
      for (const limit of [600, 240, 120]) {
        candidateReq.outcomeStatement = sliceUtf8(fullOutcome, limit);
        const encoded = tryEncode({ ...candidateProj, requirement: candidateReq, truncatedSlice: true });
        if (encoded) return encoded;
      }
    }
  }

  const search = asRecord(projection.capabilitySearch);
  if (search && Array.isArray(search.matches) && search.matches.length > 0) {
    let matches = [...search.matches];
    while (matches.length > 0) {
      matches = matches.slice(0, Math.floor(matches.length / 2));
      if (matches.length === 0) break;
      const encoded = tryEncode({
        ...projection,
        capabilitySearch: { ...search, matches, truncatedSlice: true },
      });
      if (encoded) return encoded;
    }
  }

  const lookup = asRecord(projection.capabilityLookup);
  if (lookup) {
    const core = asRecord(lookup.coreCapability);
    if (core && Array.isArray(core.actions) && core.actions.length > 0) {
      let actions = [...core.actions];
      while (actions.length > 0) {
        actions = actions.slice(0, Math.floor(actions.length / 2));
        if (actions.length === 0) break;
        const encoded = tryEncode({
          ...projection,
          capabilityLookup: { ...lookup, coreCapability: { ...core, actions, truncatedSlice: true } },
        });
        if (encoded) return encoded;
      }
      // Last resort for capabilityLookup: keep action names only
      const actionNames = core.actions
        .map((a) => asRecord(a)?.action as string | undefined)
        .filter((name): name is string => Boolean(name));
      if (actionNames.length > 0) {
        const encoded = tryEncode({
          ...projection,
          capabilityLookup: { ...lookup, coreCapability: { ...core, actions: actionNames } },
        });
        if (encoded) return encoded;
      }
    }
  }

  return undefined;
}
