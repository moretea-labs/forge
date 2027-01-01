import {
  compactBotConductorProjection,
  compactInboxProjection,
  compactRequirementsProjection,
  shrinkStructuredProjectionToBudget,
} from './response-text-projections';
import { compactWorkflowControlProjection } from './response-text-workflow-projection';
/** Preserve the intentional text-channel budget when adding response metadata. */
export const MCP_TRUNCATED_TEXT_MESSAGE =
  'Text channel truncated to response budget; use structuredContent or detail APIs.';

export const MCP_TEXT_MIRROR_BUDGET_BYTES = 16 * 1024;
const MCP_TEXT_MIRROR_REFRESH_HEADROOM_BYTES = 1536;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function sliceUtf8Head(text: string, maxBytes: number): string {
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

function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (Buffer.byteLength(text.slice(mid), 'utf8') <= maxBytes) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  return text.slice(high);
}

function excerptUtf8HeadTail(text: string, maxBytes: number, headRatio = 0.6): string {
  if (maxBytes <= 0) return '';
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) return text;
  const marker = `\n... [truncated ${totalBytes} bytes total] ...\n`;
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  if (maxBytes <= markerBytes + 32) {
    return sliceUtf8Head(text, maxBytes);
  }
  const available = maxBytes - markerBytes;
  const clampedRatio = Math.min(0.9, Math.max(0.1, headRatio));
  const headBytes = Math.floor(available * clampedRatio);
  const tailBytes = available - headBytes;
  return `${sliceUtf8Head(text, headBytes)}${marker}${sliceUtf8Tail(text, tailBytes)}`;
}

function compactRepositorySources(value: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(value)) return undefined;
  const projected: Array<Record<string, unknown>> = [];
  for (const entry of value) {
    const source = asRecord(entry);
    if (!source) continue;
    let installations: Array<Record<string, unknown>> | undefined;
    if (Array.isArray(source.installations)) {
      installations = [];
      for (const inst of source.installations) {
        const item = asRecord(inst);
        if (!item) continue;
        installations.push({
          repoId: item.repoId,
          displayName: item.displayName,
          path: item.path,
        });
      }
    }
    projected.push({
      sourceId: source.sourceId,
      displayName: source.displayName,
      ...(installations ? { installations } : {}),
    });
  }
  return projected.length > 0 ? projected : undefined;
}

function compactPluginInventory(structuredContent: Record<string, unknown>): Record<string, unknown> | undefined {
  const outerResult = asRecord(structuredContent.result);
  const innerResult = asRecord(outerResult?.result);
  const container =
    (Array.isArray(innerResult?.plugins) && innerResult) ||
    (Array.isArray(outerResult?.plugins) && outerResult) ||
    (Array.isArray(structuredContent.plugins) && structuredContent) ||
    undefined;
  if (!container || !Array.isArray(container.plugins)) return undefined;
  const plugins: Array<Record<string, unknown>> = [];
  for (const entry of container.plugins) {
    const plugin = asRecord(entry);
    if (!plugin) continue;
    const lifecycle = asRecord(plugin.lifecycle);
    const health = asRecord(plugin.health);
    const readiness = asRecord(plugin.readiness);
    plugins.push({
      pluginId: plugin.pluginId,
      displayName: plugin.displayName,
      kind: plugin.kind,
      enabled: plugin.enabled,
      lifecycleState: lifecycle?.state ?? plugin.lifecycleState,
      healthState: readiness?.failureKind === 'unprobed' ? 'unprobed' : (health?.state ?? plugin.healthState),
      failureKind: readiness?.failureKind,
      actionCount: plugin.actionCount,
    });
  }
  if (plugins.length === 0) return undefined;
  return {
    plugins,
    ...(container.counts !== undefined ? { counts: container.counts } : {}),
  };
}

