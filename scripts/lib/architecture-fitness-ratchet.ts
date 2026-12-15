import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import ts from 'typescript';
import {
  ARCHITECTURE_FITNESS_POLICY_PATH,
  type ArchitectureFitnessFinding,
  type ArchitectureFitnessPolicy,
  type ScopedFitnessException,
  classifyFile,
  detectPolicyIntegrityViolations,
  loadArchitectureFitnessPolicy,
  parseArchitectureFitnessPolicy,
  resolveFileBudget,
} from './architecture-fitness-policy.ts';
import {
  type SourceRecord,
  analyzeSourceGraph,
  moduleForPath,
  stronglyConnectedComponents,
} from './architecture-health-graph.ts';
import { collectSwiftForbiddenEdges, countSwiftLogicalStatements } from './architecture-fitness-swift.ts';
import {
  collectPythonForbiddenEdges,
  collectRustForbiddenEdges,
  countPythonLogicalStatements,
  countRustLogicalStatements,
} from './architecture-fitness-languages.ts';

export interface ArchitectureFitnessCoverage {
  typescriptFiles: number;
  swiftFiles: number;
  pythonFiles: number;
  rustFiles: number;
  unsupportedExtensions: string[];
}

export interface ArchitectureFitnessResult {
  schemaVersion: 'forge-architecture-fitness/v1';
  passed: boolean;
  baseRef: string;
  candidateRef: string;
  policyPath: string;
  coverage: ArchitectureFitnessCoverage;
  summary: {
    blockingCount: number;
    advisoryCount: number;
    evaluatedFiles: number;
    durationMs: number;
  };
  findings: ArchitectureFitnessFinding[];
}

export interface EvaluateArchitectureFitnessInput {
  baseSources: SourceRecord[];
  candidateSources: SourceRecord[];
  trustedPolicy: ArchitectureFitnessPolicy;
  candidatePolicy?: ArchitectureFitnessPolicy;
  renames?: Record<string, string>;
  baseRef?: string;
  candidateRef?: string;
  policyPath?: string;
  allowPolicyChange?: boolean;
  now?: Date;
  extraUnsupportedExtensions?: string[];
}

const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.mjs']);
const UNSUPPORTED_CODE_EXTENSIONS = new Set([
  '.go',
  '.java',
  '.kt',
  '.rb',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.cs',
  '.php',
  '.sh',
]);
const SKIPPED_DIRS = new Set(['.git', '.build', 'node_modules', 'dist', 'build', 'coverage', 'target', '.next']);

export function countPhysicalLines(source: string): number {
  if (source.length === 0) return 0;
  return source.endsWith('\n') ? source.split(/\r?\n/).length - 1 : source.split(/\r?\n/).length;
}

function countTypeScriptStatements(path: string, source: string): number {
  const kind = path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind);
  let statements = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isStatement(node) && !ts.isBlock(node) && !ts.isEmptyStatement(node)) {
      statements += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return statements;
}

function matchingActiveException(
  exceptions: ScopedFitnessException[],
  path: string,
  ruleId: ArchitectureFitnessFinding['ruleId'],
  afterLines: number,
  now: Date,
): ScopedFitnessException | undefined {
  return exceptions.find((item) => {
    if (item.path !== path || item.ruleId !== ruleId) return false;
    const expiryMs = Date.parse(item.expiresAt);
    if (Number.isNaN(expiryMs) || expiryMs <= now.getTime()) return false;
    if (typeof item.maxLines === 'number' && afterLines > item.maxLines) return false;
    return true;
  });
}

function extractCycleSignatures(graph: Map<string, Set<string>>): Map<string, Set<string>> {
  const sccs = stronglyConnectedComponents(graph);
  const cycles = new Map<string, Set<string>>();
  for (const component of sccs) {
    const memberSet = new Set(component);
    const key = component.join('|');
    const internalEdges = new Set<string>();
    for (const from of component) {
      for (const to of graph.get(from) ?? []) {
        if (memberSet.has(to)) internalEdges.add(`${from}->${to}`);
      }
    }
    cycles.set(key, internalEdges);
  }
  return cycles;
}

