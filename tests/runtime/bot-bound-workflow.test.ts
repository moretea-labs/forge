import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkflowAssetDraft } from '../../packages/workflow-runtime/api/index';
import { resolveBoundWorkflowSummary } from '../../src/runtime/bots/bound-workflow';
import { writeWorkflowAssetContent } from '../../src/runtime/control-plane/persistence/workflow-content-store';
import { registerWorkflowAsset } from '../../src/runtime/control-plane/persistence/workflow-registry-store';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-bot-bound-wf-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeWorkflowDraft(workflowId: string, version = '1.2.3', title = 'Publish Release'): WorkflowAssetDraft {
  return {
    schemaVersion: 1,
    workflowId,
    version,
    title,
    requiredCapabilities: ['browser.navigate'],
    steps: [{ stepId: 'open', capabilityId: 'browser.navigate', idempotency: 'idempotent' }],
    prompts: { compose: 'run workflow' },
    scripts: {},
    templates: {},
    selectors: {},
    resources: {},
  };
}

describe('resolveBoundWorkflowSummary', () => {
  test('returns null when workflowId is undefined or empty', () => {
    const home = createTempHome();
    expect(resolveBoundWorkflowSummary(home, undefined)).toBeNull();
    expect(resolveBoundWorkflowSummary(home, '')).toBeNull();
  });

  test('returns found=false with null metadata when workflow is absent', () => {
    const home = createTempHome();
    expect(resolveBoundWorkflowSummary(home, 'nonexistent-wf')).toEqual({
      workflowId: 'nonexistent-wf',
      found: false,
      status: null,
      version: null,
      engine: null,
      title: null,
      revision: null,
    });
  });

  test('returns full summary when workflow exists in catalog and registry', () => {
    const home = createTempHome();
    const written = writeWorkflowAssetContent(
      { kind: 'controller', controllerHome: home },
      makeWorkflowDraft('publish-release', '2.0.1', 'Publish Release Notes'),
    );
    const registered = registerWorkflowAsset({
      controllerHome: home,
      scope: { kind: 'controller' },
      asset: written.asset,
      contentLocation: { kind: 'controller', path: written.path },
      status: 'active',
      now: new Date('2026-12-24T00:00:00.000Z'),
    });

    expect(resolveBoundWorkflowSummary(home, 'publish-release')).toEqual({
      workflowId: 'publish-release',
      found: true,
      status: 'active',
      version: '2.0.1',
      engine: 'sequence_v1',
      title: 'Publish Release Notes',
      revision: registered.revision,
    });
  });

  test('falls back to registry status and revision when catalog content is missing', () => {
    const home = createTempHome();
    const written = writeWorkflowAssetContent(
      { kind: 'controller', controllerHome: home },
      makeWorkflowDraft('orphan-wf', '0.9.0', 'Orphan Workflow'),
    );
    const registered = registerWorkflowAsset({
      controllerHome: home,
      scope: { kind: 'controller' },
      asset: written.asset,
      contentLocation: { kind: 'controller', path: written.path },
      status: 'installed',
      now: new Date('2026-12-24T00:00:00.000Z'),
    });
    // Simulate content removal leaving only the registry entry behind
    rmSync(written.path, { force: true });

    expect(resolveBoundWorkflowSummary(home, 'orphan-wf')).toEqual({
      workflowId: 'orphan-wf',
      found: false,
      status: 'installed',
      version: null,
      engine: null,
      title: null,
      revision: registered.revision,
    });
  });
});
