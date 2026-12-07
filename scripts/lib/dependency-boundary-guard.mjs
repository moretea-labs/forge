import { analyzeSourceGraph } from './typescript-source-graph.mjs';

export function dependencyBoundaryViolationsFromSources(sources, rules) {
  const { resolvedImports } = analyzeSourceGraph(sources);
  const violations = [];

  for (const rule of rules) {
    const excluded = new Set(rule.excludedFromPaths ?? []);
    const specifierPattern = rule.specifierPattern
      ? new RegExp(rule.specifierPattern.source, rule.specifierPattern.flags.replace(/[gy]/g, ''))
      : undefined;
    const targetPathPattern = rule.targetPathPattern
      ? new RegExp(rule.targetPathPattern.source, rule.targetPathPattern.flags.replace(/[gy]/g, ''))
      : undefined;

    for (const item of resolvedImports) {
      if (rule.fromPathPrefix && !item.from.startsWith(rule.fromPathPrefix)) continue;
      if (rule.fromPaths && !rule.fromPaths.includes(item.from)) continue;
      if (excluded.has(item.from)) continue;

      const targetMatch = item.resolution === 'source' && item.target && targetPathPattern?.test(item.target);
      const unresolvedSpecifierMatch = item.resolution !== 'source' && specifierPattern?.test(item.specifier);
      if (!targetMatch && !unresolvedSpecifierMatch) continue;

      violations.push(
        'dependency-boundary[' +
          rule.id +
          ']: ' +
          rule.description +
          ': ' +
          item.from +
          ':' +
          item.line +
          ' -> ' +
          (item.target ?? item.specifier),
      );
    }
  }

  return [...new Set(violations)].sort();
}
