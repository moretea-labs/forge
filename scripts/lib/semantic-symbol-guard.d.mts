export interface SemanticGuardSource {
	path: string;
	source: string;
}

export declare function forbiddenIdentifierReferenceViolationsFromSources(
	sources: SemanticGuardSource[],
	symbols: Iterable<string>,
): Set<string>;

export declare function forbiddenIdentifierOrLiteralPatternViolationsFromSources(
	sources: SemanticGuardSource[],
	expression: RegExp,
): Set<string>;

export interface ConditionalCallAssignmentContract {
	variableName: string;
	calleeName: string;
	requiredConditionFacts: string[];
	requiredArgumentPaths: string[];
	fallbackIdentifier?: string;
}

export declare function conditionalCallAssignmentViolationsFromSources(
	sources: SemanticGuardSource[],
	contract: ConditionalCallAssignmentContract,
): Set<string>;
