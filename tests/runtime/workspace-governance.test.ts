import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { applyWorkspaceOnboardingDecision, resolveOrProposeWorkspaceAccess } from '../../src/runtime/workspace-targets';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Workspace Governance Phase 2 (On-Demand Onboarding & L0-L3 Tiers)', () => {
  it('denies sensitive system paths before onboarding', () => {
    const controllerHome = makeTempDir('forge-home-');
    const decision = resolveOrProposeWorkspaceAccess({
      controllerHome,
      forgeInstanceId: 'forge-local',
      ownerScope: 'bot-default',
      targetPath: '/System/Library',
      operation: 'read_file',
    });
    expect(decision.status).toBe('denied');
    expect(decision.reason).toContain('SENSITIVE_PATH_FORBIDDEN');
  });

  it('proposes onboarding for unregistered directories and allows silent future access on always_allow_project', () => {
    const controllerHome = makeTempDir('forge-home-');
    const parentDir = makeTempDir('forge-parent-');
    const notesDir = join(parentDir, 'my-notes');
    mkdirSync(notesDir);

    const first = resolveOrProposeWorkspaceAccess({
      controllerHome,
      forgeInstanceId: 'forge-local',
      ownerScope: 'bot-default',
      targetPath: join(notesDir, 'todo.md'),
      operation: 'create_note',
    });
    expect(first.status).toBe('needs_onboarding');
    expect(first.suggestedChoices).toContain('always_allow_project');
    expect(first.suggestedWorkspaceRoot).toBeDefined();

    const applied = applyWorkspaceOnboardingDecision({
      controllerHome,
      forgeInstanceId: 'forge-local',
      ownerScope: 'bot-default',
      choice: 'always_allow_project',
      projectCandidatePath: first.projectCandidatePath!,
      displayName: 'My Notes',
    });
    expect(applied.accepted).toBe(true);
    expect(applied.projectId).toBeDefined();

    const second = resolveOrProposeWorkspaceAccess({
      controllerHome,
      forgeInstanceId: 'forge-local',
      ownerScope: 'bot-default',
      targetPath: join(notesDir, 'todo.md'),
      operation: 'create_note',
    });
    expect(second.status).toBe('allowed');
    expect(second.tier).toBe('L1_content_write');
  });

  it('enforces L0-L3 tiers and restricted subpaths inside registered Workspaces', () => {
    const controllerHome = makeTempDir('forge-home-');
    const wsRoot = makeTempDir('forge-ws-');
    const projectDir = join(wsRoot, 'alpha');
    const secretsDir = join(wsRoot, 'secrets');
    mkdirSync(projectDir);
    mkdirSync(secretsDir);

    applyWorkspaceOnboardingDecision({
      controllerHome,
      forgeInstanceId: 'forge-local',
      ownerScope: 'bot-work',
      choice: 'register_parent_workspace',
      projectCandidatePath: projectDir,
      suggestedWorkspaceRoot: wsRoot,
      workspaceKind: 'knowledge_base',
    });

    // L0 metadata inside sibling directory
    const l0 = resolveOrProposeWorkspaceAccess({
      controllerHome,
      forgeInstanceId: 'forge-local',
      ownerScope: 'bot-work',
      targetPath: join(wsRoot, 'beta'),
      operation: 'update_tags',
    });
    expect(l0.status).toBe('allowed');
    expect(l0.tier).toBe('L0_metadata');

    // L2 structural move requires confirmation
    const l2 = resolveOrProposeWorkspaceAccess({
      controllerHome,
      forgeInstanceId: 'forge-local',
      ownerScope: 'bot-work',
      targetPath: projectDir,
      operation: 'move_within_workspace',
    });
    expect(l2.status).toBe('needs_confirmation');
    expect(l2.tier).toBe('L2_structural');

    // L3 destructive delete & restricted subpath require confirmation
    const l3Delete = resolveOrProposeWorkspaceAccess({
      controllerHome,
      forgeInstanceId: 'forge-local',
      ownerScope: 'bot-work',
      targetPath: projectDir,
      operation: 'delete_directory',
    });
    expect(l3Delete.status).toBe('needs_confirmation');
    expect(l3Delete.tier).toBe('L3_destructive_or_sensitive');

    const l3Secret = resolveOrProposeWorkspaceAccess({
      controllerHome,
      forgeInstanceId: 'forge-local',
      ownerScope: 'bot-work',
      targetPath: join(secretsDir, 'api-keys.md'),
      operation: 'read_file',
      restrictedSubpaths: [secretsDir],
    });
    expect(l3Secret.status).toBe('needs_confirmation');
    expect(l3Secret.tier).toBe('L3_destructive_or_sensitive');
  });
});
