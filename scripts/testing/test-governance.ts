import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, statSync } from 'fs';
import { writeJsonAtomic } from '../../src/runtime/shared/json-files';
import { dirname, isAbsolute, join, relative, resolve } from 'path';
import {
  classifyTestSignal,
  mapTestSupervisorFailure,
  runBunTestFile,
  TEST_FAILURE_CODES,
  type BunTestFileRunResult,
  type TestFailureClass,
} from '../run-bun-test-file';
import { runBoundedChild, type BoundedChildRunResult } from '../../src/runtime/shared/bounded-child-supervisor';
import {
  ensureRepositoryCheckStorage,
  type RepositoryCheckStorageAuthority,
} from '../../src/runtime/execution/process-runtime/check-storage';
import {
  MAX_STRUCTURED_CHECK_FAILURE_DETAILS,
  type StructuredCheckFailureEvidence,
} from '../../src/runtime/execution/process-runtime/check-result';

export const TEST_MODULES = [
  'core',
  'controller',
  'process-runtime',
  'routing',
  'repository',
  'browser',
  'ios',
  'workflow',
  'runner',
  'release',
  'architecture',
] as const;
export const TEST_RESOURCES = [
  'pure',
  'temp-isolated',
  'controller-home-isolated',
  'git-worktree',
  'process-tree',
  'fixed-port',
  'runtime-singleton',
  'destructive',
] as const;

export type TestModule = (typeof TEST_MODULES)[number];
export type TestResource = (typeof TEST_RESOURCES)[number];
export type TestGate = 'affected' | 'core' | 'integration' | 'infrastructure' | 'fault' | 'full';

/**
 * Acceptance evidence is the default. Tests must protect externally observable
 * contracts, migrations/rollback, failure injection, security boundaries, or
 * a recorded production incident. Do not add tests for private helpers,
 * implementation payloads, copy, enum order, or mock-only lifecycles.
 */
export const TEST_GOVERNANCE_POLICY = 'acceptance-first-no-internal-unit-tests' as const;

export interface TestManifestEntry {
  module: TestModule;
  resource: TestResource;
  smoke?: boolean;
  /** Explicit authorization to exercise this test on a pinned source snapshot. */
  committedSnapshot?: boolean;
}

export interface TestManifest {
  version: 1;
  modules: TestModule[];
  resources: TestResource[];
  pathModuleRules: Array<{ prefix: string; modules: TestModule[] }>;
  tests: Record<string, TestManifestEntry>;
}

export interface TestSelection {
  gate: TestGate;
  changedPaths: string[];
  modules: TestModule[];
  files: string[];
  reason: string;
}

const MANIFEST_PATH = 'tests/test-manifest.v1.json';
const CHECKPOINT_SUBDIR = join('tests', 'checkpoints');
const RECEIPT_SUBDIR = join('tests', 'receipts');
const INFRASTRUCTURE_RESOURCES = new Set<TestResource>([
  'git-worktree',
  'process-tree',
  'fixed-port',
  'runtime-singleton',
]);
const CONTENT_EXCLUDES = [
  '.ai/',
  '.git/',
  '.codegraph/',
  '.forge/',
  '_ops/',
  'node_modules/',
  'tasks/',
  'plans/',
  'references/',
  'dist/',
  'coverage/',
];
const CHANGE_EXCLUDES = [...CONTENT_EXCLUDES, 'tmp/', 'temp/'];
const EPHEMERAL_SUFFIXES = [
  '.log',
  '.tmp',
  '.temp',
  '.pid',
  '.lock',
  '.trace',
  '.out',
  '.cache',
  '.bak',
  '.swp',
  '.swo',
];
const TEST_INPUT_CONFIG = [MANIFEST_PATH, 'package.json', 'bun.lock', 'tsconfig.json'];
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'];

function git(repoRoot: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0) return '';
  return result.stdout ?? '';
}

function requiredGit(repoRoot: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    throw new Error(
      `Cannot determine complete Git change baseline (${args[0]}): ${result.error?.message ?? result.stderr?.trim() ?? `exit ${result.status}`}`,
    );
  }
  return result.stdout ?? '';
}

function hashFiles(repoRoot: string, paths: string[], namespace: string): string {
  const hash = createHash('sha256').update(`${namespace}\n`);
  for (const path of [...new Set(paths)].sort()) {
    hash.update(`${path}\0`);
    try {
      hash.update(readFileSync(resolve(repoRoot, path)));
    } catch (_error) {
      hash.update('missing');
    }
  }
  return hash.digest('hex');
}

function repositoryFiles(repoRoot: string, includeUntracked: boolean): string[] {
  const args = includeUntracked
    ? ['ls-files', '--cached', '--others', '--exclude-standard', '-z']
    : ['ls-files', '--cached', '-z'];
  return git(repoRoot, args).split('\0').filter(Boolean);
}

/**
 * Whole-workspace content guard for Gates. Preserve every tracked/untracked
 * input, but reuse Git's blob identity for clean regular files rather than
 * re-reading thousands of unchanged files on each Gate boundary.
 * Dirty, deleted and untracked content is still read from disk; neither the
 * commit SHA nor Git index alone can stand in for the working-tree candidate.
 */
type IndexedGitContent = { mode: string; blob: string; trusted: boolean };

