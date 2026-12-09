export const PKS_DEFAULT_MAX_CHUNKS = 8;
export const PKS_HARD_MAX_CHUNKS = 24;
export const PKS_DEFAULT_MAX_BYTES = 16_384;
export const PKS_HARD_MAX_BYTES = 65_536;

export type PksCoveragePolicy = 'incremental_changed_only' | 'full_reindex_explicit';
export type PksReadinessState = 'not_configured' | 'unprobed' | 'ready' | 'degraded';

export interface PksKnowledgeChunk {
  chunkId: string;
  sourceUri: string;
  version: string;
  content: string;
  contentHash?: string;
  updatedAt: string;
  projectTags: string[];
  score?: number;
  stale?: boolean;
  deleted?: boolean;
}

export interface PksQueryInput {
  query: string;
  projectTag?: string;
  sourcePrefix?: string;
  maxChunks?: number;
  maxBytes?: number;
}

export interface PksBoundedContextResult {
  ok: true;
  authorityRole: 'advisory_knowledge_only';
  isExecutionLedger: false;
  query: string;
  projectTag?: string;
  chunks: PksKnowledgeChunk[];
  returnedBytes: number;
  maxBytes: number;
  truncated: boolean;
  dedupedCount: number;
  filteredStaleCount: number;
}

export interface PksIncrementalSyncDocument {
  sourceUri: string;
  version: string;
  contentHash: string;
  projectTags: string[];
  kind?: string;
}

export interface PksIncrementalSyncInput {
  coveragePolicy: PksCoveragePolicy;
  upserts?: PksIncrementalSyncDocument[];
  deletedSourceUris?: string[];
}

export interface PksIncrementalSyncReceipt {
  ok: true;
  coveragePolicy: PksCoveragePolicy;
  upsertedCount: number;
  deletedCount: number;
  skippedUnchangedCount: number;
}

export interface PksCompactAndPruneInput {
  dryRun?: boolean;
  pruneStaleBefore?: string;
}

export interface PksCompactAndPruneReceipt {
  ok: true;
  dryRun: boolean;
  dedupedChunks: number;
  prunedStaleChunks: number;
  reclaimedBytes: number;
}

export interface PksReadinessStatus {
  state: PksReadinessState;
  configured: boolean;
  probed: boolean;
  providerName?: string;
  reason?: string;
}

/**
 * External PKS repository owns index storage/implementation; Forge adapts capability boundaries only (#744 item 10).
 */
export interface PksProviderClient {
  readonly providerName: string;
  probeReadiness(): Promise<{ ready: boolean; reason?: string }>;
  searchChunks(input: {
    query: string;
    projectTag?: string;
    sourcePrefix?: string;
    limit: number;
  }): Promise<PksKnowledgeChunk[]>;
  syncIncremental(input: PksIncrementalSyncInput): Promise<PksIncrementalSyncReceipt>;
  compactAndPrune(input: PksCompactAndPruneInput): Promise<PksCompactAndPruneReceipt>;
}

export type PksAdapterErrorCode =
  | 'PKS_NOT_CONFIGURED'
  | 'PKS_QUERY_EMPTY'
  | 'PKS_EXECUTION_LEDGER_FORBIDDEN';

export class PksAdapterError extends Error {
  readonly code: PksAdapterErrorCode;

  constructor(code: PksAdapterErrorCode, message: string) {
    super(message);
    this.name = 'PksAdapterError';
    this.code = code;
  }
}

const FORBIDDEN_LEDGER_KINDS = new Set([
  'execution_ledger',
  'task_ledger',
  'release_ledger',
  'progress_authority',
]);

function normalizeHashKey(chunk: PksKnowledgeChunk): string {
  if (chunk.contentHash && chunk.contentHash.trim().length > 0) {
    return `hash:${chunk.contentHash.trim()}`;
  }
  return `src:${chunk.sourceUri}|v:${chunk.version}|c:${chunk.content.trim()}`;
}

export class PksCapabilityAdapter {
  private readonly provider?: PksProviderClient;
  private lastProbe?: { ready: boolean; reason?: string };

  constructor(provider?: PksProviderClient) {
    this.provider = provider;
  }

