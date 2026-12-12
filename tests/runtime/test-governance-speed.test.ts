import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  loadTestManifest,
  selectTests,
  testContentDigest,
  testInputDigest,
  testInputPaths,
  workspaceMutationDigest,
  workspaceValidationPaths,
} from '../../scripts/testing/test-governance';
import { gateContentDigest, gateDefinitionDigest, stepsFor } from '../../scripts/run-governed-gate';
import { runCandidateModuleBoundaries } from '../../scripts/check-candidate-module-boundaries';
import {
  committedSourceCandidate,
  materializeCommittedSourceCandidate,
  materializeCommittedTypeScriptCandidate,
  materializeWorkspaceTestCandidate,
  materializeWorkspaceTypeScriptCandidate,
} from '../../scripts/testing/source-quality-candidate';

const ROOT = join(import.meta.dir, '../..');

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function temporaryRepository(): string {
  const repo = mkdtempSync(join(tmpdir(), 'forge-test-input-'));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'tests@example.com');
  git(repo, 'config', 'user.name', 'Tests');
  mkdirSync(join(repo, 'tests'), { recursive: true });
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), '{}\n');
  writeFileSync(join(repo, 'tsconfig.json'), '{}\n');
  writeFileSync(join(repo, 'tests/test-manifest.v1.json'), '{}\n');
  writeFileSync(join(repo, 'tests/sample.test.ts'), "import { value } from '../src/value';\nexpect(value).toBe(1);\n");
  writeFileSync(join(repo, 'src/value.ts'), "export { nested as value } from './nested';\n");
  writeFileSync(join(repo, 'src/nested.ts'), 'export const nested = 1;\n');
  writeFileSync(join(repo, 'src/unrelated.ts'), 'export const unrelated = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixture');
  return repo;
}

