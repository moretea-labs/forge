import type { ArchitectureFitnessPolicy } from './architecture-fitness-policy.ts';
import type { SourceRecord } from './architecture-health-graph.ts';
import { stripSwiftCommentsAndStrings } from './architecture-fitness-swift.ts';

export interface LanguageForbiddenEdgeMatch {
  ruleId: string;
  from: string;
  to: string;
  description: string;
}

/**
 * Strip Python # line comments and single/double/triple-quoted strings while preserving newlines.
 */
export function stripPythonCommentsAndStrings(source: string): string {
  let out = '';
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    if (ch === '#') {
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const triple = source[i + 1] === ch && source[i + 2] === ch;
      if (triple) {
        i += 3;
        while (i < len) {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          if (source[i] === ch && source[i + 1] === ch && source[i + 2] === ch) {
            i += 3;
            break;
          }
          if (source[i] === '\n') out += '\n';
          i += 1;
        }
        out += '""';
        continue;
      }
      i += 1;
      while (i < len && source[i] !== ch && source[i] !== '\n') {
        if (source[i] === '\\') i += 2;
        else i += 1;
      }
      if (source[i] === ch) i += 1;
      out += '""';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const PYTHON_STMT_KEYWORDS =
  /\b(?:import|from|def|class|return|if|elif|else|for|while|try|except|finally|with|raise|assert|yield|pass|break|continue|del|global|nonlocal|match|case)\b/g;

export function countPythonLogicalStatements(source: string): number {
  const cleaned = stripPythonCommentsAndStrings(source);
  let total = 0;
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const segments = trimmed
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean);
    for (const seg of segments) {
      const keywordHits = seg.match(PYTHON_STMT_KEYWORDS)?.length ?? 0;
      total += Math.max(1, keywordHits);
    }
  }
  return total;
}

export function extractPythonImports(source: string): string[] {
  const cleaned = stripPythonCommentsAndStrings(source);
  const imports = new Set<string>();
  for (const line of cleaned.split(/\r?\n/)) {
    for (const segment of line.split(';')) {
      const trimmed = segment.trim();
      const fromMatch = /^from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\b/.exec(trimmed);
      if (fromMatch?.[1]) {
        imports.add(fromMatch[1]);
        continue;
      }
      const importMatch = /^import\s+(.+)$/.exec(trimmed);
      if (importMatch?.[1]) {
        for (const item of importMatch[1].split(',')) {
          const mod = item
            .trim()
            .split(/\s+as\s+/)[0]
            ?.trim();
          if (mod && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(mod)) imports.add(mod);
        }
      }
    }
  }
  return [...imports].sort();
}

const RUST_STMT_KEYWORDS =
  /\b(?:use|mod|fn|struct|enum|trait|impl|type|const|static|let|return|if|else|match|for|while|loop|break|continue|extern|pub|async)\b/g;

export function countRustLogicalStatements(source: string): number {
  // Rust shares C-style // and nested block comments + double-quoted strings with Swift.
  const cleaned = stripSwiftCommentsAndStrings(source);
  let total = 0;
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed === '{' || trimmed === '}') continue;
    const segments = trimmed
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean);
    for (const seg of segments) {
      const keywordHits = seg.match(RUST_STMT_KEYWORDS)?.length ?? 0;
      total += Math.max(1, keywordHits);
    }
  }
  return total;
}

const RUST_USE_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+(?:::)?([A-Za-z_][A-Za-z0-9_]*)/;
const RUST_EXTERN_CRATE_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?extern\s+crate\s+([A-Za-z_][A-Za-z0-9_]*)/;

export function extractRustImports(source: string): string[] {
  const cleaned = stripSwiftCommentsAndStrings(source);
  const imports = new Set<string>();
  for (const line of cleaned.split(/\r?\n/)) {
    for (const segment of line.split(';')) {
      const useMatch = RUST_USE_RE.exec(segment);
      if (useMatch?.[1]) {
        imports.add(useMatch[1]);
        continue;
      }
      const externMatch = RUST_EXTERN_CRATE_RE.exec(segment);
      if (externMatch?.[1]) imports.add(externMatch[1]);
    }
  }
  return [...imports].sort();
}

function collectPrefixedForbiddenEdges(
  sources: SourceRecord[],
  policy: ArchitectureFitnessPolicy,
  prefix: 'python:' | 'rust:',
  extractor: (source: string) => string[],
): Map<string, LanguageForbiddenEdgeMatch> {
  const rules = policy.forbiddenEdges.filter((rule) => rule.toPrefix.startsWith(prefix));
  const matches = new Map<string, LanguageForbiddenEdgeMatch>();
  if (rules.length === 0) return matches;

  for (const record of sources) {
    const matchingRules = rules.filter((rule) => record.path.startsWith(rule.fromPrefix));
    if (matchingRules.length === 0) continue;
    for (const mod of extractor(record.source)) {
      const target = `${prefix}${mod}`;
      for (const rule of matchingRules) {
        if (
          target === rule.toPrefix ||
          target.startsWith(`${rule.toPrefix}.`) ||
          target.startsWith(`${rule.toPrefix}::`)
        ) {
          const key = `${rule.id}|${record.path}|${target}`;
          matches.set(key, {
            ruleId: rule.id,
            from: record.path,
            to: target,
            description: rule.description,
          });
        }
      }
    }
  }
  return matches;
}

export function collectPythonForbiddenEdges(
  sources: SourceRecord[],
  policy: ArchitectureFitnessPolicy,
): Map<string, LanguageForbiddenEdgeMatch> {
  return collectPrefixedForbiddenEdges(sources, policy, 'python:', extractPythonImports);
}

export function collectRustForbiddenEdges(
  sources: SourceRecord[],
  policy: ArchitectureFitnessPolicy,
): Map<string, LanguageForbiddenEdgeMatch> {
  return collectPrefixedForbiddenEdges(sources, policy, 'rust:', extractRustImports);
}