function compactBoundedTextProjection(
  structuredContent: Record<string, unknown>,
  maxExcerptBytes: number,
): Record<string, unknown> | undefined {
  if (maxExcerptBytes < 256) return undefined;
  const proc = asRecord(structuredContent.process);
  const projection: Record<string, unknown> = {};
  if (typeof structuredContent.path === 'string') projection.path = structuredContent.path;
  if (typeof structuredContent.startLine === 'number') projection.startLine = structuredContent.startLine;
  if (typeof structuredContent.endLine === 'number') projection.endLine = structuredContent.endLine;
  if (typeof structuredContent.totalLines === 'number') projection.totalLines = structuredContent.totalLines;
  const exitCode = typeof structuredContent.exitCode === 'number' ? structuredContent.exitCode : proc?.exitCode;
  if (typeof exitCode === 'number') projection.exitCode = exitCode;
  const ok = typeof structuredContent.ok === 'boolean' ? structuredContent.ok : proc?.ok;
  if (typeof ok === 'boolean') projection.ok = ok;

  const textFields: Array<{ key: string; previewKey: string; bytesKey: string; value?: string }> = [
    { key: 'content', previewKey: 'contentPreview', bytesKey: 'contentBytes' },
    { key: 'stdout', previewKey: 'stdoutPreview', bytesKey: 'stdoutBytes' },
    { key: 'stderr', previewKey: 'stderrPreview', bytesKey: 'stderrBytes' },
    { key: 'output', previewKey: 'outputPreview', bytesKey: 'outputBytes' },
    { key: 'diff', previewKey: 'diffPreview', bytesKey: 'diffBytes' },
  ].map((entry) => {
    const direct = structuredContent[entry.key];
    const nested = proc?.[entry.key];
    const value =
      typeof direct === 'string' && direct.length > 0
        ? direct
        : typeof nested === 'string' && nested.length > 0
          ? nested
          : undefined;
    return { ...entry, value };
  });

  const present = textFields.filter((entry): entry is typeof entry & { value: string } => Boolean(entry.value));
  if (present.length === 0) return undefined;

  const perFieldBudget = Math.max(256, Math.floor(maxExcerptBytes / present.length));
  for (const { key, value, previewKey, bytesKey } of present) {
    projection[bytesKey] = Buffer.byteLength(value, 'utf8');
    // Build/test failures and summaries live at the end of stdout/stderr/output.
    const headRatio = key === 'stdout' || key === 'stderr' || key === 'output' ? 0.3 : 0.6;
    projection[previewKey] = excerptUtf8HeadTail(value, perFieldBudget, headRatio);
  }
  return projection;
}

function compactBotPhase(value: unknown): Record<string, unknown> | undefined {
  const phase = asRecord(value);
  if (!phase) return undefined;
  const exitGate = asRecord(phase.exitGate);
  const projected: Record<string, unknown> = {};
  if (typeof phase.id === 'string') projected.id = phase.id;
  if (typeof phase.title === 'string') projected.title = phase.title;
  if (typeof phase.writePolicy === 'string') projected.writePolicy = phase.writePolicy;
  if (typeof phase.maxTurns === 'number') projected.maxTurns = phase.maxTurns;
  if (exitGate) {
    projected.exitGate = {
      ...(exitGate.requireSelectedRequirement === true ? { requireSelectedRequirement: true } : {}),
      ...(exitGate.requireEvidenceRefs === true ? { requireEvidenceRefs: true } : {}),
      ...(exitGate.requireVerifiedEvidence === true ? { requireVerifiedEvidence: true } : {}),
      ...(Array.isArray(exitGate.requiredArtifactKeys) && exitGate.requiredArtifactKeys.length > 0
        ? { requiredArtifactKeys: exitGate.requiredArtifactKeys }
        : {}),
    };
  }
  return Object.keys(projected).length > 0 ? projected : undefined;
}

