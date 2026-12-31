import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callContextAdapter } from '../../adapters/mcp/runtime-gateway/context-adapter';
import { readControllerPluginManagement } from '../../adapters/mcp/runtime-gateway/controller-plugins';
import {
  ALLOWED_AUTOPILOT_TOOLS,
  evaluateAutopilotCapabilityExecution,
  evaluateAutopilotPluginActionExecution,
} from '../../src/runtime/autopilot/capability-guard';
import { setBotRepoPolicy } from '../../src/runtime/bots/store';
import {
  getCapabilityDescriptor,
  getExternalConnectorCapabilitySchema,
  listCapabilityDescriptors,
  searchCapabilityDescriptors,
} from '../../src/runtime/control-plane/facade/capability-registry';
import { executeGovernedEffect, GovernedEffectError } from '../../src/runtime/plugins/effect-broker';
import { upsertExternalMcpServer } from '../../src/runtime/extensions/external-mcp-store';
import { projectClientSettingsServiceGroups } from '../../src/runtime/control-plane/facade/client-settings-services';
import { invokeBotExtensionTool } from '../../src/runtime/extensions/bot-tool-dispatch';
import { invokeUserPluginAction } from '../../src/runtime/extensions/plugin-runtime';
import { saveSubsystem, saveUserPlugin } from '../../src/runtime/extensions/store';
import {
  classifyPluginArchitectureLayer,
  OS_DEVICE_DRIVERS,
  RETAINED_CORE_COMMUNICATION_ADAPTERS,
} from '../../src/runtime/plugins/drivers';
import { FIRST_PARTY_CORE_ADAPTERS } from '../../src/runtime/plugins/first-party-core';
import {
  pluginActionRequestPath,
  publishPluginRecordOnce,
  type PluginActionRequestIndex,
} from '../../src/runtime/plugins/action-receipt-store';

type ContextAdapterCtx = Parameters<typeof callContextAdapter>[0];

function withTempHome<T>(fn: (controllerHome: string) => Promise<T> | T): Promise<T> {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-effect-broker-'));
  return Promise.resolve()
    .then(() => fn(controllerHome))
    .finally(() => {
      rmSync(controllerHome, { recursive: true, force: true });
    });
}

