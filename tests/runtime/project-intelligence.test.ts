import { describe, expect, test } from 'bun:test';
import type { ProjectIdentity } from '../../packages/kernel/identity/api/index';
import { resolveProjectIntent } from '../../src/runtime/control-plane/workspace/project-intelligence';

function project(projectId: string, displayName: string, aliases: string[] = [], tags: string[] = []): ProjectIdentity {
  return {
    schemaVersion: 1,
    projectId,
    workspaceId: 'workspace-personal',
    displayName,
    aliases,
    tags,
    status: 'active',
  };
}

describe('Project Intelligence resolver', () => {
  test('resolves a durable product alias such as Leafspan without repository-name analysis', () => {
    const leafspan = project(
      'personal-knowledge-system',
      'Personal Knowledge System',
      ['Leafspan', 'PKS'],
      ['knowledge-management', 'macOS'],
    );
    leafspan.knowledgeLinks = [{ provider: 'pks', namespace: 'projects/leafspan' }];

    const resolved = resolveProjectIntent('继续优化 Leafspan 的 Markdown 编辑器', [
      {
        project: leafspan,
        repositories: [
          {
            repositoryId: 'repo_leafspan',
            displayName: 'personal-knowledge-assistant',
            checkoutId: 'checkout_leafspan',
          },
        ],
      },
    ]);

    expect(resolved.ambiguous).toBe(false);
    expect(resolved.resolved).toMatchObject({
      projectId: 'personal-knowledge-system',
      confidence: 'high',
      matchKind: 'alias',
      matchedValue: 'Leafspan',
    });
  });

  test('finds a valid alias occurrence after an embedded non-match', () => {
    const inputs = [{ project: project('leafspan', 'Leafspan', ['PKS']) }];
    expect(resolveProjectIntent('pksnote', inputs).resolved).toBeUndefined();
    expect(resolveProjectIntent('pksnote 与 PKS 的关联', inputs).resolved?.projectId).toBe('leafspan');
  });

  test('generic tags rank candidates but cannot auto-bind a project', () => {
    const resolved = resolveProjectIntent('继续 iOS 优化', [
      { project: project('avela', 'Avela', ['药准时'], ['iOS', 'medication']) },
      { project: project('tempo', 'TempoVela', ['节拍器'], ['iOS', 'music']) },
    ]);

    expect(resolved.resolved).toBeUndefined();
    expect(resolved.ambiguous).toBe(true);
    expect(resolved.candidates[0]?.matchKind).toBe('tag');
    expect(resolved.candidates[0]?.confidence).toBe('low');
  });

  test('same high-confidence alias stays ambiguous instead of choosing a repository', () => {
    const resolved = resolveProjectIntent('继续 PKS', [
      { project: project('project-a', 'Project A', ['PKS']) },
      { project: project('project-b', 'Project B', ['PKS']) },
    ]);

    expect(resolved.ambiguous).toBe(true);
    expect(resolved.resolved).toBeUndefined();
    expect(resolved.candidates).toHaveLength(2);
  });

  test('repository identity can resolve the matching placement with high confidence', () => {
    const resolved = resolveProjectIntent('修复 personal-knowledge-assistant 的滚动性能', [
      {
        project: project('leafspan', 'Leafspan'),
        repositories: [
          {
            repositoryId: 'repo_leafspan',
            displayName: 'personal-knowledge-assistant',
            remoteUrl: 'https://github.com/moretea-labs/personal-knowledge-assistant.git',
            checkoutId: 'checkout_leafspan',
          },
        ],
      },
    ]);

    expect(resolved.resolved).toMatchObject({
      projectId: 'leafspan',
      confidence: 'high',
      matchKind: 'repository',
      repositoryId: 'repo_leafspan',
      checkoutId: 'checkout_leafspan',
    });
  });
});
