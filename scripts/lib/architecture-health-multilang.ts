import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';

export interface MultiLangSourceRecord {
  path: string;
  source: string;
}

export interface SwiftPackageTarget {
  kind: string;
  name: string;
}

export interface SwiftPackageManifestSummary {
  path: string;
  name: string | null;
  targets: SwiftPackageTarget[];
}

export interface SwiftCoverageSummary {
  manifests: SwiftPackageManifestSummary[];
  productionFileCount: number;
  testFileCount: number;
  totalLines: number;
  imports: Record<string, number>;
  declarations: {
    structs: number;
    classes: number;
    enums: number;
    actors: number;
    protocols: number;
    extensions: number;
  };
  topFilesByLines: Array<{ path: string; lines: number }>;
}

export interface RustCrateManifestSummary {
  path: string;
  name: string | null;
  version: string | null;
  edition: string | null;
  dependencyCount: number;
  dependencies: string[];
}

export interface RustCoverageSummary {
  manifests: RustCrateManifestSummary[];
  fileCount: number;
  totalLines: number;
  internalModules: string[];
  publicItems: number;
  tauriCommands: number;
  topFilesByLines: Array<{ path: string; lines: number }>;
}

export interface MultiLanguageArchitectureCoverage {
  swift: SwiftCoverageSummary;
  rust: RustCoverageSummary;
  limitations: string[];
}

const SKIPPED_DIRS = new Set(['.git', '.build', 'node_modules', 'dist', 'build', 'coverage', 'target', '.next']);

function toPosixPath(value: string): string {
  return value.split(sep).join('/');
}

function stripCStyleComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function lineCount(source: string): number {
  if (source.length === 0) return 0;
  return source.split(/\r?\n/).length;
}

function collectFilesByPredicate(
  root: string,
  predicate: (relPath: string, name: string) => boolean,
): MultiLangSourceRecord[] {
  const results: MultiLangSourceRecord[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const fullPath = join(dir, entry.name);
      const relPath = toPosixPath(relative(root, fullPath));
      if (!predicate(relPath, entry.name)) continue;
      results.push({ path: relPath, source: readFileSync(fullPath, 'utf8') });
    }
  };
  walk(root);
  return results.sort((left, right) => left.path.localeCompare(right.path));
}

export function parseSwiftPackageManifest(path: string, source: string): SwiftPackageManifestSummary {
  const cleaned = stripCStyleComments(source);
  const nameMatch = cleaned.match(/Package\s*\([\s\S]*?name\s*:\s*"([^"]+)"/);
  const targets: SwiftPackageTarget[] = [];
  const targetRegex = /\.(executableTarget|target|testTarget|systemLibrary|binaryTarget)\s*\(\s*name\s*:\s*"([^"]+)"/g;
  for (const match of cleaned.matchAll(targetRegex)) {
    targets.push({ kind: match[1]!, name: match[2]! });
  }
  return {
    path,
    name: nameMatch?.[1] ?? null,
    targets,
  };
}

export function analyzeSwiftSources(
  sources: MultiLangSourceRecord[],
  manifests: MultiLangSourceRecord[] = [],
): SwiftCoverageSummary {
  const parsedManifests = manifests.map((item) => parseSwiftPackageManifest(item.path, item.source));
  const imports: Record<string, number> = {};
  const declarations = {
    structs: 0,
    classes: 0,
    enums: 0,
    actors: 0,
    protocols: 0,
    extensions: 0,
  };
  let productionFileCount = 0;
  let testFileCount = 0;
  let totalLines = 0;
  const fileSizes: Array<{ path: string; lines: number }> = [];

  for (const record of sources) {
    if (record.path.endsWith('/Package.swift') || record.path === 'Package.swift') continue;
    const isTest = /(?:^|\/)Tests\//.test(record.path) || record.path.endsWith('Tests.swift');
    if (isTest) {
      testFileCount += 1;
      continue;
    }
    productionFileCount += 1;
    const lines = lineCount(record.source);
    totalLines += lines;
    fileSizes.push({ path: record.path, lines });

    const cleaned = stripCStyleComments(record.source);
    for (const match of cleaned.matchAll(
      /^\s*(?:@\w+\s+)*import\s+(?:(?:struct|class|enum|protocol|typealias|func|let|var)\s+)?([A-Za-z_][A-Za-z0-9_]*)/gm,
    )) {
      const mod = match[1]!;
      imports[mod] = (imports[mod] ?? 0) + 1;
    }
    declarations.structs += (cleaned.match(/\bstruct\s+[A-Za-z_]/g) ?? []).length;
    declarations.classes += (cleaned.match(/\bclass\s+[A-Za-z_]/g) ?? []).length;
    declarations.enums += (cleaned.match(/\benum\s+[A-Za-z_]/g) ?? []).length;
    declarations.actors += (cleaned.match(/\bactor\s+[A-Za-z_]/g) ?? []).length;
    declarations.protocols += (cleaned.match(/\bprotocol\s+[A-Za-z_]/g) ?? []).length;
    declarations.extensions += (cleaned.match(/\bextension\s+[A-Za-z_]/g) ?? []).length;
  }

  return {
    manifests: parsedManifests,
    productionFileCount,
    testFileCount,
    totalLines,
    imports: Object.fromEntries(
      Object.entries(imports).sort(
        ([leftName, leftCount], [rightName, rightCount]) => rightCount - leftCount || leftName.localeCompare(rightName),
      ),
    ),
    declarations,
    topFilesByLines: fileSizes
      .sort((left, right) => right.lines - left.lines || left.path.localeCompare(right.path))
      .slice(0, 10),
  };
}

