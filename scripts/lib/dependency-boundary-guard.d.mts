import type { SourceRecord } from './typescript-source-graph.mjs';

export interface DependencyBoundaryRule {
	id: string;
	description: string;
	specifierPattern?: RegExp;
	targetPathPattern?: RegExp;
	fromPathPrefix?: string;
	fromPaths?: string[];
	excludedFromPaths?: string[];
}

export function dependencyBoundaryViolationsFromSources(
	sources: SourceRecord[],
	rules: DependencyBoundaryRule[],
): string[];
