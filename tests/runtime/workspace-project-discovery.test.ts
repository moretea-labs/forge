import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { registerRepository, validateRepository } from '../../src/runtime/repositories/registry';
import {
  discoverWorkspaceDirectoryCandidates,
  listWorkspacePlacements,
  readWorkspacePlacement,
  writeWorkspaceIdentity,
  writeWorkspacePlacement,
} from '../../src/runtime/control-plane/workspace/workspace-store';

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

describe('Workspace + Non-Git Project Phase 1', () => {
  it('registers and validates a non-Git directory project when allowNonGit=true', () => {
    const controllerHome = makeTempDir('forge-home-');
    const notesDir = makeTempDir('forge-notes-');
    writeFileSync(join(notesDir, 'README.md'), '# My Notes\n', 'utf8');

    const record = registerRepository({
      path: notesDir,
      controllerHome,
      allowNonGit: true,
      displayName: 'Personal Notes',
      workspaceId: 'ws-notes',
      tags: ['notes', 'pks'],
    });

    expect(record.repositoryType).toBe('directory');
    expect(record.displayName).toBe('Personal Notes');
    expect(record.workspaceId).toBe('ws-notes');
    expect(record.tags).toEqual(['notes', 'pks']);
    expect(record.defaultBranch).toBeUndefined();

    const validation = validateRepository(record.repoId, controllerHome);
    expect(validation.ok).toBe(true);
    expect(validation.gitRepository).toBe(false);
    expect(validation.errors).toEqual([]);
  });

  it('persists WorkspaceIdentity + WorkspacePlacement and discovers sub-projects', () => {
    const controllerHome = makeTempDir('forge-home-');
    const workspaceRoot = makeTempDir('forge-ws-');
    const appDir = join(workspaceRoot, 'my-app');
    const docsDir = join(workspaceRoot, 'knowledge-notes');
    const ignoredDir = join(workspaceRoot, 'node_modules');
    mkdirSync(appDir);
    mkdirSync(join(appDir, '.git'));
    mkdirSync(docsDir);
    writeFileSync(join(docsDir, 'README.md'), '# Docs', 'utf8');
    mkdirSync(ignoredDir);

    writeWorkspaceIdentity({
      controllerHome,
      value: {
        workspaceId: 'ws-dev',
        title: 'DevProjects',
        kind: 'code_workspace',
        pksPolicy: 'auto_index',
        defaultAccess: 'read_write',
        tags: ['dev'],
      },
    });

    const placement = writeWorkspacePlacement({
      controllerHome,
      value: {
        workspaceId: 'ws-dev',
        forgeInstanceId: 'forge-local',
        rootPath: workspaceRoot,
        autoDiscoverProjects: true,
        scanDepth: 1,
      },
    });

    expect(placement.value.rootPath).toBe(workspaceRoot);
    expect(readWorkspacePlacement(controllerHome, 'forge-local', 'ws-dev')?.value.autoDiscoverProjects).toBe(true);
    expect(listWorkspacePlacements(controllerHome, 'forge-local')).toHaveLength(1);

    const discovered = discoverWorkspaceDirectoryCandidates({
      rootPath: workspaceRoot,
      scanDepth: 1,
    });
    const names = discovered.map((item) => item.name).sort();
    expect(names).toEqual(['knowledge-notes', 'my-app']);
    expect(discovered.find((item) => item.name === 'my-app')?.hasGit).toBe(true);
    expect(discovered.find((item) => item.name === 'knowledge-notes')?.hasGit).toBe(false);
  });
});