export function parseCargoManifest(path: string, source: string): RustCrateManifestSummary {
  let section = '';
  let name: string | null = null;
  let version: string | null = null;
  let edition: string | null = null;
  const dependencies = new Set<string>();

  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const sectionMatch = line.match(/^\[(.+)\]$/);
    if (sectionMatch) {
      section = sectionMatch[1]!.trim();
      continue;
    }
    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1]!;
    const rawValue = kvMatch[2]!.trim();
    if (section === 'package') {
      const strMatch = rawValue.match(/^"([^"]+)"$/);
      if (key === 'name' && strMatch) name = strMatch[1]!;
      if (key === 'version' && strMatch) version = strMatch[1]!;
      if (key === 'edition' && strMatch) edition = strMatch[1]!;
    } else if (section === 'dependencies' || section === 'build-dependencies' || section.endsWith('.dependencies')) {
      dependencies.add(key);
    }
  }

  const sortedDeps = [...dependencies].sort();
  return {
    path,
    name,
    version,
    edition,
    dependencyCount: sortedDeps.length,
    dependencies: sortedDeps,
  };
}

export function analyzeRustSources(
  sources: MultiLangSourceRecord[],
  manifests: MultiLangSourceRecord[] = [],
): RustCoverageSummary {
  const parsedManifests = manifests.map((item) => parseCargoManifest(item.path, item.source));
  const internalModules = new Set<string>();
  let totalLines = 0;
  let publicItems = 0;
  let tauriCommands = 0;
  const fileSizes: Array<{ path: string; lines: number }> = [];

  for (const record of sources) {
    const lines = lineCount(record.source);
    totalLines += lines;
    fileSizes.push({ path: record.path, lines });

    const cleaned = stripCStyleComments(record.source);
    for (const match of cleaned.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/gm)) {
      internalModules.add(match[1]!);
    }
    publicItems += (
      cleaned.match(/^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const|static)\s+/gm) ?? []
    ).length;
    tauriCommands += (cleaned.match(/#\[\s*tauri::command\b/g) ?? []).length;
  }

  return {
    manifests: parsedManifests,
    fileCount: sources.length,
    totalLines,
    internalModules: [...internalModules].sort(),
    publicItems,
    tauriCommands,
    topFilesByLines: fileSizes
      .sort((left, right) => right.lines - left.lines || left.path.localeCompare(right.path))
      .slice(0, 10),
  };
}

export function collectMultiLanguageArchitectureCoverage(root: string): MultiLanguageArchitectureCoverage {
  const swiftFiles = collectFilesByPredicate(root, (_relPath, name) => extname(name) === '.swift');
  const swiftManifests = swiftFiles.filter(
    (item) => item.path === 'Package.swift' || item.path.endsWith('/Package.swift'),
  );
  const rustFiles = collectFilesByPredicate(root, (_relPath, name) => extname(name) === '.rs');
  const cargoManifests = collectFilesByPredicate(root, (_relPath, name) => name === 'Cargo.toml');

  return {
    swift: analyzeSwiftSources(swiftFiles, swiftManifests),
    rust: analyzeRustSources(rustFiles, cargoManifests),
    limitations: [
      'Swift and Rust inventories are manifest- and lexical-level diagnostics, not full swiftc/rustc semantic type graphs',
      'Cross-language FFI/IPC calls between Swift, Rust, and TypeScript runtime endpoints are not statically linked into one call graph',
    ],
  };
}
