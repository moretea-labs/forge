import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { githubPluginAdapter } from '../../src/runtime/plugins/github-adapter';
import {
  buildGitHubProjectIssueDetailArgs,
  measureIssueContextFootprint,
  parseGitHubProjectIssueDetail,
  supersedeGitHubIssueContractSection,
  updateGitHubIssueBodyWithCas,
  type GitHubCliRunner,
} from '../../src/runtime/plugins/github-client';

describe('Issue current-contract governance & bounded context (#742)', () => {
  test('omits historical comments by default and bounds on-demand comment snapshots', () => {
    const issueUrl = 'https://github.com/moretea-labs/forge/issues/742';

    const defaultArgs = buildGitHubProjectIssueDetailArgs(issueUrl);
    expect(defaultArgs[defaultArgs.length - 1]).not.toContain('comments');

    const withCommentsArgs = buildGitHubProjectIssueDetailArgs(issueUrl, { includeComments: true, commentLimit: 2 });
    expect(withCommentsArgs[withCommentsArgs.length - 1]).toContain('comments');

    const basePayload = {
      number: 742,
      title: 'Forge operational efficiency & lifecycle governance',
      body: '## Goal\nKeep Forge long-running state bounded.',
      url: issueUrl,
      state: 'OPEN',
      createdAt: '2026-12-07T00:00:00Z',
      updatedAt: '2026-12-07T02:46:08Z',
      assignees: [],
      labels: [],
    };

    const compact = parseGitHubProjectIssueDetail(basePayload, issueUrl);
    expect(compact.historyCoverage).toBe('current_contract_only');
    expect(compact.commentsReturned).toBe(0);
    expect(compact.bodySha256).toMatch(/^[a-f0-9]{64}$/);

    const withHistory = parseGitHubProjectIssueDetail(
      {
        ...basePayload,
        comments: [
          { body: 'c1', createdAt: '2026-12-07T01:00:00Z' },
          { body: 'c2', createdAt: '2026-12-07T02:00:00Z' },
          { body: 'c3', createdAt: '2026-12-07T03:00:00Z' },
        ],
      },
      issueUrl,
      { includeComments: true, commentLimit: 2 },
    );
    expect(withHistory.historyCoverage).toBe('comments_snapshot_bounded');
    expect(withHistory.comments.map((c) => c.body)).toEqual(['c2', 'c3']);
    expect(withHistory.totalCommentsObserved).toBe(3);
    expect(withHistory.commentsTruncated).toBe(true);

    const footprint = measureIssueContextFootprint(compact, withHistory);
    expect(footprint.compactBytes).toBeLessThan(footprint.fullHistoryBytes);
    expect(footprint.savedBytes).toBeGreaterThan(0);
    expect(footprint.savedRatio).toBeGreaterThan(0);
    expect(footprint.commentsOmitted).toBe(2);
  });

  test('supersedes contract sections in place without unbounded body growth', () => {
    const initial = [
      '## Goal',
      '',
      'Keep Forge bounded.',
      '',
      '## Current Plan',
      '',
      'Draft v1 with legacy steps that should be superseded.',
      '',
      '## Acceptance',
      '',
      '- [ ] Verify bounded growth',
    ].join('\n');

    const first = supersedeGitHubIssueContractSection(initial, {
      heading: 'Current Plan',
      nextContent: 'Active v2 contract only.',
    });
    expect(first.replacedExistingSection).toBe(true);
    expect(first.nextBody).toContain('Active v2 contract only.');
    expect(first.nextBody).not.toContain('Draft v1');
    expect(first.nextBody).toContain('## Acceptance');
    expect(first.byteDelta).toBeLessThan(0);

    const second = supersedeGitHubIssueContractSection(first.nextBody, {
      heading: 'Current Plan',
      nextContent: 'Active v3 contract only.',
    });
    expect(second.replacedExistingSection).toBe(true);
    expect(second.nextBody).not.toContain('Active v2');
    expect(second.nextBody).toContain('Active v3 contract only.');
    expect(second.byteDelta).toBe(0);
  });

  test('enforces CAS preconditions, rejects concurrent updates, and verifies readback on Issue body writes', () => {
    const issueUrl = 'https://github.com/moretea-labs/forge/issues/742';
    let remoteBody = '## Goal\n\nv1';
    let remoteUpdatedAt = '2026-12-09T00:00:00Z';
    let corruptReadback = false;

    const fakeGh: GitHubCliRunner = (_repoRoot, args, input): ReturnType<GitHubCliRunner> => {
      if (args[0] === 'issue' && args[1] === 'view') {
        return {
          ok: true,
          status: 0,
          signal: null,
          timedOut: false,
          command: ['gh', ...args],
          stdout: JSON.stringify({
            number: 742,
            title: 'Issue 742',
            body: corruptReadback ? '## Goal\n\ncorrupted-concurrent-write' : remoteBody,
            url: issueUrl,
            state: 'OPEN',
            createdAt: '2026-12-07T00:00:00Z',
            updatedAt: remoteUpdatedAt,
            assignees: [],
            labels: [],
          }),
          stderr: '',
          error: '',
        };
      }
      if (args[0] === 'issue' && args[1] === 'edit') {
        remoteBody = input ?? '';
        remoteUpdatedAt = '2026-12-09T00:05:00Z';
        return {
          ok: true,
          status: 0,
          signal: null,
          timedOut: false,
          command: ['gh', ...args],
          stdout: issueUrl,
          stderr: '',
          error: '',
        };
      }
      return {
        ok: false,
        status: 1,
        signal: null,
        timedOut: false,
        command: ['gh', ...args],
        stdout: '',
        stderr: 'unexpected command',
        error: 'unexpected command',
      };
    };

    expect(() => updateGitHubIssueBodyWithCas('/tmp/repo', issueUrl, { nextBody: '## Goal\n\nv2' }, fakeGh)).toThrow(
      'GITHUB_ISSUE_CAS_PRECONDITION_REQUIRED',
    );

    expect(() =>
      updateGitHubIssueBodyWithCas(
        '/tmp/repo',
        issueUrl,
        { nextBody: '## Goal\n\nv2', expectedBodySha256: '0'.repeat(64) },
        fakeGh,
      ),
    ).toThrow('GITHUB_ISSUE_BODY_STALE');

    expect(() =>
      updateGitHubIssueBodyWithCas(
        '/tmp/repo',
        issueUrl,
        { nextBody: '## Goal\n\nv2', expectedUpdatedAt: '2026-12-08T00:00:00Z' },
        fakeGh,
      ),
    ).toThrow('GITHUB_ISSUE_BODY_STALE');

    const v1Sha = createHash('sha256').update(remoteBody, 'utf8').digest('hex');
    const updated = updateGitHubIssueBodyWithCas(
      '/tmp/repo',
      issueUrl,
      { nextBody: '## Goal\n\nv2', expectedBodySha256: v1Sha, expectedUpdatedAt: remoteUpdatedAt },
      fakeGh,
    );
    expect(updated.body).toBe('## Goal\n\nv2');
    expect(updated.bodySha256).toBe(createHash('sha256').update('## Goal\n\nv2', 'utf8').digest('hex'));

    corruptReadback = true;
    const v2Sha = createHash('sha256').update('## Goal\n\ncorrupted-concurrent-write', 'utf8').digest('hex');
    expect(() =>
      updateGitHubIssueBodyWithCas(
        '/tmp/repo',
        issueUrl,
        { nextBody: '## Goal\n\nv3', expectedBodySha256: v2Sha },
        fakeGh,
      ),
    ).toThrow('GITHUB_ISSUE_BODY_READBACK_MISMATCH');
  });

  test('advertises update_project_issue_body as an authorization-gated CAS write in github plugin discovery', () => {
    const manifest = githubPluginAdapter.buildDiscoveryManifest();
    const projectSync = manifest.capabilities.find((cap) => cap.capabilityId === 'project-sync');
    expect(projectSync?.actions).toContain('update_project_issue_body');
    const action = manifest.actions.find((entry) => entry.actionId === 'update_project_issue_body');
    expect(action).toMatchObject({
      actionId: 'update_project_issue_body',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
    });
  });
});
