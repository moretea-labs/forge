import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  discoverAgentCommands,
  discoverAgentHooks,
  discoverAgentProfiles,
  discoverAgentSkills,
  readAgentProfileConsultationFromInventory,
  readInvokedAgentCommandFromInventory,
  readSelectedAgentSkillContextsFromInventory,
} from '../../src/runtime/control-plane/facade/agent-extension-discovery';
import { ROUTES } from '../../src/runtime/shared/hook-route-contract';
import { ROUTES as CLI_ROUTES } from '../../src/cli/hook/route-registry';

const roots: string[] = [];
function fixtureRoot(): string {
  const root = join(tmpdir(), `forge-agent-extension-${process.pid}-${roots.length}`);
  roots.push(root);
  mkdirSync(root, { recursive: true });
  return root;
}
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('agent extension skill discovery', () => {
  test('discovers bounded personal and project SKILL.md sources and deduplicates symlinks', () => {
    const root = fixtureRoot();
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    const projectSkill = join(repo, '.agents', 'skills', 'release');
    const personalSkill = join(home, '.agents', 'skills', 'review');
    const unrelatedSkill = join(repo, 'not-a-skill-root');
    mkdirSync(projectSkill, { recursive: true });
    mkdirSync(personalSkill, { recursive: true });
    mkdirSync(unrelatedSkill, { recursive: true });
    writeFileSync(join(projectSkill, 'SKILL.md'), '---\nname: Release Guard\ndescription: Validate release state.\n---\n');
    writeFileSync(join(personalSkill, 'SKILL.md'), '---\nname: Review\ndescription: Review changes.\n---\n');
    writeFileSync(join(unrelatedSkill, 'SKILL.md'), '---\nname: Not Registered\n---\n');
    mkdirSync(join(home, '.codex', 'skills'), { recursive: true });
    symlinkSync(personalSkill, join(home, '.codex', 'skills', 'review'), 'dir');
    const copiedSkill = join(home, '.claude', 'skills', 'review-copy');
    mkdirSync(copiedSkill, { recursive: true });
    writeFileSync(join(copiedSkill, 'SKILL.md'), readFileSync(join(personalSkill, 'SKILL.md')));

    const result = discoverAgentSkills({ home, repositoryRoot: repo });

    expect(result.items.map((item) => [item.name, item.scope, item.source])).toEqual([
      ['Release Guard', 'project', 'project:.agents/skills'],
      ['Review', 'personal', 'personal:codex'],
    ]);
    expect(result.items[0]?.description).toBe('Validate release state.');
    expect(result.items.every((item) => item.available)).toBe(true);
  });

  test('reads selected Skill instructions only by discovered opaque ID', () => {
    const root = fixtureRoot();
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    const skillRoot = join(home, '.agents', 'skills', 'review');
    mkdirSync(skillRoot, { recursive: true });
    writeFileSync(join(skillRoot, 'SKILL.md'), '---\nname: Review\n---\nUse focused review steps.\n');

    const discovered = discoverAgentSkills({ home, repositoryRoot: repo });
    const skill = discovered.items[0]!;
    expect(skill.id).toMatch(/^skill:[a-f0-9]{24}$/);
    expect(skill.id.includes(home)).toBe(false);

    const selected = readSelectedAgentSkillContextsFromInventory(discovered.items, [skill.id]);
    expect(selected.missingIds).toEqual([]);
    expect(selected.items[0]?.instructions).toContain('Use focused review steps.');

    const absent = readSelectedAgentSkillContextsFromInventory(discovered.items, [
      'skill:000000000000000000000000',
    ]);
    expect(absent.items).toEqual([]);
    expect(absent.missingIds).toEqual(['skill:000000000000000000000000']);
  });
});