function indexedGitContent(repoRoot: string): Map<string, IndexedGitContent> {
  const index = new Map<string, IndexedGitContent>();
  // -v includes index flags: never trust skip-worktree or assume-unchanged bytes.
  for (const record of requiredGit(repoRoot, ['ls-files', '--stage', '-v', '-z']).split('\0').filter(Boolean)) {
    const entry = /^(. )([0-7]{6}) ([0-9a-f]{40,64}) (\d)\t([\s\S]+)$/.exec(record);
    if (entry?.[4] !== '0') throw new Error('Cannot fingerprint unresolved Git index entry');
    index.set(entry[5]!, { mode: entry[2]!, blob: entry[3]!, trusted: entry[1] === 'H ' });
  }
  return index;
}

function gitContentChanges(repoRoot: string): { modified: Set<string>; untracked: string[] } {
  // --no-renames keeps each record one status + path, including both rename sides.
  const modified = new Set<string>();
  const untracked: string[] = [];
  for (const record of requiredGit(repoRoot, [
    'status',
    '--porcelain=v1',
    '--no-renames',
    '-z',
    '--untracked-files=all',
  ])
    .split('\0')
    .filter(Boolean)) {
    if (record.length < 4 || record[2] !== ' ') throw new Error('Cannot fingerprint Git working-tree status');
    const path = record.slice(3);
    if (record.slice(0, 2) === '??') untracked.push(path);
    else modified.add(path);
  }
  return { modified, untracked };
}

function scopedWorkspaceContentDigest(repoRoot: string, paths: string[]): string {
  const headTree = requiredGit(repoRoot, ['rev-parse', '--verify', 'HEAD^{tree}']).trim();
  const digest = createHash('sha256').update(`forge-test-scoped-content-v1\n${headTree}\n`);
  for (const path of [...new Set(paths)].sort()) {
    const absolute = resolve(repoRoot, path);
    const rel = relative(repoRoot, absolute);
    if (!path || isAbsolute(path) || rel === '..' || rel.startsWith('../')) {
      throw new Error(`Scoped validation path escapes repository: ${path}`);
    }
    digest.update(`${path}\0`);
    try {
      const stat = lstatSync(absolute);
      digest.update(`${stat.mode & 0o7777}\0`);
      if (stat.isSymbolicLink()) digest.update(`symlink\0${readlinkSync(absolute)}\0`);
      else if (stat.isFile()) digest.update('file\0').update(readFileSync(absolute));
      else digest.update('other\0');
    } catch (_error) {
      digest.update('missing\0');
    }
  }
  return digest.digest('hex');
}

export function testContentDigest(repoRoot: string, workspacePaths?: string[]): string {
  if (workspacePaths) return scopedWorkspaceContentDigest(repoRoot, workspacePaths);
  const index = indexedGitContent(repoRoot);
  const { modified, untracked } = gitContentChanges(repoRoot);
  const paths = [...new Set([...index.keys(), ...untracked])]
    .filter((path) => !CONTENT_EXCLUDES.some((prefix) => path.startsWith(prefix)))
    .sort();
  const blobLength = index.values().next().value?.blob.length;
  const format =
    blobLength === 40
      ? 'sha1'
      : blobLength === 64
        ? 'sha256'
        : requiredGit(repoRoot, ['rev-parse', '--show-object-format']).trim();
  if (format !== 'sha1' && format !== 'sha256') throw new Error('Unsupported Git object format: ' + format);
  // Git's clean/smudge filters and line-ending conversions can make an index
  // blob differ from the actual checked-out bytes even when status is clean.
  // Preserve byte-exact CAS with the original full read in these repositories.
  const attributes = spawnSync(
    'git',
    ['config', '--get-regexp', '^(core\\.autocrlf|core\\.eol|core\\.attributesfile|filter\\..*)'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  if (attributes.error || (attributes.status !== 0 && attributes.status !== 1)) {
    throw new Error('Cannot inspect Git content conversion configuration');
  }
  const byteFiltersPossible =
    attributes.status === 0 ||
    existsSync(resolve(repoRoot, '.git/info/attributes')) ||
    paths.some((path) => path === '.gitattributes' || path.endsWith('/.gitattributes'));
  const digest = createHash('sha256').update('forge-test-content-v2\n');
  for (const path of paths) {
    digest.update(`${path}\0`);
    const entry = index.get(path);
    if (
      !byteFiltersPossible &&
      entry?.trusted &&
      !modified.has(path) &&
      (entry.mode === '100644' || entry.mode === '100755')
    ) {
      digest.update(entry.blob);
      continue;
    }
    try {
      const content = readFileSync(resolve(repoRoot, path));
      // Match Git's blob identity exactly, so staging, committing or reverting
      // identical bytes cannot make a content-only Gate cache miss.
      digest.update(createHash(format).update(`blob ${content.length}\0`).update(content).digest('hex'));
    } catch (_error) {
      digest.update('missing');
    }
  }
  return digest.digest('hex');
}

export function trackedTreeDigest(repoRoot: string): string {
  return hashFiles(repoRoot, repositoryFiles(repoRoot, false), 'forge-tracked-tree-v1');
}

export function isTestRelevantChangedPath(rawPath: string): boolean {
  const path = String(rawPath ?? '')
    .replace(/^\.\//, '')
    .replace(/\\/g, '/')
    .trim();
  if (!path || CHANGE_EXCLUDES.some((prefix) => path.startsWith(prefix))) return false;
  const name = path.split('/').at(-1) ?? '';
  if (!name || name === '.DS_Store') return false;
  if (path.startsWith('tests/') && name.startsWith('.') && !/\.test\.(?:ts|mjs)$/.test(name)) return false;
  if (EPHEMERAL_SUFFIXES.some((suffix) => name.endsWith(suffix))) return false;
  return true;
}

/**
 * Fingerprint only the candidate's actual Git delta. This remains fail-closed
 * for tracked, staged, and untracked pollution without re-reading every clean
 * tracked file after each test.
 */
export function workspaceMutationDigest(repoRoot: string): string {
  const hash = createHash('sha256').update('forge-workspace-mutation-v2\n');
  hash.update(git(repoRoot, ['diff', '--binary', '--no-ext-diff']));
  hash.update('\0staged\0');
  hash.update(git(repoRoot, ['diff', '--cached', '--binary', '--no-ext-diff']));
  const untracked = git(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'])
    .split('\0')
    .filter(Boolean)
    .filter(isTestRelevantChangedPath);
  hash.update('\0untracked\0');
  hash.update(hashFiles(repoRoot, untracked, 'forge-untracked-mutation-v2'));
  return hash.digest('hex');
}

function resolveLocalDependency(repoRoot: string, importer: string, specifier: string): string | undefined {
  const absoluteBase = specifier.startsWith('.')
    ? resolve(dirname(resolve(repoRoot, importer)), specifier)
    : resolve(repoRoot, specifier);
  const candidates = [
    absoluteBase,
    ...SOURCE_EXTENSIONS.map((extension) => `${absoluteBase}${extension}`),
    ...SOURCE_EXTENSIONS.map((extension) => join(absoluteBase, `index${extension}`)),
  ];
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
      const local = relative(repoRoot, candidate).replace(/\\/g, '/');
      if (!local.startsWith('../') && local !== '..') return local;
    } catch (_error) {
      // A disappearing candidate is simply not an input.
    }
  }
  return undefined;
}

function sourceDependencySpecifiers(source: string): Set<string> {
  const specifiers = new Set<string>();
  for (const pattern of [
    /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g,
    /['"]((?:src|scripts|tests|assets)\/[^'"]+)['"]/g,
  ]) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(source); match; match = pattern.exec(source)) specifiers.add(match[1]!);
  }
  return specifiers;
}

