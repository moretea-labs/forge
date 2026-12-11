/** Preserve the intentional text-channel budget when adding response metadata. */
export const MCP_TRUNCATED_TEXT_MESSAGE =
  'Text channel truncated to response budget; use structuredContent or detail APIs.';

export const MCP_TEXT_MIRROR_BUDGET_BYTES = 16 * 1024;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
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
      healthState: health?.state ?? plugin.healthState,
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

function compactTruncatedProjection(structuredContent: Record<string, unknown>): Record<string, unknown> {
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
  return {};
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
  const projection = compactTruncatedProjection(structuredContent);
  if (Object.keys(projection).length > 0) {
    const withProjection = JSON.stringify({ ...baseSummary, ...projection });
    if (Buffer.byteLength(withProjection, 'utf8') <= budgetBytes) {
      return withProjection;
    }
  }
  return JSON.stringify(baseSummary);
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
