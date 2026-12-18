import { listWorkspacePlacements, readWorkspaceIdentity } from '../control-plane/workspace/workspace-store';
import type {
  PksCapabilityAdapter,
  PksIncrementalSyncDocument,
  PksIncrementalSyncReceipt,
  PksKnowledgeChunk,
} from './pks-adapter';

export interface WorkspacePksQueryInput {
  controllerHome: string;
  forgeInstanceId: string;
  query: string;
  boundWorkspaceIds?: string[];
  allowRestricted?: boolean;
  restrictedMarkers?: string[];
  maxChunksPerWorkspace?: number;
}

export interface WorkspacePksQueryResult {
  ok: true;
  query: string;
  searchedWorkspaceIds: string[];
  chunks: Array<PksKnowledgeChunk & { workspaceId: string }>;
  filteredRestrictedCount: number;
}

const DEFAULT_RESTRICTED_MARKERS = ['/secrets/', '/.env', '/credentials/', 'restricted', 'secret'];

function isRestrictedChunk(chunk: PksKnowledgeChunk, customMarkers?: string[]): boolean {
  const markers = [...DEFAULT_RESTRICTED_MARKERS, ...(customMarkers ?? [])].map((m) => m.toLowerCase());
  const uri = chunk.sourceUri.toLowerCase();
  if (markers.some((m) => uri.includes(m))) return true;
  return chunk.projectTags.some((tag) => markers.some((m) => tag.toLowerCase().includes(m)));
}

export async function queryBotScopedWorkspaces(
  adapter: PksCapabilityAdapter,
  input: WorkspacePksQueryInput,
): Promise<WorkspacePksQueryResult> {
  const placements = listWorkspacePlacements(input.controllerHome, input.forgeInstanceId);
  const allowedSet = input.boundWorkspaceIds?.length ? new Set(input.boundWorkspaceIds) : undefined;

  const targetWorkspaces = placements.filter((placement) => {
    if (allowedSet && !allowedSet.has(placement.value.workspaceId)) return false;
    const identity = readWorkspaceIdentity(input.controllerHome, placement.value.workspaceId)?.value;
    if (identity?.pksPolicy === 'excluded') return false;
    return true;
  });

  const chunks: Array<PksKnowledgeChunk & { workspaceId: string }> = [];
  const searchedWorkspaceIds: string[] = [];
  let filteredRestrictedCount = 0;

  for (const placement of targetWorkspaces) {
    const workspaceId = placement.value.workspaceId;
    searchedWorkspaceIds.push(workspaceId);
    const result = await adapter.queryBoundedContext({
      query: input.query,
      sourcePrefix: placement.value.rootPath,
      maxChunks: input.maxChunksPerWorkspace ?? 6,
    });
    for (const chunk of result.chunks) {
      if (!input.allowRestricted && isRestrictedChunk(chunk, input.restrictedMarkers)) {
        filteredRestrictedCount += 1;
        continue;
      }
      chunks.push({ ...chunk, workspaceId });
    }
  }

  return {
    ok: true,
    query: input.query.trim(),
    searchedWorkspaceIds,
    chunks,
    filteredRestrictedCount,
  };
}

import { filterIndexableWorkspaceDocuments } from './workspace-index-policy';

export async function syncWorkspaceDocuments(
  adapter: PksCapabilityAdapter,
  input: {
    controllerHome: string;
    workspaceId: string;
    upserts?: PksIncrementalSyncDocument[];
    deletes?: string[];
  },
): Promise<(PksIncrementalSyncReceipt & { skippedFilteredCount?: number }) | { skipped: true; reason: string }> {
  const identity = readWorkspaceIdentity(input.controllerHome, input.workspaceId)?.value;
  if (identity?.pksPolicy === 'excluded') {
    return { skipped: true, reason: 'WORKSPACE_PKS_EXCLUDED' };
  }
  const { allowed, skippedCount } = filterIndexableWorkspaceDocuments(input.upserts ?? []);
  const taggedUpserts = allowed.map((doc) => ({
    ...doc,
    projectTags: Array.from(new Set([...doc.projectTags, `workspace:${input.workspaceId}`])),
  }));
  const receipt = await adapter.syncIncremental({
    coveragePolicy: 'incremental_changed_only',
    upserts: taggedUpserts,
    deletedSourceUris: input.deletes,
  });
  return skippedCount > 0 ? { ...receipt, skippedFilteredCount: skippedCount } : receipt;
}
