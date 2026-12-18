import type { PksIncrementalSyncDocument } from './pks-adapter';

export const DEFAULT_MAX_INDEX_FILE_BYTES = 2 * 1024 * 1024;

const ALLOWED_DOCUMENT_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.rst',
  '.org',
  '.pdf',
  '.docx',
  '.rtf',
  '.csv',
]);

const SKIPPED_DIRECTORY_SEGMENTS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'target',
  'dist',
  'build',
  '.build',
  'deriveddata',
  'pods',
  '.next',
  '.nuxt',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'vendor',
  '.secrets',
  'secrets',
  'credentials',
]);

const SENSITIVE_BASENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.mobileprovision$/i,
  /^id_(?:rsa|ed25519|ecdsa)/i,
  /secret/i,
  /credential/i,
];

export interface WorkspaceIndexDecision {
  indexable: boolean;
  reason?: string;
}

/**
 * Silent infrastructure policy determining whether a workspace file should be
 * indexed for background document search without hurting indexing performance
 * or leaking secrets / code-repo build artifacts.
 */
export function shouldIndexWorkspaceFile(
  filePath: string,
  options?: { sizeBytes?: number; maxBytes?: number },
): WorkspaceIndexDecision {
  const normalized = filePath.replace(/\\/g, '/').trim();
  if (!normalized) return { indexable: false, reason: 'empty_path' };

  const segments = normalized.split('/').filter(Boolean);
  const basename = segments.at(-1) ?? '';
  const dirSegments = segments.slice(0, -1);

  for (const seg of dirSegments) {
    if (SKIPPED_DIRECTORY_SEGMENTS.has(seg.toLowerCase())) {
      return { indexable: false, reason: `skipped_directory:${seg.toLowerCase()}` };
    }
  }

  for (const pattern of SENSITIVE_BASENAME_PATTERNS) {
    if (pattern.test(basename)) {
      return { indexable: false, reason: 'sensitive_filename' };
    }
  }

  const dotIndex = basename.lastIndexOf('.');
  const ext = dotIndex >= 0 ? basename.slice(dotIndex).toLowerCase() : '';
  if (!ALLOWED_DOCUMENT_EXTENSIONS.has(ext)) {
    return { indexable: false, reason: 'unsupported_extension' };
  }

  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_INDEX_FILE_BYTES;
  if (typeof options?.sizeBytes === 'number' && options.sizeBytes > maxBytes) {
    return { indexable: false, reason: 'file_too_large' };
  }

  return { indexable: true };
}

export function filterIndexableWorkspaceDocuments(
  docs: readonly PksIncrementalSyncDocument[],
): { allowed: PksIncrementalSyncDocument[]; skippedCount: number } {
  const allowed: PksIncrementalSyncDocument[] = [];
  let skippedCount = 0;
  for (const doc of docs) {
    const decision = shouldIndexWorkspaceFile(doc.sourceUri);
    if (decision.indexable) {
      allowed.push(doc);
    } else {
      skippedCount += 1;
    }
  }
  return { allowed, skippedCount };
}
