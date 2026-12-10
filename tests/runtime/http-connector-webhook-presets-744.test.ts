import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  executeControllerExtensionsAction,
  executeControllerExtensionsActionAsync,
} from '../../adapters/mcp/runtime-gateway/controller-extensions';
import { setExtensionEnabled, verifyAndIngestUserPluginWebhook } from '../../src/runtime/extensions';
import { enrollBrokeredCredentialConnection } from '../../src/runtime/safe-tooling/brokered-connection-authorization';

const dirs: string[] = [];

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-http-presets-744-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('HTTP Connector presets & HMAC-SHA256 webhook ingress (#744 P2-12 + #718)', () => {
  test('installs gitlab-ci and vercel-deploy presets via controller.extensions and enforces idempotencyKey + header auth', async () => {
    const home = tempHome();
    const gitlabRes = executeControllerExtensionsAction(home, 'install_preset', { presetId: 'gitlab-ci' });
    const vercelRes = executeControllerExtensionsAction(home, 'install_preset', { presetId: 'vercel-deploy' });
    expect(gitlabRes.isError).not.toBe(true);
    expect(vercelRes.isError).not.toBe(true);

    const catalogRes = executeControllerExtensionsAction(home, 'catalog', {});
    const catalog = JSON.parse((catalogRes.content[0] as { text: string }).text) as {
      userPlugins: Array<{ id: string }>;
      botTools: Array<{ toolName: string }>;
    };
    expect(catalog.userPlugins.map((p) => p.id)).toContain('gitlab-ci');
    expect(catalog.userPlugins.map((p) => p.id)).toContain('vercel-deploy');
    expect(catalog.botTools.map((t) => t.toolName)).toContain('plugin.gitlab-ci.retry_pipeline');
    expect(catalog.botTools.map((t) => t.toolName)).toContain('plugin.vercel-deploy.trigger_redeploy');

    const gitlabToken = 'glpat_test_secret_0123456789';
    enrollBrokeredCredentialConnection({
      controllerHome: home,
      credentialRef: 'cred-gitlab-api',
      endpoint: 'https://gitlab.com',
      protocol: 'api_key',
      executionNodeId: 'controller-local',
      allowedBusinessScopes: ['read', 'write'],
      confirmAuthorization: true,
    });

    let capturedHeaders: Record<string, string> = {};
    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify({ id: 901, status: 'pending' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    // retry_pipeline requires explicit idempotencyKey
    await expect(
      executeControllerExtensionsActionAsync(
        home,
        'invoke_bot_tool',
        {
          toolName: 'plugin.gitlab-ci.retry_pipeline',
          pathParams: { project_id: '42', pipeline_id: '901' },
        },
        { resolveSecret: () => gitlabToken, fetchImpl: mockFetch },
      ),
    ).rejects.toThrow('requires an explicit idempotencyKey');

    const retryRes = await executeControllerExtensionsActionAsync(
      home,
      'invoke_bot_tool',
      {
        toolName: 'plugin.gitlab-ci.retry_pipeline',
        pathParams: { project_id: '42', pipeline_id: '901' },
        idempotencyKey: 'retry-901-attempt-1',
      },
      { resolveSecret: () => gitlabToken, fetchImpl: mockFetch },
    );
    const parsed = JSON.parse((retryRes.content[0] as { text: string }).text) as {
      brokered: boolean;
      data: { idempotencyKey: string; bodyJson: { id: number } };
    };
    expect(parsed.brokered).toBe(true);
    expect(parsed.data.idempotencyKey).toBe('retry-901-attempt-1');
    expect(parsed.data.bodyJson.id).toBe(901);
    expect(capturedHeaders['PRIVATE-TOKEN']).toBe(gitlabToken);
    expect(capturedHeaders['Idempotency-Key']).toBe('retry-901-attempt-1');
  });

  test('verifies HMAC-SHA256 webhook signature, replay window, event allowlist, and deduplicates via #718 ingress pipeline', async () => {
    const home = tempHome();
    executeControllerExtensionsAction(home, 'install_preset', { presetId: 'gitlab-ci' });

    const signingSecret = 'whsec_gitlab_demo_secret_987654';
    const rawBody = JSON.stringify({ project_id: 42, pipeline_id: 901, status: 'failed' });
    const nowMs = Date.parse('2026-12-10T15:00:00.000Z');
    const tsSec = String(Math.floor(nowMs / 1000));
    const sigHex = createHmac('sha256', signingSecret).update(`${tsSec}.${rawBody}`, 'utf8').digest('hex');

    const first = await verifyAndIngestUserPluginWebhook({
      id: 'gitlab-ci',
      controllerHome: home,
      eventType: 'ci.pipeline.failed',
      rawBody,
      headers: {
        'x-forge-signature-256': `sha256=${sigHex}`,
        'x-forge-timestamp': tsSec,
      },
      signingSecret,
      deliveryId: 'deliv-901',
      nowMs,
    });
    expect(first.ingested.length).toBe(1);
    expect(first.duplicates.length).toBe(0);
    expect(first.requiresModelWakeup).toBe(false);

    // Same deliveryId is deduplicated cleanly
    const second = await verifyAndIngestUserPluginWebhook({
      id: 'gitlab-ci',
      controllerHome: home,
      eventType: 'ci.pipeline.failed',
      rawBody,
      headers: {
        'x-forge-signature-256': `sha256=${sigHex}`,
        'x-forge-timestamp': tsSec,
      },
      signingSecret,
      deliveryId: 'deliv-901',
      nowMs,
    });
    expect(second.ingested.length).toBe(0);
    expect(second.duplicates.length).toBe(1);
    expect(second.skippedUnchanged).toBe(true);

    // Tampered signature rejected
    await expect(
      verifyAndIngestUserPluginWebhook({
        id: 'gitlab-ci',
        controllerHome: home,
        eventType: 'ci.pipeline.failed',
        rawBody,
        headers: {
          'x-forge-signature-256': 'sha256=deadbeef',
          'x-forge-timestamp': tsSec,
        },
        signingSecret,
        nowMs,
      }),
    ).rejects.toThrow('USER_PLUGIN_WEBHOOK_SIGNATURE_INVALID');

    // Expired timestamp outside 300s skew rejected
    const staleTs = String(Math.floor(nowMs / 1000) - 600);
    const staleSig = createHmac('sha256', signingSecret).update(`${staleTs}.${rawBody}`, 'utf8').digest('hex');
    await expect(
      verifyAndIngestUserPluginWebhook({
        id: 'gitlab-ci',
        controllerHome: home,
        eventType: 'ci.pipeline.failed',
        rawBody,
        headers: {
          'x-forge-signature-256': `sha256=${staleSig}`,
          'x-forge-timestamp': staleTs,
        },
        signingSecret,
        nowMs,
      }),
    ).rejects.toThrow('USER_PLUGIN_WEBHOOK_REPLAY_EXPIRED');

    // Disallowed event type rejected
    await expect(
      verifyAndIngestUserPluginWebhook({
        id: 'gitlab-ci',
        controllerHome: home,
        eventType: 'ci.project.deleted',
        rawBody,
        headers: {
          'x-forge-signature-256': `sha256=${sigHex}`,
          'x-forge-timestamp': tsSec,
        },
        signingSecret,
        nowMs,
      }),
    ).rejects.toThrow('USER_PLUGIN_WEBHOOK_EVENT_TYPE_DENIED');

    // Disabled plugin rejects webhook
    setExtensionEnabled('plugin', 'gitlab-ci', false, home);
    await expect(
      verifyAndIngestUserPluginWebhook({
        id: 'gitlab-ci',
        controllerHome: home,
        eventType: 'ci.pipeline.failed',
        rawBody,
        headers: {
          'x-forge-signature-256': `sha256=${sigHex}`,
          'x-forge-timestamp': tsSec,
        },
        signingSecret,
        nowMs,
      }),
    ).rejects.toThrow('USER_PLUGIN_UNAVAILABLE');
  });
});
