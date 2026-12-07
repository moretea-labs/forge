import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { writeControlPlaneRecord } from '../../src/runtime/control-plane/persistence/sqlite-store';
import { defaultAutopilotPolicy, listAutopilotRuns, readAutopilotRun } from '../../src/runtime/autopilot/store';

test('uses protocol-neutral placeholders for policy-only test construction', () => {
  expect(defaultAutopilotPolicy()).toMatchObject({
    endpoint: 'https://api.example.invalid/v1',
    model: 'model',
  });
});

test('strips a legacy persisted vendor identity without rewriting the record', () => {
  const home = mkdtempSync(join(tmpdir(), 'forge-autopilot-provider-compat-'));
  try {
    const now = new Date(0).toISOString();
    writeControlPlaneRecord(home, {
      namespace: 'requirement_autopilot_run',
      scope: 'repo-legacy',
      key: 'REQ-LEGACY',
      schemaVersion: 1,
      expectedRevision: null,
      value: {
        schemaVersion: 1,
        runId: 'autopilot_legacy',
        repoId: 'repo-legacy',
        checkoutId: 'checkout-legacy',
        requirementId: 'REQ-LEGACY',
        requirementRevision: 1,
        grantId: 'grant-legacy',
        status: 'paused',
        policy: {
          provider: 'legacy-vendor',
          endpoint: 'https://legacy.example.invalid/v1',
          protocol: 'chat_completions',
          model: 'legacy-model',
          maxTotalTokens: 1000,
          maxTurns: 12,
          maxToolCalls: 32,
          checkpointPlanIds: [],
        },
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, turns: 0, toolCalls: 0 },
        evidenceRefs: [],
        createdAt: now,
        updatedAt: now,
      },
    });

    expect(readAutopilotRun(home, 'repo-legacy', 'REQ-LEGACY')?.value.policy).not.toHaveProperty('provider');
    expect(listAutopilotRuns(home, 'repo-legacy')[0]?.value.policy).not.toHaveProperty('provider');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