function buildModuleGraph(fileGraph: Map<string, Set<string>>): Map<string, Set<string>> {
  const moduleGraph = new Map<string, Set<string>>();
  for (const [from, targets] of fileGraph) {
    const fromMod = moduleForPath(from);
    if (!moduleGraph.has(fromMod)) moduleGraph.set(fromMod, new Set());
    for (const to of targets) {
      const toMod = moduleForPath(to);
      if (toMod === fromMod) continue;
      moduleGraph.get(fromMod)!.add(toMod);
      if (!moduleGraph.has(toMod)) moduleGraph.set(toMod, new Set());
    }
  }
  return moduleGraph;
}

function compareCycleMaps(
  baseCycles: Map<string, Set<string>>,
  candidateCycles: Map<string, Set<string>>,
  kind: 'file' | 'module',
  blockNew: boolean,
  blockWorsened: boolean,
): ArchitectureFitnessFinding[] {
  const findings: ArchitectureFitnessFinding[] = [];
  const baseMembersList = [...baseCycles.entries()].map(([key, edges]) => ({
    key,
    members: new Set(key.split('|')),
    edges,
  }));

  for (const [candidateKey, candidateEdges] of candidateCycles) {
    const exactBase = baseCycles.get(candidateKey);
    if (exactBase) {
      const addedEdges = [...candidateEdges].filter((edge) => !exactBase.has(edge)).sort();
      if (addedEdges.length > 0 && blockWorsened) {
        findings.push({
          ruleId: 'arch.dependency.worsened-cycle',
          severity: 'blocking',
          path: candidateKey.split('|')[0] ?? candidateKey,
          symbolOrEdge: addedEdges.join(', '),
          before: exactBase.size,
          after: candidateEdges.size,
          threshold: exactBase.size,
          evidence: `Existing ${kind} cycle [${candidateKey.replaceAll('|', ', ')}] gained ${addedEdges.length} directed edge(s): ${addedEdges.join(', ')}.`,
          remediation: 'Break the newly added cyclic edge by inverting the dependency or extracting shared types.',
        });
      }
      continue;
    }

    const candidateMembers = candidateKey.split('|');
    const candidateMemberSet = new Set(candidateMembers);
    const shrunkBase = baseMembersList.find((base) => candidateMembers.every((member) => base.members.has(member)));
    if (shrunkBase) {
      const addedEdges = [...candidateEdges].filter((edge) => !shrunkBase.edges.has(edge)).sort();
      if (addedEdges.length > 0 && blockWorsened) {
        findings.push({
          ruleId: 'arch.dependency.worsened-cycle',
          severity: 'blocking',
          path: candidateMembers[0] ?? candidateKey,
          symbolOrEdge: addedEdges.join(', '),
          before: shrunkBase.edges.size,
          after: candidateEdges.size,
          threshold: shrunkBase.edges.size,
          evidence: `Existing ${kind} cycle [${candidateMembers.join(', ')}] gained ${addedEdges.length} directed edge(s): ${addedEdges.join(', ')}.`,
          remediation: 'Break the newly added cyclic edge by inverting the dependency or extracting shared types.',
        });
      }
      continue;
    }

    const expandedBase = baseMembersList.find((base) =>
      [...base.members].every((member) => candidateMemberSet.has(member)),
    );

    if (expandedBase && blockWorsened) {
      const addedMembers = candidateMembers.filter((member) => !expandedBase.members.has(member));
      findings.push({
        ruleId: 'arch.dependency.worsened-cycle',
        severity: 'blocking',
        path: addedMembers[0] ?? candidateMembers[0] ?? candidateKey,
        symbolOrEdge: candidateMembers.join(' <-> '),
        before: expandedBase.members.size,
        after: candidateMembers.length,
        threshold: expandedBase.members.size,
        evidence: `Existing ${kind} cycle expanded with new member(s): ${addedMembers.join(', ')}.`,
        remediation: 'Keep the new/modified module outside the existing cycle.',
      });
    } else if (blockNew) {
      findings.push({
        ruleId: 'arch.dependency.new-cycle',
        severity: 'blocking',
        path: candidateMembers[0] ?? candidateKey,
        symbolOrEdge: [...candidateEdges].sort().join(', '),
        before: 0,
        after: candidateMembers.length,
        threshold: 0,
        evidence: `Introduced new ${kind} dependency cycle across [${candidateMembers.join(', ')}].`,
        remediation: 'Eliminate the circular import by extracting shared contracts into a lower layer.',
      });
    }
  }
  return findings;
}

