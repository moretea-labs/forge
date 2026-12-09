import { describe, expect, test } from 'bun:test';
import {
  PksAdapterError,
  PksCapabilityAdapter,
  type PksKnowledgeChunk,
  type PksProviderClient,
} from '../../src/runtime/plugins/pks-adapter.js';

function createStubProvider(chunks: PksKnowledgeChunk[]): PksProviderClient {
  return {
    providerName: 'pks-local-stub',
    async probeReadiness() {
      return { ready: true };
    },
    async searchChunks() {
      return chunks;
    },
    async syncIncremental(input) {
      return {
        ok: true,
        coveragePolicy: input.coveragePolicy,
        upsertedCount: input.upserts?.length ?? 0,
        deletedCount: input.deletedSourceUris?.length ?? 0,
        skippedUnchangedCount: 0,
      };
    },
    async compactAndPrune(input) {
      return {
        ok: true,
        dryRun: input.dryRun ?? true,
        dedupedChunks: 3,
        prunedStaleChunks: 2,
        reclaimedBytes: 4096,
      };
    },
  };
}

describe('PKS Capability Adapter (#744 item 10)', () => {
  test('distinguishes not_configured, unprobed, and ready states without treating unprobed as failure', async () => {
    const unconfigured = new PksCapabilityAdapter();
    expect(unconfigured.getReadinessSnapshot().state).toBe('not_configured');

    const adapter = new PksCapabilityAdapter(createStubProvider([]));
    expect(adapter.getReadinessSnapshot().state).toBe('unprobed');
    expect(adapter.getReadinessSnapshot().probed).toBe(false);

    const probed = await adapter.probeReadiness();
    expect(probed.state).toBe('ready');
    expect(probed.probed).toBe(true);
  });

  test('deduplicates chunks, filters stale/deleted entries, respects byte budget, and marks advisory-only role', async () => {
    const provider = createStubProvider([
      {
        chunkId: 'c1',
        sourceUri: 'pks://forge/arch.md',
        version: 'v2',
        contentHash: 'sha-a',
        content: 'Forge kernel owns durable invariants.',
        updatedAt: '2026-12-09T00:00:00Z',
        projectTags: ['forge'],
      },
      {
        chunkId: 'c2-dup',
        sourceUri: 'pks://forge/arch-copy.md',
        version: 'v2',
        contentHash: 'sha-a',
        content: 'Forge kernel owns durable invariants.',
        updatedAt: '2026-12-09T00:00:00Z',
        projectTags: ['forge'],
      },
      {
        chunkId: 'c3-stale',
        sourceUri: 'pks://forge/old.md',
        version: 'v1',
        content: 'Outdated design doc',
        updatedAt: '2026-10-01T00:00:00Z',
        projectTags: ['forge'],
        stale: true,
      },
      {
        chunkId: 'c4-other-project',
        sourceUri: 'pks://avela/notes.md',
        version: 'v1',
        content: 'Avela note',
        updatedAt: '2026-12-09T00:00:00Z',
        projectTags: ['avela'],
      },
      {
        chunkId: 'c5-large',
        sourceUri: 'pks://forge/big.md',
        version: 'v1',
        content: 'z'.repeat(400),
        updatedAt: '2026-12-09T00:00:00Z',
        projectTags: ['forge'],
      },
    ]);

    const adapter = new PksCapabilityAdapter(provider);
    const result = await adapter.queryBoundedContext({
      query: 'kernel invariants',
      projectTag: 'forge',
      maxBytes: 256,
    });

    expect(result.authorityRole).toBe('advisory_knowledge_only');
    expect(result.isExecutionLedger).toBe(false);
    expect(result.chunks.map((c) => c.chunkId)).toEqual(['c1']);
    expect(result.dedupedCount).toBe(1);
    expect(result.filteredStaleCount).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.returnedBytes).toBeLessThanOrEqual(256);
  });

  test('supports incremental sync + delete sync + dry-run compaction, and blocks execution ledger misuse', async () => {
    const adapter = new PksCapabilityAdapter(createStubProvider([]));

    const synced = await adapter.syncIncremental({
      coveragePolicy: 'incremental_changed_only',
      upserts: [
        {
          sourceUri: 'pks://forge/runtime.md',
          version: 'v3',
          contentHash: 'sha-r3',
          projectTags: ['forge'],
          kind: 'architecture_note',
        },
      ],
      deletedSourceUris: ['pks://forge/obsolete.md'],
    });
    expect(synced.upsertedCount).toBe(1);
    expect(synced.deletedCount).toBe(1);

    const compacted = await adapter.compactAndPrune();
    expect(compacted.dryRun).toBe(true);
    expect(compacted.prunedStaleChunks).toBe(2);

    await expect(
      adapter.syncIncremental({
        coveragePolicy: 'incremental_changed_only',
        upserts: [
          {
            sourceUri: 'pks://forge/tasks.md',
            version: 'v1',
            contentHash: 'sha-t1',
            projectTags: ['forge'],
            kind: 'task_ledger',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'PKS_EXECUTION_LEDGER_FORBIDDEN' });

    const unconfigured = new PksCapabilityAdapter();
    await expect(unconfigured.queryBoundedContext({ query: 'x' })).rejects.toBeInstanceOf(
      PksAdapterError,
    );
  });
});