function compactBotRun(value: unknown): Record<string, unknown> | undefined {
  const run = asRecord(value);
  if (!run || typeof run.runId !== 'string') return undefined;
  const allowedPaths = Array.isArray(run.allowedPaths)
    ? run.allowedPaths.filter((item): item is string => typeof item === 'string').slice(0, 12)
    : undefined;
  return {
    runId: run.runId,
    ...(typeof run.botId === 'string' ? { botId: run.botId } : {}),
    ...(typeof run.repoId === 'string' ? { repoId: run.repoId } : {}),
    ...(typeof run.status === 'string' ? { status: run.status } : {}),
    ...(typeof run.activePhaseIndex === 'number' ? { activePhaseIndex: run.activePhaseIndex } : {}),
    ...(typeof run.activePhaseId === 'string' ? { activePhaseId: run.activePhaseId } : {}),
    ...(typeof run.writePolicy === 'string' ? { writePolicy: run.writePolicy } : {}),
    ...(run.activeRequirementId !== undefined ? { activeRequirementId: run.activeRequirementId } : {}),
    ...(typeof run.focusTag === 'string' ? { focusTag: run.focusTag } : {}),
    ...(typeof run.totalTurns === 'number' ? { totalTurns: run.totalTurns } : {}),
    ...(typeof run.phaseTurns === 'number' ? { phaseTurns: run.phaseTurns } : {}),
    ...(typeof run.blockedReason === 'string' ? { blockedReason: run.blockedReason } : {}),
    ...(typeof run.outcome === 'string' ? { outcome: run.outcome } : {}),
    ...(typeof run.updatedAt === 'string' ? { updatedAt: run.updatedAt } : {}),
    ...(allowedPaths && allowedPaths.length > 0 ? { allowedPaths } : {}),
  };
}

function compactBotDirective(value: unknown): Record<string, unknown> | undefined {
  const dir = asRecord(value);
  if (!dir || typeof dir.phaseId !== 'string') return undefined;
  const exitGate = compactBotPhase({ exitGate: dir.exitGate })?.exitGate;
  const missingArtifactKeys = Array.isArray(dir.missingArtifactKeys)
    ? dir.missingArtifactKeys.filter((item): item is string => typeof item === 'string').slice(0, 12)
    : undefined;
  const allowedPaths = Array.isArray(dir.allowedPaths)
    ? dir.allowedPaths.filter((item): item is string => typeof item === 'string').slice(0, 12)
    : undefined;
  return {
    phaseId: dir.phaseId,
    ...(dir.release
      ? {
          release: dir.release,
          ...(typeof dir.objective === 'string'
            ? { objective: excerptUtf8HeadTail(dir.objective, 600) }
            : dir.objective !== undefined
              ? { objective: dir.objective }
              : {}),
        }
      : {}),
    ...(typeof dir.phaseIndex === 'number' ? { phaseIndex: dir.phaseIndex } : {}),
    ...(typeof dir.phaseCount === 'number' ? { phaseCount: dir.phaseCount } : {}),
    ...(typeof dir.title === 'string' ? { title: dir.title } : {}),
    ...(typeof dir.writePolicy === 'string' ? { writePolicy: dir.writePolicy } : {}),
    ...(dir.activeRequirementId !== undefined ? { activeRequirementId: dir.activeRequirementId } : {}),
    ...(exitGate ? { exitGate } : {}),
    ...(missingArtifactKeys && missingArtifactKeys.length > 0 ? { missingArtifactKeys } : {}),
    ...(typeof dir.phaseTurns === 'number' ? { phaseTurns: dir.phaseTurns } : {}),
    ...(typeof dir.effectiveMaxTurns === 'number' ? { effectiveMaxTurns: dir.effectiveMaxTurns } : {}),
    ...(typeof dir.remainingTurns === 'number' ? { remainingTurns: dir.remainingTurns } : {}),
    ...(typeof dir.remainingMinutes === 'number' ? { remainingMinutes: dir.remainingMinutes } : {}),
    ...(typeof dir.blockedReason === 'string' ? { blockedReason: dir.blockedReason } : {}),
    ...(dir.deliveryLocked === true ? { deliveryLocked: true } : {}),
    ...(typeof dir.shiftRequired === 'boolean' ? { shiftRequired: dir.shiftRequired } : {}),
    ...(typeof dir.shiftReason === 'string' ? { shiftReason: dir.shiftReason } : {}),
    ...(typeof dir.nextPhaseId === 'string' ? { nextPhaseId: dir.nextPhaseId } : {}),
    ...(typeof dir.nextPhaseTitle === 'string' ? { nextPhaseTitle: dir.nextPhaseTitle } : {}),
    ...(allowedPaths && allowedPaths.length > 0 ? { allowedPaths } : {}),
    ...(asRecord(dir.lastReview) && typeof asRecord(dir.lastReview)!.discoveredIssues === 'string'
      ? {
          lastReview: {
            ...(typeof asRecord(dir.lastReview)!.sourcePhaseId === 'string'
              ? { sourcePhaseId: asRecord(dir.lastReview)!.sourcePhaseId }
              : {}),
            ...(typeof asRecord(dir.lastReview)!.requirementId === 'string' ||
            asRecord(dir.lastReview)!.requirementId === null
              ? { requirementId: asRecord(dir.lastReview)!.requirementId }
              : {}),
            ...(typeof asRecord(dir.lastReview)!.verdict === 'string'
              ? { verdict: excerptUtf8HeadTail(asRecord(dir.lastReview)!.verdict as string, 240) }
              : {}),
            discoveredIssues: excerptUtf8HeadTail(asRecord(dir.lastReview)!.discoveredIssues as string, 600),
          },
        }
      : {}),
  };
}