function collectForbiddenEdges(
  sources: SourceRecord[],
  policy: ArchitectureFitnessPolicy,
): Map<string, { ruleId: string; from: string; to: string; description: string }> {
  const analysis = analyzeSourceGraph(sources.filter((item) => TS_EXTENSIONS.has(extname(item.path))));
  const matched = new Map<string, { ruleId: string; from: string; to: string; description: string }>();
  for (const [from, targets] of analysis.graph) {
    for (const to of targets) {
      for (const rule of policy.forbiddenEdges) {
        if (from.startsWith(rule.fromPrefix) && to.startsWith(rule.toPrefix)) {
          matched.set(`${rule.id}|${from}|${to}`, {
            ruleId: rule.id,
            from,
            to,
            description: rule.description,
          });
        }
      }
    }
  }
  return matched;
}

function indexDeletedOverLimitByModule(
  baseByPath: Map<string, SourceRecord>,
  candidateByPath: Map<string, SourceRecord>,
  renames: Record<string, string>,
  policy: ArchitectureFitnessPolicy,
): Map<string, Array<{ path: string; lines: number }>> {
  const deleted = new Map<string, Array<{ path: string; lines: number }>>();
  for (const [basePath, baseRecord] of baseByPath) {
    if (candidateByPath.has(basePath) || renames[basePath]) continue;
    if (classifyFile(basePath, policy) !== 'production') continue;
    const budget = resolveFileBudget(basePath, policy);
    const baseLines = countPhysicalLines(baseRecord.source);
    if (baseLines <= budget.maxLines) continue;
    const mod = moduleForPath(basePath);
    const list = deleted.get(mod) ?? [];
    list.push({ path: basePath, lines: baseLines });
    deleted.set(mod, list);
  }
  return deleted;
}

function evaluateNewProductionFile(options: {
  record: SourceRecord;
  afterLines: number;
  budget: ReturnType<typeof resolveFileBudget>;
  deletedOverLimitByModule: Map<string, Array<{ path: string; lines: number }>>;
  policy: ArchitectureFitnessPolicy;
  now: Date;
}): ArchitectureFitnessFinding | undefined {
  const { record, afterLines, budget, deletedOverLimitByModule, policy, now } = options;
  const deletedHotspots = deletedOverLimitByModule.get(moduleForPath(record.path)) ?? [];
  const transferCandidate = deletedHotspots.find((item) => afterLines > budget.maxLines && afterLines > item.lines);
  if (transferCandidate) {
    return {
      ruleId: 'arch.file-budget.debt-transfer',
      severity: 'blocking',
      path: record.path,
      symbolOrEdge: transferCandidate.path,
      before: transferCandidate.lines,
      after: afterLines,
      threshold: transferCandidate.lines,
      evidence: `New over-limit file (${afterLines} lines) exceeds deleted oversized file ${transferCandidate.path} (${transferCandidate.lines} lines) in module ${moduleForPath(record.path)}.`,
      remediation: 'Decompose responsibilities below budget instead of recreating an oversized file.',
    };
  }
  if (afterLines > budget.maxLines) {
    const exception = matchingActiveException(
      policy.exceptions,
      record.path,
      'arch.file-budget.new-over-limit',
      afterLines,
      now,
    );
    return {
      ruleId: 'arch.file-budget.new-over-limit',
      severity: exception ? 'advisory' : 'blocking',
      path: record.path,
      before: 0,
      after: afterLines,
      threshold: budget.maxLines,
      evidence: exception
        ? `New production file (${afterLines} lines, role=${budget.roleId}) exceeds ${budget.maxLines} lines; covered by exception until ${exception.expiresAt}.`
        : `New production file (${afterLines} lines, role=${budget.roleId}) exceeds hard limit of ${budget.maxLines} lines.`,
      remediation: 'Split by cohesive domain responsibilities before adding the file.',
    };
  }
  if (afterLines > budget.advisoryLines) {
    return {
      ruleId: 'arch.file-budget.advisory',
      severity: 'advisory',
      path: record.path,
      before: 0,
      after: afterLines,
      threshold: budget.advisoryLines,
      evidence: `New production file (${afterLines} lines, role=${budget.roleId}) exceeds advisory threshold (${budget.advisoryLines} lines).`,
      remediation: 'Keep responsibilities cohesive before the file approaches the hard limit.',
    };
  }
  return undefined;
}

