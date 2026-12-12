import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  materializeWorkflowPackageBundle,
  materializeWorkflowAsset,
  type WorkflowAssetDraft,
} from '../../packages/workflow-runtime/api/index';
import { listFirstPartyPluginAdapters } from '../../src/runtime/plugins/first-party-registry';
import { FORGE_VERSION } from '../../src/runtime/shared/runtime-config';
import { workflowCapabilityDependencies } from '../../packages/workflow-runtime/api/index';
import { recordWorkflowBindings } from '../../src/runtime/control-plane/persistence/workflow-registry-store';
import { listWorkflowCatalog, prepareWorkflowInvocation } from '../../src/runtime/workflows/catalog';
import { setWorkflowLifecycle } from '../../src/runtime/workflows/lifecycle';
import { resolveAuthorizationRequest } from '../../src/runtime/control-plane/governance/authorization';
import { requestWorkflowPackageActivationApproval, verifyWorkflowPackageActivationApproval } from '../../src/runtime/workflows/package-approval';
import { executeWorkflowPackageControl } from '../../src/runtime/workflows/package-control';
import { readWorkflowConfig, saveWorkflowConfig } from '../../src/runtime/workflows/package-config-store';

function loadOptionalDraft(filename: string): WorkflowAssetDraft {
  const path = new URL(`../../assets/workflows/xiaohongshu/${filename}`, import.meta.url).pathname;
  return JSON.parse(readFileSync(path, 'utf8')) as WorkflowAssetDraft;
}