function compactBotControlProjection(structuredContent: Record<string, unknown>): Record<string, unknown> | undefined {
  const projection: Record<string, unknown> = {};
  if (Array.isArray(structuredContent.runs)) {
    const runs = structuredContent.runs
      .map((entry) => compactBotRun(entry))
      .filter((entry): entry is Record<string, unknown> => Boolean(entry))
      .slice(0, 20);
    if (runs.length > 0) {
      projection.runs = runs;
      projection.runCount = structuredContent.runs.length;
    }
  }
  if (Array.isArray(structuredContent.activeRuns)) {
    const activeRuns = structuredContent.activeRuns
      .map((entry) => compactBotRun(entry))
      .filter((entry): entry is Record<string, unknown> => Boolean(entry))
      .slice(0, 10);
    if (activeRuns.length > 0) {
      projection.activeRuns = activeRuns;
      projection.activeRunCount = structuredContent.activeRuns.length;
    }
  }
  const run = compactBotRun(structuredContent.run);
  if (run) projection.run = run;
  const activePhase = compactBotPhase(structuredContent.activePhase ?? structuredContent.phase);
  if (activePhase) projection.activePhase = activePhase;
  const nextPhase = compactBotPhase(structuredContent.nextPhase);
  if (nextPhase) projection.nextPhase = nextPhase;
  if (typeof structuredContent.botId === 'string') projection.botId = structuredContent.botId;
  if (typeof structuredContent.phaseId === 'string') projection.phaseId = structuredContent.phaseId;
  if (typeof structuredContent.writePolicy === 'string') projection.writePolicy = structuredContent.writePolicy;
  if (typeof structuredContent.shouldShift === 'boolean') projection.shouldShift = structuredContent.shouldShift;
  if (typeof structuredContent.shiftReason === 'string') projection.shiftReason = structuredContent.shiftReason;
  if (
    structuredContent.discoveredIssuesSyncStatus &&
    typeof structuredContent.discoveredIssuesSyncStatus === 'object'
  ) {
    projection.discoveredIssuesSyncStatus = structuredContent.discoveredIssuesSyncStatus;
  }
  if (typeof structuredContent.directive === 'string') {
    projection.directive = excerptUtf8HeadTail(structuredContent.directive, 1200);
  } else {
    const compactDirective = compactBotDirective(structuredContent.directive);
    if (compactDirective) projection.directive = compactDirective;
  }
  if (Array.isArray(structuredContent.reasons) && structuredContent.reasons.length > 0) {
    projection.reasons = structuredContent.reasons.slice(0, 12);
  }
  if (Array.isArray(structuredContent.warnings) && structuredContent.warnings.length > 0) {
    projection.warnings = structuredContent.warnings.slice(0, 12);
  }
  const bot = asRecord(structuredContent.bot);
  if (bot && typeof bot.botId === 'string') {
    const cadence = asRecord(bot.cadencePolicy);
    const phases = Array.isArray(cadence?.phases)
      ? cadence.phases
          .map((p) => {
            const rec = asRecord(p);
            if (!rec || typeof rec.id !== 'string') return undefined;
            const wp = typeof rec.writePolicy === 'string' ? rec.writePolicy : 'scoped';
            return `${rec.id}(${wp})`;
          })
          .filter((p): p is string => Boolean(p))
      : undefined;
    projection.bot = {
      botId: bot.botId,
      ...(typeof bot.name === 'string' ? { name: bot.name } : {}),
      ...(phases && phases.length > 0 ? { phases } : {}),
    };
  }
  const conductor = compactBotConductorProjection(structuredContent);
  if (conductor) Object.assign(projection, conductor);
  return Object.keys(projection).length > 0 ? projection : undefined;
}

