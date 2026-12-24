import { describe, expect, test } from 'bun:test';
import {
  type HttpApiConnectorConfig,
  HttpApiConnectorError,
  executeHttpApiConnector,
  validateHttpConnectorTargetUrl,
} from '../../src/runtime/plugins/http-api-connector.js';

const sampleConfig: HttpApiConnectorConfig = {
  connectorId: 'vercel-rest',
  displayName: 'Vercel REST Connector',
  kind: 'rest',
  allowedOrigins: ['https://api.vercel.com'],
  endpoints: {
    listDeployments: {
      id: 'listDeployments',
      method: 'GET',
      pathTemplate: '/v6/deployments/{projectId}',
      scope: 'read',
      idempotent: true,
      allowedQueryKeys: ['limit', 'state'],
      maxResponseBytes: 64,
    },
    triggerDeploy: {
      id: 'triggerDeploy',
      method: 'POST',
      pathTemplate: '/v13/deployments',
      scope: 'publish',
      idempotent: false,
      requireIdempotencyKey: true,
    },
  },
};

describe('HTTP API Connector (#744 item 12)', () => {
  test('blocks SSRF targets, non-HTTPS origins, embedded credentials, and unallowlisted origins', () => {
    expect(() =>
      validateHttpConnectorTargetUrl('http://169.254.169.254/latest/meta-data/', ['http://169.254.169.254']),
    ).toThrow(HttpApiConnectorError);

    expect(() => validateHttpConnectorTargetUrl('https://127.0.0.1/admin', ['https://127.0.0.1'])).toThrow(/SSRF/);

    expect(() =>
      validateHttpConnectorTargetUrl('https://metadata.google.internal/computeMetadata', [
        'https://metadata.google.internal',
      ]),
    ).toThrow(/SSRF/);

    for (const url of [
      'https://169.254.169.254./latest/meta-data/',
      'https://127.0.0.1./admin',
      'https://localhost./admin',
      'https://metadata.google.internal./computeMetadata',
      'https://mac-mini.local./api',
      'https://service.internal./api',
      'https://sub.localhost./api',
      'https://[fe90::1]/api',
      'https://[febf::1]/api',
      'https://[ff02::1]/api',
      'https://[0:0:0:0:0:0:0:1]/api',
      'https://[0:0:0:0:0:0:0:0]/api',
      'https://[0:0:0:0:0:ffff:127.0.0.1]/api',
      'https://.local/api',
      'https://..local/api',
      'https://sub..local/api',
      'https://.example.com/api',
      'https://a..b.example.com/api',
    ]) {
      const origin = new URL(url).origin;
      expect(() => validateHttpConnectorTargetUrl(url, [origin])).toThrow(/SSRF/);
    }

    expect(() =>
      validateHttpConnectorTargetUrl('https://user:pass@api.vercel.com/v6', ['https://api.vercel.com']),
    ).toThrow(/Embedded credentials/);

    expect(() => validateHttpConnectorTargetUrl('https://evil.example.com/v6', ['https://api.vercel.com'])).toThrow(
      /outside configured allowedOrigins/,
    );
  });

  test('enforces scope, explicit confirmation for high-risk scope, and required idempotency key', async () => {
    await expect(
      executeHttpApiConnector(sampleConfig, {
        endpointId: 'listDeployments',
        baseOrigin: 'https://api.vercel.com',
        pathParams: { projectId: 'prj_1' },
        grantedScopes: [],
      }),
    ).rejects.toMatchObject({ code: 'HTTP_CONNECTOR_SCOPE_DENIED' });

    await expect(
      executeHttpApiConnector(sampleConfig, {
        endpointId: 'triggerDeploy',
        baseOrigin: 'https://api.vercel.com',
        grantedScopes: ['publish'],
        explicitConfirmation: false,
        idempotencyKey: 'dep-1',
      }),
    ).rejects.toMatchObject({ code: 'HTTP_CONNECTOR_CONFIRMATION_REQUIRED' });

    await expect(
      executeHttpApiConnector(sampleConfig, {
        endpointId: 'triggerDeploy',
        baseOrigin: 'https://api.vercel.com',
        grantedScopes: ['publish'],
        explicitConfirmation: true,
      }),
    ).rejects.toMatchObject({ code: 'HTTP_CONNECTOR_IDEMPOTENCY_KEY_REQUIRED' });
  });

  test('injects bearer auth secret safely, enforces response byte cap, and blocks secret echo or redirects', async () => {
    const secret = 'vercel_tok_super_secret_987654';
    let capturedAuthHeader = '';
    let capturedUrl = '';

    const bounded = await executeHttpApiConnector(sampleConfig, {
      endpointId: 'listDeployments',
      baseOrigin: 'https://api.vercel.com',
      pathParams: { projectId: 'prj_123' },
      query: { limit: 5 },
      grantedScopes: ['read'],
      auth: { type: 'bearer', secretMaterial: secret },
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        capturedAuthHeader = (init?.headers as Record<string, string>)?.Authorization ?? '';
        return new Response('x'.repeat(120), {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      },
    });

    expect(capturedUrl).toBe('https://api.vercel.com/v6/deployments/prj_123?limit=5');
    expect(capturedAuthHeader).toBe(`Bearer ${secret}`);
    expect(bounded.truncated).toBe(true);
    expect(bounded.bodyBytes).toBe(120);
    expect(bounded.bodyText.length).toBe(64);

    await expect(
      executeHttpApiConnector(sampleConfig, {
        endpointId: 'listDeployments',
        baseOrigin: 'https://api.vercel.com',
        pathParams: { projectId: 'prj_123' },
        grantedScopes: ['read'],
        auth: { type: 'bearer', secretMaterial: secret },
        fetchImpl: async () => new Response(`echoed: ${secret}`, { status: 200 }),
      }),
    ).rejects.toMatchObject({ code: 'HTTP_CONNECTOR_SECRET_LEAK_BLOCKED' });

    await expect(
      executeHttpApiConnector(sampleConfig, {
        endpointId: 'listDeployments',
        baseOrigin: 'https://api.vercel.com',
        pathParams: { projectId: 'prj_123' },
        grantedScopes: ['read'],
        fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } }),
      }),
    ).rejects.toMatchObject({ code: 'HTTP_CONNECTOR_REDIRECT_BLOCKED' });
  });

  test('marks non-idempotent mutating transport failures as unknownEffect and non-retryable', async () => {
    const secret = 'tok_secret_value_abc';
    await expect(
      executeHttpApiConnector(sampleConfig, {
        endpointId: 'triggerDeploy',
        baseOrigin: 'https://api.vercel.com',
        grantedScopes: ['publish'],
        explicitConfirmation: true,
        idempotencyKey: 'dep-key-1',
        auth: { type: 'bearer', secretMaterial: secret },
        fetchImpl: async () => {
          throw new Error(`socket hangup with ${secret}`);
        },
      }),
    ).rejects.toMatchObject({
      code: 'HTTP_CONNECTOR_TRANSPORT_ERROR',
      retryable: false,
      unknownEffect: true,
    });
  });
});
