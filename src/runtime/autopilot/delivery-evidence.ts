const RECENT_TOOL_TRACE_LIMIT = 12;

export function normalizeAutopilotCommand(value: unknown): string | string[] | undefined {
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string')) {
    return value as string[];
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((item) => typeof item === 'string')) {
        return parsed as string[];
      }
    } catch {
      // Preserve ordinary shell strings even when they begin with '['.
    }
  }
  return value;
}

export function appendRecentToolName(current: string[] | undefined, name: string): string[] {
  return [...(current ?? []), name].slice(-RECENT_TOOL_TRACE_LIMIT);
}

/**
 * Collects compact Git delivery evidence refs (head SHA, delivery state, dirty/ahead counts)
 * via the authorized `repository_git_status` tool without creating a direct dependency edge
 * from `src/runtime/autopilot` to `src/runtime/projections`.
 */
export async function collectAutopilotGitDeliveryRefs(
  executeTool: ((name: string, args: Record<string, unknown>) => Promise<unknown>) | undefined,
  repoId: string,
  checkoutId: string | undefined,
): Promise<string[]> {
  if (!executeTool) return [];
  try {
    const raw = await executeTool('repository_git_status', {
      repo_id: repoId,
      ...(checkoutId ? { checkout_id: checkoutId } : {}),
      refresh: false,
    });
    const envelope = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
    const content =
      envelope?.structuredContent && typeof envelope.structuredContent === 'object'
        ? (envelope.structuredContent as Record<string, unknown>)
        : envelope;
    const status =
      content?.status && typeof content.status === 'object' ? (content.status as Record<string, unknown>) : undefined;
    if (!status) return [];
    const refs: string[] = [];
    if (typeof status.head === 'string' && status.head.trim()) {
      refs.push(`git:head:${status.head.trim()}`);
    }
    if (typeof status.deliveryState === 'string' && status.deliveryState.trim()) {
      refs.push(`git:delivery:${status.deliveryState.trim()}`);
    }
    if (typeof status.dirtyCount === 'number' && status.dirtyCount > 0) {
      refs.push(`git:dirty:${status.dirtyCount}`);
    }
    if (typeof status.aheadCount === 'number' && status.aheadCount > 0) {
      refs.push(`git:ahead:${status.aheadCount}`);
    }
    return refs;
  } catch {
    return [];
  }
}
