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
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low);
}

function firstString(values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function stringList(value: unknown, limit: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === 'string').slice(0, limit);
  return out.length > 0 ? out : undefined;
}

function pickStrings(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof source[key] === 'string' && source[key]) out[key] = source[key];
  }
  return out;
}

function pickNumbers(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof source[key] === 'number') out[key] = source[key];
  }
  return out;
}

function compactActionSchemaSummary(entry: unknown, explicitName?: string): Record<string, unknown> | undefined {
  const rec = asRecord(entry);
  if (!rec) return explicitName ? { action: explicitName } : undefined;
  const name = explicitName ?? firstString([rec.action, rec.name, rec.id]);
  if (!name) return undefined;
  const argsSchema = asRecord(rec.argumentsSchema ?? rec.inputSchema ?? rec.schema);
  const required = stringList(argsSchema?.required, 12);
  const props = asRecord(argsSchema?.properties);
  const propNames = props ? Object.keys(props).slice(0, 16) : undefined;
  const rawSummary = firstString([rec.summary, rec.description]);
  return {
    action: name,
    ...(typeof rec.readOnly === 'boolean' ? { readOnly: rec.readOnly } : {}),
    ...(typeof rec.risk === 'string' ? { risk: rec.risk } : {}),
    ...(required ? { required } : {}),
    ...(propNames && propNames.length > 0 ? { parameters: propNames } : {}),
    ...(rawSummary ? { summary: sliceUtf8(rawSummary, 140) } : {}),
  };
}

function extractCompactActions(actionsRaw: unknown): { actions: Record<string, unknown>[]; count: number } | undefined {
  if (Array.isArray(actionsRaw) && actionsRaw.length > 0) {
    const actions = actionsRaw
      .map((item) => (typeof item === 'string' ? { action: item } : compactActionSchemaSummary(item)))
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .slice(0, 48);
    return actions.length > 0 ? { actions, count: actionsRaw.length } : undefined;
  }
  const actionsRecord = asRecord(actionsRaw);
  if (!actionsRecord) return undefined;
  const entries = Object.entries(actionsRecord);
  if (entries.length === 0) return undefined;
  const actions = entries
    .map(([actionName, actionDef]) => compactActionSchemaSummary(actionDef, actionName))
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .slice(0, 48);
  return actions.length > 0 ? { actions, count: entries.length } : undefined;
}

