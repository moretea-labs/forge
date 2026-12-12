import type { ArchitectureFitnessPolicy } from './architecture-fitness-policy.ts';
import type { SourceRecord } from './architecture-health-graph.ts';

export interface SwiftForbiddenEdgeMatch {
  ruleId: string;
  from: string;
  to: string;
  description: string;
}

/**
 * Strip Swift comments (including nested block comments) and string literals
 * so logical statement density and import extraction cannot be fooled by strings/comments.
 */
export function stripSwiftCommentsAndStrings(source: string): string {
  let out = '';
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          if (source[i] === '\n') out += '\n';
          i += 1;
        }
      }
      out += ' ';
      continue;
    }
    if (ch === '"' && next === '"' && source[i + 2] === '"') {
      i += 3;
      while (i < len) {
        if (source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
          i += 3;
          break;
        }
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      out += '""';
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < len && source[i] !== '"' && source[i] !== '\n') {
        if (source[i] === '\\') i += 2;
        else i += 1;
      }
      if (source[i] === '"') i += 1;
      out += '""';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const SWIFT_STMT_KEYWORDS =
  /\b(?:import|let|var|func|init|deinit|struct|class|enum|protocol|actor|extension|typealias|return|if|else|guard|switch|case|for|while|repeat|do|catch|throw|defer|break|continue)\b/g;

/**
 * Count logical Swift statements/declarations so semicolon-packed minification
 * triggers the same density-evasion guard as TypeScript AST statement density.
 */
export function countSwiftLogicalStatements(source: string): number {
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
      const keywordHits = seg.match(SWIFT_STMT_KEYWORDS)?.length ?? 0;
      total += Math.max(1, keywordHits);
    }
  }
  return total;
}

const SWIFT_IMPORT_RE =
  /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|internal|package|fileprivate|private)\s+)?import\s+(?:(?:typealias|struct|class|enum|protocol|let|var|func)\s+)?([A-Za-z_][A-Za-z0-9_]*)/;

export function extractSwiftImports(source: string): string[] {
  const cleaned = stripSwiftCommentsAndStrings(source);
  const imports = new Set<string>();
  for (const line of cleaned.split(/\r?\n/)) {
    for (const segment of line.split(';')) {
      const match = SWIFT_IMPORT_RE.exec(segment);
      if (match?.[1]) imports.add(match[1]);
    }
  }
  return [...imports].sort();
}

export function collectSwiftForbiddenEdges(
  sources: SourceRecord[],
  policy: ArchitectureFitnessPolicy,
): Map<string, SwiftForbiddenEdgeMatch> {
  const swiftRules = policy.forbiddenEdges.filter((rule) => rule.toPrefix.startsWith('swift:'));
  const matches = new Map<string, SwiftForbiddenEdgeMatch>();
  if (swiftRules.length === 0) return matches;

  for (const record of sources) {
    const matchingRules = swiftRules.filter((rule) => record.path.startsWith(rule.fromPrefix));
    if (matchingRules.length === 0) continue;
    const importedModules = extractSwiftImports(record.source);
    for (const mod of importedModules) {
      const target = `swift:${mod}`;
      for (const rule of matchingRules) {
        if (target === rule.toPrefix || target.startsWith(`${rule.toPrefix}.`)) {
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