function evaluateSingleFileBudget(options: {
  record: SourceRecord;
  ext: string;
  baseByPath: Map<string, SourceRecord>;
  reverseRenames: Map<string, string>;
  deletedOverLimitByModule: Map<string, Array<{ path: string; lines: number }>>;
  policy: ArchitectureFitnessPolicy;
  now: Date;
}): ArchitectureFitnessFinding[] {
  const { record, ext, baseByPath, reverseRenames, deletedOverLimitByModule, policy, now } = options;
  const classification = classifyFile(record.path, policy);
  const budget = resolveFileBudget(record.path, policy);
  const afterLines = countPhysicalLines(record.source);
  const originPath = reverseRenames.get(record.path) ?? record.path;
  const baseRecord = baseByPath.get(originPath);
  const beforeLines = baseRecord ? countPhysicalLines(baseRecord.source) : undefined;
  const findings: ArchitectureFitnessFinding[] = [];

  if (classification === 'test') {
    if (afterLines > budget.maxLines && (beforeLines === undefined || afterLines > beforeLines)) {
      findings.push({
        ruleId: 'arch.file-budget.advisory',
        severity: 'advisory',
        path: record.path,
        before: beforeLines ?? 0,
        after: afterLines,
        threshold: budget.maxLines,
        evidence: `Test file exceeds ${budget.maxLines} lines (${afterLines} lines); advisory only.`,
        remediation: 'Consider grouping focused fixtures/tests by domain if readability degrades.',
      });
    }
    return findings;
  }

  if (TS_EXTENSIONS.has(ext) || ext === '.swift' || ext === '.py' || ext === '.rs') {
    const statements = TS_EXTENSIONS.has(ext)
      ? countTypeScriptStatements(record.path, record.source)
      : ext === '.swift'
        ? countSwiftLogicalStatements(record.source)
        : ext === '.py'
          ? countPythonLogicalStatements(record.source)
          : countRustLogicalStatements(record.source);
    const density = afterLines > 0 ? statements / afterLines : 0;
    const minStatements = budget.minStatementsForDensityCheck ?? 120;
    const maxDensity = budget.maxStatementsPerLine ?? 2.5;
    if (statements >= minStatements && density > maxDensity) {
      findings.push({
        ruleId: 'arch.file-budget.density-evasion',
        severity: 'blocking',
        path: record.path,
        before: beforeLines ?? 0,
        after: Number(density.toFixed(2)),
        threshold: maxDensity,
        evidence: `Logical statement density ${density.toFixed(2)} statements/line (${statements} statements in ${afterLines} lines) indicates compressed/minified formatting.`,
        remediation: 'Format normally and decompose responsibilities instead of compressing lines.',
      });
    }
  }

  if (beforeLines === undefined) {
    const finding = evaluateNewProductionFile({
      record,
      afterLines,
      budget,
      deletedOverLimitByModule,
      policy,
      now,
    });
    if (finding) findings.push(finding);
    return findings;
  }

  if (afterLines > budget.maxLines && afterLines > beforeLines) {
    const exception = matchingActiveException(
      policy.exceptions,
      record.path,
      'arch.file-budget.ratchet-growth',
      afterLines,
      now,
    );
    findings.push({
      ruleId: 'arch.file-budget.ratchet-growth',
      severity: exception ? 'advisory' : 'blocking',
      path: record.path,
      symbolOrEdge: originPath !== record.path ? `${originPath} -> ${record.path}` : undefined,
      before: beforeLines,
      after: afterLines,
      threshold: Math.max(budget.maxLines, beforeLines),
      evidence: exception
        ? `File grew from ${beforeLines} to ${afterLines} lines (role=${budget.roleId}, limit=${budget.maxLines}); covered by exception until ${exception.expiresAt}.`
        : `File grew from ${beforeLines} to ${afterLines} lines across/above ${budget.maxLines}-line limit (role=${budget.roleId}).`,
      remediation: 'Extract cohesive behavior into a dedicated module so this file stays equal or shrinks.',
    });
  }
  return findings;
}

