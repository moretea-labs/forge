import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PksCapabilityAdapter, type PksProviderClient } from '../../src/runtime/plugins/pks-adapter';
import { queryBotScopedWorkspaces, syncWorkspaceDocuments } from '../../src/runtime/plugins/workspace-pks-router';
import {
  writeWorkspaceIdentity,
  writeWorkspacePlacement,
} from '../../src/runtime/control-plane/workspace/workspace-store';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Workspace PKS Router Phase 3', () => {
  it('routes queries to Bot-bound Workspaces, skips excluded Workspaces, and isolates restricted chunks', async () => {
    const controllerHome = makeTempDir('forge-home-');
    writeWorkspaceIdentity({
      controllerHome,
      value: { workspaceId: 'ws-notes', title: 'My Notes', kind: 'knowledge_base', pksPolicy: 'auto_index' },
    });
    writeWorkspacePlacement({
      controllerHome,
      value: { workspaceId: 'ws-notes', forgeInstanceId: 'forge-local', rootPath: '/Users/demo/Notes' },
    });

    writeWorkspaceIdentity({
      controllerHome,
      value: { workspaceId: 'ws-scratch', title: 'Scratch', kind: 'general', pksPolicy: 'excluded' },
    });
    writeWorkspacePlacement({
      controllerHome,
      value: { workspaceId: 'ws-scratch', forgeInstanceId: 'forge-local', rootPath: '/Users/demo/Scratch' },
    });

    const syncedDocs: string[] = [];
    const mockProvider: PksProviderClient = {
      providerName: 'mock-pks',
      async probeReadiness() {
        return { ready: true };
      },
      async searchChunks({ sourcePrefix }) {
        if (sourcePrefix === '/Users/demo/Notes') {
          return [
            {
              chunkId: 'c1',
              version: 'v1',
              contentHash: 'h1',
              sourceUri: '/Users/demo/Notes/architecture.md',
              projectTags: ['notes'],
              content: 'Architecture design notes',
              updatedAt: new Date().toISOString(),
            },
            {
              chunkId: 'c2',
              version: 'v1',
              contentHash: 'h2',
              sourceUri: '/Users/demo/Notes/secrets/tokens.md',
              projectTags: ['notes', 'restricted'],
              content: 'SECRET_API_KEY=12345',
              updatedAt: new Date().toISOString(),
            },
          ];
        }
        return [];
      },
      async syncIncremental(input) {
        for (const doc of input.upserts ?? []) syncedDocs.push(doc.sourceUri);
        return {
          ok: true,
          coveragePolicy: input.coveragePolicy,
          upsertedCount: input.upserts?.length ?? 0,
          deletedCount: input.deletedSourceUris?.length ?? 0,
          skippedUnchangedCount: 0,
        };
      },
      async compactAndPrune() {
        return { ok: true, dryRun: false, dedupedChunks: 0, prunedStaleChunks: 0, reclaimedBytes: 0 };
      },
    };

    const adapter = new PksCapabilityAdapter(mockProvider);
    const res = await queryBotScopedWorkspaces(adapter, {
      controllerHome,
      forgeInstanceId: 'forge-local',
      query: 'architecture',
      boundWorkspaceIds: ['ws-notes', 'ws-scratch'],
    });

    expect(res.searchedWorkspaceIds).toEqual(['ws-notes']);
    expect(res.chunks).toHaveLength(1);
    expect(res.chunks[0]?.sourceUri).toBe('/Users/demo/Notes/architecture.md');
    expect(res.filteredRestrictedCount).toBe(1);

    const syncRes = await syncWorkspaceDocuments(adapter, {
      controllerHome,
      workspaceId: 'ws-notes',
      upserts: [
        {
          sourceUri: '/Users/demo/Notes/new-doc.md',
          version: 'v1',
          contentHash: 'nh1',
          projectTags: ['notes'],
        },
      ],
    });
    expect('ok' in syncRes && syncRes.ok).toBe(true);
    expect(syncedDocs).toEqual(['/Users/demo/Notes/new-doc.md']);

    const skipped = await syncWorkspaceDocuments(adapter, {
      controllerHome,
      workspaceId: 'ws-scratch',
      upserts: [],
    });
    expect('skipped' in skipped && skipped.skipped).toBe(true);
  });
});
