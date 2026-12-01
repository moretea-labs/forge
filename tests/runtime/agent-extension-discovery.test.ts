import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  discoverAgentSkills,
  readSelectedAgentSkillContextsFromInventory,
} from '../../src/runtime/control-plane/facade/agent-extension-discovery';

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
