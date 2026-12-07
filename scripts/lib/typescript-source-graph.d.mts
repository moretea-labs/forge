export interface SourceRecord {
	path: string;
	source: string;
}

export interface StaticImportRecord {
	from: string;
	specifier: string;
	line: number;
	kind: 'import' | 'export' | 'dynamic-import' | 'require' | 'import-equals';
}

export interface UnresolvedImport {
	from: string;
	specifier: string;
	line: number;
}

export interface SourceGraphAnalysis {
	graph: Map<string, Set<string>>;
	imports: StaticImportRecord[];
	unresolvedRelativeImports: UnresolvedImport[];
	nonRelativeImportCount: number;
	nonLiteralImportCount: number;
	sourceFileCount: number;
}

export function extractStaticImports(sources: SourceRecord[]): {
	imports: StaticImportRecord[];
	nonLiteralImportCount: number;
};

export function analyzeSourceGraph(sources: SourceRecord[]): SourceGraphAnalysis;