export function compactExecutionSchema(value: unknown): Record<string, unknown> | undefined {
  const schema = asRecord(value);
  if (!schema) return undefined;
  const out = pickStrings(schema, [
    'capabilityId',
    'executeWith',
    'pluginId',
    'actionId',
    'serverId',
    'toolName',
    'schemaLoading',
    'redirectTo',
  ]);
  const extracted = extractCompactActions(schema.actions);
  if (extracted) {
    out.actions = extracted.actions;
    out.actionCount = extracted.count;
  }
  const argsSchema = asRecord(schema.argumentsSchema ?? schema.inputSchema);
  if (argsSchema) {
    const required = stringList(argsSchema.required, 12);
    const props = asRecord(argsSchema.properties);
    const propNames = props ? Object.keys(props).slice(0, 24) : undefined;
    if (required) out.required = required;
    if (propNames && propNames.length > 0) out.parameters = propNames;
    if (!out.actions) {
      const actionEnum = stringList(asRecord(props?.action)?.enum, 48);
      if (actionEnum) out.actions = actionEnum;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function compactMemoryItem(entry: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(entry);
  if (!rec) return undefined;
  const mem = asRecord(rec.memory) ?? rec;
  const id = firstString([mem.id, rec.memoryId]);
  const text = firstString([mem.canonicalText, rec.canonicalText, rec.summary, rec.text]);
  if (!id && !text) return undefined;
  const scope = asRecord(mem.scope ?? rec.scope);
  const activation = asRecord(rec.activation);
  const concepts = stringList(mem.concepts, 6);
  const facets = stringList(mem.facets, 6);
  const out: Record<string, unknown> = {};
  if (id) out.id = id;
  if (typeof rec.layer === 'string') out.layer = rec.layer;
  if (scope && typeof scope.kind === 'string') {
    out.scope = typeof scope.id === 'string' ? `${scope.kind}:${scope.id}` : scope.kind;
  }
  if (typeof mem.tier === 'string') out.tier = mem.tier;
  if (typeof mem.confidence === 'number') out.confidence = mem.confidence;
  if (typeof activation?.score === 'number') out.score = Number(activation.score.toFixed(3));
  if (text) out.canonicalText = sliceUtf8(text, 240);
  if (concepts) out.concepts = concepts;
  if (facets) out.facets = facets;
  return out;
}

function compactCognitionAudit(value: unknown): Record<string, unknown> | undefined {
  const audit = asRecord(value);
  if (!audit) return undefined;
  const rawItems = Array.isArray(audit.items) ? audit.items : [];
  const items = rawItems
    .map(compactMemoryItem)
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .slice(0, 24);
  return {
    items,
    itemCount: rawItems.length,
    ...pickNumbers(audit, ['totalCount', 'inspected']),
    ...(typeof audit.hasMore === 'boolean' ? { hasMore: audit.hasMore } : {}),
    ...(typeof audit.truncated === 'boolean' ? { truncated: audit.truncated } : {}),
    ...(asRecord(audit.filters) ? { filters: audit.filters } : {}),
  };
}

function compactLearningRecall(value: unknown): Record<string, unknown> | undefined {
  const recall = asRecord(value);
  if (!recall) return undefined;
  const out: Record<string, unknown> = {
    ...pickStrings(recall, ['scopePolicy']),
    ...pickNumbers(recall, ['suppressedPromptInjectionCount']),
  };
  if (asRecord(recall.entityResolution)) out.entityResolution = recall.entityResolution;
  if (Array.isArray(recall.items)) {
    out.items = recall.items
      .map(compactMemoryItem)
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .slice(0, 16);
    out.itemCount = recall.items.length;
  }
  if (Array.isArray(recall.standingConstraints) && recall.standingConstraints.length > 0) {
    out.standingConstraints = recall.standingConstraints
      .map(compactMemoryItem)
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .slice(0, 8);
  }
  if (typeof recall.standingConstraintNotice === 'string') {
    out.standingConstraintNotice = sliceUtf8(recall.standingConstraintNotice, 180);
  }
  if (asRecord(recall.progressiveAttention)) out.progressiveAttention = recall.progressiveAttention;
  return Object.keys(out).length > 0 ? out : undefined;
}

function compactMemoryOverview(value: unknown): Record<string, unknown> | undefined {
  const overview = asRecord(value);
  if (!overview) return undefined;
  const out: Record<string, unknown> = {
    ...pickNumbers(overview, ['memoryCount', 'activeCount', 'staleCount', 'revision']),
    ...pickStrings(overview, ['generatedAt', 'updatedAt', 'status']),
  };
  if (asRecord(overview.scope)) out.scope = overview.scope;
  if (typeof overview.summary === 'string') out.summary = sliceUtf8(overview.summary, 600);
  if (typeof overview.markdown === 'string') out.markdownPreview = sliceUtf8(overview.markdown, 800);
  if (Array.isArray(overview.sections)) {
    out.sectionCount = overview.sections.length;
    out.sections = overview.sections.slice(0, 8).map((sec) => {
      const s = asRecord(sec);
      if (!s) return sec;
      return {
        ...(typeof s.title === 'string' ? { title: sliceUtf8(s.title, 80) } : {}),
        ...(typeof s.count === 'number' ? { count: s.count } : {}),
        ...(typeof s.summary === 'string' ? { summary: sliceUtf8(s.summary, 160) } : {}),
      };
    });
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function compactCapabilityLookup(value: unknown): Record<string, unknown> | undefined {
  const lookup = asRecord(value);
  if (!lookup) return undefined;
  const descriptor = asRecord(lookup.descriptor);
  const coreCapability = compactExecutionSchema(lookup.coreCapability);
  const pluginAction = compactExecutionSchema(lookup.pluginAction);
  const externalConnector = compactExecutionSchema(lookup.externalConnector);
  return {
    ...pickStrings(lookup, ['requestedCapabilityId']),
    ...(typeof lookup.found === 'boolean' ? { found: lookup.found } : {}),
    ...(descriptor
      ? {
          descriptor: {
            ...pickStrings(descriptor, ['capabilityId', 'title', 'executeWith']),
            ...(typeof descriptor.summary === 'string' ? { summary: sliceUtf8(descriptor.summary, 200) } : {}),
          },
        }
      : {}),
    ...(coreCapability ? { coreCapability } : {}),
    ...(pluginAction ? { pluginAction } : {}),
    ...(externalConnector ? { externalConnector } : {}),
  };
}

function compactCapabilitySearch(value: unknown): Record<string, unknown> | undefined {
  const search = asRecord(value);
  if (!search || !Array.isArray(search.matches)) return undefined;
  const matches = search.matches
    .map((entry) => {
      const m = asRecord(entry);
      if (!m || typeof m.capabilityId !== 'string') return undefined;
      return {
        ...pickStrings(m, ['capabilityId', 'title', 'executeWith']),
        ...(typeof m.summary === 'string' ? { summary: sliceUtf8(m.summary, 140) } : {}),
      };
    })
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .slice(0, 20);
  if (matches.length === 0) return undefined;
  return {
    ...pickStrings(search, ['query']),
    matches,
    matchCount: search.matches.length,
  };
}

export function compactRhContextProjection(
  structuredContent: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const data = asRecord(structuredContent.data);
  if (!data) return undefined;
  const projection: Record<string, unknown> = {};
  const lookup = compactCapabilityLookup(data.capabilityLookup);
  if (lookup) projection.capabilityLookup = lookup;
  const search = compactCapabilitySearch(data.capabilitySearch);
  if (search) projection.capabilitySearch = search;
  const cognitionAudit = compactCognitionAudit(data.cognitionAudit);
  if (cognitionAudit) projection.cognitionAudit = cognitionAudit;
  const learningRecall = compactLearningRecall(data.learningRecall);
  if (learningRecall) projection.learningRecall = learningRecall;
  const memoryOverview = compactMemoryOverview(data.memoryOverview);
  if (memoryOverview) projection.memoryOverview = memoryOverview;
  const semNav = asRecord(data.semanticNavigation);
  if (semNav) {
    projection.semanticNavigation = {
      ...pickNumbers(semNav, ['requested', 'executed', 'policyDeniedLocations']),
      ...(Array.isArray(semNav.results)
        ? { results: semNav.results.slice(0, 12), resultCount: semNav.results.length }
        : {}),
      ...(Array.isArray(semNav.errors) && semNav.errors.length > 0 ? { errors: semNav.errors.slice(0, 6) } : {}),
    };
  }
  if (asRecord(data.entityResolution) && !projection.learningRecall) {
    projection.entityResolution = data.entityResolution;
  }
  return Object.keys(projection).length > 0 ? projection : undefined;
}

function compactScheduleEntry(entry: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(entry);
  if (!rec || typeof rec.scheduleId !== 'string') return undefined;
  return {
    scheduleId: rec.scheduleId,
    ...(typeof rec.name === 'string' && rec.name ? { name: sliceUtf8(rec.name, 100) } : {}),
    ...(typeof rec.enabled === 'boolean' ? { enabled: rec.enabled } : {}),
    ...pickStrings(rec, [
      'operation',
      'workflowId',
      'projectId',
      'lastTriggeredAt',
      'nextEligibleAt',
      'pausedReason',
      'lastObservationStatus',
      'updatedAt',
    ]),
    ...pickNumbers(rec, ['consecutiveFailures']),
    ...(asRecord(rec.trigger) ? { trigger: rec.trigger } : {}),
  };
}

function compactPlanEntry(entry: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(entry);
  if (!rec || typeof rec.planId !== 'string') return undefined;
  return {
    planId: rec.planId,
    ...pickNumbers(rec, ['revision', 'itemCount']),
    ...pickStrings(rec, ['requirementId', 'updatedAt']),
    ...(typeof rec.goal === 'string' && rec.goal ? { goal: sliceUtf8(rec.goal, 140) } : {}),
  };
}

export function compactSchedulesAndPlansProjection(
  structuredContent: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const data = asRecord(structuredContent.data);
  const rawSchedules = Array.isArray(data?.schedules)
    ? data.schedules
    : Array.isArray(structuredContent.schedules)
      ? structuredContent.schedules
      : undefined;
  if (rawSchedules) {
    const container = Array.isArray(data?.schedules) ? data! : structuredContent;
    const schedules = rawSchedules
      .map(compactScheduleEntry)
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .slice(0, 30);
    return {
      schedules,
      scheduleCount: rawSchedules.length,
      ...pickNumbers(container, ['totalCount']),
      ...(typeof container.truncated === 'boolean' ? { truncated: container.truncated } : {}),
    };
  }
  const rawPlans = Array.isArray(data?.plans)
    ? data.plans
    : Array.isArray(structuredContent.plans)
      ? structuredContent.plans
      : undefined;
  if (rawPlans) {
    const container = Array.isArray(data?.plans) ? data! : structuredContent;
    const plans = rawPlans
      .map(compactPlanEntry)
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .slice(0, 30);
    return {
      plans,
      planCount: rawPlans.length,
      ...pickNumbers(container, ['limit']),
    };
  }
  return undefined;
}

function shrinkArrayField(
  arr: unknown,
  encodeWith: (next: unknown[] | undefined) => string | undefined,
): string | undefined {
  if (!Array.isArray(arr) || arr.length === 0) return undefined;
  let slice = [...arr];
  while (slice.length > 0) {
    slice = slice.slice(0, Math.floor(slice.length / 2));
    const encoded = encodeWith(slice.length > 0 ? slice : undefined);
    if (encoded) return encoded;
  }
  return undefined;
}

function shrinkNestedArrays(
  projection: Record<string, unknown>,
  boxKey: string,
  arrKeys: readonly string[],
  tryEncode: (candidate: Record<string, unknown>) => string | undefined,
): string | undefined {
  const box = asRecord(projection[boxKey]);
  if (!box) return undefined;
  const candidateBox: Record<string, unknown> = { ...box };
  for (const arrKey of arrKeys) {
    const encoded = shrinkArrayField(candidateBox[arrKey], (next) => {
      if (next) candidateBox[arrKey] = next;
      else delete candidateBox[arrKey];
      return tryEncode({ ...projection, [boxKey]: candidateBox, truncatedSlice: true });
    });
    if (encoded) return encoded;
  }
  return undefined;
}

function shrinkLookupSchemas(
  projection: Record<string, unknown>,
  tryEncode: (candidate: Record<string, unknown>) => string | undefined,
): string | undefined {
  const lookup = asRecord(projection.capabilityLookup);
  if (!lookup) return undefined;
  for (const schemaKey of ['coreCapability', 'pluginAction', 'externalConnector'] as const) {
    const schema = asRecord(lookup[schemaKey]);
    if (!schema || !Array.isArray(schema.actions) || schema.actions.length === 0) continue;
    const encoded = shrinkArrayField(schema.actions, (next) =>
      next
        ? tryEncode({
            ...projection,
            capabilityLookup: { ...lookup, [schemaKey]: { ...schema, actions: next, truncatedSlice: true } },
          })
        : undefined,
    );
    if (encoded) return encoded;
    const actionNames = schema.actions
      .map((a) => (typeof a === 'string' ? a : firstString([asRecord(a)?.action])))
      .filter((name): name is string => Boolean(name));
    if (actionNames.length > 0) {
      const namesOnly = tryEncode({
        ...projection,
        capabilityLookup: { ...lookup, [schemaKey]: { ...schema, actions: actionNames } },
      });
      if (namesOnly) return namesOnly;
    }
  }
  return undefined;
}

export function shrinkContextAndWorkflowProjectionToBudget(
  baseSummary: Record<string, unknown>,
  projection: Record<string, unknown>,
  effectiveBudget: number,
): string | undefined {
  const tryEncode = (candidate: Record<string, unknown>): string | undefined => {
    const encoded = JSON.stringify({ ...baseSummary, ...candidate });
    return Buffer.byteLength(encoded, 'utf8') <= effectiveBudget ? encoded : undefined;
  };

  for (const key of ['entries', 'workflows', 'schedules', 'plans', 'runs'] as const) {
    const encoded = shrinkArrayField(projection[key], (next) =>
      next ? tryEncode({ ...projection, [key]: next, truncatedSlice: true }) : undefined,
    );
    if (encoded) return encoded;
  }

  return (
    shrinkNestedArrays(projection, 'workflow', ['receipts', 'nodes'], tryEncode) ??
    shrinkNestedArrays(projection, 'cognitionAudit', ['items'], tryEncode) ??
    shrinkNestedArrays(projection, 'learningRecall', ['items', 'standingConstraints'], tryEncode) ??
    shrinkNestedArrays(projection, 'semanticNavigation', ['results'], tryEncode) ??
    shrinkLookupSchemas(projection, tryEncode)
  );
}