function evaluateDependencyRegressions(options: {
  baseSources: SourceRecord[];
  candidateSources: SourceRecord[];
  reverseRenames: Map<string, string>;
  policy: ArchitectureFitnessPolicy;
}): ArchitectureFitnessFinding[] {
  const { baseSources, candidateSources, reverseRenames, policy } = options;
  const baseProdTs = baseSources.filter(
    (item) => TS_EXTENSIONS.has(extname(item.path)) && classifyFile(item.path, policy) === 'production',
  );
  const candProdTs = candidateSources.filter(
    (item) => TS_EXTENSIONS.has(extname(item.path)) && classifyFile(item.path, policy) === 'production',
  );
  const baseGraph = analyzeSourceGraph(baseProdTs).graph;
  const candGraph = analyzeSourceGraph(candProdTs).graph;
  const findings: ArchitectureFitnessFinding[] = [
    ...compareCycleMaps(
      extractCycleSignatures(baseGraph),
      extractCycleSignatures(candGraph),
      'file',
      policy.cycles.blockNewFileCycles,
      policy.cycles.blockWorsenedFileCycles,
    ),
    ...compareCycleMaps(
      extractCycleSignatures(buildModuleGraph(baseGraph)),
      extractCycleSignatures(buildModuleGraph(candGraph)),
      'module',
      policy.cycles.blockNewModuleCycles,
      policy.cycles.blockWorsenedModuleCycles,
    ),
  ];

  const baseProdSwift = baseSources.filter(
    (item) => extname(item.path) === '.swift' && classifyFile(item.path, policy) === 'production',
  );
  const candProdSwift = candidateSources.filter(
    (item) => extname(item.path) === '.swift' && classifyFile(item.path, policy) === 'production',
  );
  const baseProdPy = baseSources.filter(
    (item) => extname(item.path) === '.py' && classifyFile(item.path, policy) === 'production',
  );
  const candProdPy = candidateSources.filter(
    (item) => extname(item.path) === '.py' && classifyFile(item.path, policy) === 'production',
  );
  const baseProdRs = baseSources.filter(
    (item) => extname(item.path) === '.rs' && classifyFile(item.path, policy) === 'production',
  );
  const candProdRs = candidateSources.filter(
    (item) => extname(item.path) === '.rs' && classifyFile(item.path, policy) === 'production',
  );
  const baseForbidden = new Map([
    ...collectForbiddenEdges(baseProdTs, policy),
    ...collectSwiftForbiddenEdges(baseProdSwift, policy),
    ...collectPythonForbiddenEdges(baseProdPy, policy),
    ...collectRustForbiddenEdges(baseProdRs, policy),
  ]);
  const candForbidden = new Map([
    ...collectForbiddenEdges(candProdTs, policy),
    ...collectSwiftForbiddenEdges(candProdSwift, policy),
    ...collectPythonForbiddenEdges(candProdPy, policy),
    ...collectRustForbiddenEdges(candProdRs, policy),
  ]);
  for (const [edgeKey, edge] of candForbidden) {
    const mappedFrom = reverseRenames.get(edge.from) ?? edge.from;
    const mappedTo = reverseRenames.get(edge.to) ?? edge.to;
    const mappedKey = `${edge.ruleId}|${mappedFrom}|${mappedTo}`;
    if (!baseForbidden.has(edgeKey) && !baseForbidden.has(mappedKey)) {
      findings.push({
        ruleId: 'arch.dependency.forbidden-edge',
        severity: 'blocking',
        path: edge.from,
        symbolOrEdge: `${edge.from} -> ${edge.to} [${edge.ruleId}]`,
        before: 0,
        after: 1,
        threshold: 0,
        evidence: `Newly introduced forbidden dependency edge (${edge.ruleId}): ${edge.description}.`,
        remediation: 'Route through an allowed public contract or invert the dependency.',
      });
    }
  }
  return findings;
}

