import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureControllerHome } from '../../src/effects/controller-home';
import { cognitionMemoryStore } from '../../src/runtime/control-plane/persistence/cognition-store';
import { recordCognitiveMemory } from '../../packages/kernel/cognition/api/index';
import { buildOrReadMemoryOverview } from '../../src/runtime/context/memory-synthesis';
import {
  DEFAULT_MAX_INDEX_FILE_BYTES,
  filterIndexableWorkspaceDocuments,
  shouldIndexWorkspaceFile,
} from '../../src/runtime/plugins/workspace-index-policy';
import { PksCapabilityAdapter } from '../../src/runtime/plugins/pks-adapter';
import { syncWorkspaceDocuments } from '../../src/runtime/plugins/workspace-pks-router';

test('buildOrReadMemoryOverview synthesizes emergent themes, traces sources, and caches by digest', async () => {
  const home = mkdtempSync(join(tmpdir(), 'forge-p3-synth-'));
  try {
    ensureControllerHome(home);
    const scope = { schemaVersion: 1, kind: 'workspace', id: 'ws-synth' } as const;
    const now = new Date().toISOString();
    const store = cognitionMemoryStore(home);
    const authority = {
      assertMemoryWrite() {},
      assertEdgeWrite() {},
      evidenceAvailable: () => true,
    };

    recordCognitiveMemory(store, authority, {
      id: 'm_1',
      scope,
      facets: ['learning', 'portability.portable'],
      canonicalText: 'always keep swiftui views under 500 lines',
      concepts: ['swiftui', 'architecture'],
      provenance: { sourceKind: 'controller', sourceId: 'src_1', recordedAt: now, evidenceRefs: ['ev_1'] },
      confidence: 0.9,
      utility: 0.9,
      tier: 'warm',
      validFrom: now,
      counterEvidenceRefs: [],
    });
    recordCognitiveMemory(store, authority, {
      id: 'm_2',
      scope,
      facets: ['knowledge', 'portability.portable'],
      canonicalText: 'prefer thin control plane for cognition storage',
      concepts: ['architecture', 'cognition'],
      provenance: { sourceKind: 'controller', sourceId: 'src_2', recordedAt: now, evidenceRefs: ['ev_2'] },
      confidence: 0.85,
      utility: 0.85,
      tier: 'warm',
      validFrom: now,
      counterEvidenceRefs: [],
    });

    const first = await buildOrReadMemoryOverview({ controllerHome: home, scope, now });
    expect(first.cached).toBe(false);
    expect(first.synthesizedBy).toBe('deterministic');
    expect(first.memoryCount).toBe(2);
    expect(first.themes.some((t) => t.title === 'architecture' && t.sourceMemoryIds.includes('m_1'))).toBe(true);

    // Second read with unchanged memories must hit cache.
    const second = await buildOrReadMemoryOverview({ controllerHome: home, scope, now });
    expect(second.cached).toBe(true);
    expect(second.sourceDigest).toBe(first.sourceDigest);

    // Adding a memory invalidates the cache digest and runs custom model synthesizer.
    recordCognitiveMemory(store, authority, {
      id: 'm_3',
      scope,
      facets: ['learning', 'portability.portable'],
      canonicalText: 'hide pks as silent infrastructure',
      concepts: ['pks', 'ux'],
      provenance: { sourceKind: 'controller', sourceId: 'src_3', recordedAt: now, evidenceRefs: ['ev_3'] },
      confidence: 0.8,
      utility: 0.8,
      tier: 'warm',
      validFrom: now,
      counterEvidenceRefs: [],
    });

    const third = await buildOrReadMemoryOverview({
      controllerHome: home,
      scope,
      now,
      synthesizer: async (prompt) => ({
        summary: `Synthesized ${prompt.memories.length} items`,
        themes: [
          {
            title: 'Product Principles',
            summary: 'Keep Forge thin, global, and clean.',
            sourceMemoryIds: ['m_2', 'm_3', 'nonexistent_id'],
          },
        ],
      }),
    });
    expect(third.cached).toBe(false);
    expect(third.synthesizedBy).toBe('model');
    expect(third.themes[0]?.sourceMemoryIds).toEqual(['m_2', 'm_3']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('workspace index policy silently filters code, build artifacts, secrets, and oversized files', async () => {
  expect(shouldIndexWorkspaceFile('/ws/docs/architecture.md').indexable).toBe(true);
  expect(shouldIndexWorkspaceFile('/ws/notes/plan.txt').indexable).toBe(true);
  expect(shouldIndexWorkspaceFile('/ws/node_modules/pkg/README.md').indexable).toBe(false);
  expect(shouldIndexWorkspaceFile('/ws/.build/output.txt').indexable).toBe(false);
  expect(shouldIndexWorkspaceFile('/ws/DerivedData/info.txt').indexable).toBe(false);
  expect(shouldIndexWorkspaceFile('/ws/src/index.ts').indexable).toBe(false);
  expect(shouldIndexWorkspaceFile('/ws/App/MainView.swift').indexable).toBe(false);
  expect(shouldIndexWorkspaceFile('/ws/.env.local').indexable).toBe(false);
  expect(shouldIndexWorkspaceFile('/ws/keys/server.pem').indexable).toBe(false);
  expect(
    shouldIndexWorkspaceFile('/ws/docs/huge.pdf', { sizeBytes: DEFAULT_MAX_INDEX_FILE_BYTES + 1 }).indexable,
  ).toBe(false);

  const filtered = filterIndexableWorkspaceDocuments([
    { sourceUri: '/ws/docs/guide.md', version: '1', contentHash: 'h1', projectTags: [] },
    { sourceUri: '/ws/node_modules/a/README.md', version: '1', contentHash: 'h2', projectTags: [] },
    { sourceUri: '/ws/src/app.ts', version: '1', contentHash: 'h3', projectTags: [] },
  ]);
  expect(filtered.allowed.map((d) => d.sourceUri)).toEqual(['/ws/docs/guide.md']);
  expect(filtered.skippedCount).toBe(2);

  const home = mkdtempSync(join(tmpdir(), 'forge-p3-sync-'));
  try {
    ensureControllerHome(home);
    let syncedUris: string[] = [];
    const adapter = new PksCapabilityAdapter({
      providerName: 'mock',
      async probeReadiness() {
        return { ready: true };
      },
      async searchChunks() {
        return [];
      },
      async syncIncremental(input) {
        syncedUris = (input.upserts ?? []).map((u) => u.sourceUri);
        return {
          ok: true,
          coveragePolicy: input.coveragePolicy,
          upsertedCount: syncedUris.length,
          deletedCount: 0,
          skippedUnchangedCount: 0,
        };
      },
      async compactAndPrune() {
        return { ok: true, dryRun: true, dedupedChunks: 0, prunedStaleChunks: 0, reclaimedBytes: 0 };
      },
    });
    const receipt = await syncWorkspaceDocuments(adapter, {
      controllerHome: home,
      workspaceId: 'ws-docs',
      upserts: [
        { sourceUri: '/ws/notes/design.md', version: '1', contentHash: 'a', projectTags: [] },
        { sourceUri: '/ws/src/main.swift', version: '1', contentHash: 'b', projectTags: [] },
      ],
    });
    expect(syncedUris).toEqual(['/ws/notes/design.md']);
    expect('skippedFilteredCount' in receipt && receipt.skippedFilteredCount).toBe(1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