describe('execution-speed test governance', () => {
  test('ignores hidden and ephemeral test artifacts without broadening affected selection', () => {
    const manifest = loadTestManifest(ROOT);
    const selection = selectTests(manifest, 'affected', [
      'tests/runtime/.desktop-rollout-search.txt',
      'tests/runtime/debug.log',
    ]);
    expect(selection.changedPaths).toEqual([]);
    expect(selection.reason).toContain('core smoke');
    expect(selection.files.every((file) => manifest.tests[file]?.smoke)).toBe(true);
  });

  test('routes MCP adapter changes through controller and workflow regressions', () => {
    const manifest = loadTestManifest(ROOT);
    const fixture = {
      ...manifest,
      tests: {
        'tests/cli/mcp-runtime-proxy-routing.test.ts': manifest.tests['tests/cli/mcp-runtime-proxy-routing.test.ts']!,
        'tests/runtime/facade-contracts.test.ts': manifest.tests['tests/runtime/facade-contracts.test.ts']!,
        'tests/smoke.test.ts': { module: 'core', resource: 'temp-isolated', smoke: true },
        'tests/slow.test.ts': { module: 'controller', resource: 'temp-isolated' },
        'tests/unrelated.test.ts': { module: 'ios', resource: 'pure' },
      },
    } satisfies typeof manifest;
    const selection = selectTests(fixture, 'affected', ['adapters/mcp/runtime-gateway/cognition-settlement.ts']);
    expect(selection.modules).toEqual(['controller', 'workflow']);
    expect(selection.files).toEqual([
      'tests/cli/mcp-runtime-proxy-routing.test.ts',
      'tests/runtime/facade-contracts.test.ts',
      'tests/smoke.test.ts',
    ]);
  });

  test('keys a test to recursive local inputs instead of unrelated repository content', () => {
    const repo = temporaryRepository();
    try {
      const inputs = testInputPaths(repo, 'tests/sample.test.ts');
      expect(inputs).toContain('src/value.ts');
      expect(inputs).toContain('src/nested.ts');
      expect(inputs).not.toContain('src/unrelated.ts');
      const initial = testInputDigest(repo, 'tests/sample.test.ts');
      writeFileSync(join(repo, 'src/unrelated.ts'), 'export const unrelated = 2;\n');
      expect(testInputDigest(repo, 'tests/sample.test.ts')).toBe(initial);
      writeFileSync(join(repo, 'src/nested.ts'), 'export const nested = 2;\n');
      expect(testInputDigest(repo, 'tests/sample.test.ts')).not.toBe(initial);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('detects candidate pollution from actual deltas without hashing the clean tracked tree', () => {
    const repo = temporaryRepository();
    try {
      const clean = workspaceMutationDigest(repo);
      git(repo, 'commit', '--allow-empty', '-qm', 'identity-only');
      expect(workspaceMutationDigest(repo)).toBe(clean);
      writeFileSync(join(repo, 'src/nested.ts'), 'export const nested = 3;\n');
      expect(workspaceMutationDigest(repo)).not.toBe(clean);
      const dirty = workspaceMutationDigest(repo);
      writeFileSync(join(repo, 'src/nested.ts'), 'export const nested = 4;\n');
      expect(workspaceMutationDigest(repo)).not.toBe(dirty);
      writeFileSync(join(repo, 'untracked.ts'), 'new\n');
      expect(workspaceMutationDigest(repo)).not.toBe(dirty);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('candidate cache identity is based on final content, not intermediate Git mutation events', () => {
    const repo = temporaryRepository();
    try {
      const initial = testContentDigest(repo);
      writeFileSync(join(repo, 'src/unrelated.ts'), 'export const unrelated = 2;\n');
      expect(testContentDigest(repo)).not.toBe(initial);
      writeFileSync(join(repo, 'src/unrelated.ts'), 'export const unrelated = 1;\n');
      expect(testContentDigest(repo)).toBe(initial);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('Gate content identity hashes actual staged, unstaged, deleted and untracked bytes without commit-id churn (#714)', () => {
    const repo = temporaryRepository();
    try {
      const clean = testContentDigest(repo);
      git(repo, 'commit', '--allow-empty', '-qm', 'identity-only');
      expect(testContentDigest(repo)).toBe(clean);
      const path = join(repo, 'src/nested.ts');
      writeFileSync(path, 'export const nested = 5;\n');
      const dirty = testContentDigest(repo);
      expect(dirty).not.toBe(clean);
      git(repo, 'add', 'src/nested.ts');
      expect(testContentDigest(repo)).toBe(dirty);
      git(repo, 'commit', '-qm', 'staged content');
      expect(testContentDigest(repo)).toBe(dirty);
      writeFileSync(path, 'export const nested = 6;\n');
      expect(testContentDigest(repo)).not.toBe(dirty);
      writeFileSync(path, 'export const nested = 5;\n');
      expect(testContentDigest(repo)).toBe(dirty);
      rmSync(path);
      expect(testContentDigest(repo)).not.toBe(dirty);
      writeFileSync(path, 'export const nested = 5;\n');
      expect(testContentDigest(repo)).toBe(dirty);
      const untrackedPath = join(repo, 'src/new-file.ts');
      writeFileSync(untrackedPath, 'const source = 7;\n');
      const untracked = testContentDigest(repo);
      expect(untracked).not.toBe(dirty);
      git(repo, 'add', 'src/new-file.ts');
      expect(testContentDigest(repo)).toBe(untracked);
      git(repo, 'commit', '-qm', 'added file');
      expect(testContentDigest(repo)).toBe(untracked);
      rmSync(untrackedPath);
      git(repo, 'add', '-u');
      expect(testContentDigest(repo)).toBe(dirty);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('Gate content identity does not trust assume-unchanged or skip-worktree Git flags (#714)', () => {
    const repo = temporaryRepository();
    try {
      const path = join(repo, 'src/nested.ts');
      const initial = testContentDigest(repo);
      git(repo, 'update-index', '--assume-unchanged', 'src/nested.ts');
      writeFileSync(path, 'export const nested = 99;\n');
      expect(testContentDigest(repo)).not.toBe(initial);
      git(repo, 'update-index', '--no-assume-unchanged', 'src/nested.ts');
      writeFileSync(path, 'export const nested = 1;\n');
      expect(testContentDigest(repo)).toBe(initial);
      git(repo, 'update-index', '--skip-worktree', 'src/nested.ts');
      writeFileSync(path, 'export const nested = 66;\n');
      expect(testContentDigest(repo)).not.toBe(initial);
      git(repo, 'update-index', '--no-skip-worktree', 'src/nested.ts');
      writeFileSync(path, 'export const nested = 1;\n');
      expect(testContentDigest(repo)).toBe(initial);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('Gate content identity remains byte-exact with Git autocrlf conversion (#714)', () => {
    const repo = temporaryRepository();
    try {
      git(repo, 'config', 'core.autocrlf', 'true');
      const file = join(repo, 'src/nested.ts');
      writeFileSync(file, 'export const nested = 8;\r\n');
      const beforeStage = testContentDigest(repo);
      git(repo, 'add', 'src/nested.ts');
      expect(testContentDigest(repo)).toBe(beforeStage);
      git(repo, 'commit', '-qm', 'normalized Git blob keeps CRLF checkout');
      expect(testContentDigest(repo)).toBe(beforeStage);
      writeFileSync(file, 'export const nested = 9;\r\n');
      expect(testContentDigest(repo)).not.toBe(beforeStage);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('governed gate checks one candidate identity before caching without rescanning after every step', () => {
    const source = readFileSync(join(ROOT, 'scripts/run-governed-gate.ts'), 'utf8');
    expect(source).not.toContain('workspaceMutationDigest');
    expect(source).toContain('if (gateContentDigest() !== contentDigest)');
    expect(source.indexOf('if (gateContentDigest() !== contentDigest)')).toBeLessThan(
      source.indexOf('atomicJson(cachePath, {'),
    );
  });

  test('workspace validation snapshot overlays only owned paths', () => {
    const repo = temporaryRepository();
    mkdirSync(join(repo, 'node_modules'), { recursive: true });
    let snapshot: string | undefined;
    try {
      writeFileSync(join(repo, 'src/value.ts'), 'export const value = 2; // owned\n');
      writeFileSync(join(repo, 'src/unrelated.ts'), 'export const unrelated = 99; // other writer\n');
      rmSync(join(repo, 'src/nested.ts'));
      snapshot = materializeWorkspaceTypeScriptCandidate(repo, ['src/value.ts', 'src/nested.ts']);
      expect(readFileSync(join(snapshot, 'src/value.ts'), 'utf8')).toContain('owned');
      expect(readFileSync(join(snapshot, 'src/unrelated.ts'), 'utf8')).toBe('export const unrelated = 1;\n');
      expect(existsSync(join(snapshot, 'src/nested.ts'))).toBe(false);
    } finally {
      if (snapshot) rmSync(snapshot, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('source quality checks committed delta plus owned overlays without reading another Writers dirty source', () => {
    const repo = temporaryRepository();
    try {
      mkdirSync(join(repo, 'scripts/testing'), { recursive: true });
      copyFileSync(join(ROOT, 'scripts/check-source-quality.mjs'), join(repo, 'scripts/check-source-quality.mjs'));
      for (const file of ['source-quality-candidate.ts', 'test-governance.ts']) {
        symlinkSync(join(ROOT, 'scripts/testing', file), join(repo, 'scripts/testing', file));
      }
      copyFileSync(join(ROOT, 'biome.json'), join(repo, 'biome.json'));
      git(repo, 'add', 'scripts', 'biome.json');
      git(repo, 'commit', '-qm', 'quality checker fixture');
      const baseRef = git(repo, 'rev-parse', 'HEAD');
      writeFileSync(join(repo, 'src/unrelated.ts'), 'export const unrelated = 2;\n');
      git(repo, 'add', 'src/unrelated.ts');
      git(repo, 'commit', '-qm', 'committed delta must be checked');
      symlinkSync(join(ROOT, 'node_modules'), join(repo, 'node_modules'), 'dir');
      const dirty = 'export const unrelated = ; // incomplete other Writer edit\n';
      writeFileSync(join(repo, 'src/unrelated.ts'), dirty);
      writeFileSync(join(repo, 'src/value.ts'), "export { nested as value } from './nested'; // owned\n");
      const scope = join(repo, 'owned-paths.bin');
      writeFileSync(scope, 'src/value.ts\0');
      const result = spawnSync(process.execPath, ['scripts/check-source-quality.mjs'], {
        cwd: repo,
        env: {
          ...process.env,
          TEST_BASE_REF: baseRef,
          FORGE_CHECK_SOURCE_QUALITY_MODE: 'workspace',
          FORGE_CHECK_WORKSPACE_PATHS_FILE: scope,
        },
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('PASS (2 changed source files');
      expect(readFileSync(join(repo, 'src/unrelated.ts'), 'utf8')).toBe(dirty);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('workspace test snapshot pins unrelated dirty to HEAD and commits only owned overlays', () => {
    const repo = temporaryRepository();
    let snapshot: string | undefined;
    try {
      symlinkSync(join(ROOT, 'node_modules'), join(repo, 'node_modules'), 'dir');
      writeFileSync(join(repo, 'src/value.ts'), "export { nested as value } from './nested'; // owned\n");
      writeFileSync(join(repo, 'tests/sample.test.ts'), "throw new Error('foreign dirty test must not run');\n");
      snapshot = materializeWorkspaceTestCandidate(repo, ['src/value.ts']);
      expect(readFileSync(join(snapshot, 'src/value.ts'), 'utf8')).toContain('// owned');
      expect(readFileSync(join(snapshot, 'tests/sample.test.ts'), 'utf8')).toContain('expect(value).toBe(1)');
      expect(git(snapshot, 'status', '--porcelain=v1', '--untracked-files=no')).toBe('');
    } finally {
      if (snapshot) rmSync(snapshot, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('path-scoped workspace Gate identity ignores unrelated Writer dirty but follows owned overlays', () => {
    const repo = temporaryRepository();
    const scopeFile = join(repo, 'validation-paths.bin');
    try {
      writeFileSync(scopeFile, Buffer.from('src/value.ts\0'));
      const env = { ...process.env, FORGE_CHECK_WORKSPACE_PATHS_FILE: scopeFile };
      expect(workspaceValidationPaths(repo, env)).toEqual(['src/value.ts']);
      const scoped = gateContentDigest(repo, env);

      writeFileSync(join(repo, 'src/unrelated.ts'), 'export const unrelated = 42;\n');
      writeFileSync(join(repo, 'other-writer.ts'), 'export  const broken=1;\n');
      expect(gateContentDigest(repo, env)).toBe(scoped);

      writeFileSync(join(repo, 'src/value.ts'), "export { nested as value } from './nested'; // owned\n");
      expect(gateContentDigest(repo, env)).not.toBe(scoped);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('committed Gate content identity ignores unrelated Writer dirty and follows the exact candidate tree', () => {
    const repo = temporaryRepository();
    try {
      const candidate = git(repo, 'rev-parse', 'HEAD');
      const env = {
        ...process.env,
        FORGE_CHECK_SOURCE_QUALITY_MODE: 'committed',
        FORGE_CHECK_CANDIDATE_SHA: candidate,
      };
      const committed = gateContentDigest(repo, env);
      writeFileSync(join(repo, 'src/unrelated.ts'), 'export const unrelated = 42;\n');
      writeFileSync(join(repo, 'untracked.txt'), 'other Writer\n');
      expect(gateContentDigest(repo, env)).toBe(committed);

      git(repo, 'add', 'src/unrelated.ts');
      git(repo, 'commit', '-qm', 'successor');
      expect(gateContentDigest(repo, env)).toBe(committed);
      env.FORGE_CHECK_CANDIDATE_SHA = git(repo, 'rev-parse', 'HEAD');
      expect(gateContentDigest(repo, env)).not.toBe(committed);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('checks committed blobs despite concurrent dirty files, but rejects committed bad formatting', () => {
    const repo = temporaryRepository();
    let snapshot: string | undefined;
    try {
      writeFileSync(join(repo, 'biome.json'), JSON.stringify({ formatter: { lineWidth: 120 } }) + '\n');
      git(repo, 'add', 'biome.json');
      git(repo, 'commit', '-qm', 'pin source quality config');
      const base = git(repo, 'rev-parse', 'HEAD');

      writeFileSync(join(repo, 'src/unrelated.ts'), 'export const unrelated = 2;\n');
      git(repo, 'add', 'src/unrelated.ts');
      git(repo, 'commit', '-qm', 'valid candidate');
      const candidate = committedSourceCandidate(repo, base);
      expect(candidate.paths).toEqual(['src/unrelated.ts']);

      writeFileSync(join(repo, 'src/unrelated.ts'), 'export  const unrelated=3;\n');
      writeFileSync(join(repo, 'src/other.ts'), 'export  const other=1;\n');
      expect(committedSourceCandidate(repo, base)).toEqual(candidate);
      snapshot = materializeCommittedSourceCandidate(repo, candidate.revision, candidate.paths);
      expect(readFileSync(join(snapshot, 'src/unrelated.ts'), 'utf8')).toBe('export const unrelated = 2;\n');
      expect(existsSync(join(snapshot, 'src/other.ts'))).toBe(false);
      expect(existsSync(join(snapshot, '.git'))).toBe(false);
      expect(
        spawnSync(join(ROOT, 'node_modules/.bin/biome'), ['ci', '--vcs-enabled=false', 'src/unrelated.ts'], {
          cwd: snapshot,
          stdio: 'pipe',
        }).status,
      ).toBe(0);
      rmSync(snapshot, { recursive: true, force: true });
      snapshot = undefined;

      git(repo, 'add', 'src/unrelated.ts');
      git(repo, 'commit', '-qm', 'bad candidate');
      const bad = committedSourceCandidate(repo, base);
      snapshot = materializeCommittedSourceCandidate(repo, bad.revision, bad.paths);
      expect(
        spawnSync(join(ROOT, 'node_modules/.bin/biome'), ['ci', '--vcs-enabled=false', 'src/unrelated.ts'], {
          cwd: snapshot,
          stdio: 'pipe',
        }).status,
      ).not.toBe(0);
      expect(() => committedSourceCandidate(repo, 'unknown-base-ref')).toThrow();
    } finally {
      if (snapshot) rmSync(snapshot, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('pinned TypeScript candidate ignores unrelated Writer dirty and rejects committed type errors', () => {
    const repo = mkdtempSync(join(tmpdir(), 'forge-committed-type-test-'));
    let snapshot: string | undefined;
    try {
      git(repo, 'init', '-q');
      git(repo, 'config', 'user.email', 'tests@example.com');
      git(repo, 'config', 'user.name', 'Tests');
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(
        join(repo, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: { strict: true, noEmit: true, types: [] },
          include: ['src/*.ts'],
        }),
      );
      writeFileSync(join(repo, 'src/value.ts'), 'export const value: number = 1;\n');
      git(repo, 'add', 'tsconfig.json', 'src/value.ts');
      git(repo, 'commit', '-qm', 'good TypeScript candidate');
      symlinkSync(join(ROOT, 'node_modules'), join(repo, 'node_modules'), 'dir');

      // Uncommitted tracked and untracked TypeScript errors must not corrupt the
      // verified committed source. No Git worktree or branch is created.
      writeFileSync(join(repo, 'src/value.ts'), 'export const value: number = "wrong";\n');
      writeFileSync(join(repo, 'src/untracked.ts'), 'export const extra: number = "wrong";\n');
      snapshot = materializeCommittedTypeScriptCandidate(repo, 'HEAD');
      expect(existsSync(join(snapshot, '.git'))).toBe(false);
      expect(existsSync(join(snapshot, 'src/untracked.ts'))).toBe(false);
      expect(readFileSync(join(snapshot, 'src/value.ts'), 'utf8')).toBe('export const value: number = 1;\n');
      expect(
        spawnSync(join(ROOT, 'node_modules/.bin/tsc'), ['--noEmit'], { cwd: snapshot, stdio: 'pipe' }).status,
      ).toBe(0);
      rmSync(snapshot, { recursive: true, force: true });
      snapshot = undefined;

      git(repo, 'add', 'src/value.ts');
      git(repo, 'commit', '-qm', 'bad TypeScript candidate');
      snapshot = materializeCommittedTypeScriptCandidate(repo, 'HEAD');
      expect(
        spawnSync(join(ROOT, 'node_modules/.bin/tsc'), ['--noEmit'], { cwd: snapshot, stdio: 'pipe' }).status,
      ).not.toBe(0);
      expect(() => materializeCommittedTypeScriptCandidate(repo, 'not-a-git-ref')).toThrow();
    } finally {
      if (snapshot) rmSync(snapshot, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('test-runner checks mutation per child, not between unrelated test runs', () => {
    const source = readFileSync(join(ROOT, 'scripts/testing/test-governance.ts'), 'utf8');
    expect(source).toContain('const testWorkspaceBefore = workspaceMutationDigest(testRoot);');
    expect(source).toContain('workspaceMutationDigest(testRoot) !== testWorkspaceBefore');
    expect(source).toContain('testInputDigest(testRoot, file) !== inputDigest');
    expect(source).not.toContain('const baselineWorkspace = workspaceMutationDigest(repoRoot)');
    expect(source).not.toContain('workspaceMutationDigest(repoRoot) !== baselineWorkspace');
  });

  test('source quality uses strict Swift 6 toolchain formatter on Linux (#714)', () => {
    const source = readFileSync(join(ROOT, 'scripts/check-source-quality.mjs'), 'utf8');
    expect(source).toContain("onMac ? 'xcrun' : 'swift'");
    expect(source).toContain("onMac ? ['swift-format'] : ['format']");
    expect(source).toContain("'lint',");
    expect(source).toContain("'--strict',");
  });

  test('Rust source quality parses 2021 async in sparse candidate and rejects malformed Rust', () => {
    const script = readFileSync(join(ROOT, 'scripts/check-source-quality.mjs'), 'utf8');
    expect(script).toContain("'--edition', '2021'");
    expect(script).toContain("'--config', 'skip_children=true'");
    expect(script).toContain('const strictRustFiles = rustFiles.filter');
    expect(script).toContain("'--emit', 'stdout'");

    const dir = mkdtempSync(join(tmpdir(), 'forge-rust-source-quality-'));
    try {
      const file = join(dir, 'main.rs');
      const parseArgs = ['--edition', '2021', '--config', 'skip_children=true', '--emit', 'stdout', '--quiet', file];
      // A committed candidate can contain only the edited main.rs; old sibling
      // modules must not be required to validate its syntax.
      writeFileSync(file, 'mod not_in_candidate;\nasync fn run() { let _value = 1; }\n');
      const good = spawnSync('rustfmt', parseArgs, { encoding: 'utf8' });
      expect(good.status).toBe(0);

      writeFileSync(file, 'mod not_in_candidate;\nasync fn run( {\n');
      const bad = spawnSync('rustfmt', parseArgs, { encoding: 'utf8' });
      expect(bad.status).not.toBe(0);

      // New/other Rust source still gets the strict formatting check.
      writeFileSync(file, 'fn example(){let _value=1;}\n');
      const strict = spawnSync('rustfmt', ['--edition', '2021', '--config', 'skip_children=true', '--check', file], {
        encoding: 'utf8',
      });
      expect(strict.status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('main Gate cache identity changes with actual baseline, candidate and source mode (#714)', () => {
    const keys = ['TEST_BASE_REF', 'FORGE_CHECK_CANDIDATE_SHA', 'FORGE_CHECK_SOURCE_QUALITY_MODE'] as const;
    const saved = keys.map((key) => [key, process.env[key]] as const);
    const head = git(ROOT, 'rev-parse', 'HEAD');
    const parent = git(ROOT, 'rev-parse', 'HEAD~1');
    try {
      for (const key of keys) delete process.env[key];
      const defaultKey = gateDefinitionDigest('main');
      process.env.TEST_BASE_REF = parent;
      const olderBase = gateDefinitionDigest('main');
      process.env.TEST_BASE_REF = head;
      const currentBase = gateDefinitionDigest('main');
      expect(olderBase).not.toBe(defaultKey);
      expect(currentBase).not.toBe(olderBase);

      process.env.FORGE_CHECK_SOURCE_QUALITY_MODE = 'committed';
      const committedMode = gateDefinitionDigest('main');
      expect(committedMode).not.toBe(currentBase);

      process.env.FORGE_CHECK_CANDIDATE_SHA = parent;
      const priorCandidate = gateDefinitionDigest('main');
      process.env.FORGE_CHECK_CANDIDATE_SHA = head;
      expect(gateDefinitionDigest('main')).not.toBe(priorCandidate);

      process.env.TEST_BASE_REF = 'bad-nonexistent-gate-cache-ref';
      expect(() => gateDefinitionDigest('main')).toThrow(/GATE_CACHE_REF_UNRESOLVED: TEST_BASE_REF/);
      process.env.TEST_BASE_REF = '0'.repeat(40);
      expect(() => gateDefinitionDigest('main')).not.toThrow();
      const gate = readFileSync(join(ROOT, 'scripts/run-governed-gate.ts'), 'utf8');
      expect(gate).toContain('if (gateDefinitionDigest(gate) !== definitionDigest)');
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('module boundary check pins committed inputs despite other Writer dirty but rejects committed violations (#714)', () => {
    const repo = temporaryRepository();
    try {
      const debtDir = join(repo, 'scripts/testing');
      const kernelDir = join(repo, 'packages/kernel/example/infrastructure');
      const scriptsDir = join(repo, 'scripts');
      mkdirSync(debtDir, { recursive: true });
      mkdirSync(kernelDir, { recursive: true });
      mkdirSync(scriptsDir, { recursive: true });
      writeFileSync(join(debtDir, 'kernel-legacy-edge-debt.json'), '{"version":1,"edges":[]}\n');
      writeFileSync(join(debtDir, 'runtime-cli-edge-debt.json'), '{"version":1,"edges":[]}\n');
      writeFileSync(join(debtDir, 'adapter-cli-edge-debt.json'), '{"version":1,"edges":[]}\n');
      writeFileSync(
        join(scriptsDir, 'check-module-boundaries.mjs'),
        readFileSync(join(ROOT, 'scripts/check-module-boundaries.mjs')),
      );
      const modulePath = join(kernelDir, 'sample.ts');
      writeFileSync(modulePath, 'export const sample = true;\n');
      symlinkSync(join(ROOT, 'node_modules'), join(repo, 'node_modules'), 'dir');
      git(repo, 'add', 'packages', 'scripts');
      git(repo, 'commit', '-qm', 'valid module boundary candidate');
      const validRevision = git(repo, 'rev-parse', 'HEAD');

      writeFileSync(modulePath, "import '../../../../src/cli/forbidden';\n");
      expect(runCandidateModuleBoundaries(repo, true, validRevision)).toBe(0);
      expect(runCandidateModuleBoundaries(repo, false)).toBe(1);

      git(repo, 'add', 'packages');
      git(repo, 'commit', '-qm', 'invalid module dependency');
      expect(runCandidateModuleBoundaries(repo, true, 'HEAD')).toBe(1);
      expect(() => runCandidateModuleBoundaries(repo, true, 'unknown-ref')).toThrow();
      expect(() => runCandidateModuleBoundaries(repo, true)).toThrow(/requires candidate SHA/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('source-duplication gate checks committed blobs and rejects submitted duplicates (#714)', () => {
    const repo = temporaryRepository();
    try {
      mkdirSync(join(repo, 'scripts'), { recursive: true });
      writeFileSync(
        join(repo, 'scripts/check-source-duplication.mjs'),
        readFileSync(join(ROOT, 'scripts/check-source-duplication.mjs')),
      );
      // The shared test fixture starts with three identical '{}' JSON files;
      // give them different valid contents before asserting a clean candidate.
      writeFileSync(join(repo, 'package.json'), '{"name":"duplicate-checker-fixture"}\n');
      writeFileSync(join(repo, 'tsconfig.json'), '{"compilerOptions":{}}\n');
      writeFileSync(join(repo, 'tests/test-manifest.v1.json'), '{"version":1}\n');
      git(repo, 'add', 'scripts', 'package.json', 'tsconfig.json', 'tests/test-manifest.v1.json');
      git(repo, 'commit', '-qm', 'duplicate checker fixture');
      const pinned = git(repo, 'rev-parse', 'HEAD');

      const check = (mode: 'committed' | 'workspace', revision = pinned) => {
        const env = { ...process.env };
        if (mode === 'committed') {
          env.FORGE_CHECK_SOURCE_QUALITY_MODE = 'committed';
          env.FORGE_CHECK_CANDIDATE_SHA = revision;
        } else {
          delete env.FORGE_CHECK_SOURCE_QUALITY_MODE;
          delete env.FORGE_CHECK_CANDIDATE_SHA;
        }
        return spawnSync('node', ['scripts/check-source-duplication.mjs'], {
          cwd: repo,
          env,
          encoding: 'utf8',
        });
      };

      writeFileSync(join(repo, 'src/unrelated.ts'), 'export const nested = 1;\n');
      expect(check('committed').status).toBe(0);
      const dirty = check('workspace');
      expect(dirty.status).toBe(1);
      expect(dirty.stderr).toContain('unclassified exact duplicate');

      git(repo, 'add', 'src/unrelated.ts');
      git(repo, 'commit', '-qm', 'commit actual duplicate');
      const submitted = check('committed', 'HEAD');
      expect(submitted.status).toBe(1);
      expect(submitted.stderr).toContain('src/unrelated.ts');
      expect(check('committed', 'invalid-candidate').status).not.toBe(0);

      const missing = spawnSync('node', ['scripts/check-source-duplication.mjs'], {
        cwd: repo,
        encoding: 'utf8',
        env: { ...process.env, FORGE_CHECK_SOURCE_QUALITY_MODE: 'committed', FORGE_CHECK_CANDIDATE_SHA: '' },
      });
      expect(missing.status).not.toBe(0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('generated-authority validates pinned Git projections despite live Writer edits (#714)', () => {
    const repo = temporaryRepository();
    try {
      const script = readFileSync(join(ROOT, 'scripts/sync-generated-authority.mjs'), 'utf8');
      const filenames = (constant: string) => {
        const marker = `const ${constant} = [`;
        const start = script.indexOf(marker);
        const end = start < 0 ? -1 : script.indexOf('];', start + marker.length);
        if (end < 0) throw new Error(`missing ${constant} definition`);
        return [...script.slice(start + marker.length, end).matchAll(/'([^']+)'/g)].map((match) => match[1]);
      };
      const templateNames = filenames('CLAUDE_TEMPLATE_FILES');
      for (const dir of ['scripts', 'assets', 'assets/templates', '.claude/templates']) {
        mkdirSync(join(repo, dir), { recursive: true });
      }
      writeFileSync(join(repo, 'scripts/sync-generated-authority.mjs'), script);
      writeFileSync(join(repo, 'package.json'), '{"version":"1.2.3"}\n');
      writeFileSync(join(repo, 'assets/workflow-contract.v1.json'), '{"helpers":{"scripts":["fixture.sh"]}}\n');
      writeFileSync(join(repo, 'scripts/fixture.sh'), 'placeholder\n');
      for (const name of templateNames) {
        writeFileSync(
          join(repo, '.claude/templates', name),
          name === 'contract.template.md' ? '    - bun run typecheck\n' : 'template source\n',
        );
        writeFileSync(join(repo, 'assets/templates', name), 'placeholder\n');
      }
      const generated = spawnSync('node', ['scripts/sync-generated-authority.mjs'], { cwd: repo, encoding: 'utf8' });
      expect(generated.status).toBe(0);
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'valid generated-authority candidate');
      const validRevision = git(repo, 'rev-parse', 'HEAD');

      const check = (mode: 'committed' | 'workspace', revision = validRevision) => {
        const env = { ...process.env };
        if (mode === 'committed') {
          env.FORGE_CHECK_SOURCE_QUALITY_MODE = 'committed';
          env.FORGE_CHECK_CANDIDATE_SHA = revision;
        } else {
          delete env.FORGE_CHECK_SOURCE_QUALITY_MODE;
          delete env.FORGE_CHECK_CANDIDATE_SHA;
        }
        return spawnSync('node', ['scripts/sync-generated-authority.mjs', '--check'], {
          cwd: repo,
          env,
          encoding: 'utf8',
        });
      };
      const target = join(repo, 'assets/templates', templateNames[0]!);
      writeFileSync(target, 'other Writer temporary edit\n');
      expect(check('committed').status).toBe(0);
      const dirty = check('workspace');
      expect(dirty.status).toBe(1);
      expect(dirty.stderr).toContain('drift(content)');
      git(repo, 'add', target);
      git(repo, 'commit', '-qm', 'submitted invalid projection');
      const submitted = check('committed', 'HEAD');
      expect(submitted.status).toBe(1);
      expect(submitted.stderr).toContain('drift(content)');
      expect(check('committed', 'unknown-ref').status).not.toBe(0);
      expect(check('committed', '').status).not.toBe(0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('models task, main, and release as one reusable nested gate DAG', () => {
    expect(stepsFor('task')[0]).toEqual({
      label: 'typecheck',
      command: 'bun',
      args: ['scripts/check-candidate-type.ts'],
      timeoutMs: 10 * 60_000,
    });
    expect(stepsFor('task').some((step) => !('gate' in step) && step.label === 'affected tests')).toBe(true);
    expect(stepsFor('task')).toContainEqual({
      label: 'module boundaries',
      command: 'bun',
      args: ['scripts/check-candidate-module-boundaries.ts'],
      timeoutMs: 2 * 60_000,
    });
    const mainSteps = stepsFor('main');
    expect(mainSteps.some((step) => !('gate' in step) && step.label === 'frozen MCP tool contract')).toBe(true);
    expect(mainSteps.some((step) => !('gate' in step) && step.label === 'quality harness benchmark')).toBe(false);
    const mainCommandSurface = mainSteps
      .flatMap((step) => ('gate' in step ? [] : [step.label, step.command, ...step.args]))
      .join(' ');
    expect(mainCommandSurface).not.toContain('check:architecture-sync');
    expect(mainCommandSurface).not.toContain('check:quality-harness');
    expect(stepsFor('main')).toContainEqual({
      label: 'Recovery rollback and known-good authority',
      command: 'bun',
      args: [
        'test',
        'tests/runtime/standalone-recovery.test.ts',
        '--test-name-pattern',
        'restores only the attested previous whole-Runtime release while Runtime is stopped|independent CPU rejection does not own ReleaseSession rollback or known-good|long soak and absent Supervisor proof do not veto mechanical known-good',
      ],
      timeoutMs: 5 * 60_000,
    });
    expect(stepsFor('main').some((step) => 'gate' in step && step.gate === 'task')).toBe(true);
    expect(stepsFor('release').some((step) => 'gate' in step && step.gate === 'main')).toBe(true);
    expect(gateDefinitionDigest('release')).not.toBe(gateDefinitionDigest('main'));
  });
});
