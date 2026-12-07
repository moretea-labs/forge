import { describe, expect, test } from 'bun:test';
import {
  buildGitHubProjectIssueDetailArgs,
  parseGitHubProjectIssueDetail,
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
  });
});
