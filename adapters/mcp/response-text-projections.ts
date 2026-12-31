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

/**
 * Compact projection for `requirement_list` payloads (top-level or `data.requirements`)
 * preserving requirementId, title, status, priority, and pagination counts under budget.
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
  if (!rawReqs) return undefined;

  const container = Array.isArray(structuredContent.requirements) ? structuredContent : data!;
  const requirements = rawReqs
    .map((entry) => {
      const rec = asRecord(entry);
      if (!rec) return undefined;
      const id = typeof rec.requirementId === 'string' ? rec.requirementId : typeof rec.id === 'string' ? rec.id : undefined;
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

/**
 * Progressively halves list fields inside `rh_inbox`, `requirement_list`, and `rh_context`
 * compact projections so tight budgets still preserve top items instead of returning empty.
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

  for (const key of ['items', 'requirements'] as const) {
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
        .map((a) => (asRecord(a)?.action as string | undefined))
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
