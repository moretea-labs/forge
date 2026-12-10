import type { ExtensionRegistryEntry, UserPluginManifest } from '../../../../packages/protocols/client/extensions-contract';
import { saveUserPlugin } from '../store';

export function buildGitLabCiPluginManifest(options?: {
  origin?: string;
  credentialRef?: string;
}): UserPluginManifest {
  const origin = options?.origin?.trim() || 'https://gitlab.com';
  return {
    schemaVersion: 1,
    kind: 'plugin',
    id: 'gitlab-ci',
    version: 1,
    enabled: true,
    tier: 'tier1_hot',
    title: 'GitLab CI Connector',
    description: 'Query pipelines and trigger idempotent retries via GitLab REST API with brokered credentials.',
    pluginRuntime: 'http_connector',
    allowedOrigins: [origin],
    credentialRef: options?.credentialRef?.trim() || 'cred-gitlab-api',
    authScheme: 'header',
    authHeaderName: 'PRIVATE-TOKEN',
    permissions: {
      storageScope: 'none',
      allowedCapabilities: [],
      allowNetwork: true,
    },
    actions: [
      {
        name: 'list_pipelines',
        description: 'List recent pipelines for a GitLab project',
        readOnly: true,
        inputSchema: {
          type: 'object',
          required: ['project_id'],
          properties: { project_id: { type: 'string' } },
        },
        httpEndpoint: {
          method: 'GET',
          pathTemplate: '/api/v4/projects/{project_id}/pipelines',
          scope: 'read',
          idempotent: true,
          allowedQueryKeys: ['status', 'ref', 'per_page'],
        },
      },
      {
        name: 'retry_pipeline',
        description: 'Retry failed jobs in a GitLab pipeline (requires idempotency key)',
        readOnly: false,
        inputSchema: {
          type: 'object',
          required: ['project_id', 'pipeline_id'],
          properties: {
            project_id: { type: 'string' },
            pipeline_id: { type: 'string' },
          },
        },
        httpEndpoint: {
          method: 'POST',
          pathTemplate: '/api/v4/projects/{project_id}/pipelines/{pipeline_id}/retry',
          scope: 'write',
          idempotent: true,
          requireIdempotencyKey: true,
        },
      },
    ],
    webhook: {
      signatureHeader: 'X-Forge-Signature-256',
      signatureAlgorithm: 'hmac-sha256',
      signaturePrefix: 'sha256=',
      timestampHeader: 'X-Forge-Timestamp',
      maxSkewSeconds: 300,
      allowedEventTypes: ['ci.pipeline.failed', 'ci.pipeline.succeeded'],
    },
    updatedAt: new Date().toISOString(),
  };
}

export function buildVercelDeployPluginManifest(options?: {
  origin?: string;
  credentialRef?: string;
}): UserPluginManifest {
  const origin = options?.origin?.trim() || 'https://api.vercel.com';
  return {
    schemaVersion: 1,
    kind: 'plugin',
    id: 'vercel-deploy',
    version: 1,
    enabled: true,
    tier: 'tier1_hot',
    title: 'Vercel Deploy Connector',
    description: 'Inspect Vercel deployments and trigger confirmed redeployments via brokered credentials.',
    pluginRuntime: 'http_connector',
    allowedOrigins: [origin],
    credentialRef: options?.credentialRef?.trim() || 'cred-vercel-api',
    authScheme: 'bearer',
    permissions: {
      storageScope: 'none',
      allowedCapabilities: [],
      allowNetwork: true,
    },
    actions: [
      {
        name: 'list_deployments',
        description: 'List recent Vercel deployments for a project',
        readOnly: true,
        inputSchema: { type: 'object', properties: {} },
        httpEndpoint: {
          method: 'GET',
          pathTemplate: '/v6/deployments',
          scope: 'read',
          idempotent: true,
          allowedQueryKeys: ['projectId', 'limit', 'state'],
        },
      },
      {
        name: 'trigger_redeploy',
        description: 'Create a new deployment (publish scope, requires human confirmation and idempotency key)',
        readOnly: false,
        inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
        httpEndpoint: {
          method: 'POST',
          pathTemplate: '/v13/deployments',
          scope: 'publish',
          idempotent: false,
          requireIdempotencyKey: true,
        },
      },
    ],
    webhook: {
      signatureHeader: 'X-Vercel-Signature',
      signatureAlgorithm: 'hmac-sha256',
      allowedEventTypes: ['deploy.succeeded', 'deploy.failed'],
    },
    updatedAt: new Date().toISOString(),
  };
}

export function installGitLabCiPluginPreset(
  controllerHome?: string,
  options?: { origin?: string; credentialRef?: string },
): { plugin: ExtensionRegistryEntry } {
  const plugin = saveUserPlugin(buildGitLabCiPluginManifest(options), controllerHome);
  return { plugin };
}

export function installVercelDeployPluginPreset(
  controllerHome?: string,
  options?: { origin?: string; credentialRef?: string },
): { plugin: ExtensionRegistryEntry } {
  const plugin = saveUserPlugin(buildVercelDeployPluginManifest(options), controllerHome);
  return { plugin };
}