describe('Workflow Core decoupling & optional package lifecycle (#756)', () => {
  test('Core does not bundle xiaohongshu plugin or auto-install business workflows', () => {
    expect(listFirstPartyPluginAdapters().map((adapter) => adapter.pluginId)).not.toContain('xiaohongshu');
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-wf-decouple-'));
    try {
      expect(listWorkflowCatalog(controllerHome, { kind: 'controller' })).toEqual([]);
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('optional xiaohongshu package installs explicitly, activates, deactivates, uninstalls, and never resurrects', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-wf-xhs-opt-'));
    const scope = { kind: 'controller' } as const;
    try {
      const asset = materializeWorkflowAsset(loadOptionalDraft('xiaohongshu.publish-long-text.v1.draft.json'));
      const bundle = materializeWorkflowPackageBundle(asset, {
        tags: ['optional', 'social'],
        runtimeCompatibility: { minRuntimeVersion: '0.1.0' },
        risk: { level: 'external_write', requiresApproval: true },
        publisher: { kind: 'import', id: 'optional-catalog' },
      });

      const installed = executeWorkflowPackageControl(controllerHome, {
        action: 'install',
        scope,
        location: { kind: 'controller', controllerHome },
        bundle,
        runtimeVersion: FORGE_VERSION,
        authorization: { canInstallWorkflows: true },
      });
      expect(installed.action).toBe('install');
      if (installed.action !== 'install') throw new Error('unexpected');
      expect(installed.install.lifecycleStatus).toBe('installed');

      // Disabled / installed-only cannot be executed
      const preActive = prepareWorkflowInvocation({
        controllerHome,
        scope,
        workflowId: asset.workflowId,
        origin: { kind: 'user' },
        inputs: {
          account: 'demo',
          session_id: 's1',
          profile_url: 'https://www.xiaohongshu.com/user/profile/123',
          title: 'Draft title',
          body: 'Draft body',
        },
      });
      expect(preActive.readiness).toBe('blocked');
      expect(preActive.blockers).toContain('WORKFLOW_NOT_ACTIVE');

      // Bind declared capabilities before activation
      const bindings = workflowCapabilityDependencies(asset).map((capabilityId) => ({
        capabilityId,
        pluginId: 'browser',
        actionId: capabilityId.replace(/^browser\./, ''),
      }));
      recordWorkflowBindings({
        controllerHome,
        scope,
        expectedIdentity: asset,
        bindings,
        expectedRevision: installed.install.registryRevision,
      });

      // Explicit activation (with package approval proof for external_write)
      const requestedApproval = requestWorkflowPackageActivationApproval({
        controllerHome,
        repositoryId: 'repo_test',
        scope,
        workflowId: asset.workflowId,
        packageDigest: bundle.manifest.packageDigest,
        risk: 'external_write',
        principalId: 'test-user',
        permissionSnapshotVersion: 1,
      });
      resolveAuthorizationRequest({
        controllerHome,
        repositoryId: 'repo_test',
        approvalRequestId: requestedApproval.approvalRequestId,
        principalId: 'test-user',
        permissionSnapshotVersion: 1,
        confirm: true,
      });
      const approvalProof = verifyWorkflowPackageActivationApproval({
        controllerHome,
        repositoryId: 'repo_test',
        scope,
        workflowId: asset.workflowId,
        packageDigest: bundle.manifest.packageDigest,
        approvalRequestId: requestedApproval.approvalRequestId,
        principalId: 'test-user',
        permissionSnapshotVersion: 1,
      });
      const activated = setWorkflowLifecycle({
        controllerHome,
        scope,
        workflowId: asset.workflowId,
        status: 'active',
        runtimeVersion: FORGE_VERSION,
        authorization: { canActivateWorkflows: true, approval: approvalProof },
      });
      expect(activated.status).toBe('active');

      // Deactivate then uninstall
      const deactivated = setWorkflowLifecycle({
        controllerHome,
        scope,
        workflowId: asset.workflowId,
        status: 'inactive',
        runtimeVersion: FORGE_VERSION,
        expectedRegistryRevision: activated.registryRevision,
        authorization: { canActivateWorkflows: true },
      });
      const uninstalled = executeWorkflowPackageControl(controllerHome, {
        action: 'uninstall',
        scope,
        workflowId: asset.workflowId,
        expectedRegistryRevision: deactivated.registryRevision,
        authorization: { canUninstallWorkflows: true },
      });
      expect(uninstalled.action).toBe('uninstall');

      // Never resurrects on catalog list or invocation preparation
      expect(listWorkflowCatalog(controllerHome, scope)).toEqual([]);
      expect(() =>
        prepareWorkflowInvocation({
          controllerHome,
          scope,
          workflowId: asset.workflowId,
          origin: { kind: 'user' },
          inputs: {},
        }),
      ).toThrow('WORKFLOW_CATALOG_ENTRY_NOT_FOUND');
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('unknown platform workflow supports declarative configSchema, configUi, bindings, and permissions without Core changes', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-wf-dynamic-cfg-'));
    const scope = { kind: 'controller' } as const;
    try {
      const asset = materializeWorkflowAsset({
        schemaVersion: 1,
        workflowId: 'custom.notes-sync',
        version: '1.0.0',
        title: 'Custom Notes Sync',
        description: 'Syncs notes to an arbitrary platform without any Core special-casing.',
        configSchema: {
          targetFolder: { type: 'string', required: true, default: 'Inbox', title: '目标文件夹' },
          dryRun: { type: 'boolean', default: true, title: '仅演练不写入' },
        },
        configUi: {
          schemaVersion: 1,
          title: 'Notes Sync 设置',
          blocks: [
            { type: 'text', text: '配置同步目标与演练模式' },
            { type: 'key_value', items: [{ label: '默认目录', value: '{{targetFolder}}' }] },
          ],
        },
        bindings: {
          notesAccount: { kind: 'connection', required: true, description: 'Notes 账号连接' },
        },
        permissions: [
          { scope: 'notes.write', capabilityId: 'http.request', risk: 'external_write', reason: '同步笔记到远端' },
        ],
        steps: [
          {
            stepId: 'fetch',
            kind: 'script',
            scriptRef: 'echo_ok',
            idempotency: 'idempotent',
          },
        ],
        scripts: {
          echo_ok: { runtime: 'shell', body: 'echo ok', deterministic: true, outputFormat: 'text' },
        },
      });

      const bundle = materializeWorkflowPackageBundle(asset, {
        tags: ['notes', 'sync'],
        runtimeCompatibility: { minRuntimeVersion: '0.1.0' },
        risk: { level: 'external_write', requiresApproval: true },
        publisher: { kind: 'model', id: 'assistant-author' },
      });

      executeWorkflowPackageControl(controllerHome, {
        action: 'install',
        scope,
        location: { kind: 'controller', controllerHome },
        bundle,
        runtimeVersion: FORGE_VERSION,
        authorization: { canInstallWorkflows: true },
      });

      const entries = listWorkflowCatalog(controllerHome, scope);
      expect(entries).toHaveLength(1);
      expect(entries[0].descriptor.configSchema?.targetFolder.default).toBe('Inbox');
      expect(entries[0].descriptor.bindings?.notesAccount.kind).toBe('connection');
      expect(entries[0].descriptor.permissions?.[0].scope).toBe('notes.write');

      saveWorkflowConfig(controllerHome, scope, 'custom.notes-sync', {
        values: { targetFolder: 'Projects', dryRun: false },
        bindings: { notesAccount: 'conn_notes_1' },
      });
      const saved = readWorkflowConfig(controllerHome, scope, 'custom.notes-sync');
      expect(saved?.values).toEqual({ targetFolder: 'Projects', dryRun: false });
      expect(saved?.bindings).toEqual({ notesAccount: 'conn_notes_1' });
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });
});
