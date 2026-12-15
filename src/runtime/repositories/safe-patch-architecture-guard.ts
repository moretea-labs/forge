import {
  evaluateArchitectureWriteGuard,
  type ArchitectureGuardCandidateFile,
  type IncrementalArchitectureWarning,
} from '../control-plane/facade/architecture-write-feedback';
import { findOccurrence, type EditOperation } from '../editing/edit-operation-contract';

export interface ArchitecturePreflightFailure {
  chunkIndex: number;
  operationIndex: number;
  type: EditOperation['type'];
  path: string;
  code: 'ARCHITECTURE_VIOLATION';
  message: string;
}

/**
 * Mechanical pre-write architecture gate for sessionless safe-patch operations.
 * Returns structured preflight failures BEFORE any bytes are written to disk.
 */
export function checkSafePatchArchitectureGuard(
  repoRoot: string,
  candidates: ArchitectureGuardCandidateFile[],
  context: {
    chunkIndex: number;
    operationIndex: number;
    type: EditOperation['type'];
    fallbackPath: string;
  },
): ArchitecturePreflightFailure[] {
  const guard = evaluateArchitectureWriteGuard(repoRoot, candidates);
  if (!guard.enforced || guard.allowed) return [];
  return guard.violations.map((violation: IncrementalArchitectureWarning) => ({
    chunkIndex: context.chunkIndex,
    operationIndex: context.operationIndex,
    type: context.type,
    path: violation.path || context.fallbackPath,
    code: 'ARCHITECTURE_VIOLATION',
    message: `[${violation.ruleId}] ${violation.message} Remediation: ${violation.remediation}`,
  }));
}

export function snippetAround(content: string, needle: string, maxPreview = 240): {
  line: number;
  before: string;
  focus: string;
  after: string;
} {
  const lines = content.split(/\r?\n/);
  const index = needle ? content.indexOf(needle.slice(0, Math.min(needle.length, 80))) : -1;
  let lineIndex = 0;
  if (index >= 0) lineIndex = content.slice(0, index).split(/\r?\n/).length - 1;
  else {
    const trimmed = needle.trim().split(/\r?\n/).find(Boolean)?.slice(0, 21) ?? '';
    const found = trimmed ? lines.findIndex((line) => line.includes(trimmed)) : -1;
    lineIndex = Math.max(found, 0);
  }
  const before = lines
    .slice(Math.max(0, lineIndex - 3), lineIndex)
    .join('\n')
    .slice(-maxPreview);
  const focus = (lines[lineIndex] ?? '').slice(0, maxPreview);
  const after = lines
    .slice(lineIndex + 1, lineIndex + 4)
    .join('\n')
    .slice(0, maxPreview);
  return { line: lineIndex + 1, before, focus, after };
}

export function applyTextPreview(
  operation: Exclude<EditOperation, { type: 'create' | 'write' | 'delete' }>,
  before: string,
  requireUnique = false,
): string {
  if (operation.type === 'replace') {
    let after = before;
    for (const replacement of operation.replacements) {
      if (!replacement.oldText) throw new Error('replacement oldText is empty');
      const index = after.indexOf(replacement.oldText);
      if (index < 0) throw new Error('replacement text not found');
      if (requireUnique && after.indexOf(replacement.oldText, index + 1) >= 0)
        throw new Error(
          'replacement text is ambiguous; provide unique context or an exact file version for bulk replacement',
        );
      after = replacement.replaceAll
        ? after.split(replacement.oldText).join(replacement.newText)
        : after.slice(0, index) + replacement.newText + after.slice(index + replacement.oldText.length);
    }
    return after;
  }
  if (operation.type === 'prepend') return operation.content + before;
  if (operation.type === 'append') return before + operation.content;
  const anchored = operation as Extract<EditOperation, { type: 'insert_before' | 'insert_after' }>;
  if (!anchored.anchor) throw new Error('anchor is empty');
  const occurrence = Math.max(1, Math.trunc(anchored.occurrence ?? 1));
  const index = findOccurrence(before, anchored.anchor, occurrence);
  if (index < 0) throw new Error('anchor occurrence ' + occurrence + ' not found');
  if (requireUnique && (occurrence !== 1 || before.indexOf(anchored.anchor, index + 1) >= 0))
    throw new Error('anchor is ambiguous; provide unique context or an exact file version for ordinal insertion');
  const insertion = anchored.type === 'insert_before' ? index : index + anchored.anchor.length;
  return before.slice(0, insertion) + anchored.content + before.slice(insertion);
}
