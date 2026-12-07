export interface DurableMutationSource {
	path: string;
	source: string;
}

export function durableMutationOwnerViolationsFromSources(sources: DurableMutationSource[]): Set<string>;

export function uniqueExportedFunctionDeclarationViolationsFromSources(
	sources: DurableMutationSource[],
	symbols: Map<string, string>,
): Set<string>;