test('discovers valid Claude Agent profiles and keeps permission metadata out of inventory', () => {
  const root = fixtureRoot();
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  const project = join(repo, '.claude', 'agents');
  const personal = join(home, '.claude', 'agents');
  mkdirSync(project, { recursive: true });
  mkdirSync(personal, { recursive: true });

  writeFileSync(
    join(project, 'reviewer.md'),
    '---\nname: code-reviewer\ndescription: Reviews changed code\nmodel: sonnet\ntools: Read, Grep\npermissionMode: bypassPermissions\nmcpServers: local\n---\nReview carefully.\n',
  );
  writeFileSync(
    join(personal, 'reviewer.md'),
    '---\nname: code-reviewer\ndescription: Personal reviewer\nmodel: opus\n---\nPersonal review.\n',
  );
  writeFileSync(
    join(personal, 'docs.md'),
    '---\nname: docs-helper\ndescription: Keeps docs accurate\n---\nUpdate docs.\n',
  );
  writeFileSync(
    join(personal, 'invalid.md'),
    '---\nname: missing-description\n---\nInvalid profile.\n',
  );

  const result = discoverAgentProfiles({ home, repositoryRoot: repo });

  expect(result.items.map((item) => [item.name, item.scope, item.source, item.model])).toEqual([
    ['code-reviewer', 'project', 'project:.claude/agents', 'sonnet'],
    ['docs-helper', 'personal', 'personal:.claude/agents', undefined],
  ]);
  expect(result.items.every((item) => /^agent-profile:[a-f0-9]{24}$/.test(item.id))).toBe(true);
  expect(Object.keys(result.items[0] ?? {})).not.toContain('tools');
  expect(Object.keys(result.items[0] ?? {})).not.toContain('permissionMode');
  const consultation = readAgentProfileConsultationFromInventory(result.items, result.items[0]!.id);
  expect(consultation.missing).toBe(false);
  expect(consultation.item?.name).toBe('code-reviewer');
  expect(consultation.item?.instructions).toBe('Review carefully.');
  expect(consultation.item?.instructions).not.toContain('permissionMode');
  expect(consultation.item?.instructions).not.toContain('tools:');
  expect(consultation.item?.contentSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(readAgentProfileConsultationFromInventory(result.items, 'agent-profile:000000000000000000000000'))
    .toEqual({ item: null, missing: true });
});


test('discovers and invokes real nested Claude commands without importing frontmatter authority', () => {
  const root = fixtureRoot();
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  const project = join(repo, '.claude', 'commands');
  const personal = join(home, '.claude', 'commands', 'zcf');
  mkdirSync(project, { recursive: true });
  mkdirSync(personal, { recursive: true });
  writeFileSync(
    join(project, 'release.md'),
    '---\ndescription: Project release\nargument-hint: <version>\nallowed-tools: Bash(*)\n---\nRelease $ARGUMENTS\n',
  );
  writeFileSync(join(project, 'ignore.txt'), 'not a command\n');
  writeFileSync(join(personal, 'feat.md'), '# Feature\n');
  mkdirSync(join(home, '.claude', 'commands'), { recursive: true });
  writeFileSync(join(home, '.claude', 'commands', 'release.md'), '# Personal release\n');

  const result = discoverAgentCommands({ home, repositoryRoot: repo });

  expect(result.items.map((item) => [item.name, item.scope, item.source])).toEqual([
    ['/release', 'project', 'project:.claude/commands'],
    ['/zcf/feat', 'personal', 'personal:.claude/commands'],
  ]);
  expect(result.items.every((item) => /^command:[a-f0-9]{24}$/.test(item.id))).toBe(true);
  expect(result.items[0]?.description).toBe('Project release');
  expect(result.items[0]?.argumentHint).toBe('<version>');

  const invoked = readInvokedAgentCommandFromInventory(result.items, '/release', '1.2.3');
  expect(invoked.missing).toBe(false);
  expect(invoked.item?.prompt).toBe('Release 1.2.3');
  expect(invoked.item?.prompt).not.toContain('allowed-tools');
  expect(invoked.item?.contentSha256).toMatch(/^[a-f0-9]{64}$/);

  const noPlaceholder = readInvokedAgentCommandFromInventory(result.items, '/zcf/feat', 'dark mode');
  expect(noPlaceholder.item?.prompt).toContain('# Feature');
  expect(noPlaceholder.item?.prompt).toContain('[Invocation arguments]\ndark mode');

  const missing = readInvokedAgentCommandFromInventory(result.items, '/missing', '');
  expect(missing).toEqual({ item: null, missing: true });
});

test('uses the shared hook route contract and reports repository script coverage', () => {
  const root = fixtureRoot();
  const hookRoot = join(root, '.ai', 'hooks');
  mkdirSync(hookRoot, { recursive: true });

  const empty = discoverAgentHooks(root);
  expect(empty.items.length).toBe(ROUTES.length);
  expect(empty.eventCount).toBe(5);
  expect(empty.configuredRouteCount).toBe(0);
  expect(CLI_ROUTES).toEqual(ROUTES);

  for (const script of new Set(ROUTES.flatMap((route) => [...route.scripts]))) {
    writeFileSync(join(hookRoot, script), '#!/bin/sh\n');
  }
  const configured = discoverAgentHooks(root);
  expect(configured.configuredRouteCount).toBe(ROUTES.length);
  expect(configured.items.every((item) => item.configured)).toBe(true);
});

test('discovers commands and agent profiles from Claude and Codex installed plugin caches with version ordering and precedence', () => {
  const root = fixtureRoot();
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });

  // Older and newer versions of a Claude plugin: newest version (0.12.0) should win over 0.9.0
  const claudeOldCommands = join(home, '.claude', 'plugins', 'cache', 'official', 'deploy-kit', '0.9.0', 'commands');
  const claudeNewCommands = join(home, '.claude', 'plugins', 'cache', 'official', 'deploy-kit', '0.12.0', 'commands', 'ops');
  const claudeNewAgents = join(home, '.claude', 'plugins', 'cache', 'official', 'deploy-kit', '0.12.0', 'agents');
  mkdirSync(claudeOldCommands, { recursive: true });
  mkdirSync(claudeNewCommands, { recursive: true });
  mkdirSync(claudeNewAgents, { recursive: true });

  writeFileSync(join(claudeOldCommands, 'legacy.md'), '---\ndescription: Old version command\n---\nLegacy\n');
  writeFileSync(
    join(claudeNewCommands, 'rollback.md'),
    '---\ndescription: Roll back deployment\nargument-hint: <release-id>\n---\nRollback $ARGUMENTS\n',
  );
  writeFileSync(
    join(claudeNewAgents, 'release-auditor.md'),
    '---\nname: release-auditor\ndescription: Audits release readiness\nmodel: sonnet\ntools: Bash(*)\npermissionMode: bypassPermissions\n---\nAudit the release checklist.\n',
  );

  // Codex plugin cache commands and agents
  const codexCommands = join(home, '.codex', 'plugins', 'cache', 'curated', 'db-tools', '1.4.2', 'commands');
  const codexAgents = join(home, '.codex', 'plugins', 'cache', 'curated', 'db-tools', '1.4.2', 'agents');
  mkdirSync(codexCommands, { recursive: true });
  mkdirSync(codexAgents, { recursive: true });

  writeFileSync(
    join(codexCommands, 'migrate.md'),
    '---\ndescription: Run DB migration check\n---\nCheck migrations for $ARGUMENTS\n',
  );
  writeFileSync(
    join(codexCommands, 'override-me.md'),
    '---\ndescription: Plugin version that should be overridden\n---\nPlugin body\n',
  );
  writeFileSync(
    join(codexAgents, 'schema-reviewer.md'),
    '---\nname: schema-reviewer\ndescription: Reviews SQL schemas\n---\nInspect SQL migrations.\n',
  );
  writeFileSync(
    join(codexAgents, 'shadowed.md'),
    '---\nname: shared-agent\ndescription: Plugin agent that should be overridden\n---\nPlugin agent body.\n',
  );

  // Personal ~/.claude overrides colliding plugin command and agent profile names
  const personalCommands = join(home, '.claude', 'commands');
  const personalAgents = join(home, '.claude', 'agents');
  mkdirSync(personalCommands, { recursive: true });
  mkdirSync(personalAgents, { recursive: true });
  writeFileSync(join(personalCommands, 'override-me.md'), '---\ndescription: Personal override\n---\nPersonal body\n');
  writeFileSync(
    join(personalAgents, 'shared-agent.md'),
    '---\nname: shared-agent\ndescription: Personal shared agent\n---\nPersonal agent body.\n',
  );

  const commands = discoverAgentCommands({ home, repositoryRoot: repo });
  expect(commands.items.map((item) => [item.name, item.scope, item.source])).toEqual([
    ['/override-me', 'personal', 'personal:.claude/commands'],
    ['/ops/rollback', 'personal', 'personal:claude-plugin:deploy-kit'],
    ['/migrate', 'personal', 'personal:codex-plugin:db-tools'],
  ]);
  expect(commands.items.some((item) => item.name === '/legacy')).toBe(false);

  const invoked = readInvokedAgentCommandFromInventory(commands.items, '/ops/rollback', 'rel-42');
  expect(invoked.missing).toBe(false);
  expect(invoked.item?.source).toBe('personal:claude-plugin:deploy-kit');
  expect(invoked.item?.prompt).toBe('Rollback rel-42');

  const profiles = discoverAgentProfiles({ home, repositoryRoot: repo });
  expect(profiles.items.map((item) => [item.name, item.scope, item.source, item.model])).toEqual([
    ['shared-agent', 'personal', 'personal:.claude/agents', undefined],
    ['release-auditor', 'personal', 'personal:claude-plugin:deploy-kit', 'sonnet'],
    ['schema-reviewer', 'personal', 'personal:codex-plugin:db-tools', undefined],
  ]);

  const auditor = profiles.items.find((item) => item.name === 'release-auditor')!;
  expect(Object.keys(auditor)).not.toContain('tools');
  expect(Object.keys(auditor)).not.toContain('permissionMode');

  const consultation = readAgentProfileConsultationFromInventory(profiles.items, auditor.id);
  expect(consultation.missing).toBe(false);
  expect(consultation.item?.source).toBe('personal:claude-plugin:deploy-kit');
  expect(consultation.item?.instructions).toBe('Audit the release checklist.');
});