  getReadinessSnapshot(): PksReadinessStatus {
    if (!this.provider) {
      return {
        state: 'not_configured',
        configured: false,
        probed: false,
        reason: 'PKS provider is not configured.',
      };
    }
    if (!this.lastProbe) {
      return {
        state: 'unprobed',
        configured: true,
        probed: false,
        providerName: this.provider.providerName,
      };
    }
    return {
      state: this.lastProbe.ready ? 'ready' : 'degraded',
      configured: true,
      probed: true,
      providerName: this.provider.providerName,
      ...(this.lastProbe.reason ? { reason: this.lastProbe.reason } : {}),
    };
  }

  async probeReadiness(): Promise<PksReadinessStatus> {
    if (!this.provider) {
      return this.getReadinessSnapshot();
    }
    this.lastProbe = await this.provider.probeReadiness();
    return this.getReadinessSnapshot();
  }

  async queryBoundedContext(input: PksQueryInput): Promise<PksBoundedContextResult> {
    if (!this.provider) {
      throw new PksAdapterError('PKS_NOT_CONFIGURED', 'PKS provider is not configured.');
    }
    const query = input.query.trim();
    if (!query) {
      throw new PksAdapterError('PKS_QUERY_EMPTY', 'PKS query must not be empty.');
    }

    const maxChunks = Math.min(
      Math.max(1, input.maxChunks ?? PKS_DEFAULT_MAX_CHUNKS),
      PKS_HARD_MAX_CHUNKS,
    );
    const maxBytes = Math.min(
      Math.max(256, input.maxBytes ?? PKS_DEFAULT_MAX_BYTES),
      PKS_HARD_MAX_BYTES,
    );

    const rawChunks = await this.provider.searchChunks({
      query,
      projectTag: input.projectTag,
      sourcePrefix: input.sourcePrefix,
      limit: maxChunks * 2,
    });

    const seen = new Set<string>();
    const accepted: PksKnowledgeChunk[] = [];
    let returnedBytes = 0;
    let truncated = false;
    let dedupedCount = 0;
    let filteredStaleCount = 0;

    for (const chunk of rawChunks) {
      if (chunk.stale || chunk.deleted) {
        filteredStaleCount += 1;
        continue;
      }
      if (
        input.projectTag &&
        !chunk.projectTags.some((t) => t.toLowerCase() === input.projectTag?.toLowerCase())
      ) {
        continue;
      }
      if (input.sourcePrefix && !chunk.sourceUri.startsWith(input.sourcePrefix)) {
        continue;
      }

      const key = normalizeHashKey(chunk);
      if (seen.has(key)) {
        dedupedCount += 1;
        continue;
      }
      seen.add(key);

      const chunkBytes = new TextEncoder().encode(chunk.content).byteLength;
      if (accepted.length >= maxChunks || returnedBytes + chunkBytes > maxBytes) {
        truncated = true;
        continue;
      }

      accepted.push(chunk);
      returnedBytes += chunkBytes;
    }

    return {
      ok: true,
      authorityRole: 'advisory_knowledge_only',
      isExecutionLedger: false,
      query,
      ...(input.projectTag ? { projectTag: input.projectTag } : {}),
      chunks: accepted,
      returnedBytes,
      maxBytes,
      truncated,
      dedupedCount,
      filteredStaleCount,
    };
  }

  async syncIncremental(input: PksIncrementalSyncInput): Promise<PksIncrementalSyncReceipt> {
    if (!this.provider) {
      throw new PksAdapterError('PKS_NOT_CONFIGURED', 'PKS provider is not configured.');
    }
    for (const doc of input.upserts ?? []) {
      const normalizedKind = doc.kind?.trim().toLowerCase();
      if (normalizedKind && FORBIDDEN_LEDGER_KINDS.has(normalizedKind)) {
        throw new PksAdapterError(
          'PKS_EXECUTION_LEDGER_FORBIDDEN',
          `PKS cannot store "${doc.kind}"; execution progress belongs to the canonical repository tracker.`,
        );
      }
    }
    return this.provider.syncIncremental(input);
  }

  async compactAndPrune(input: PksCompactAndPruneInput = {}): Promise<PksCompactAndPruneReceipt> {
    if (!this.provider) {
      throw new PksAdapterError('PKS_NOT_CONFIGURED', 'PKS provider is not configured.');
    }
    return this.provider.compactAndPrune({
      dryRun: input.dryRun ?? true,
      ...(input.pruneStaleBefore ? { pruneStaleBefore: input.pruneStaleBefore } : {}),
    });
  }
}