function compactActionSchemaSummary(entry: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(entry);
  if (!rec) return undefined;
  const name =
    typeof rec.action === 'string'
      ? rec.action
      : typeof rec.name === 'string'
        ? rec.name
        : typeof rec.id === 'string'
          ? rec.id
          : undefined;
  if (!name) return undefined;
  const argsSchema = asRecord(rec.argumentsSchema ?? rec.inputSchema ?? rec.schema);
  const required = Array.isArray(argsSchema?.required)
    ? argsSchema.required.filter((item): item is string => typeof item === 'string').slice(0, 12)
    : undefined;
  const props = asRecord(argsSchema?.properties);
  const propNames = props ? Object.keys(props).slice(0, 16) : undefined;
  const summary =
    typeof rec.summary === 'string'
      ? excerptUtf8HeadTail(rec.summary, 160, 0.8)
      : typeof rec.description === 'string'
        ? excerptUtf8HeadTail(rec.description, 160, 0.8)
        : undefined;
  return {
    action: name,
    ...(required && required.length > 0 ? { required } : {}),
    ...(propNames && propNames.length > 0 ? { parameters: propNames } : {}),
    ...(summary ? { summary } : {}),
  };
}

function compactExecutionSchema(value: unknown): Record<string, unknown> | undefined {
  const schema = asRecord(value);
  if (!schema) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of ['capabilityId', 'executeWith', 'pluginId', 'actionId', 'serverId', 'toolName', 'schemaLoading']) {
    if (typeof schema[key] === 'string') out[key] = schema[key];
  }
  const actionsRaw = schema.actions;
  if (Array.isArray(actionsRaw) && actionsRaw.length > 0) {
    const actions = actionsRaw
      .map((item) => (typeof item === 'string' ? { action: item } : compactActionSchemaSummary(item)))
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .slice(0, 32);
    if (actions.length > 0) {
      out.actions = actions;
      out.actionCount = actionsRaw.length;
    }
  } else {
    const argsSchema = asRecord(schema.argumentsSchema ?? schema.inputSchema);
    const required = Array.isArray(argsSchema?.required)
      ? argsSchema.required.filter((item): item is string => typeof item === 'string').slice(0, 12)
      : undefined;
    const props = asRecord(argsSchema?.properties);
    const propNames = props ? Object.keys(props).slice(0, 20) : undefined;
    if (required && required.length > 0) out.required = required;
    if (propNames && propNames.length > 0) out.parameters = propNames;
    const actionEnum = asRecord(props?.action)?.enum;
    if (Array.isArray(actionEnum) && actionEnum.length > 0) {
      out.actions = actionEnum.filter((item): item is string => typeof item === 'string').slice(0, 32);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function compactRhContextProjection(structuredContent: Record<string, unknown>): Record<string, unknown> | undefined {
  const data = asRecord(structuredContent.data);
  if (!data) return undefined;
  const lookup = asRecord(data.capabilityLookup);
  if (lookup) {
    const descriptor = asRecord(lookup.descriptor);
    const coreCapability = compactExecutionSchema(lookup.coreCapability);
    const pluginAction = compactExecutionSchema(lookup.pluginAction);
    const externalConnector = compactExecutionSchema(lookup.externalConnector);
    return {
      capabilityLookup: {
        ...(typeof lookup.requestedCapabilityId === 'string'
          ? { requestedCapabilityId: lookup.requestedCapabilityId }
          : {}),
        ...(typeof lookup.found === 'boolean' ? { found: lookup.found } : {}),
        ...(descriptor
          ? {
              descriptor: {
                ...(typeof descriptor.capabilityId === 'string' ? { capabilityId: descriptor.capabilityId } : {}),
                ...(typeof descriptor.title === 'string' ? { title: descriptor.title } : {}),
                ...(typeof descriptor.executeWith === 'string' ? { executeWith: descriptor.executeWith } : {}),
                ...(typeof descriptor.summary === 'string'
                  ? { summary: excerptUtf8HeadTail(descriptor.summary, 200, 0.8) }
                  : {}),
              },
            }
          : {}),
        ...(coreCapability ? { coreCapability } : {}),
        ...(pluginAction ? { pluginAction } : {}),
        ...(externalConnector ? { externalConnector } : {}),
      },
    };
  }
  const search = asRecord(data.capabilitySearch);
  if (search && Array.isArray(search.matches)) {
    const matches = search.matches
      .map((entry) => {
        const m = asRecord(entry);
        if (!m || typeof m.capabilityId !== 'string') return undefined;
        const out: Record<string, unknown> = { capabilityId: m.capabilityId };
        if (typeof m.title === 'string') out.title = m.title;
        if (typeof m.executeWith === 'string') out.executeWith = m.executeWith;
        if (typeof m.summary === 'string') out.summary = excerptUtf8HeadTail(m.summary, 140, 0.8);
        return out;
      })
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .slice(0, 20);
    if (matches.length > 0) {
      return {
        capabilitySearch: {
          ...(typeof search.query === 'string' ? { query: search.query } : {}),
          matches,
          matchCount: search.matches.length,
        },
      };
    }
  }
  return undefined;
}

function compactTruncatedProjection(
  structuredContent: Record<string, unknown>,
  maxExcerptBytes: number,
): Record<string, unknown> {
  const sources = compactRepositorySources(structuredContent.sources);
  if (sources) {
    return {
      sources,
      ...(typeof structuredContent.sourceCount === 'number' ? { sourceCount: structuredContent.sourceCount } : {}),
      ...(typeof structuredContent.repositoryCount === 'number'
        ? { repositoryCount: structuredContent.repositoryCount }
        : {}),
    };
  }
  const pluginInventory = compactPluginInventory(structuredContent);
  if (pluginInventory) return pluginInventory;
  const botControl = compactBotControlProjection(structuredContent);
  if (botControl) return botControl;
  const rhContext = compactRhContextProjection(structuredContent);
  if (rhContext) return rhContext;
  const inbox = compactInboxProjection(structuredContent);
  if (inbox) return inbox;
  const requirements = compactRequirementsProjection(structuredContent);
  if (requirements) return requirements;
  const workflowControl = compactWorkflowControlProjection(structuredContent);
  if (workflowControl) return workflowControl;
  const boundedText = compactBoundedTextProjection(structuredContent, maxExcerptBytes);
  if (boundedText) return boundedText;
  return {};
}

function shrinkBotRunSlicesToBudget(
  baseSummary: Record<string, unknown>,
  projection: Record<string, unknown>,
  effectiveBudget: number,
): string | undefined {
  const candidate: Record<string, unknown> = { ...projection };
  const tryEncode = (): string | undefined => {
    if (Object.keys(candidate).length === 0) return undefined;
    const encoded = JSON.stringify({ ...baseSummary, ...candidate });
    return Buffer.byteLength(encoded, 'utf8') <= effectiveBudget ? encoded : undefined;
  };
  const hasRuns = Array.isArray(projection.runs);
  const hasActiveRuns = Array.isArray(projection.activeRuns);
  let runs = hasRuns ? [...(projection.runs as unknown[])] : [];
  let activeRuns = hasActiveRuns ? [...(projection.activeRuns as unknown[])] : [];
  while (runs.length > 0 || activeRuns.length > 0) {
    if (runs.length >= activeRuns.length && runs.length > 0) {
      runs = runs.slice(0, Math.floor(runs.length / 2));
    } else if (activeRuns.length > 0) {
      activeRuns = activeRuns.slice(0, Math.floor(activeRuns.length / 2));
    }
    if (hasRuns) {
      if (runs.length > 0) candidate.runs = runs;
      else delete candidate.runs;
    }
    if (hasActiveRuns) {
      if (activeRuns.length > 0) candidate.activeRuns = activeRuns;
      else delete candidate.activeRuns;
    }
    const encoded = tryEncode();
    if (encoded) return encoded;
  }
  // Progressively shed secondary metadata so single-directive / bot payloads survive tight budgets.
  for (const key of ['warnings', 'reasons', 'bot', 'activePhase', 'nextPhase']) {
    if (!(key in candidate)) continue;
    delete candidate[key];
    const encoded = tryEncode();
    if (encoded) return encoded;
  }
  if (typeof candidate.directive === 'string') {
    candidate.directive = excerptUtf8HeadTail(candidate.directive, 400);
    const encoded = tryEncode();
    if (encoded) return encoded;
  } else {
    const dir = asRecord(candidate.directive);
    if (dir) {
      const nextDir: Record<string, unknown> = { ...dir };
      for (const key of ['allowedPaths', 'missingArtifactKeys', 'objective', 'release', 'blockedReason', 'title']) {
        if (!(key in nextDir)) continue;
        delete nextDir[key];
        candidate.directive = nextDir;
        const encoded = tryEncode();
        if (encoded) return encoded;
      }
    }
  }
  return undefined;
}

export function budgetMcpTextMirror(
  text: string,
  structuredContent: Record<string, unknown>,
  isError = false,
  budgetBytes = MCP_TEXT_MIRROR_BUDGET_BYTES,
): string {
  if (isError || Buffer.byteLength(text, 'utf8') <= budgetBytes) return text;
  const process = asRecord(structuredContent.process);
  const baseSummary: Record<string, unknown> = {
    repoId: structuredContent.repoId ?? structuredContent.repo_id,
    processId: structuredContent.processId ?? structuredContent.process_id ?? process?.processId,
    summary: typeof structuredContent.summary === 'string' ? structuredContent.summary : undefined,
    status: structuredContent.status ?? structuredContent.phase ?? process?.status,
    jobId: structuredContent.jobId,
    next: structuredContent.next,
    responseMeta: structuredContent.responseMeta,
    truncatedTextChannel: true,
    message: MCP_TRUNCATED_TEXT_MESSAGE,
  };
  const baseJson = JSON.stringify(baseSummary);
  const baseBytes = Buffer.byteLength(baseJson, 'utf8');
  const effectiveBudget =
    budgetBytes >= 4096 ? Math.max(baseBytes, budgetBytes - MCP_TEXT_MIRROR_REFRESH_HEADROOM_BYTES) : budgetBytes;
  // Account for JSON escaping overhead when slicing UTF-8 previews.
  const maxExcerptBytes = Math.max(0, Math.floor((effectiveBudget - baseBytes - 256) * 0.75));
  const projection = compactTruncatedProjection(structuredContent, maxExcerptBytes);
  if (Object.keys(projection).length > 0) {
    const withProjection = JSON.stringify({ ...baseSummary, ...projection });
    if (Buffer.byteLength(withProjection, 'utf8') <= effectiveBudget) {
      return withProjection;
    }
    const shrunk =
      shrinkBotRunSlicesToBudget(baseSummary, projection, effectiveBudget) ??
      shrinkStructuredProjectionToBudget(baseSummary, projection, effectiveBudget);
    if (shrunk) {
      return shrunk;
    }
  }
  return baseJson;
}

export function refreshMcpTextMirror(
  previousText: string,
  structuredContent: Record<string, unknown>,
  metadata: Record<string, unknown>,
): string {
  // Only inspect a bounded, explicitly marked summary, not arbitrary large text.
  if (previousText.length <= 16 * 1024 && previousText.includes(MCP_TRUNCATED_TEXT_MESSAGE)) {
    try {
      const summary = JSON.parse(previousText) as Record<string, unknown> | null;
      if (summary?.truncatedTextChannel === true && summary.message === MCP_TRUNCATED_TEXT_MESSAGE) {
        return JSON.stringify({ ...summary, ...metadata });
      }
    } catch {
      // Ordinary or non-JSON text retains the existing mirror behavior.
    }
  }
  return JSON.stringify(structuredContent);
}
