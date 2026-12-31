import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callContextAdapter } from '../../adapters/mcp/runtime-gateway/context-adapter';
import {
  getCoreCapabilityExecutionSchema,
  searchCapabilityDescriptors,
} from '../../src/runtime/control-plane/facade/capability-registry';
import { computerPluginAdapter } from '../../src/runtime/plugins/computer-registration';
import { executePluginManagementAction } from '../../src/runtime/plugins/plugin-management-adapter';
import { resendPluginAdapter } from '../../src/runtime/plugins/resend-adapter';

type ContextAdapterCtx = Parameters<typeof callContextAdapter>[0];
type PluginMgmtInput = Parameters<typeof executePluginManagementAction>[0];

interface ListPluginsPayload {
  plugins: Array<{ pluginId: string; health?: { probed?: boolean } }>;
}

interface DiagnosePluginPayload {
  rootCause?: { failureKind?: string };
}

interface ExactSchemaPayload {
  status?: string;
  rawAvailable?: boolean;
  data?: {
    capabilityLookup?: {
      pluginAction?: {
        argumentsSchema?: {
          properties?: Record<string, { type?: string }>;
        };
      };
    };
  };
}

function nearestRankP95(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);
  return Number((sorted[index] ?? 0).toFixed(2));
}

describe('Plugin capability discovery & dispatch local P95 targets (#744 P0-01)', () => {
  test('meets local no-live-probe P95 targets for search, inventory, exact schema, and dispatch overhead', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-discovery-p95-'));
    const ctx = {
      controllerHome,
      principalId: 'bench-principal',
      sessionId: 'bench-session',
      controllerInstanceId: 'bench-controller',
      repositoryAccess: {
        resolve: () => ({ repoId: 'repo-bench', activeCheckoutId: 'checkout-bench' }),
        list: () => [],
      },
    } as unknown as ContextAdapterCtx;

    try {
      const manifests = [
        computerPluginAdapter.buildDiscoveryManifest!(0, undefined, controllerHome, {
          controllerHome,
          repoId: '__controller__',
          repoRoot: controllerHome,
          controllerScoped: true,
        }),
        resendPluginAdapter.buildDiscoveryManifest!(0, undefined, controllerHome, {
          controllerHome,
          repoId: '__controller__',
          repoRoot: controllerHome,
          controllerScoped: true,
        }),
      ];

      // 1. Search P95 <= 200ms (cold + warm across Chinese/English/alias intents)
      const queries = ['桌面截图', '发送邮件', 'desktop click', 'browser screenshot', 'email send', 'ios device'];
      const searchSamples: number[] = [];
      for (let i = 0; i < 30; i += 1) {
        const q = queries[i % queries.length]!;
        const t0 = performance.now();
        const matches = searchCapabilityDescriptors(q, manifests, 5);
        searchSamples.push(performance.now() - t0);
        expect(matches.length).toBeGreaterThan(0);
      }
      const searchP95Ms = nearestRankP95(searchSamples);
      expect(searchP95Ms).toBeLessThanOrEqual(200);

      // 2. Discovery-only inventory P95 <= 300ms (no live probes)
      const inventorySamples: number[] = [];
      for (let i = 0; i < 20; i += 1) {
        const t0 = performance.now();
        const listRes = (await executePluginManagementAction({
          pluginId: 'plugin_management',
          actionId: 'list_plugins',
          args: { kind: 'first_party' },
          controllerHome,
          repoId: '__controller__',
          repoRoot: controllerHome,
          origin: 'local_cli',
        } as unknown as PluginMgmtInput)) as unknown as ListPluginsPayload;
        inventorySamples.push(performance.now() - t0);
        expect(Array.isArray(listRes.plugins)).toBe(true);
        expect(listRes.plugins.find((p) => p.pluginId === 'computer')?.health?.probed).toBe(false);
      }
      const inventoryP95Ms = nearestRankP95(inventorySamples);
      expect(inventoryP95Ms).toBeLessThanOrEqual(300);

      // 3. Exact capability JSON Schema lookup P95 <= 100ms (complete schema, zero [bounded-depth])
      const schemaSamples: number[] = [];
      for (let i = 0; i < 20; i += 1) {
        const t0 = performance.now();
        const res = await callContextAdapter(ctx, 'rh_context', {
          operation: 'get',
          capability_id: 'plugin.computer.desktop_element_action',
          detail_level: 'raw',
        });
        schemaSamples.push(performance.now() - t0);
        const payload = res?.structuredContent as unknown as ExactSchemaPayload | undefined;
        expect(payload?.status).toBe('ok');
        expect(payload?.rawAvailable).toBe(true);
        const schema = payload?.data?.capabilityLookup?.pluginAction?.argumentsSchema;
        expect(schema?.properties?.target_id).toMatchObject({ type: 'string' });
        expect(JSON.stringify(schema ?? {})).not.toContain('[bounded-depth]');
      }
      const schemaP95Ms = nearestRankP95(schemaSamples);
      expect(schemaP95Ms).toBeLessThanOrEqual(100);

      // 4. Local dispatch overhead P95 <= 100ms (core schema + local plugin management dispatch)
      const dispatchSamples: number[] = [];
      for (let i = 0; i < 20; i += 1) {
        const t0 = performance.now();
        const coreSchema = getCoreCapabilityExecutionSchema('repository.direct_edit');
        const diag = (await executePluginManagementAction({
          pluginId: 'plugin_management',
          actionId: 'diagnose_plugin',
          args: { plugin_id: 'gmail', action_id: 'send_message', target_id: 'acct_bench' },
          controllerHome,
          repoId: '__controller__',
          repoRoot: controllerHome,
          origin: 'local_cli',
        } as unknown as PluginMgmtInput)) as unknown as DiagnosePluginPayload;
        dispatchSamples.push(performance.now() - t0);
        expect(coreSchema).toBeDefined();
        expect(diag.rootCause?.failureKind).toBe('disabled');
      }
      const dispatchP95Ms = nearestRankP95(dispatchSamples);
      expect(dispatchP95Ms).toBeLessThanOrEqual(100);

      console.info(
        `[744-p0-01-benchmark] searchP95=${searchP95Ms}ms (<=200) inventoryP95=${inventoryP95Ms}ms (<=300) schemaP95=${schemaP95Ms}ms (<=100) dispatchP95=${dispatchP95Ms}ms (<=100)`,
      );
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('ranks bilingual action intents accurately and invalidates search index on manifest version/revision change (#744 P0-01)', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-discovery-acc-'));
    try {
      const computerManifest = computerPluginAdapter.buildDiscoveryManifest!(0, undefined, controllerHome, {
        controllerHome,
        repoId: '__controller__',
        repoRoot: controllerHome,
        controllerScoped: true,
      });
      const resendManifest = resendPluginAdapter.buildDiscoveryManifest!(0, undefined, controllerHome, {
        controllerHome,
        repoId: '__controller__',
        repoRoot: controllerHome,
        controllerScoped: true,
      });

      const emailMatches = searchCapabilityDescriptors('发送邮件', [computerManifest, resendManifest], 5);
      expect(emailMatches[0]?.capabilityId).toBe('plugin.resend.send_email');

      const screenshotMatches = searchCapabilityDescriptors('桌面截图', [computerManifest, resendManifest], 5);
      expect(screenshotMatches[0]?.capabilityId).toMatch(/screenshot|capture/);

      // Mutating manifest revision + adding a new action must invalidate the cached index.
      const bumpedResend = {
        ...resendManifest,
        pluginVersion: '1.0.1',
        revision: (resendManifest.revision ?? 0) + 1,
        actions: [
          ...resendManifest.actions,
          {
            ...resendManifest.actions[0]!,
            actionId: 'send_digest_v2',
            title: 'Send digest v2',
            description: 'Send a scheduled digest email.',
          },
        ],
      };
      const updatedMatches = searchCapabilityDescriptors('send_digest_v2', [computerManifest, bumpedResend], 5);
      expect(updatedMatches[0]?.capabilityId).toBe('plugin.resend.send_digest_v2');

      // Generic computer/browser queries must exclude retired chatgpt_target_* and console_unlock* noise
      // and rank canonical v2 desktop actions above legacy v1 desktop actions.
      const genericComputer = searchCapabilityDescriptors('操作电脑', [computerManifest], 12);
      const genericIds = genericComputer.map((match) => match.capabilityId);
      expect(genericIds.some((id) => id.startsWith('plugin.computer.chatgpt_target_'))).toBe(false);
      expect(genericIds.some((id) => id.startsWith('plugin.computer.console_unlock'))).toBe(false);
      expect(genericIds.indexOf('plugin.computer.desktop_element_action')).toBeGreaterThanOrEqual(0);
      expect(genericIds.indexOf('plugin.computer.desktop_element_action')).toBeLessThan(
        genericIds.indexOf('plugin.computer.desktop_press') === -1
          ? Number.MAX_SAFE_INTEGER
          : genericIds.indexOf('plugin.computer.desktop_press'),
      );

      const genericBrowser = searchCapabilityDescriptors('browser tab', [computerManifest], 12);
      const browserIds = genericBrowser.map((match) => match.capabilityId);
      expect(browserIds.some((id) => id.startsWith('plugin.computer.chatgpt_target_'))).toBe(false);
      expect(browserIds.some((id) => id.startsWith('plugin.computer.desktop_'))).toBe(false);

      // Retired ChatGPT target actions are removed from Computer manifest.
      const explicitChatgpt = searchCapabilityDescriptors('chatgpt target', [computerManifest], 5);
      expect(explicitChatgpt.some((match) => match.capabilityId.startsWith('plugin.computer.chatgpt_target_'))).toBe(
        false,
      );
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });
});