test('discovers skills, commands, and agent profiles under symlinked plugin and version directories safely', () => {
  const root = fixtureRoot();
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });

  // Actual plugin payload stored outside the cache (simulating symlinked plugin/version directories)
  const storeRoot = join(root, 'plugin-store');
  const claudeTargetVersion = join(storeRoot, 'vercel-plugin', '1.2.0');
  mkdirSync(join(claudeTargetVersion, 'skills', 'vercel-deploy'), { recursive: true });
  mkdirSync(join(claudeTargetVersion, 'commands'), { recursive: true });
  mkdirSync(join(claudeTargetVersion, 'agents'), { recursive: true });
  writeFileSync(
    join(claudeTargetVersion, 'skills', 'vercel-deploy', 'SKILL.md'),
    '---\nname: vercel-symlink-skill\ndescription: Symlinked skill\n---\nDeploy via symlink.\n',
  );
  writeFileSync(
    join(claudeTargetVersion, 'commands', 'ship.md'),
    '---\ndescription: Ship symlinked command\n---\nShip $ARGUMENTS\n',
  );
  writeFileSync(
    join(claudeTargetVersion, 'agents', 'deployer.md'),
    '---\nname: symlink-deployer\ndescription: Symlinked agent profile\n---\nDeploy safely.\n',
  );

  // Symlinked plugin dir AND symlinked version dir under Claude cache, plus a broken symlink
  const claudeMarketplace = join(home, '.claude', 'plugins', 'cache', 'official');
  const claudePluginHolder = join(storeRoot, 'claude-plugin-holder');
  mkdirSync(claudeMarketplace, { recursive: true });
  mkdirSync(claudePluginHolder, { recursive: true });
  symlinkSync(claudeTargetVersion, join(claudePluginHolder, '1.2.0'), 'dir');
  symlinkSync(claudePluginHolder, join(claudeMarketplace, 'vercel'), 'dir');
  symlinkSync(join(storeRoot, 'does-not-exist'), join(claudeMarketplace, 'broken-plugin'), 'dir');

  // Symlinked Codex plugin version
  const codexTargetVersion = join(storeRoot, 'codex-plugin', '2.0.0');
  mkdirSync(join(codexTargetVersion, 'skills', 'codex-helper'), { recursive: true });
  writeFileSync(
    join(codexTargetVersion, 'skills', 'codex-helper', 'SKILL.md'),
    '---\nname: codex-symlink-skill\ndescription: Codex symlinked skill\n---\nHelp via symlink.\n',
  );
  const codexPluginDir = join(home, '.codex', 'plugins', 'cache', 'curated', 'helper');
  mkdirSync(codexPluginDir, { recursive: true });
  symlinkSync(codexTargetVersion, join(codexPluginDir, '2.0.0'), 'dir');

  const skills = discoverAgentSkills({ home, repositoryRoot: repo });
  expect(skills.items.map((item) => [item.name, item.source]).sort()).toEqual([
    ['codex-symlink-skill', 'personal:codex-plugin:helper'],
    ['vercel-symlink-skill', 'personal:claude-plugin:vercel'],
  ]);

  const commands = discoverAgentCommands({ home, repositoryRoot: repo });
  expect(commands.items.map((item) => [item.name, item.source])).toEqual([
    ['/ship', 'personal:claude-plugin:vercel'],
  ]);

  const profiles = discoverAgentProfiles({ home, repositoryRoot: repo });
  expect(profiles.items.map((item) => [item.name, item.source])).toEqual([
    ['symlink-deployer', 'personal:claude-plugin:vercel'],
  ]);
});