describe('Unified Effect Broker & 3-Layer Extension Architecture', () => {
  test('deduplicates idempotent effects by requestId and blocks orphaned outcome_unknown replays', async () => {
    await withTempHome(async (controllerHome) => {
      let executions = 0;
      const first = await executeGovernedEffect({
        controllerHome,
        providerKind: 'external_mcp',
        providerId: 'linear',
        actionId: 'create_issue',
        requestId: 'req_dedupe_001',
        readOnly: false,
        effectClass: 'remote_write',
        argumentsSummary: { title: 'Fix broker' },
        execute: async () => {
          executions += 1;
          return { issueId: 'LIN-42' };
        },
      });
      expect(executions).toBe(1);
      expect(first.replayed).toBe(false);
      expect(first.receiptId).toBeTruthy();
      expect(first.data).toEqual({ issueId: 'LIN-42' });

      const second = await executeGovernedEffect({
        controllerHome,
        providerKind: 'external_mcp',
        providerId: 'linear',
        actionId: 'create_issue',
        requestId: 'req_dedupe_001',
        readOnly: false,
        effectClass: 'remote_write',
        argumentsSummary: { title: 'Fix broker' },
        execute: async () => {
          executions += 1;
          return { issueId: 'LIN-99' };
        },
      });
      expect(executions).toBe(1);
      expect(second.replayed).toBe(true);
      expect(second.receiptId).toBe(first.receiptId);
      expect(second.data).toEqual({ issueId: 'LIN-42' });

      // Simulate a crashed pre-dispatch claim (dead PID, no terminal receipt) -> outcome_unknown.
      const orphanRequestId = 'req_orphan_002';
      const orphanClaim: PluginActionRequestIndex = {
        requestId: orphanRequestId,
        scopeKey: '__controller__',
        receiptId: 'rcpt_eff_orphan_dead',
        semanticKey: 'effect:__controller__:external_mcp:linear:create_issue:dead',
        createdAt: new Date().toISOString(),
        pluginId: 'external_mcp:linear',
        actionId: 'create_issue',
        claimOwnerPid: 999_999_999,
      };
      expect(publishPluginRecordOnce(pluginActionRequestPath(controllerHome, orphanRequestId), orphanClaim)).toBe(true);

      let orphanExecuted = false;
      await expect(
        executeGovernedEffect({
          controllerHome,
          providerKind: 'external_mcp',
          providerId: 'linear',
          actionId: 'create_issue',
          requestId: orphanRequestId,
          readOnly: false,
          effectClass: 'remote_write',
          execute: async () => {
            orphanExecuted = true;
            return { issueId: 'SHOULD_NOT_RUN' };
          },
        }),
      ).rejects.toMatchObject({ code: 'EFFECT_OUTCOME_UNKNOWN' });
      expect(orphanExecuted).toBe(false);
    });
  });

  test('enforces DelegationEnvelope ceiling, expiry, and human confirmation fail-closed', async () => {
    await withTempHome(async (controllerHome) => {
      const repoId = 'repo_envelope_test';
      setBotRepoPolicy(controllerHome, {
        repoId,
        enforcementMode: 'strict',
        delegationEnvelope: {
          maxEffectClass: 'workspace_write',
          authorizedBy: 'test',
        },
      });

      await expect(
        executeGovernedEffect({
          controllerHome,
          repoId,
          providerKind: 'external_mcp',
          providerId: 'github_mcp',
          actionId: 'merge_pr',
          readOnly: false,
          effectClass: 'remote_write',
          execute: async () => ({ merged: true }),
        }),
      ).rejects.toBeInstanceOf(GovernedEffectError);

      // Expired envelope blocks even workspace_write.
      setBotRepoPolicy(controllerHome, {
        repoId,
        enforcementMode: 'strict',
        delegationEnvelope: {
          maxEffectClass: 'remote_write',
          expiresAt: '2020-01-01T00:00:00.000Z',
          authorizedBy: 'test',
        },
      });
      await expect(
        executeGovernedEffect({
          controllerHome,
          repoId,
          providerKind: 'external_mcp',
          providerId: 'github_mcp',
          actionId: 'merge_pr',
          readOnly: false,
          effectClass: 'remote_write',
          execute: async () => ({ merged: true }),
        }),
      ).rejects.toMatchObject({ code: 'EFFECT_ENVELOPE_EXPIRED' });

      // Valid remote_write envelope still enforces human confirmation when required.
      setBotRepoPolicy(controllerHome, {
        repoId,
        enforcementMode: 'strict',
        delegationEnvelope: {
          maxEffectClass: 'remote_write',
          expiresAt: '2099-01-01T00:00:00.000Z',
          authorizedBy: 'test',
        },
      });
      await expect(
        executeGovernedEffect({
          controllerHome,
          repoId,
          providerKind: 'external_mcp',
          providerId: 'github_mcp',
          actionId: 'merge_pr',
          readOnly: false,
          effectClass: 'remote_write',
          requireHumanConfirmation: true,
          humanApprovalConfirmed: false,
          confirmationErrorMessage: 'EXTERNAL_MCP_MUTATION_CONFIRMATION_REQUIRED: github_mcp.merge_pr',
          execute: async () => ({ merged: true }),
        }),
      ).rejects.toThrow('EXTERNAL_MCP_MUTATION_CONFIRMATION_REQUIRED');
    });
  });

  test('governs Declarative HTTP Connector actions with DelegationEnvelope and idempotent EffectReceipts', async () => {
    await withTempHome(async (controllerHome) => {
      const repoId = 'repo_connector_test';
      saveUserPlugin(
        {
          schemaVersion: 1,
          kind: 'plugin',
          id: 'slack_notify',
          title: 'Slack Notify',
          description: 'Declarative Slack webhook connector',
          version: 1,
          enabled: true,
          pluginRuntime: 'http_connector',
          allowedOrigins: ['https://example.com'],
          permissions: { allowNetwork: true, allowedCapabilities: [], storageScope: 'none' },
          actions: [
            {
              name: 'post_message',
              description: 'Post a status message to a Slack channel',
              readOnly: false,
              inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
              httpEndpoint: {
                method: 'POST',
                pathTemplate: '/v1/messages',
                scope: 'write',
                idempotent: true,
              },
            },
          ],
        } as unknown as Parameters<typeof saveUserPlugin>[0],
        controllerHome,
      );

      let fetchCalls = 0;
      const fakeFetch = (async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ ok: true, ts: '1700000000.1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      // Default envelope (workspace_write) blocks remote_write connector calls.
      setBotRepoPolicy(controllerHome, {
        repoId,
        enforcementMode: 'strict',
        delegationEnvelope: { maxEffectClass: 'workspace_write', authorizedBy: 'test' },
      });
      await expect(
        invokeUserPluginAction({
          id: 'slack_notify',
          actionName: 'post_message',
          controllerHome,
          repoId,
          requestId: 'req_slack_1',
          body: { text: 'hello' },
          humanApprovalConfirmed: true,
          fetchImpl: fakeFetch,
        }),
      ).rejects.toMatchObject({ code: 'EFFECT_ENVELOPE_DENIED' });
      expect(fetchCalls).toBe(0);

      // Promote envelope to remote_write -> first call executes, second replays from EffectReceipt.
      setBotRepoPolicy(controllerHome, {
        repoId,
        enforcementMode: 'strict',
        delegationEnvelope: { maxEffectClass: 'remote_write', authorizedBy: 'test' },
      });
      const first = await invokeUserPluginAction({
        id: 'slack_notify',
        actionName: 'post_message',
        controllerHome,
        repoId,
        requestId: 'req_slack_1',
        body: { text: 'hello' },
        humanApprovalConfirmed: true,
        fetchImpl: fakeFetch,
      });
      expect(fetchCalls).toBe(1);
      expect(first.replayed).toBeUndefined();
      expect(first.effectReceiptId).toBeTruthy();

      const second = await invokeUserPluginAction({
        id: 'slack_notify',
        actionName: 'post_message',
        controllerHome,
        repoId,
        requestId: 'req_slack_1',
        body: { text: 'hello' },
        humanApprovalConfirmed: true,
        fetchImpl: fakeFetch,
      });
      expect(fetchCalls).toBe(1);
      expect(second.replayed).toBe(true);
      expect(second.effectReceiptId).toBe(first.effectReceiptId);
    });
  });

  test('indexes External MCP servers and Declarative Connectors into unified rh_context capability catalog', async () => {
    await withTempHome(async (controllerHome) => {
      upsertExternalMcpServer(
        {
          id: 'linear_docs',
          title: 'Linear Docs MCP',
          description: 'Manage Linear issues and engineering specs via MCP',
          enabled: true,
          transport: 'stdio',
          command: 'echo',
          args: [],
          requireHumanConfirmationForMutations: true,
        },
        controllerHome,
      );
      saveUserPlugin(
        {
          schemaVersion: 1,
          kind: 'plugin',
          id: 'statuspage',
          title: 'Statuspage Connector',
          description: 'Read and update incident status',
          version: 1,
          enabled: true,
          pluginRuntime: 'http_connector',
          allowedOrigins: ['https://example.com'],
          permissions: { allowNetwork: true, allowedCapabilities: [], storageScope: 'none' },
          actions: [
            {
              name: 'get_incidents',
              description: 'List active statuspage incidents',
              readOnly: true,
              inputSchema: { type: 'object', properties: {} },
              httpEndpoint: {
                method: 'GET',
                pathTemplate: '/v1/incidents',
                scope: 'read',
                idempotent: true,
              },
            },
          ],
        } as unknown as Parameters<typeof saveUserPlugin>[0],
        controllerHome,
      );

      const all = listCapabilityDescriptors([], controllerHome);
      expect(all.some((d) => d.capabilityId === 'mcp.linear_docs')).toBe(true);
      expect(all.some((d) => d.capabilityId === 'connector.statuspage.get_incidents')).toBe(true);

      const mcpMatches = searchCapabilityDescriptors('linear mcp', [], 12, controllerHome);
      expect(mcpMatches[0]?.capabilityId).toBe('mcp.linear_docs');

      const connMatches = searchCapabilityDescriptors('statuspage incidents connector', [], 12, controllerHome);
      expect(connMatches.some((m) => m.capabilityId === 'connector.statuspage.get_incidents')).toBe(true);

      expect(getCapabilityDescriptor('mcp.linear_docs', [], controllerHome)?.exposedVia).toBe('capability_execute');
      expect(getExternalConnectorCapabilitySchema('mcp.linear_docs', controllerHome)).toMatchObject({
        connectorKind: 'external_mcp',
        serverId: 'linear_docs',
        targetCapabilityId: 'controller.extensions',
      });
      expect(getExternalConnectorCapabilitySchema('connector.statuspage.get_incidents', controllerHome)).toMatchObject({
        connectorKind: 'declarative_connector',
        pluginId: 'statuspage',
        actionName: 'get_incidents',
        targetAction: 'query_plugin',
      });

      const ctx = {
        controllerHome,
        principalId: 'test-principal',
        sessionId: 'test-session',
        controllerInstanceId: 'test-controller',
        repositoryAccess: {
          resolve: () => ({ repoId: 'repo-test', activeCheckoutId: 'checkout-test' }),
          list: () => [],
        },
      } as unknown as ContextAdapterCtx;

      const exactLookup = await callContextAdapter(ctx, 'rh_context', {
        operation: 'get',
        capability_id: 'mcp.linear_docs',
      });
      const lookupPayload = exactLookup?.structuredContent as {
        data?: { capabilityLookup?: { found?: boolean; externalConnector?: { serverId?: string } } };
      };
      expect(lookupPayload?.data?.capabilityLookup?.found).toBe(true);
      expect(lookupPayload?.data?.capabilityLookup?.externalConnector?.serverId).toBe('linear_docs');
    });
  });

  test('opens Autopilot to DelegationEnvelope-governed plugin_action_execute and controller.extensions', async () => {
    await withTempHome(async (controllerHome) => {
      const repoId = 'repo_autopilot_guard';
      expect(ALLOWED_AUTOPILOT_TOOLS.has('plugin_action_execute')).toBe(true);

      // Workspace-write ceiling (default): reads + local driver writes allowed; remote writes & management blocked.
      setBotRepoPolicy(controllerHome, {
        repoId,
        enforcementMode: 'strict',
        delegationEnvelope: { maxEffectClass: 'workspace_write', authorizedBy: 'test' },
      });
      expect(
        evaluateAutopilotCapabilityExecution(controllerHome, repoId, {
          capability_id: 'controller.extensions',
          action: 'list_mcp_tools',
        }).allowed,
      ).toBe(true);
      expect(
        evaluateAutopilotCapabilityExecution(controllerHome, repoId, {
          capability_id: 'controller.extensions',
          action: 'call_mcp_tool',
        }).allowed,
      ).toBe(false);
      expect(
        evaluateAutopilotCapabilityExecution(controllerHome, repoId, {
          capability_id: 'controller.extensions',
          action: 'uninstall_extension',
        }).allowed,
      ).toBe(false);

      expect(
        evaluateAutopilotPluginActionExecution(controllerHome, repoId, {
          plugin_id: 'plugin_management',
          action: 'install_external_plugin',
        }).allowed,
      ).toBe(false);
      expect(
        evaluateAutopilotPluginActionExecution(controllerHome, repoId, {
          plugin_id: 'github',
          action: 'delete_branch',
        }).allowed,
      ).toBe(false);
      expect(
        evaluateAutopilotPluginActionExecution(controllerHome, repoId, {
          plugin_id: 'gmail',
          action: 'list_messages',
        }).allowed,
      ).toBe(true);
      expect(
        evaluateAutopilotPluginActionExecution(controllerHome, repoId, {
          plugin_id: 'computer',
          action: 'desktop_element_action',
        }).allowed,
      ).toBe(true);
      expect(
        evaluateAutopilotPluginActionExecution(controllerHome, repoId, {
          plugin_id: 'gmail',
          action: 'send_message',
        }).allowed,
      ).toBe(false);

      // Promote to remote_write ceiling -> remote SaaS writes and MCP/connector writes become allowed.
      setBotRepoPolicy(controllerHome, {
        repoId,
        enforcementMode: 'strict',
        delegationEnvelope: { maxEffectClass: 'remote_write', authorizedBy: 'test' },
      });
      expect(
        evaluateAutopilotCapabilityExecution(controllerHome, repoId, {
          capability_id: 'controller.extensions',
          action: 'call_mcp_tool',
        }).allowed,
      ).toBe(true);
      expect(
        evaluateAutopilotPluginActionExecution(controllerHome, repoId, {
          plugin_id: 'gmail',
          action: 'send_message',
        }).allowed,
      ).toBe(true);
      // Manifest-declared destructive action stays blocked even under remote_write ceiling.
      expect(
        evaluateAutopilotPluginActionExecution(controllerHome, repoId, {
          plugin_id: 'gmail',
          action: 'trash_message',
        }),
      ).toMatchObject({ allowed: false, reason: 'destructive_action_disallowed_in_autopilot' });
    });
  });

  test('classifies Layer 1 OS/device drivers vs retained core adapters and excludes decoupled SaaS plugins', () => {
    expect(OS_DEVICE_DRIVERS.map((a) => a.pluginId)).toEqual(['computer', 'browser', 'ios', 'local_system']);
    expect(RETAINED_CORE_COMMUNICATION_ADAPTERS.map((a) => a.pluginId)).toEqual(['github', 'gmail', 'mail']);
    const coreIds = new Set(FIRST_PARTY_CORE_ADAPTERS.map((a) => a.pluginId));
    expect(coreIds.size).toBe(7);
    for (const decoupled of ['app_store_connect', 'apple_ads', 'google_calendar', 'google_tasks', 'resend']) {
      expect(coreIds.has(decoupled)).toBe(false);
      expect(classifyPluginArchitectureLayer(decoupled)).toBe('external_connector');
    }
    expect(classifyPluginArchitectureLayer('computer')).toBe('driver');
    expect(classifyPluginArchitectureLayer('gmail')).toBe('retained_core');
    expect(classifyPluginArchitectureLayer('plugin_management')).toBe('management');
  });

  test('governs Layer 3 Micro-App capability mutations through Effect Broker idempotency via Bot tool dispatch', async () => {
    await withTempHome(async (controllerHome) => {
      saveSubsystem(
        {
          schemaVersion: 1,
          kind: 'subsystem',
          id: 'release-board',
          version: 1,
          enabled: true,
          tier: 'tier1_hot',
          title: 'Release Board',
          description: 'Micro-App triggering governed capability actions',
          permissions: {
            storageScope: 'none',
            allowedCapabilities: ['repository.direct_edit'],
            allowNetwork: false,
          },
          migrations: [],
          actions: [
            {
              name: 'bump_notes',
              description: 'Update release notes',
              inputSchema: { type: 'object', properties: {} },
              readOnly: false,
              capability: {
                capabilityId: 'repository.direct_edit',
                action: 'apply',
              },
            },
          ],
          ui: { mode: 'sdui', entry: 'view.json' },
          linkedComponentIds: [],
          updatedAt: '2026-12-31T00:00:00.000Z',
        },
        { 'view.json': '{"title":"Release Board","blocks":[]}' },
        controllerHome,
      );

      let capabilityRuns = 0;
      const subsystemDeps = {
        executeCapability: async () => {
          capabilityRuns += 1;
          return { updated: true, run: capabilityRuns };
        },
      };

      const first = await invokeBotExtensionTool({
        toolName: 'subsystem.release-board.bump_notes',
        controllerHome,
        requestId: 'req_microapp_001',
        subsystemDeps,
      });
      const second = await invokeBotExtensionTool({
        toolName: 'subsystem.release-board.bump_notes',
        controllerHome,
        requestId: 'req_microapp_001',
        subsystemDeps,
      });
      expect(capabilityRuns).toBe(1);
      expect(first.data).toEqual({ updated: true, run: 1 });
      expect(second.data).toEqual({ updated: true, run: 1 });
    });
  });

  test('converges 3-layer architecture projection across Client Settings and controller.plugins', async () => {
    await withTempHome(async (controllerHome) => {
      upsertExternalMcpServer(
        {
          id: 'linear_docs',
          title: 'Linear Docs MCP',
          description: 'External MCP server',
          enabled: true,
          transport: 'stdio',
          command: 'echo',
          args: [],
          requireHumanConfirmationForMutations: true,
        },
        controllerHome,
      );
      saveUserPlugin(
        {
          schemaVersion: 1,
          kind: 'plugin',
          id: 'statuspage',
          title: 'Statuspage Connector',
          description: 'Declarative HTTP connector',
          version: 1,
          enabled: true,
          pluginRuntime: 'http_connector',
          allowedOrigins: ['https://example.com'],
          permissions: { allowNetwork: true, allowedCapabilities: [], storageScope: 'none' },
          actions: [
            {
              name: 'get_incidents',
              description: 'List incidents',
              readOnly: true,
              inputSchema: { type: 'object', properties: {} },
              httpEndpoint: { method: 'GET', pathTemplate: '/v1/incidents', scope: 'read', idempotent: true },
            },
          ],
        } as unknown as Parameters<typeof saveUserPlugin>[0],
        controllerHome,
      );
      saveSubsystem(
        {
          schemaVersion: 1,
          kind: 'subsystem',
          id: 'ops-board',
          version: 1,
          enabled: true,
          tier: 'tier1_hot',
          title: 'Ops Board',
          description: 'Micro-App dashboard',
          permissions: { storageScope: 'none', allowedCapabilities: [], allowNetwork: false },
          migrations: [],
          actions: [],
          ui: { mode: 'sdui', entry: 'view.json' },
          linkedComponentIds: [],
          updatedAt: '2026-12-31T00:00:00.000Z',
        },
        { 'view.json': '{"title":"Ops Board","blocks":[]}' },
        controllerHome,
      );

      const settingsView = projectClientSettingsServiceGroups(controllerHome);
      expect(
        settingsView.groups.connectedServices.some(
          (s) => s.id === 'mcp:linear_docs' && s.connectorKind === 'external_mcp',
        ),
      ).toBe(true);
      expect(settingsView.architectureLayers.drivers.length).toBe(7);
      expect(settingsView.architectureLayers.connectors.externalMcpIds).toEqual(['mcp:linear_docs']);
      expect(settingsView.architectureLayers.connectors.declarativeConnectorIds).toEqual(['statuspage']);
      expect(settingsView.architectureLayers.composable.microAppIds).toEqual(['ops-board']);

      const pluginMgmt = readControllerPluginManagement(controllerHome);
      expect(pluginMgmt.architectureLayers).toEqual(settingsView.architectureLayers);
    });
  });
});