export function evaluateArchitectureFitness(input: EvaluateArchitectureFitnessInput): ArchitectureFitnessResult {
  const startedAt = performance.now();
  const now = input.now ?? new Date();
  const policy = input.trustedPolicy;
  const candidatePolicy = input.candidatePolicy ?? policy;
  const policyPath = input.policyPath ?? ARCHITECTURE_FITNESS_POLICY_PATH;
  const findings = detectPolicyIntegrityViolations({
    policyPath,
    basePolicy: input.candidatePolicy ? policy : undefined,
    candidatePolicy,
    allowPolicyChange: input.allowPolicyChange,
    now,
  });

  const renames = input.renames ?? {};
  const reverseRenames = new Map<string, string>(
    Object.entries(renames).map(([oldPath, newPath]) => [newPath, oldPath]),
  );
  const baseByPath = new Map<string, SourceRecord>(input.baseSources.map((item) => [item.path, item]));
  const candidateByPath = new Map<string, SourceRecord>(input.candidateSources.map((item) => [item.path, item]));
  const deletedOverLimitByModule = indexDeletedOverLimitByModule(baseByPath, candidateByPath, renames, policy);

  const supported = new Set(policy.supportedExtensions);
  const unsupportedExtensions = new Set<string>(input.extraUnsupportedExtensions ?? []);
  let typescriptFiles = 0;
  let swiftFiles = 0;
  let pythonFiles = 0;
  let rustFiles = 0;
  let evaluatedFiles = 0;

  for (const record of input.candidateSources) {
    const ext = extname(record.path);
    if (!supported.has(ext)) {
      if (ext) unsupportedExtensions.add(ext);
      continue;
    }
    if (classifyFile(record.path, policy) === 'excluded') continue;
    evaluatedFiles += 1;
    if (TS_EXTENSIONS.has(ext)) typescriptFiles += 1;
    else if (ext === '.swift') swiftFiles += 1;
    else if (ext === '.py') pythonFiles += 1;
    else if (ext === '.rs') rustFiles += 1;

    findings.push(
      ...evaluateSingleFileBudget({
        record,
        ext,
        baseByPath,
        reverseRenames,
        deletedOverLimitByModule,
        policy,
        now,
      }),
    );
  }

  findings.push(
    ...evaluateDependencyRegressions({
      baseSources: input.baseSources,
      candidateSources: input.candidateSources,
      reverseRenames,
      policy,
    }),
  );

  const blockingCount = findings.filter((item) => item.severity === 'blocking').length;
  return {
    schemaVersion: 'forge-architecture-fitness/v1',
    passed: blockingCount === 0,
    baseRef: input.baseRef ?? policy.trustedBaseRef,
    candidateRef: input.candidateRef ?? 'workspace',
    policyPath,
    coverage: {
      typescriptFiles,
      swiftFiles,
      pythonFiles,
      rustFiles,
      unsupportedExtensions: [...unsupportedExtensions].sort(),
    },
    summary: {
      blockingCount,
      advisoryCount: findings.length - blockingCount,
      evaluatedFiles,
      durationMs: Number((performance.now() - startedAt).toFixed(2)),
    },
    findings,
  };
}

function collectDiskSources(
  root: string,
  roots: string[],
  extensions: Set<string>,
): { sources: SourceRecord[]; unsupportedExtensions: string[] } {
  const results: SourceRecord[] = [];
  const unsupported = new Set<string>();
  const visit = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith('.')) visit(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = extname(entry.name);
      if (!extensions.has(ext)) {
        if (UNSUPPORTED_CODE_EXTENSIONS.has(ext)) unsupported.add(ext);
        continue;
      }
      const fullPath = join(dir, entry.name);
      results.push({
        path: relative(root, fullPath).split(sep).join('/'),
        source: readFileSync(fullPath, 'utf8'),
      });
    }
  };
  for (const sourceRoot of roots) visit(join(root, sourceRoot));
  return {
    sources: results.sort((left, right) => left.path.localeCompare(right.path)),
    unsupportedExtensions: [...unsupported].sort(),
  };
}

function collectGitSources(repoRoot: string, ref: string, roots: string[], extensions: Set<string>): SourceRecord[] {
  const treeOut = execFileSync('git', ['ls-tree', '-r', '-z', ref, '--', ...roots], {
    cwd: repoRoot,
    maxBuffer: 32 * 1024 * 1024,
  }).toString('utf8');
  const entries: Array<{ path: string; oid: string }> = [];
  for (const record of treeOut.split('\0')) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx).split(' ');
    const oid = meta[2];
    const path = record.slice(tabIdx + 1);
    if (oid && path && extensions.has(extname(path))) {
      entries.push({ path, oid });
    }
  }
  entries.sort((left, right) => left.path.localeCompare(right.path));
  if (entries.length === 0) return [];

  const batchInput = `${entries.map((item) => item.oid).join('\n')}\n`;
  const batchOutput = execFileSync('git', ['cat-file', '--batch'], {
    cwd: repoRoot,
    input: batchInput,
    maxBuffer: 128 * 1024 * 1024,
  });

  const sources: SourceRecord[] = [];
  let offset = 0;
  for (const entry of entries) {
    const newlineIdx = batchOutput.indexOf(0x0a, offset);
    if (newlineIdx === -1) break;
    const header = batchOutput.subarray(offset, newlineIdx).toString('utf8');
    offset = newlineIdx + 1;
    const parts = header.split(' ');
    const size = Number(parts[2] ?? 0);
    if (!Number.isFinite(size) || size < 0) break;
    const content = batchOutput.subarray(offset, offset + size).toString('utf8');
    offset += size + 1;
    sources.push({ path: entry.path, source: content });
  }
  return sources;
}

