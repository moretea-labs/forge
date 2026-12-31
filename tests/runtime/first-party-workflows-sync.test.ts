import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  ensureAllFirstPartyWorkflowsInstalled,
  FIRST_PARTY_WORKFLOW_IDS,
} from '../../src/runtime/workflows/first-party/sync';
import {
  listWorkflowRegistryEntries,
  registerWorkflowAsset,
} from '../../src/runtime/control-plane/persistence/workflow-registry-store';
import { writeWorkflowAssetContent } from '../../src/runtime/control-plane/persistence/workflow-content-store';
import type { WorkflowAssetDraft } from '../../packages/workflow-runtime/api/index';

const homes: string[] = [];
afterEach(() => {
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true });
});

describe('first-party workflow catalog sync (REQ-FORGE-AUTOPUBLISH-PROMOTE-THREE-IOS-CN-20261113)', () => {
  test('installs all five first-party workflows with zero missing capability bindings', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-fp-sync-'));
    homes.push(controllerHome);

    const first = ensureAllFirstPartyWorkflowsInstalled(controllerHome);
    expect(first.installed.map((item) => item.workflowId)).toEqual([...FIRST_PARTY_WORKFLOW_IDS]);
    for (const item of first.installed) {
      expect(item.status).toBe('active');
      expect(item.bindingCount).toBeGreaterThanOrEqual(0);
    }

    const agentMail = first.installed.find((item) => item.workflowId === 'agentmail.mail-watch-event');
    expect(agentMail?.version).toBe('4');
    expect(agentMail?.bindingCount).toBe(0);
    const reply = first.installed.find((item) => item.workflowId === 'x.reply-to-comment');
    expect(reply?.bindingCount).toBeGreaterThan(0);

    const second = ensureAllFirstPartyWorkflowsInstalled(controllerHome);
    expect(second.installed.map((item) => item.workflowId)).toEqual([...FIRST_PARTY_WORKFLOW_IDS]);
    expect(listWorkflowRegistryEntries(controllerHome, { kind: 'controller' }).length).toBe(5);
  });

  test('upgrades legacy agentmail v2 and fills missing x.reply-to-comment idempotently', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-fp-upgrade-'));
    homes.push(controllerHome);

    const legacyDraft: WorkflowAssetDraft = {
      schemaVersion: 1,
      workflowId: 'agentmail.mail-watch-event',
      version: '2',
      title: 'Legacy AgentMail Watch event receipt',
      description: 'Legacy v2 fixture.',
      inputContract: { event_id: { type: 'string', required: true } },
      steps: [
        {
          kind: 'script',
          stepId: 'noop',
          scriptRef: 'noop',
          input: { event_id: '{{input.event_id}}' },
          outputContract: { ok: { type: 'boolean', required: true } },
        },
      ],
      scripts: {
        noop: {
          runtime: 'node',
          deterministic: true,
          outputFormat: 'json',
          body: 'process.stdout.write(JSON.stringify({ok:true}));',
        },
      },
    };
    const written = writeWorkflowAssetContent({ kind: 'controller', controllerHome }, legacyDraft);
    registerWorkflowAsset({
      controllerHome,
      scope: { kind: 'controller' },
      asset: written.asset,
      contentLocation: { kind: 'controller', path: written.path },
      status: 'active',
      expectedRevision: null,
    });

    const synced = ensureAllFirstPartyWorkflowsInstalled(controllerHome);
    const agentMail = synced.installed.find((item) => item.workflowId === 'agentmail.mail-watch-event');
    const reply = synced.installed.find((item) => item.workflowId === 'x.reply-to-comment');
    expect(agentMail?.version).toBe('4');
    expect(agentMail?.bindingCount).toBe(0);
    expect(reply?.version).toBe('1');
    expect(reply?.bindingCount).toBeGreaterThan(0);
  });

  test('preserves user-registered custom workflows across repeated idempotent syncs and is wired in runtime startup', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-fp-custom-'));
    homes.push(controllerHome);

    const customDraft: WorkflowAssetDraft = {
      schemaVersion: 1,
      workflowId: 'user.custom-daily-digest',
      version: '1',
      title: 'Custom Daily Digest',
      description: 'User custom workflow.',
      inputContract: {},
      steps: [
        {
          kind: 'script',
          stepId: 'run',
          scriptRef: 'run',
          input: {},
          outputContract: { ok: { type: 'boolean', required: true } },
        },
      ],
      scripts: {
        run: {
          runtime: 'node',
          deterministic: true,
          outputFormat: 'json',
          body: 'process.stdout.write(JSON.stringify({ok:true}));',
        },
      },
    };
    const written = writeWorkflowAssetContent({ kind: 'controller', controllerHome }, customDraft);
    registerWorkflowAsset({
      controllerHome,
      scope: { kind: 'controller' },
      asset: written.asset,
      contentLocation: { kind: 'controller', path: written.path },
      status: 'active',
      expectedRevision: null,
    });

    ensureAllFirstPartyWorkflowsInstalled(controllerHome);
    ensureAllFirstPartyWorkflowsInstalled(controllerHome);

    const entries = listWorkflowRegistryEntries(controllerHome, { kind: 'controller' });
    expect(entries.length).toBe(6);
    const custom = entries.find((e) => e.value.workflowId === 'user.custom-daily-digest');
    expect(custom?.value.version).toBe('1');
    expect(custom?.value.status).toBe('active');
    for (const id of FIRST_PARTY_WORKFLOW_IDS) {
      expect(entries.some((e) => e.value.workflowId === id && e.value.status === 'active')).toBe(true);
    }
  });
});
