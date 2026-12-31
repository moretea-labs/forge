import type { UserPluginManifest } from '../../../packages/protocols/client/extensions-contract';
import {
  executeBrokeredHttpApiConnector,
  executeHttpApiConnector,
  type HttpApiConnectorConfig,
  type HttpConnectorExecutionResult,
  type HttpConnectorFetch,
} from '../plugins/http-api-connector';
import type {
  BrokeredCredentialExecutionResult,
  CredentialBusinessScope,
  CredentialChallengeState,
} from '../safe-tooling/brokered-connection-authorization';
import { executeGovernedEffect, type EffectClass } from '../effects/broker';
import { getUserPlugin, validateSubsystemActionOutput } from './store';

const VALID_BUSINESS_SCOPES = new Set<CredentialBusinessScope>([
  'read',
  'draft',
  'write',
  'publish',
  'delete',
  'payment',
]);

export interface InvokeUserPluginActionInput {
  id: string;
  actionName: string;
  controllerHome?: string;
  repoId?: string;
  requestId?: string;
  baseOrigin?: string;
  pathParams?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  body?: unknown;
  idempotencyKey?: string;
  requireReadOnly?: boolean;
  executionNodeId?: string;
  account?: string;
  humanApprovalConfirmed?: boolean;
  challengeState?: CredentialChallengeState;
  resolveSecret?: () => Promise<string> | string;
  fetchImpl?: HttpConnectorFetch;
}

export interface InvokeUserPluginActionResult {
  id: string;
  actionName: string;
  pluginRuntime: 'http_connector';
  brokered: boolean;
  data: HttpConnectorExecutionResult;
  receipt?: BrokeredCredentialExecutionResult<HttpConnectorExecutionResult>['receipt'];
  effectReceiptId?: string;
  replayed?: boolean;
}

function buildConnectorConfigForAction(
  manifest: UserPluginManifest,
  actionName: string,
  scope: CredentialBusinessScope,
): HttpApiConnectorConfig {
  const action = manifest.actions.find((item) => item.name === actionName);
  if (!action?.httpEndpoint) {
    throw new Error(`USER_PLUGIN_HTTP_ENDPOINT_MISSING: ${manifest.id}.${actionName}`);
  }
  const ep = action.httpEndpoint;
  return {
    connectorId: `plugin:${manifest.id}`,
    displayName: manifest.title,
    kind: 'rest',
    allowedOrigins: manifest.allowedOrigins ?? [],
    endpoints: {
      [action.name]: {
        id: action.name,
        method: ep.method,
        pathTemplate: ep.pathTemplate,
        scope,
        idempotent: ep.idempotent,
        ...(ep.requireIdempotencyKey !== undefined ? { requireIdempotencyKey: ep.requireIdempotencyKey } : {}),
        ...(ep.allowedQueryKeys ? { allowedQueryKeys: ep.allowedQueryKeys } : {}),
        ...(ep.maxResponseBytes !== undefined ? { maxResponseBytes: ep.maxResponseBytes } : {}),
        ...(ep.timeoutMs !== undefined ? { timeoutMs: ep.timeoutMs } : {}),
        description: action.description,
        inputSchema: action.inputSchema,
      },
    },
  };
}

