import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join, relative, resolve } from 'path';
import {
  addRepositoryCheckout,
  findRegisteredRepositoryByCheckoutRoot,
  getRepository,
  listRepositories,
  registerRepository,
  repositoryCheckoutRootMatches,
} from '../../src/runtime/repositories/registry';
import { ensureForgeInstanceIdentity } from '../../packages/kernel/identity/infrastructure/identity-store';
import {
  effectiveRepositorySourcePolicy,
  repositorySourceGroups,
  resolveRepositorySourcePinnedTarget,
  writeRepositorySourcePolicy,
} from '../../src/runtime/repositories/source-policy';
import { previewRepositoryCommandExecution } from '../../src/runtime/repositories/command-executor';
import { callRepositoryTool } from '../../src/runtime/control-plane/facade/repository-tool-dispatch';

function git(root: string, ...args: string[]): void {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
}

test('linked worktree registered before primary keeps one canonical Repository', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'forge-linked-first-'));
  const controllerHome = join(sandbox, 'controller');
  const primary = join(sandbox, 'primary');
  const linked = join(sandbox, 'linked');
  try {
    mkdirSync(controllerHome, { recursive: true });
    mkdirSync(primary);
    git(primary, 'init', '-q', '-b', 'main');
    git(primary, 'config', 'user.email', 'forge@example.invalid');
    git(primary, 'config', 'user.name', 'Forge Test');
    git(primary, 'remote', 'add', 'origin', 'https://github.com/moretea-labs/forge-worktree-fixture.git');
    writeFileSync(join(primary, 'README.md'), 'fixture\n');
    git(primary, 'add', 'README.md');
    git(primary, 'commit', '-qm', 'initial');
    git(primary, 'worktree', 'add', '--detach', linked, 'HEAD');

    const first = registerRepository({ path: linked, controllerHome });
    const second = registerRepository({ path: primary, controllerHome });
    const record = getRepository(first.repoId, controllerHome);

    expect(second.repoId).toBe(first.repoId);
    expect(record.canonicalRoot).toBe(realpathSync(primary));
    expect(record.activeCheckoutId).toBe(second.activeCheckoutId);
    expect(record.checkouts).toHaveLength(2);
    expect(record.checkouts.some((item) => item.checkoutId === first.activeCheckoutId && item.worktree)).toBe(true);

    const reconciliationTrace = join(sandbox, 'reconciliation.trace');
    const previousGitTrace = process.env.GIT_TRACE;
    process.env.GIT_TRACE = reconciliationTrace;
    try {
      expect(repositoryCheckoutRootMatches(record, linked)).toBe(true);
    } finally {
      if (previousGitTrace === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = previousGitTrace;
    }
    const reconciliationCommands = existsSync(reconciliationTrace)
      ? readFileSync(reconciliationTrace, 'utf8')
          .split('\n')
          .filter((line) => line.includes('built-in: git '))
      : [];
    expect(reconciliationCommands).toHaveLength(0);

    expect(registerRepository({ path: linked, controllerHome }).repoId).toBe(first.repoId);
    const unregisteredLinked = join(sandbox, 'unregistered linked');
    git(primary, 'worktree', 'add', '--detach', unregisteredLinked, 'HEAD');
    expect(findRegisteredRepositoryByCheckoutRoot(unregisteredLinked, controllerHome)?.repoId).toBe(first.repoId);
    const gitFile = join(unregisteredLinked, '.git');
    const target = readFileSync(gitFile, 'utf8').trim().slice('gitdir: '.length);
    writeFileSync(
      gitFile,
      `gitdir: ${relative(realpathSync(unregisteredLinked), resolve(realpathSync(unregisteredLinked), target))}\n`,
    );
    expect(findRegisteredRepositoryByCheckoutRoot(unregisteredLinked, controllerHome)?.repoId).toBe(first.repoId);
    // Unfamiliar whitespace keeps the authoritative Git fallback.
    writeFileSync(gitFile, `${readFileSync(gitFile, 'utf8')}\n`);
    expect(findRegisteredRepositoryByCheckoutRoot(unregisteredLinked, controllerHome)?.repoId).toBe(first.repoId);
    expect(listRepositories(controllerHome).filter((item) => item.repoId === first.repoId)).toHaveLength(1);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('independent clones sharing the same remote remain separate Repositories', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'forge-independent-clones-'));
  const controllerHome = join(sandbox, 'controller');
  const cloneA = join(sandbox, 'clone-a');
  const cloneB = join(sandbox, 'clone-b');
  const remote = 'https://github.com/moretea-labs/forge-shared-remote-fixture.git';
  try {
    mkdirSync(controllerHome, { recursive: true });
    for (const [root, origin] of [
      [cloneA, remote],
      [cloneB, 'git@github.com:moretea-labs/forge-shared-remote-fixture.git'],
    ] as const) {
      mkdirSync(root);
      git(root, 'init', '-q', '-b', 'main');
      git(root, 'config', 'user.email', 'forge@example.invalid');
      git(root, 'config', 'user.name', 'Forge Test');
      git(root, 'remote', 'add', 'origin', origin);
      writeFileSync(join(root, 'README.md'), `fixture ${root}\n`);
      git(root, 'add', 'README.md');
      git(root, 'commit', '-qm', 'initial');
    }

    const repositoryA = registerRepository({ path: cloneA, controllerHome });
    const repositoryB = registerRepository({ path: cloneB, controllerHome });

    expect(repositoryB.repoId).not.toBe(repositoryA.repoId);
    expect(repositoryB.sourceId).toBe(repositoryA.sourceId);
    const groupedSources = repositorySourceGroups(controllerHome);
    expect(groupedSources).toHaveLength(1);
    expect(groupedSources[0]).toMatchObject({
      sourceId: repositoryA.sourceId,
      displayName: repositoryA.displayName,
      installationCount: 2,
    });
    ensureForgeInstanceIdentity({ controllerHome });
    writeRepositorySourcePolicy({
      controllerHome,
      repository: repositoryA,
      checkoutId: repositoryA.activeCheckoutId,
      mode: 'canonical',
      developmentBranch: 'main',
    });
    expect(() =>
      previewRepositoryCommandExecution(
        repositoryB,
        { command: ['touch', 'other-installation.txt'], mutationPaths: ['other-installation.txt'], dryRun: true },
        controllerHome,
      ),
    ).toThrow('SOURCE_POLICY_TARGET_DENIED');
    expect(getRepository(repositoryA.repoId, controllerHome).canonicalRoot).toBe(realpathSync(cloneA));
    expect(getRepository(repositoryB.repoId, controllerHome).canonicalRoot).toBe(realpathSync(cloneB));
    expect(listRepositories(controllerHome)).toHaveLength(2);

    const unrelatedLinked = join(sandbox, 'linked-clone-a');
    git(cloneA, 'worktree', 'add', '--detach', unrelatedLinked, 'HEAD');
    registerRepository({ path: unrelatedLinked, controllerHome });
    const unrelated = join(sandbox, 'unregistered');
    mkdirSync(unrelated);
    git(unrelated, 'init', '-q', '-b', 'main');
    const trace = join(sandbox, 'lookup.trace');
    const lookup = (env: NodeJS.ProcessEnv) => {
      const module = new URL('../../src/runtime/repositories/registry.ts', import.meta.url).href;
      const script = `import { findRegisteredRepositoryByCheckoutRoot } from ${JSON.stringify(module)};
        console.log(JSON.stringify(findRegisteredRepositoryByCheckoutRoot(${JSON.stringify(unrelated)}, ${JSON.stringify(controllerHome)})?.repoId ?? null));`;
      const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env });
      if (result.status !== 0) throw new Error(result.stderr);
      return JSON.parse(result.stdout);
    };
    expect(lookup({ ...process.env, GIT_TRACE: trace })).toBeNull();
    const commands = readFileSync(trace, 'utf8')
      .split('\n')
      .filter((line) => line.includes('built-in: git '));
    // A fresh candidate still gets authoritative Git resolution; unrelated
    // primary roots must not each require another Git subprocess.
    expect(commands).toHaveLength(1);

    // Nonstandard common-directory layouts and environment overrides must
    // still use Git, never an exclusion based on the .git directory alone.
    writeFileSync(join(unrelated, '.git', 'commondir'), `${join(cloneA, '.git')}\n`);
    expect(findRegisteredRepositoryByCheckoutRoot(unrelated, controllerHome)?.repoId).toBe(repositoryA.repoId);
    rmSync(join(unrelated, '.git', 'commondir'));
    expect(lookup({ ...process.env, GIT_COMMON_DIR: join(cloneA, '.git') })).toBe(repositoryA.repoId);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('canonical source policy allows an explicit multi-lane target set on one Forge instance', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'forge-source-policy-multi-target-'));
  const controllerHome = join(sandbox, 'controller');
  const laneA = join(sandbox, 'lane-a');
  const laneB = join(sandbox, 'lane-b');
  const stale = join(sandbox, 'stale');
  const remote = 'https://github.com/moretea-labs/source-policy-multi-target-fixture.git';
  try {
    mkdirSync(controllerHome, { recursive: true });
    for (const [root, branch] of [
      [laneA, 'main'],
      [laneB, 'android-main'],
      [stale, 'main'],
    ] as const) {
      mkdirSync(root);
      git(root, 'init', '-q', '-b', branch);
      git(root, 'config', 'user.email', 'forge@example.invalid');
      git(root, 'config', 'user.name', 'Forge Test');
      git(root, 'remote', 'add', 'origin', remote);
      writeFileSync(join(root, 'README.md'), 'fixture ' + branch + '\n');
      git(root, 'add', 'README.md');
      git(root, 'commit', '-qm', 'initial');
    }

    ensureForgeInstanceIdentity({ controllerHome });
    const repositoryA = registerRepository({ path: laneA, controllerHome });
    const repositoryB = registerRepository({ path: laneB, controllerHome });
    const staleRepository = registerRepository({ path: stale, controllerHome });
    expect(repositoryB.sourceId).toBe(repositoryA.sourceId);
    expect(staleRepository.sourceId).toBe(repositoryA.sourceId);

    const updated = await callRepositoryTool(controllerHome, 'repository_manage', {
      repo_id: repositoryA.repoId,
      operation: 'update',
      checkout_policy: 'canonical',
      canonical_targets: [
        { repo_id: repositoryA.repoId, checkout_id: repositoryA.activeCheckoutId },
        { repo_id: repositoryB.repoId, checkout_id: repositoryB.activeCheckoutId },
      ],
    });
    expect(updated?.isError).not.toBe(true);

    const grouped = repositorySourceGroups(controllerHome);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.policy).toMatchObject({
      mode: 'canonical',
      persisted: true,
      pinnedTargets: [
        {
          repoId: repositoryA.repoId,
          checkoutId: repositoryA.activeCheckoutId,
          branch: 'main',
        },
        {
          repoId: repositoryB.repoId,
          checkoutId: repositoryB.activeCheckoutId,
          branch: 'android-main',
        },
      ],
    });

    expect(() =>
      previewRepositoryCommandExecution(
        repositoryA,
        { command: ['touch', 'ios-lane.txt'], mutationPaths: ['ios-lane.txt'], dryRun: true },
        controllerHome,
      ),
    ).not.toThrow();
    expect(() =>
      previewRepositoryCommandExecution(
        repositoryB,
        { command: ['touch', 'android-lane.txt'], mutationPaths: ['android-lane.txt'], dryRun: true },
        controllerHome,
      ),
    ).not.toThrow();

    expect(resolveRepositorySourcePinnedTarget(controllerHome, repositoryB)?.repoId).toBe(repositoryB.repoId);
    expect(() => resolveRepositorySourcePinnedTarget(controllerHome, staleRepository)).toThrow(
      'SOURCE_POLICY_PIN_AMBIGUOUS',
    );
    expect(() =>
      previewRepositoryCommandExecution(
        staleRepository,
        { command: ['touch', 'stale-lane.txt'], mutationPaths: ['stale-lane.txt'], dryRun: true },
        controllerHome,
      ),
    ).toThrow('SOURCE_POLICY_TARGET_DENIED');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('local clone remote inherits the registered source identity regardless of registration order', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'forge-local-clone-source-'));
  const controllerHome = join(sandbox, 'controller');
  const primary = join(sandbox, 'primary');
  const localClone = join(sandbox, 'local-clone');
  try {
    mkdirSync(controllerHome, { recursive: true });
    mkdirSync(primary);
    git(primary, 'init', '-q', '-b', 'main');
    git(primary, 'config', 'user.email', 'forge@example.invalid');
    git(primary, 'config', 'user.name', 'Forge Test');
    git(primary, 'remote', 'add', 'origin', 'https://github.com/moretea-labs/forge-local-lineage-fixture.git');
    writeFileSync(join(primary, 'README.md'), 'fixture\n');
    git(primary, 'add', 'README.md');
    git(primary, 'commit', '-qm', 'initial');

    const cloned = spawnSync('git', ['clone', '-q', primary, localClone], { encoding: 'utf8' });
    if (cloned.status !== 0) throw new Error(cloned.stderr);

    const cloneFirst = registerRepository({ path: localClone, controllerHome });
    const primarySecond = registerRepository({ path: primary, controllerHome });
    const refreshedClone = getRepository(cloneFirst.repoId, controllerHome);

    expect(refreshedClone.repoId).not.toBe(primarySecond.repoId);
    expect(refreshedClone.sourceId).toBe(primarySecond.sourceId);
    expect(repositorySourceGroups(controllerHome)).toHaveLength(1);
    expect(repositorySourceGroups(controllerHome)[0]).toMatchObject({
      sourceId: primarySecond.sourceId,
      installationCount: 2,
    });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('source policy pins an exact checkout and does not drift with active checkout', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'forge-source-policy-pin-'));
  const controllerHome = join(sandbox, 'controller');
  const primary = join(sandbox, 'primary');
  const linked = join(sandbox, 'linked');
  try {
    mkdirSync(controllerHome, { recursive: true });
    mkdirSync(primary);
    git(primary, 'init', '-q', '-b', 'main');
    git(primary, 'config', 'user.email', 'forge@example.invalid');
    git(primary, 'config', 'user.name', 'Forge Test');
    git(primary, 'remote', 'add', 'origin', 'https://github.com/moretea-labs/source-policy-fixture.git');
    writeFileSync(join(primary, 'README.md'), 'fixture\n');
    git(primary, 'add', 'README.md');
    git(primary, 'commit', '-qm', 'initial');

    ensureForgeInstanceIdentity({ controllerHome });
    const canonical = registerRepository({ path: primary, controllerHome });
    writeRepositorySourcePolicy({
      controllerHome,
      repository: canonical,
      checkoutId: canonical.activeCheckoutId,
      mode: 'canonical',
      developmentBranch: 'main',
    });

    git(primary, 'worktree', 'add', '-b', 'feature-drift', linked, 'HEAD');
    const switched = addRepositoryCheckout({
      repoId: canonical.repoId,
      path: linked,
      controllerHome,
      activate: true,
    });
    expect(switched.activeCheckoutId).not.toBe(canonical.activeCheckoutId);

    const pinned = resolveRepositorySourcePinnedTarget(controllerHome, switched);
    expect(pinned?.repoId).toBe(canonical.repoId);
    expect(pinned?.activeCheckoutId).toBe(canonical.activeCheckoutId);
    expect(pinned?.canonicalRoot).toBe(realpathSync(primary));

    expect(() =>
      previewRepositoryCommandExecution(
        switched,
        { command: ['touch', 'policy-denied.txt'], dryRun: true },
        controllerHome,
      ),
    ).toThrow('SOURCE_POLICY_TARGET_DENIED');

    expect(() =>
      previewRepositoryCommandExecution(
        canonical,
        { command: 'bash -lc "git switch -c raw-escape"', dryRun: true },
        controllerHome,
      ),
    ).toThrow();

    writeRepositorySourcePolicy({
      controllerHome,
      repository: canonical,
      checkoutId: canonical.activeCheckoutId,
      mode: 'isolated',
      developmentBranch: 'main',
    });
    expect(() =>
      previewRepositoryCommandExecution(
        switched,
        { command: ['touch', 'manual-worktree-bypass.txt'], dryRun: true },
        controllerHome,
      ),
    ).toThrow('SOURCE_POLICY_ISOLATED_CHECKOUT_REQUIRED');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('isolated source policy auto-creates and reuses one Forge-managed checkout per session', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'forge-source-policy-auto-isolate-'));
  const controllerHome = join(sandbox, 'controller');
  const primary = join(sandbox, 'primary');
  try {
    mkdirSync(controllerHome, { recursive: true });
    mkdirSync(primary);
    git(primary, 'init', '-q', '-b', 'main');
    git(primary, 'config', 'user.email', 'forge@example.invalid');
    git(primary, 'config', 'user.name', 'Forge Test');
    git(primary, 'remote', 'add', 'origin', 'https://github.com/moretea-labs/source-policy-auto-isolate-fixture.git');
    writeFileSync(join(primary, 'README.md'), 'fixture\n');
    git(primary, 'add', 'README.md');
    git(primary, 'commit', '-qm', 'initial');

    ensureForgeInstanceIdentity({ controllerHome });
    const canonical = registerRepository({ path: primary, controllerHome });
    writeRepositorySourcePolicy({
      controllerHome,
      repository: canonical,
      checkoutId: canonical.activeCheckoutId,
      mode: 'isolated',
      developmentBranch: 'main',
    });

    const caller = { sessionId: 'issue-729-isolated-session' };
    const first = await callRepositoryTool(
      controllerHome,
      'execute_command',
      {
        repo_id: canonical.repoId,
        command: ['touch', 'auto-one.txt'],
        mutation_paths: ['auto-one.txt'],
        request_id: 'issue-729-auto-one',
        interactive_wait_ms: 5000,
      },
      caller,
    );
    const firstCheckoutId = String(first?.structuredContent?.checkoutId ?? '');
    expect(firstCheckoutId).not.toBe('');
    expect(firstCheckoutId).not.toBe(canonical.activeCheckoutId);
    const afterFirst = getRepository(canonical.repoId, controllerHome);
    const firstCheckout = afterFirst.checkouts.find((checkout) => checkout.checkoutId === firstCheckoutId);
    expect(firstCheckout?.worktree).toBe(true);
    expect(firstCheckout ? existsSync(join(firstCheckout.canonicalRoot, 'auto-one.txt')) : false).toBe(true);

    const second = await callRepositoryTool(
      controllerHome,
      'execute_command',
      {
        repo_id: canonical.repoId,
        command: ['touch', 'auto-two.txt'],
        mutation_paths: ['auto-two.txt'],
        request_id: 'issue-729-auto-two',
        interactive_wait_ms: 5000,
      },
      caller,
    );
    expect(String(second?.structuredContent?.checkoutId ?? '')).toBe(firstCheckoutId);
    const afterSecond = getRepository(canonical.repoId, controllerHome);
    const activeWorktrees = afterSecond.checkouts.filter(
      (checkout) => checkout.worktree && (checkout.lifecycle ?? 'active') === 'active',
    );
    expect(activeWorktrees).toHaveLength(1);
    expect(firstCheckout ? existsSync(join(firstCheckout.canonicalRoot, 'auto-two.txt')) : false).toBe(true);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('same repository basename on different canonical remotes gets different source identities', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'forge-source-identity-distinct-remotes-'));
  const controllerHome = join(sandbox, 'controller');
  const first = join(sandbox, 'first');
  const second = join(sandbox, 'second');
  try {
    mkdirSync(controllerHome, { recursive: true });
    for (const [root, remoteUrl] of [
      [first, 'https://github.com/moretea-labs/shared-name.git'],
      [second, 'https://github.com/another-owner/shared-name.git'],
    ] as const) {
      mkdirSync(root);
      git(root, 'init', '-q', '-b', 'main');
      git(root, 'config', 'user.email', 'forge@example.invalid');
      git(root, 'config', 'user.name', 'Forge Test');
      git(root, 'remote', 'add', 'origin', remoteUrl);
      writeFileSync(join(root, 'README.md'), 'fixture ' + remoteUrl + '\n');
      git(root, 'add', 'README.md');
      git(root, 'commit', '-qm', 'initial');
    }
    const repositoryA = registerRepository({ path: first, controllerHome });
    const repositoryB = registerRepository({ path: second, controllerHome });
    expect(repositoryA.sourceId).not.toBe(repositoryB.sourceId);
    expect(repositorySourceGroups(controllerHome)).toHaveLength(2);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('adaptive source policy stays canonical unless isolation is explicitly requested', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'forge-source-policy-adaptive-'));
  const controllerHome = join(sandbox, 'controller');
  const primary = join(sandbox, 'primary');
  try {
    mkdirSync(controllerHome, { recursive: true });
    mkdirSync(primary);
    git(primary, 'init', '-q', '-b', 'main');
    git(primary, 'config', 'user.email', 'forge@example.invalid');
    git(primary, 'config', 'user.name', 'Forge Test');
    git(primary, 'remote', 'add', 'origin', 'https://github.com/moretea-labs/source-policy-adaptive-fixture.git');
    writeFileSync(join(primary, 'README.md'), 'fixture\n');
    git(primary, 'add', 'README.md');
    git(primary, 'commit', '-qm', 'initial');

    ensureForgeInstanceIdentity({ controllerHome });
    const canonical = registerRepository({ path: primary, controllerHome });
    writeRepositorySourcePolicy({
      controllerHome,
      repository: canonical,
      checkoutId: canonical.activeCheckoutId,
      mode: 'adaptive',
      developmentBranch: 'main',
    });

    const caller = { sessionId: 'issue-729-adaptive-session' };
    const direct = await callRepositoryTool(
      controllerHome,
      'execute_command',
      {
        repo_id: canonical.repoId,
        command: ['touch', 'adaptive-canonical.txt'],
        mutation_paths: ['adaptive-canonical.txt'],
        request_id: 'issue-729-adaptive-canonical',
        interactive_wait_ms: 5000,
      },
      caller,
    );
    expect(String(direct?.structuredContent?.checkoutId ?? '')).toBe(canonical.activeCheckoutId);
    expect(existsSync(join(primary, 'adaptive-canonical.txt'))).toBe(true);

    const isolated = await callRepositoryTool(
      controllerHome,
      'execute_command',
      {
        repo_id: canonical.repoId,
        command: ['touch', 'adaptive-isolated.txt'],
        mutation_paths: ['adaptive-isolated.txt'],
        request_id: 'issue-729-adaptive-isolated',
        isolate: true,
        interactive_wait_ms: 5000,
      },
      caller,
    );
    const isolatedCheckoutId = String(isolated?.structuredContent?.checkoutId ?? '');
    expect(isolatedCheckoutId).not.toBe(canonical.activeCheckoutId);
    const record = getRepository(canonical.repoId, controllerHome);
    const checkout = record.checkouts.find((candidate) => candidate.checkoutId === isolatedCheckoutId);
    expect(checkout?.worktree).toBe(true);
    expect(checkout ? existsSync(join(checkout.canonicalRoot, 'adaptive-isolated.txt')) : false).toBe(true);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('one-time isolation grant escalates a single call on an unpersisted-default source without persisting a policy', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'forge-source-policy-one-time-unpersisted-'));
  const controllerHome = join(sandbox, 'controller');
  const primary = join(sandbox, 'primary');
  try {
    mkdirSync(controllerHome, { recursive: true });
    mkdirSync(primary);
    git(primary, 'init', '-q', '-b', 'main');
    git(primary, 'config', 'user.email', 'forge@example.invalid');
    git(primary, 'config', 'user.name', 'Forge Test');
    git(primary, 'remote', 'add', 'origin', 'https://github.com/moretea-labs/source-policy-one-time-unpersisted-fixture.git');
    writeFileSync(join(primary, 'README.md'), 'fixture\n');
    git(primary, 'add', 'README.md');
    git(primary, 'commit', '-qm', 'initial');

    ensureForgeInstanceIdentity({ controllerHome });
    const repository = registerRepository({ path: primary, controllerHome });

    // No persisted SourcePolicy at all: isolate=true alone is rejected.
    const rejected = await callRepositoryTool(
      controllerHome,
      'execute_command',
      {
        repo_id: repository.repoId,
        command: ['touch', 'one-time-rejected.txt'],
        mutation_paths: ['one-time-rejected.txt'],
        request_id: 'issue-one-time-unpersisted-rejected',
        isolate: true,
        interactive_wait_ms: 5000,
      },
      { sessionId: 'issue-one-time-unpersisted-rejected' },
    );
    expect(String((rejected?.structuredContent as any)?.error?.message ?? '')).toContain(
      'SOURCE_POLICY_ISOLATION_REQUIRES_PERSISTED_POLICY',
    );
    expect(existsSync(join(primary, 'one-time-rejected.txt'))).toBe(false);

    // Same unpersisted default, but with the one-time grant: this call escalates...
    const granted = await callRepositoryTool(
      controllerHome,
      'execute_command',
      {
        repo_id: repository.repoId,
        command: ['touch', 'one-time-unpersisted.txt'],
        mutation_paths: ['one-time-unpersisted.txt'],
        request_id: 'issue-one-time-unpersisted-granted',
        isolate: true,
        confirm_one_time_isolation: true,
        interactive_wait_ms: 5000,
      },
      { sessionId: 'issue-one-time-unpersisted-granted' },
    );
    const grantedCheckoutId = String(granted?.structuredContent?.checkoutId ?? '');
    expect(grantedCheckoutId).not.toBe('');
    expect(grantedCheckoutId).not.toBe(repository.activeCheckoutId);
    const afterGrant = getRepository(repository.repoId, controllerHome);
    const grantedCheckout = afterGrant.checkouts.find((candidate) => candidate.checkoutId === grantedCheckoutId);
    expect(grantedCheckout?.worktree).toBe(true);
    expect(grantedCheckout ? existsSync(join(grantedCheckout.canonicalRoot, 'one-time-unpersisted.txt')) : false).toBe(
      true,
    );
    // ...but it never persisted a SourcePolicy: the source is still unpersisted/default afterwards.
    expect(effectiveRepositorySourcePolicy(controllerHome, repository).persisted).toBe(false);

    // And a follow-up call without the flag is rejected again, exactly as before the grant.
    const rejectedAgain = await callRepositoryTool(
      controllerHome,
      'execute_command',
      {
        repo_id: repository.repoId,
        command: ['touch', 'one-time-rejected-again.txt'],
        mutation_paths: ['one-time-rejected-again.txt'],
        request_id: 'issue-one-time-unpersisted-rejected-again',
        isolate: true,
        interactive_wait_ms: 5000,
      },
      { sessionId: 'issue-one-time-unpersisted-rejected-again' },
    );
    expect(String((rejectedAgain?.structuredContent as any)?.error?.message ?? '')).toContain(
      'SOURCE_POLICY_ISOLATION_REQUIRES_PERSISTED_POLICY',
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('one-time isolation grant escalates a single call on a persisted current policy without rewriting it', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'forge-source-policy-one-time-current-'));
  const controllerHome = join(sandbox, 'controller');
  const primary = join(sandbox, 'primary');
  try {
    mkdirSync(controllerHome, { recursive: true });
    mkdirSync(primary);
    git(primary, 'init', '-q', '-b', 'main');
    git(primary, 'config', 'user.email', 'forge@example.invalid');
    git(primary, 'config', 'user.name', 'Forge Test');
    git(primary, 'remote', 'add', 'origin', 'https://github.com/moretea-labs/source-policy-one-time-current-fixture.git');
    writeFileSync(join(primary, 'README.md'), 'fixture\n');
    git(primary, 'add', 'README.md');
    git(primary, 'commit', '-qm', 'initial');

    ensureForgeInstanceIdentity({ controllerHome });
    const repository = registerRepository({ path: primary, controllerHome });
    writeRepositorySourcePolicy({
      controllerHome,
      repository,
      checkoutId: repository.activeCheckoutId,
      mode: 'current',
      developmentBranch: 'main',
    });

    // Persisted 'current' policy: isolate=true alone is rejected.
    const rejected = await callRepositoryTool(
      controllerHome,
      'execute_command',
      {
        repo_id: repository.repoId,
        command: ['touch', 'one-time-current-rejected.txt'],
        mutation_paths: ['one-time-current-rejected.txt'],
        request_id: 'issue-one-time-current-rejected',
        isolate: true,
        interactive_wait_ms: 5000,
      },
      { sessionId: 'issue-one-time-current-rejected' },
    );
    expect(String((rejected?.structuredContent as any)?.error?.message ?? '')).toContain(
      'SOURCE_POLICY_ISOLATION_REQUIRES_EXPLICIT_MODE',
    );
    expect(existsSync(join(primary, 'one-time-current-rejected.txt'))).toBe(false);

    // Same persisted 'current' policy, but with the one-time grant: this call escalates...
    const granted = await callRepositoryTool(
      controllerHome,
      'execute_command',
      {
        repo_id: repository.repoId,
        command: ['touch', 'one-time-current.txt'],
        mutation_paths: ['one-time-current.txt'],
        request_id: 'issue-one-time-current-granted',
        isolate: true,
        confirm_one_time_isolation: true,
        interactive_wait_ms: 5000,
      },
      { sessionId: 'issue-one-time-current-granted' },
    );
    const grantedCheckoutId = String(granted?.structuredContent?.checkoutId ?? '');
    expect(grantedCheckoutId).not.toBe('');
    expect(grantedCheckoutId).not.toBe(repository.activeCheckoutId);
    const afterGrant = getRepository(repository.repoId, controllerHome);
    const grantedCheckout = afterGrant.checkouts.find((candidate) => candidate.checkoutId === grantedCheckoutId);
    expect(grantedCheckout?.worktree).toBe(true);
    expect(grantedCheckout ? existsSync(join(grantedCheckout.canonicalRoot, 'one-time-current.txt')) : false).toBe(
      true,
    );
    // The persisted policy is still exactly 'current' -- the one-time grant never rewrote it.
    const policyAfterGrant = effectiveRepositorySourcePolicy(controllerHome, repository);
    expect(policyAfterGrant.persisted).toBe(true);
    expect(policyAfterGrant.mode).toBe('current');

    // And a follow-up call without the flag is rejected again, exactly as before the grant.
    const rejectedAgain = await callRepositoryTool(
      controllerHome,
      'execute_command',
      {
        repo_id: repository.repoId,
        command: ['touch', 'one-time-current-rejected-again.txt'],
        mutation_paths: ['one-time-current-rejected-again.txt'],
        request_id: 'issue-one-time-current-rejected-again',
        isolate: true,
        interactive_wait_ms: 5000,
      },
      { sessionId: 'issue-one-time-current-rejected-again' },
    );
    expect(String((rejectedAgain?.structuredContent as any)?.error?.message ?? '')).toContain(
      'SOURCE_POLICY_ISOLATION_REQUIRES_EXPLICIT_MODE',
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