function detectGitRenames(repoRoot: string, baseRef: string, candidateRef?: string): Record<string, string> {
  const args = candidateRef
    ? ['diff', '--name-status', '-M', '-z', `${baseRef}..${candidateRef}`]
    : ['diff', '--name-status', '-M', '-z', baseRef];
  const output = execFileSync('git', args, { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 }).toString('utf8');
  const tokens = output.split('\0');
  const renames: Record<string, string> = {};
  for (let index = 0; index < tokens.length; index += 1) {
    const status = tokens[index] ?? '';
    if (status.startsWith('R')) {
      const oldPath = tokens[index + 1];
      const newPath = tokens[index + 2];
      if (oldPath && newPath) renames[oldPath] = newPath;
      index += 2;
    } else if (status) {
      index += 1;
    }
  }
  return renames;
}

export function evaluateRepositoryArchitectureFitness(options: {
  repoRoot: string;
  candidateRoot?: string;
  baseRef?: string;
  candidateRef?: string;
  policyPath?: string;
  allowPolicyChange?: boolean;
  now?: Date;
}): ArchitectureFitnessResult {
  const policyPath = options.policyPath ?? ARCHITECTURE_FITNESS_POLICY_PATH;
  const candidateRoot = options.candidateRoot ?? options.repoRoot;
  const useGitCandidate = Boolean(options.candidateRef && !options.candidateRoot);
  const candidatePolicy = useGitCandidate
    ? parseArchitectureFitnessPolicy(
        execFileSync('git', ['show', `${options.candidateRef}:${policyPath}`], {
          cwd: options.repoRoot,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).toString('utf8'),
      )
    : loadArchitectureFitnessPolicy(candidateRoot, policyPath);
  // The caller selects the baseline; candidate configuration cannot select itself.
  const baseRef = options.baseRef ?? 'origin/main';

  let trustedPolicy = candidatePolicy;
  // Only a genuinely absent policy permits first-time onboarding. Invalid or
  // unreadable trusted policy must never fall back to candidate-owned rules.
  const basePolicyPath = execFileSync('git', ['ls-tree', '--name-only', baseRef, '--', policyPath], {
    cwd: options.repoRoot,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
    .toString('utf8')
    .trim();
  if (basePolicyPath) {
    const basePolicyRaw = execFileSync('git', ['show', `${baseRef}:${policyPath}`], {
      cwd: options.repoRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString('utf8');
    trustedPolicy = parseArchitectureFitnessPolicy(basePolicyRaw);
  }

  const extSet = new Set(trustedPolicy.supportedExtensions);
  const baseSources = collectGitSources(options.repoRoot, baseRef, trustedPolicy.sourceRoots, extSet);
  const diskScan = useGitCandidate
    ? {
        sources: collectGitSources(options.repoRoot, options.candidateRef!, trustedPolicy.sourceRoots, extSet),
        unsupportedExtensions: [],
      }
    : collectDiskSources(candidateRoot, trustedPolicy.sourceRoots, extSet);
  const renames = detectGitRenames(options.repoRoot, baseRef, options.candidateRef);

  return evaluateArchitectureFitness({
    baseSources,
    candidateSources: diskScan.sources,
    trustedPolicy,
    candidatePolicy,
    renames,
    baseRef,
    candidateRef: options.candidateRef ?? 'workspace',
    policyPath,
    allowPolicyChange: options.allowPolicyChange,
    now: options.now,
    extraUnsupportedExtensions: diskScan.unsupportedExtensions,
  });
}