export async function invokeUserPluginAction(
  input: InvokeUserPluginActionInput,
): Promise<InvokeUserPluginActionResult> {
  const manifest = getUserPlugin(input.id, input.controllerHome);
  if (!manifest?.enabled) {
    throw new Error(`USER_PLUGIN_UNAVAILABLE: ${input.id}`);
  }
  if (!manifest.permissions.allowNetwork) {
    throw new Error(`USER_PLUGIN_NETWORK_PERMISSION_DENIED: ${input.id}`);
  }
  if (manifest.pluginRuntime !== 'http_connector') {
    throw new Error(
      `USER_PLUGIN_RUNTIME_EXECUTION_UNSUPPORTED: ${input.id} (${manifest.pluginRuntime})`,
    );
  }
  const action = manifest.actions.find((item) => item.name === input.actionName);
  if (!action) {
    throw new Error(`USER_PLUGIN_ACTION_NOT_FOUND: ${input.id}.${input.actionName}`);
  }
  if (input.requireReadOnly && !action.readOnly) {
    throw new Error(`USER_PLUGIN_ACTION_NOT_READONLY: ${input.id}.${input.actionName}`);
  }
  const ep = action.httpEndpoint;
  if (!ep) {
    throw new Error(`USER_PLUGIN_HTTP_ENDPOINT_MISSING: ${input.id}.${input.actionName}`);
  }
  if (!VALID_BUSINESS_SCOPES.has(ep.scope as CredentialBusinessScope)) {
    throw new Error(`USER_PLUGIN_INVALID_BUSINESS_SCOPE: ${input.id}.${input.actionName} (${ep.scope})`);
  }
  const scope = ep.scope as CredentialBusinessScope;
  const baseOrigin = input.baseOrigin?.trim() || manifest.allowedOrigins?.[0] || '';
  if (!baseOrigin) {
    throw new Error(`USER_PLUGIN_ALLOWED_ORIGINS_REQUIRED: ${input.id}`);
  }

  const config = buildConnectorConfigForAction(manifest, action.name, scope);
  const isReadOnly = action.readOnly || scope === 'read';
  const effectClass: EffectClass = isReadOnly
    ? 'readonly'
    : scope === 'delete' || scope === 'payment'
      ? 'destructive'
      : 'remote_write';
  const effectiveRequestId = input.requestId?.trim() || input.idempotencyKey?.trim() || undefined;

  const governed = await executeGovernedEffect({
    controllerHome: input.controllerHome,
    repoId: input.repoId,
    providerKind: 'declarative_connector',
    providerId: manifest.id,
    actionId: action.name,
    requestId: effectiveRequestId,
    readOnly: isReadOnly,
    effectClass,
    requireHumanConfirmation: false,
    humanApprovalConfirmed: input.humanApprovalConfirmed,
    argumentsSummary: {
      baseOrigin,
      pathParams: input.pathParams,
      query: input.query,
      body: input.body,
    },
    origin: { surface: 'declarative_connector', actor: manifest.id, correlationId: effectiveRequestId },
    execute: async () => {
      if (manifest.credentialRef?.trim()) {
        if (!input.controllerHome?.trim()) {
          throw new Error(`USER_PLUGIN_CONTROLLER_HOME_REQUIRED: ${input.id}`);
        }
        if (!input.resolveSecret) {
          throw new Error(`USER_PLUGIN_CREDENTIAL_RESOLVER_REQUIRED: ${input.id} (${manifest.credentialRef})`);
        }
        const brokered = await executeBrokeredHttpApiConnector(config, {
          controllerHome: input.controllerHome,
          credentialRef: manifest.credentialRef,
          executionNodeId: input.executionNodeId?.trim() || 'controller-local',
          account: input.account,
          authScheme: manifest.authScheme ?? 'bearer',
          authHeaderName: manifest.authHeaderName,
          challengeState: input.challengeState,
          humanApprovalConfirmed: input.humanApprovalConfirmed,
          resolveSecret: input.resolveSecret,
          endpointId: action.name,
          baseOrigin,
          pathParams: input.pathParams,
          query: input.query,
          headers: input.headers,
          body: input.body,
          idempotencyKey: input.idempotencyKey,
          fetchImpl: input.fetchImpl,
        });
        if (action.outputSchema) {
          validateSubsystemActionOutput(manifest.id, action.name, action.outputSchema, brokered.result.bodyJson);
        }
        return {
          brokered: true as const,
          data: brokered.result,
          receipt: brokered.receipt,
        };
      }

      const data = await executeHttpApiConnector(config, {
        endpointId: action.name,
        baseOrigin,
        pathParams: input.pathParams,
        query: input.query,
        headers: input.headers,
        body: input.body,
        idempotencyKey: input.idempotencyKey,
        grantedScopes: [scope],
        explicitConfirmation: input.humanApprovalConfirmed,
        fetchImpl: input.fetchImpl,
      });
      if (action.outputSchema) {
        validateSubsystemActionOutput(manifest.id, action.name, action.outputSchema, data.bodyJson);
      }
      return {
        brokered: false as const,
        data,
      };
    },
  });

  return {
    id: manifest.id,
    actionName: action.name,
    pluginRuntime: 'http_connector',
    brokered: governed.data.brokered,
    data: governed.data.data,
    ...(governed.data.receipt ? { receipt: governed.data.receipt } : {}),
    ...(governed.receiptId ? { effectReceiptId: governed.receiptId } : {}),
    ...(governed.replayed ? { replayed: true } : {}),
  };
}
