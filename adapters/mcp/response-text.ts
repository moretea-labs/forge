/** Preserve the intentional text-channel budget when adding response metadata. */
export const MCP_TRUNCATED_TEXT_MESSAGE =
  'Text channel truncated to response budget; use structuredContent or detail APIs.';

export const MCP_TEXT_MIRROR_BUDGET_BYTES = 16 * 1024;
const MCP_TEXT_MIRROR_REFRESH_HEADROOM_BYTES = 1536;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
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

function excerptUtf8HeadTail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) return text;
  const marker = `\n... [truncated ${totalBytes} bytes total] ...\n`;
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  if (maxBytes <= markerBytes + 32) {
    return sliceUtf8Head(text, maxBytes);
  }
  const available = maxBytes - markerBytes;
  const headBytes = Math.floor(available * 0.6);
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
  for (const { value, previewKey, bytesKey } of present) {
    projection[bytesKey] = Buffer.byteLength(value, 'utf8');
    projection[previewKey] = excerptUtf8HeadTail(value, perFieldBudget);
  }
  return projection;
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
  const boundedText = compactBoundedTextProjection(structuredContent, maxExcerptBytes);
  if (boundedText) return boundedText;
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