export function testInputPaths(repoRoot: string, testFile: string): string[] {
  const pending = [testFile.replace(/^\.\//, '')];
  const inputs = new Set<string>();
  while (pending.length > 0 && inputs.size < 2_000) {
    const file = pending.shift()!;
    if (inputs.has(file)) continue;
    inputs.add(file);
    let source: string;
    try {
      source = readFileSync(resolve(repoRoot, file), 'utf8');
    } catch (_error) {
      continue;
    }
    for (const specifier of sourceDependencySpecifiers(source)) {
      if (!specifier.startsWith('.') && !/^(?:src|scripts|tests|assets)\//.test(specifier)) continue;
      const dependency = resolveLocalDependency(repoRoot, file, specifier);
      if (dependency && !inputs.has(dependency)) pending.push(dependency);
    }
  }
  for (const config of TEST_INPUT_CONFIG) if (existsSync(resolve(repoRoot, config))) inputs.add(config);
  return [...inputs].sort();
}

export function testInputDigest(repoRoot: string, testFile: string): string {
  return hashFiles(repoRoot, testInputPaths(repoRoot, testFile), 'forge-test-input-v2');
}

function listTestsOnDisk(directory: string, repoRoot: string): string[] {
  if (!existsSync(directory)) return [];
  const found: string[] = [];
  for (const name of readdirSync(directory)) {
    const absolute = join(directory, name);
    const stat = statSync(absolute);
    if (stat.isDirectory()) found.push(...listTestsOnDisk(absolute, repoRoot));
    else if (/\.test\.(?:ts|mjs)$/.test(name)) found.push(relative(repoRoot, absolute).replace(/\\/g, '/'));
  }
  return found;
}

export function loadTestManifest(repoRoot: string): TestManifest {
  return JSON.parse(readFileSync(join(repoRoot, MANIFEST_PATH), 'utf8')) as TestManifest;
}

export function validateTestManifest(repoRoot: string, manifest = loadTestManifest(repoRoot)): string[] {
  const errors: string[] = [];
  if (manifest.version !== 1) errors.push(`unsupported manifest version: ${String(manifest.version)}`);
  if (JSON.stringify(manifest.modules) !== JSON.stringify(TEST_MODULES))
    errors.push('module catalog does not match v1 contract');
  if (JSON.stringify(manifest.resources) !== JSON.stringify(TEST_RESOURCES))
    errors.push('resource catalog does not match v1 contract');
  const diskFiles = listTestsOnDisk(join(repoRoot, 'tests'), repoRoot).sort();
  const declaredFiles = Object.keys(manifest.tests).sort();
  for (const file of diskFiles) if (!manifest.tests[file]) errors.push(`test is not declared: ${file}`);
  for (const file of declaredFiles)
    if (!diskFiles.includes(file)) errors.push(`manifest entry has no test file: ${file}`);
  for (const [file, entry] of Object.entries(manifest.tests)) {
    if (!TEST_MODULES.includes(entry.module)) errors.push(`${file}: invalid module ${String(entry.module)}`);
    if (!TEST_RESOURCES.includes(entry.resource)) errors.push(`${file}: invalid resource ${String(entry.resource)}`);
    if (
      entry.committedSnapshot !== undefined &&
      (entry.committedSnapshot !== true || entry.resource !== 'controller-home-isolated')
    )
      errors.push(`${file}: committedSnapshot requires a controller-home-isolated opt-in`);
  }
  if (!Object.values(manifest.tests).some((entry) => entry.smoke)) errors.push('manifest has no core smoke tests');
  return errors;
}

export const WORKSPACE_VALIDATION_PATHS_FILE_ENV = 'FORGE_CHECK_WORKSPACE_PATHS_FILE';

export function workspaceValidationPaths(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const manifestPath = env[WORKSPACE_VALIDATION_PATHS_FILE_ENV]?.trim();
  if (!manifestPath) return undefined;
  const paths = readFileSync(manifestPath)
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map((path) => path.replace(/^\.\//, ''));
  for (const path of paths) {
    const absolute = resolve(repoRoot, path);
    const rel = relative(repoRoot, absolute);
    if (!path || isAbsolute(path) || path.includes('\\') || rel === '..' || rel.startsWith('../')) {
      throw new Error(`Workspace validation path escapes repository: ${path}`);
    }
  }
  return [...new Set(paths)].sort();
}

export interface ChangedPathOptions {
  explicit?: string[];
  baseRef?: string;
  includeWorkspaceChanges?: boolean;
}

export function collectChangedPaths(repoRoot: string, options: ChangedPathOptions = {}): string[] {
  const paths = new Set((options.explicit ?? []).map((path) => path.replace(/^\.\//, '')));
  if (options.baseRef) {
    const baseRef = options.baseRef.trim();
    if (/^0{40}(?:0{24})?$/.test(baseRef)) {
      // The initial push has no before commit: check the full tracked tree.
      for (const path of requiredGit(repoRoot, ['ls-files', '--cached', '-z']).split('\0').filter(Boolean))
        paths.add(path);
    } else {
      // An unresolvable/shallow base must fail closed, never shrink to HEAD-only.
      const mergeBase = requiredGit(repoRoot, ['merge-base', baseRef, 'HEAD']).trim();
      if (!mergeBase) throw new Error(`Cannot determine complete Git change baseline for ${baseRef}`);
      for (const path of requiredGit(repoRoot, ['diff', '--no-renames', '--name-only', '-z', `${mergeBase}...HEAD`])
        .split('\0')
        .filter(Boolean))
        paths.add(path);
    }
  }
  if (options.includeWorkspaceChanges !== false) {
    for (const args of [
      ['diff', '--no-renames', '--name-only', '-z'],
      ['diff', '--cached', '--no-renames', '--name-only', '-z'],
      ['ls-files', '--others', '--exclude-standard', '-z'],
    ]) {
      for (const path of git(repoRoot, args).split('\0').filter(Boolean)) paths.add(path);
    }
  }
  return [...paths].filter(isTestRelevantChangedPath).sort();
}

/** Deleted and renamed-away paths still affect test selection, but cannot be formatted. */
export function existingChangedFiles(repoRoot: string, changedPaths: Iterable<string>): string[] {
  return [...changedPaths].filter((path) => {
    const absolute = resolve(repoRoot, path);
    if (relative(repoRoot, absolute).startsWith('..')) return false;
    try {
      return statSync(absolute).isFile();
    } catch {
      return false;
    }
  });
}

function modulesForChangedPath(path: string, manifest: TestManifest): TestModule[] {
  const testEntry = manifest.tests[path];
  if (testEntry) return [testEntry.module];
  const rule = [...manifest.pathModuleRules]
    .sort((a, b) => b.prefix.length - a.prefix.length)
    .find((candidate) => path === candidate.prefix || path.startsWith(candidate.prefix));
  if (rule) return rule.modules;
  if (path.startsWith('tasks/') || path.startsWith('plans/')) return ['core'];
  if (path.startsWith('src/cli/')) return ['controller'];
  if (path.startsWith('src/')) return ['core', 'process-runtime'];
  if (path.startsWith('tests/')) return ['core'];
  return ['core', 'workflow'];
}

function isSelectedForGate(
  gate: TestGate,
  file: string,
  entry: TestManifestEntry,
  meaningfulChangedPaths: string[],
  changedModules: Set<TestModule>,
  direct: Set<string>,
): boolean {
  switch (gate) {
    case 'core':
      return Boolean(entry.smoke || (entry.module === 'core' && entry.resource === 'pure'));
    case 'affected':
      if (meaningfulChangedPaths.length === 0) return Boolean(entry.smoke);
      return Boolean(
        (direct.has(file) && !INFRASTRUCTURE_RESOURCES.has(entry.resource) && entry.resource !== 'destructive') ||
          entry.smoke ||
          (changedModules.has(entry.module) && entry.resource === 'pure'),
      );
    case 'integration':
      return (
        changedModules.has(entry.module) &&
        (entry.resource === 'temp-isolated' || entry.resource === 'controller-home-isolated')
      );
    case 'infrastructure':
      return INFRASTRUCTURE_RESOURCES.has(entry.resource);
    case 'fault':
      return entry.resource === 'destructive';
    default:
      return entry.resource !== 'destructive';
  }
}

function testSelectionReason(
  gate: TestGate,
  hasExplicitFiles: boolean,
  noChanges: boolean,
  changedModules: Set<TestModule>,
): string {
  if (hasExplicitFiles) return 'explicit test files';
  if (gate === 'full') return 'full non-destructive suite';
  if (gate === 'infrastructure') return 'infrastructure suite';
  if (gate === 'fault') return 'fault-injection suite';
  if (noChanges) return 'no changes detected; core smoke only';
  return `changed paths mapped to ${[...changedModules].sort().join(', ')}`;
}

export function selectTests(
  manifest: TestManifest,
  gate: TestGate,
  changedPaths: string[],
  explicitTestFiles: string[] = [],
): TestSelection {
  const meaningfulChangedPaths = [
    ...new Set(changedPaths.map((path) => path.replace(/^\.\//, '')).filter(isTestRelevantChangedPath)),
  ].sort();
  const changedModules = new Set<TestModule>();
  for (const path of meaningfulChangedPaths)
    for (const module of modulesForChangedPath(path, manifest)) changedModules.add(module);
  if (changedModules.size === 0) changedModules.add('core');
  const direct = new Set(
    explicitTestFiles.length > 0
      ? explicitTestFiles
      : meaningfulChangedPaths.filter((path) => Boolean(manifest.tests[path])),
  );
  if (explicitTestFiles.length > 0) {
    const unknown = explicitTestFiles.filter((file) => !manifest.tests[file]);
    if (unknown.length > 0) {
      throw new Error(`UNKNOWN_EXPLICIT_TEST_PATHS: unregistered test path(s): ${unknown.join(', ')}`);
    }
  }
  const selected =
    explicitTestFiles.length > 0
      ? [...new Set(explicitTestFiles)]
      : Object.entries(manifest.tests)
          .filter(([file, entry]) =>
            isSelectedForGate(gate, file, entry, meaningfulChangedPaths, changedModules, direct),
          )
          .map(([file]) => file);
  selected.sort();
  const noChanges = meaningfulChangedPaths.length === 0;
  return {
    gate,
    changedPaths: meaningfulChangedPaths,
    modules: [...changedModules].sort(),
    files: selected,
    reason: testSelectionReason(gate, explicitTestFiles.length > 0, noChanges, changedModules),
  };
}

interface TestCheckpoint {
  version: 2;
  key: string;
  inputDigest: string;
  runnerDigest: string;
  testDigest: string;
  toolchain: string;
  capability: string;
  file: string;
  module: TestModule;
  resource: TestResource;
  status: 'passed' | 'failed';
  failureClass?: string;
  failureCode?: string;
  durationMs: number;
  attempts: number;
  completedAt: string;
}

function atomicJson(path: string, value: unknown): void {
  writeJsonAtomic(path, value);
}

function toolchainSignature(): string {
  return JSON.stringify({ bun: Bun.version, node: process.version, platform: process.platform, arch: process.arch });
}

function capabilitySignature(): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        ci: process.env.CI ?? '',
        controllerHome: Boolean(process.env.FORGE_CONTROLLER_HOME),
        docker: Boolean(process.env.DOCKER_HOST),
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

function readPassedCheckpoint(path: string, key: string): TestCheckpoint | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const checkpoint = JSON.parse(readFileSync(path, 'utf8')) as TestCheckpoint;
    return checkpoint.version === 2 && checkpoint.key === key && checkpoint.status === 'passed'
      ? checkpoint
      : undefined;
  } catch (_error) {
    return undefined;
  }
}

async function runPool<T>(items: T[], concurrency: number, run: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const boundedConcurrency = Math.max(1, Math.trunc(Number.isFinite(concurrency) ? concurrency : 1));
  await Promise.all(
    Array.from({ length: Math.min(boundedConcurrency, items.length) }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        await run(items[index]!);
      }
    }),
  );
}

export interface TestRunReceipt {
  version: 1;
  gate: TestGate;
  contentDigest: string;
  runnerDigest: string;
  status: 'passed' | 'failed';
  selected: number;
  cacheHits: number;
  cacheProvenance: Array<Record<string, unknown>>;
  failures: number;
  failureEvidence: StructuredCheckFailureEvidence;
  modules: TestModule[];
  durationMs: number;
  serialEquivalentMs: number;
  serialReduction: number;
  lanes: Record<string, number>;
  completedAt: string;
}

export interface RunTestSelectionOptions {
  useCache?: boolean;
  /** Temporary pinned-commit test source, never registered as a development checkout. */
  isolatedCandidateRoot?: string;
  isolatedCandidateRevision?: string;
  storageAuthority?: RepositoryCheckStorageAuthority;
  pureConcurrency?: number;
  tempConcurrency?: number;
  onReceipt?: (receipt: TestRunReceipt) => void;
}

function classifyIndependentTestChild(
  result: BoundedChildRunResult,
): Pick<BunTestFileRunResult, 'failureClass' | 'failureCode' | 'signal'> {
  const infrastructureFailure = mapTestSupervisorFailure(result.failureCode);
  if (infrastructureFailure) return { failureClass: 'infrastructure', failureCode: infrastructureFailure };
  const interrupted = classifyTestSignal(result.signal);
  if (interrupted) return { ...interrupted, signal: result.signal ?? undefined };
  if (result.status !== 0) return { failureClass: 'source', failureCode: TEST_FAILURE_CODES.SOURCE_ASSERTION_FAILED };
  return {};
}

async function runSelectedTestChild(
  file: string,
  testRoot: string,
  testEnv: NodeJS.ProcessEnv,
): Promise<BunTestFileRunResult> {
  const independentArgs = file.endsWith('.test.mjs')
    ? ['node', '--test', file]
    : file.startsWith('tests/infrastructure/')
      ? [
          process.execPath,
          'test',
          '--timeout',
          process.env.BUN_TEST_TIMEOUT_MS ?? '60000',
          '--max-concurrency',
          '1',
          file,
        ]
      : undefined;
  if (!independentArgs) {
    return runBunTestFile(['--timeout', process.env.BUN_TEST_TIMEOUT_MS ?? '60000', '--max-concurrency', '1', file], {
      forwardSignals: true,
      cwd: testRoot,
      env: testEnv,
    });
  }
  const [command, ...args] = independentArgs;
  const independent = await runBoundedChild(command!, args, {
    cwd: testRoot,
    env: testEnv,
    timeoutMs: Number(process.env.BUN_TEST_FILE_WALL_TIMEOUT_MS ?? 120_000),
    stdio: 'inherit',
    forwardSignals: true,
  });
  return {
    exitCode: independent.status,
    lingeringPids: independent.residualPids,
    remainingPids: independent.remainingPids,
    pidReuseFenced: independent.pidReuseFenced,
    ...classifyIndependentTestChild(independent),
  };
}

/** Each child binds its own pre-run input and only infrastructure failures retry. */
async function runTestChildWithMutationGuard(
  file: string,
  testRoot: string,
  testEnv: NodeJS.ProcessEnv,
  inputDigest: string,
): Promise<{ result: BunTestFileRunResult; attempts: number; contaminated: boolean }> {
  let attempts = 0;
  let result: BunTestFileRunResult;
  do {
    attempts += 1;
    // Check for mutations during each child, never between unrelated runs.
    const testWorkspaceBefore = workspaceMutationDigest(testRoot);
    console.error(`[tests] ${file}${attempts > 1 ? ' (infrastructure retry)' : ''}`);
    result = await runSelectedTestChild(file, testRoot, testEnv);
    if (workspaceMutationDigest(testRoot) !== testWorkspaceBefore || testInputDigest(testRoot, file) !== inputDigest) {
      console.error(
        `[tests] ${TEST_FAILURE_CODES.INFRA_WORKTREE_MUTATION}: tracked tree changed while running ${file}`,
      );
      return {
        result: {
          ...result,
          exitCode: 1,
          failureClass: 'infrastructure',
          failureCode: TEST_FAILURE_CODES.INFRA_WORKTREE_MUTATION,
        },
        attempts,
        contaminated: true,
      };
    }
  } while (result.failureClass === 'infrastructure' && attempts < 2);
  return { result, attempts, contaminated: false };
}

function resolveTestChildEnvironment(
  repoRoot: string,
  candidateRoot: string | undefined,
  eligible: boolean,
  runnerDigest: string,
  isolatedRunnerDigest: string | undefined,
): { testRoot: string; testEnv: NodeJS.ProcessEnv; checkRunnerDigest: string } {
  // Host-dependent checks stay on the registered checkout.
  const isolated = Boolean(candidateRoot && eligible);
  const testRoot = isolated ? candidateRoot! : repoRoot;
  const testEnv = isolated ? { ...process.env } : process.env;
  if (isolated) {
    // Publication refs describe the outer repository, not the test fixture.
    delete testEnv.TEST_BASE_REF;
    delete testEnv.FORGE_CHECK_CANDIDATE_SHA;
    delete testEnv.FORGE_CHECK_SOURCE_QUALITY_MODE;
  }
  return {
    testRoot,
    testEnv,
    checkRunnerDigest: isolated ? isolatedRunnerDigest! : runnerDigest,
  };
}

function appendTestFailure(
  file: string,
  result: BunTestFileRunResult,
  checkpoint: TestCheckpoint,
  failureClasses: Set<TestFailureClass>,
  failureDetails: StructuredCheckFailureEvidence['failureDetails'],
): void {
  const failureClass = result.failureClass ?? 'infrastructure';
  const failureCode = result.failureCode ?? TEST_FAILURE_CODES.INFRA_UNCLASSIFIED_NONZERO;
  failureClasses.add(failureClass);
  failureDetails.push({
    file,
    failureClass,
    failureCode,
    attempts: checkpoint.attempts,
    durationMs: checkpoint.durationMs,
    ...(result.signal ? { signal: result.signal } : {}),
  });
  failureDetails.sort((left, right) => left.file.localeCompare(right.file));
  if (failureDetails.length > MAX_STRUCTURED_CHECK_FAILURE_DETAILS) failureDetails.pop();
}

function eligibleForSnapshot(entry: TestManifestEntry): boolean {
  return (
    entry.resource === 'pure' ||
    entry.resource === 'temp-isolated' ||
    (entry.resource === 'controller-home-isolated' && entry.committedSnapshot === true)
  );
}

function testRunDigests(
  repoRoot: string,
  manifest: TestManifest,
  selection: TestSelection,
  options: RunTestSelectionOptions,
): { contentDigest: string; runnerDigest: string; isolatedRunnerDigest: string | undefined } {
  const fullyIsolated = Boolean(
    options.isolatedCandidateRoot && selection.files.every((file) => eligibleForSnapshot(manifest.tests[file]!)),
  );
  // A committed Git tree avoids hashing unrelated Writer dirty when fully isolated.
  const committedTree = fullyIsolated
    ? requiredGit(options.isolatedCandidateRoot!, ['rev-parse', '--verify', 'HEAD^{tree}']).trim()
    : undefined;
  const contentDigest = committedTree
    ? createHash('sha256').update(`forge-test-content-git-tree-v1\n${committedTree}`).digest('hex')
    : testContentDigest(repoRoot);
  const runnerInputs = [
    MANIFEST_PATH,
    'scripts/run-bun-test-file.ts',
    'scripts/test-governance.ts',
    'scripts/testing/test-governance.ts',
    'src/runtime/shared/bounded-child-supervisor.ts',
    'src/runtime/shared/process-tree.ts',
  ];
  const runnerDigest = fullyIsolated
    ? hashFiles(
        options.isolatedCandidateRoot!,
        runnerInputs,
        `test-runner-v1:committed:${options.isolatedCandidateRevision ?? 'unknown'}`,
      )
    : hashFiles(repoRoot, runnerInputs, 'test-runner-v1');
  const isolatedRunnerDigest = fullyIsolated
    ? runnerDigest
    : options.isolatedCandidateRoot
      ? hashFiles(
          options.isolatedCandidateRoot,
          runnerInputs,
          `test-runner-v1:committed:${options.isolatedCandidateRevision ?? 'unknown'}`,
        )
      : undefined;
  return { contentDigest, runnerDigest, isolatedRunnerDigest };
}

type TestCacheProvenance = Array<{
  file: string;
  checkpointKey: string;
  checkpointPath: string;
  inputDigest: string;
  testDigest: string;
  runnerDigest: string;
  completedAt: string;
  durationMs: number;
  attempts: number;
}>;

function finishTestRun(input: {
  selection: TestSelection;
  storageRoot: string;
  contentDigest: string;
  runnerDigest: string;
  cacheHits: number;
  cacheProvenance: TestCacheProvenance;
  failures: number;
  failureClasses: Set<TestFailureClass>;
  failureDetails: StructuredCheckFailureEvidence['failureDetails'];
  contaminated: boolean;
  durationMs: number;
  serialEquivalentMs: number;
  pureCount: number;
  temporaryCount: number;
  serialLanes: Map<TestResource, string[]>;
  onReceipt: RunTestSelectionOptions['onReceipt'];
}): number {
  const {
    selection,
    storageRoot,
    contentDigest,
    runnerDigest,
    cacheHits,
    cacheProvenance,
    failures,
    failureClasses,
    failureDetails,
    contaminated,
    durationMs,
    serialEquivalentMs,
    pureCount,
    temporaryCount,
    serialLanes,
    onReceipt,
  } = input;
  const serialReduction = serialEquivalentMs > 0 ? Math.max(0, 1 - durationMs / serialEquivalentMs) : 0;
  const status = failures === 0 && !contaminated ? ('passed' as const) : ('failed' as const);
  const failureEvidence: StructuredCheckFailureEvidence = {
    schemaVersion: 1,
    producer: 'test-governance',
    gate: selection.gate,
    status,
    failures,
    failureClasses: [...failureClasses].sort(),
    failureDetails: [...failureDetails],
    failureDetailsTruncated: failures > failureDetails.length,
    contaminated,
  };
  const receipt: TestRunReceipt = {
    version: 1,
    gate: selection.gate,
    contentDigest,
    runnerDigest,
    status,
    selected: selection.files.length,
    cacheHits,
    cacheProvenance: cacheProvenance.sort((left, right) => left.file.localeCompare(right.file)),
    failures,
    failureEvidence,
    modules: selection.modules,
    durationMs,
    serialEquivalentMs,
    serialReduction,
    lanes: Object.fromEntries([
      ['pure', pureCount],
      ['temp-isolated', temporaryCount],
      ...[...serialLanes.entries()].map(([resource, files]) => [resource, files.length]),
    ]),
    completedAt: new Date().toISOString(),
  };
  atomicJson(join(storageRoot, RECEIPT_SUBDIR, `${contentDigest}-${selection.gate}.json`), receipt);
  onReceipt?.(receipt);
  console.error(
    `[tests] ${receipt.status}: ${selection.files.length} selected, ${cacheHits} checkpoint hit(s), ${failures} failure(s), ${(serialReduction * 100).toFixed(1)}% vs serial`,
  );
  return receipt.status === 'passed' ? 0 : 1;
}

export async function runTestSelection(
  repoRoot: string,
  manifest: TestManifest,
  selection: TestSelection,
  options: RunTestSelectionOptions = {},
): Promise<number> {
  const useCache = options.useCache ?? true;
  const storage = ensureRepositoryCheckStorage(repoRoot, options.storageAuthority);
  const { contentDigest, runnerDigest, isolatedRunnerDigest } = testRunDigests(repoRoot, manifest, selection, options);
  const toolchain = toolchainSignature();
  const capability = capabilitySignature();
  let failures = 0;
  let cacheHits = 0;
  const failureClasses = new Set<TestFailureClass>();
  const failureDetails: StructuredCheckFailureEvidence['failureDetails'] = [];
  const cacheProvenance: TestCacheProvenance = [];
  let contaminated = false;
  let serialEquivalentMs = 0;
  const runStartedAt = performance.now();

  const runOne = async (file: string): Promise<void> => {
    if (contaminated) return;
    const entry = manifest.tests[file]!;
    const { testRoot, testEnv, checkRunnerDigest } = resolveTestChildEnvironment(
      repoRoot,
      options.isolatedCandidateRoot,
      eligibleForSnapshot(entry),
      runnerDigest,
      isolatedRunnerDigest,
    );
    const testDigest = hashFiles(testRoot, [file], 'test-file-v1');
    const inputDigest = testInputDigest(testRoot, file);
    const key = createHash('sha256')
      .update(
        JSON.stringify({
          inputDigest,
          runnerDigest: checkRunnerDigest,
          testDigest,
          toolchain,
          capability,
          file,
        }),
      )
      .digest('hex');
    const checkpointPath = join(storage.physicalRoot, CHECKPOINT_SUBDIR, `${key}.json`);
    const cachedCheckpoint = useCache ? readPassedCheckpoint(checkpointPath, key) : undefined;
    if (cachedCheckpoint) {
      cacheHits += 1;
      serialEquivalentMs += cachedCheckpoint.durationMs;
      const checkpointRelativePath = `controller-home://checks/${join(CHECKPOINT_SUBDIR, `${key}.json`).replace(/\\/g, '/')}`;
      cacheProvenance.push({
        file,
        checkpointKey: cachedCheckpoint.key,
        checkpointPath: checkpointRelativePath,
        inputDigest: cachedCheckpoint.inputDigest,
        testDigest: cachedCheckpoint.testDigest,
        runnerDigest: cachedCheckpoint.runnerDigest,
        completedAt: cachedCheckpoint.completedAt,
        durationMs: cachedCheckpoint.durationMs,
        attempts: cachedCheckpoint.attempts,
      });
      console.error(
        `[tests] cache hit ${file} key=${cachedCheckpoint.key.slice(0, 16)} completedAt=${cachedCheckpoint.completedAt} evidence=${checkpointRelativePath}`,
      );
      return;
    }

    const startedAt = performance.now();
    const execution = await runTestChildWithMutationGuard(file, testRoot, testEnv, inputDigest);
    const { result, attempts } = execution;
    if (execution.contaminated) contaminated = true;

    const checkpoint: TestCheckpoint = {
      version: 2,
      key,
      inputDigest,
      runnerDigest: checkRunnerDigest,
      testDigest,
      toolchain,
      capability,
      file,
      module: entry.module,
      resource: entry.resource,
      status: result.exitCode === 0 ? 'passed' : 'failed',
      failureClass: result.failureClass,
      failureCode: result.failureCode,
      durationMs: Math.round(performance.now() - startedAt),
      attempts,
      completedAt: new Date().toISOString(),
    };
    atomicJson(checkpointPath, checkpoint);
    serialEquivalentMs += checkpoint.durationMs;
    if (result.exitCode !== 0) {
      failures += 1;
      appendTestFailure(file, result, checkpoint, failureClasses, failureDetails);
    }
  };

  const pure = selection.files.filter((file) => manifest.tests[file]!.resource === 'pure');
  const temporary = selection.files.filter((file) => manifest.tests[file]!.resource === 'temp-isolated');
  const serial = selection.files.filter((file) => !pure.includes(file) && !temporary.includes(file));
  await runPool(pure, Number(process.env.TEST_PURE_CONCURRENCY ?? options.pureConcurrency ?? 8), runOne);
  await runPool(temporary, Number(process.env.TEST_TEMP_CONCURRENCY ?? options.tempConcurrency ?? 4), runOne);
  const serialLanes = new Map<TestResource, string[]>();
  for (const file of serial) {
    const resource = manifest.tests[file]!.resource;
    const lane = serialLanes.get(resource) ?? [];
    lane.push(file);
    serialLanes.set(resource, lane);
  }
  await Promise.all(
    [...serialLanes.entries()].map(async ([resource, files]) => {
      console.error(`[tests] serial lane ${resource}: ${files.length} file(s)`);
      for (const file of files) await runOne(file);
    }),
  );

  // A completed suite is not invalidated by edits made after its last child
  // exited. Each executed child was checked against its own pre-run baseline.
  return finishTestRun({
    selection,
    storageRoot: storage.physicalRoot,
    contentDigest,
    runnerDigest,
    cacheHits,
    cacheProvenance,
    failures,
    failureClasses,
    failureDetails,
    contaminated,
    durationMs: Math.round(performance.now() - runStartedAt),
    serialEquivalentMs,
    pureCount: pure.length,
    temporaryCount: temporary.length,
    serialLanes,
    onReceipt: options.onReceipt,
  });
}
