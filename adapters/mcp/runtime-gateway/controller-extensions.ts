import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import {
  createUserPluginScaffold,
  type ComponentManifest,
  type ExtensionBackupMode,
  type ExtensionKind,
  type SubsystemManifest,
  type UserPluginManifest,
  type UserPluginRuntimeKind,
} from '../../../packages/protocols/client/extensions-contract';
import {
  assertSubsystemCapabilityAllowed,
  assertSubsystemNetworkAllowed,
  callExternalMcpTool,
  exportExtensionBackup,
  getBotToolDescriptors,
  getComponent,
  getSubsystem,
  getSubsystemUiFile,
  getUserPlugin,
  importExtensionBackup,
  invokeBotExtensionTool,
  invokeSubsystemAction,
  invokeSubsystemActionAsync,
  invokeUserPluginAction,
  listExtensions,
  listExternalMcpServers,
  listExternalMcpTools,
  pinComponentAsSubsystem,
  probeExternalMcpServer,
  listUnifiedExtensionServiceStatuses,
  removeExternalMcpServer,
  revokeSubsystemCapabilities,
  rollbackComponentVersion,
  rollbackSubsystemVersion,
  rollbackUserPluginVersion,
  saveComponent,
  saveSubsystem,
  saveUserPlugin,
  setExternalMcpServerEnabled,
  suggestPrivateComponent,
  setExtensionEnabled,
  uninstallExtension,
  upsertExternalMcpServer,
  verifyAndIngestUserPluginWebhook,
  type SubsystemExternalExecutionDeps,
} from '../../../src/runtime/extensions';
import type { HttpConnectorFetch } from '../../../src/runtime/plugins/http-api-connector';
import type { CredentialChallengeState } from '../../../src/runtime/safe-tooling/brokered-connection-authorization';
import { listCanonicalPluginCapabilityAuthorizations } from '../../../src/runtime/plugins/capability-authorization-grants';
import { listExternalPluginRegistrations } from '../../../src/runtime/plugins/external-registration';
import { projectClientSettingsServiceGroups } from '../../../src/runtime/control-plane/facade/client-settings-services';
import { result } from './result-adapter';

export interface ControllerExtensionsRuntimeDeps {
  resolveSecret?: (credentialRef: string) => Promise<string> | string;
  resolveWebhookSecret?: (pluginId: string) => Promise<string> | string;
  fetchImpl?: HttpConnectorFetch;
  subsystemDeps?: SubsystemExternalExecutionDeps;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseActionParams(value: unknown): unknown[] | Record<string, unknown> {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return value as Record<string, unknown>;
  return [];
}

export function executeControllerExtensionsAction(
  controllerHome: string,
  action: string,
  input: Record<string, unknown>,
): CallToolResult {
  switch (action) {
    case 'catalog': {
      if (input.componentPreviewRequest !== undefined) {
        const origin = asObject(input.componentPreviewRequest);
        // Exact native preview metadata, not the underlying result or permissions.
        const suggestion =
          origin.structuredBlockKind === 'forge-component-object' &&
          typeof origin.messageId === 'string' &&
          typeof origin.blockIndex === 'number' &&
          typeof origin.componentId === 'string' &&
          origin.componentId !== 'declarative_json'
            ? suggestPrivateComponent(
                {
                  messageId: origin.messageId,
                  blockIndex: origin.blockIndex,
                  componentId: origin.componentId,
                  // Native checks and parses its own finalized message; no model props cross IPC.
                  props: { synthetic: true },
                  catalogState: 'no-match',
                },
                controllerHome,
              )
            : undefined;
        return result({ componentSuggestion: suggestion ?? null });
      }
      const entries = listExtensions(controllerHome);
      const components = entries
        .filter((item) => item.kind === 'component')
        .map((item) => getComponent(item.id, controllerHome))
        .filter((item): item is ComponentManifest => Boolean(item));
      const subsystems = entries
        .filter((item) => item.kind === 'subsystem')
        .map((item) => getSubsystem(item.id, controllerHome))
        .filter((item): item is SubsystemManifest => Boolean(item));
      const userPlugins = entries
        .filter((item) => item.kind === 'plugin')
        .map((item) => getUserPlugin(item.id, controllerHome))
        .filter((item): item is UserPluginManifest => Boolean(item));
      const now = Date.now();
      let installedPlugins: Array<{
        pluginId: string;
        name: string;
        version: string;
        enabled: boolean;
        transportKind: string;
        authorizationCount: number;
        authorizationExpiresAt?: string;
      }> = [];
      try {
        const activeGrants = listCanonicalPluginCapabilityAuthorizations(controllerHome).filter(
          (grant) => !grant.revokedAt && Date.parse(grant.expiresAt) > now,
        );
        installedPlugins = listExternalPluginRegistrations(controllerHome).map((reg) => {
          const grants = activeGrants.filter((grant) => grant.pluginId === reg.pluginId);
          const expiresAt = grants
            .map((grant) => grant.expiresAt)
            .sort()
            .at(-1);
          return {
            pluginId: reg.pluginId,
            name: reg.displayName ?? reg.pluginId,
            version: reg.pluginVersion,
            enabled: reg.enabled,
            transportKind: reg.transport.kind,
            authorizationCount: grants.length,
            ...(expiresAt ? { authorizationExpiresAt: expiresAt } : {}),
          };
        });
      } catch {
        installedPlugins = [];
      }
      return result({
        entries,
        components,
        subsystems,
        userPlugins,
        installedPlugins,
        externalMcpServers: listExternalMcpServers(controllerHome),
        extensionStatuses: listUnifiedExtensionServiceStatuses(controllerHome),
        serviceGroups: projectClientSettingsServiceGroups(controllerHome),
        botTools: getBotToolDescriptors(controllerHome),
      });
    }
    case 'service_groups': {
      return result({ ...projectClientSettingsServiceGroups(controllerHome) });
    }
    case 'extension_status': {
      const filterKind =
        input.kind === 'component' || input.kind === 'subsystem' || input.kind === 'plugin'
          ? (input.kind as ExtensionKind)
          : undefined;
      const filterId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : undefined;
      return result({
        statuses: listUnifiedExtensionServiceStatuses(
          controllerHome,
          filterKind || filterId ? { kind: filterKind, id: filterId } : undefined,
        ),
      });
    }
    case 'get_subsystem_ui': {
      const id = String(input.id ?? input.extensionId ?? '').trim();
      const relativePath = typeof input.relativePath === 'string' ? input.relativePath : undefined;
      return result(getSubsystemUiFile(id, relativePath, controllerHome));
    }
    case 'query_subsystem': {
      const id = String(input.id ?? input.extensionId ?? '').trim();
      const actionName = String(input.actionName ?? input.action ?? '').trim();
      const params = parseActionParams(input.params);
      return result({
        id,
        actionName,
        data: invokeSubsystemAction(id, actionName, params, controllerHome, { requireReadOnly: true }),
      });
    }
    case 'invoke_subsystem': {
      const id = String(input.id ?? input.extensionId ?? '').trim();
      const actionName = String(input.actionName ?? input.action ?? '').trim();
      const params = parseActionParams(input.params);
      return result({
        id,
        actionName,
        data: invokeSubsystemAction(id, actionName, params, controllerHome),
      });
    }
    case 'install_preset': {
      const presetId = String(input.presetId ?? '').trim();
      return result(
        {
          error: {
            code: 'EXTENSION_PRESET_UNSUPPORTED',
            message: `Unsupported extension preset: ${presetId || '<empty>'}. Install independent extensions via save_subsystem, save_component, save_user_plugin, or import_backup.`,
          },
        },
        true,
      );
    }
    case 'save_component': {
      const manifest = asObject(input.manifest) as unknown as ComponentManifest;
      const expectedActiveVersion =
        typeof input.expectedActiveVersion === 'number' ? input.expectedActiveVersion : undefined;
      return result({
        entry: saveComponent(
          manifest,
          controllerHome,
          expectedActiveVersion !== undefined ? { expectedActiveVersion } : undefined,
        ),
      });
    }
    case 'save_subsystem': {
      const manifest = asObject(input.manifest) as unknown as SubsystemManifest;
      const uiFiles =
        input.uiFiles && typeof input.uiFiles === 'object' && !Array.isArray(input.uiFiles)
          ? (input.uiFiles as Record<string, string>)
          : undefined;
      const expectedActiveVersion =
        typeof input.expectedActiveVersion === 'number' ? input.expectedActiveVersion : undefined;
      return result(
        saveSubsystem(
          manifest,
          uiFiles,
          controllerHome,
          expectedActiveVersion !== undefined ? { expectedActiveVersion } : undefined,
        ),
      );
    }
    case 'pin_component_as_subsystem': {
      const componentId = String(input.componentId ?? input.id ?? '').trim();
      const subsystemId = typeof input.subsystemId === 'string' ? input.subsystemId : undefined;
      const title = typeof input.title === 'string' ? input.title : undefined;
      const allowedCapabilities = Array.isArray(input.allowedCapabilities)
        ? input.allowedCapabilities.filter((item): item is string => typeof item === 'string')
        : undefined;
      return result(pinComponentAsSubsystem({ componentId, subsystemId, title, allowedCapabilities }, controllerHome));
    }
    case 'scaffold_plugin': {
      const id = String(input.id ?? '').trim();
      const title = String(input.title ?? '').trim();
      const description = typeof input.description === 'string' ? input.description : undefined;
      const pluginRuntime =
        input.pluginRuntime === 'http_connector' ||
        input.pluginRuntime === 'external_socket' ||
        input.pluginRuntime === 'local_script'
          ? (input.pluginRuntime as UserPluginRuntimeKind)
          : undefined;
      const allowedOrigins = Array.isArray(input.allowedOrigins)
        ? input.allowedOrigins.filter((item): item is string => typeof item === 'string')
        : undefined;
      const credentialRef = typeof input.credentialRef === 'string' ? input.credentialRef : undefined;
      return result({
        manifest: createUserPluginScaffold({
          id,
          title,
          description,
          pluginRuntime,
          allowedOrigins,
          credentialRef,
        }),
      });
    }
    case 'save_plugin': {
      const manifest = asObject(input.manifest) as unknown as UserPluginManifest;
      const expectedActiveVersion =
        typeof input.expectedActiveVersion === 'number' ? input.expectedActiveVersion : undefined;
      return result({
        entry: saveUserPlugin(
          manifest,
          controllerHome,
          expectedActiveVersion !== undefined ? { expectedActiveVersion } : undefined,
        ),
      });
    }
    case 'check_subsystem_permission': {
      const id = String(input.id ?? input.extensionId ?? '').trim();
      const capabilityId = typeof input.capabilityId === 'string' ? input.capabilityId.trim() : '';
      const requireNetwork = input.requireNetwork === true;
      if (capabilityId) assertSubsystemCapabilityAllowed(id, capabilityId, controllerHome);
      if (requireNetwork) assertSubsystemNetworkAllowed(id, controllerHome);
      return result({ ok: true, id, ...(capabilityId ? { capabilityId } : {}), requireNetwork });
    }
    case 'set_enabled': {
      const kind = String(input.kind ?? '') as ExtensionKind;
      const id = String(input.id ?? '').trim();
      const enabled = Boolean(input.enabled);
      return result({ entry: setExtensionEnabled(kind, id, enabled, controllerHome) });
    }
    case 'rollback_component': {
      const id = String(input.id ?? '').trim();
      const targetVersion = Number(input.targetVersion);
      return result({
        manifest: rollbackComponentVersion(id, targetVersion, controllerHome),
      });
    }
    case 'rollback_subsystem': {
      const id = String(input.id ?? '').trim();
      const targetVersion = Number(input.targetVersion);
      return result({
        manifest: rollbackSubsystemVersion(id, targetVersion, controllerHome),
      });
    }
    case 'rollback_plugin': {
      const id = String(input.id ?? '').trim();
      const targetVersion = Number(input.targetVersion);
      return result({
        manifest: rollbackUserPluginVersion(id, targetVersion, controllerHome),
      });
    }
    case 'revoke_subsystem_capabilities': {
      const id = String(input.id ?? '').trim();
      const capabilities = Array.isArray(input.capabilities)
        ? input.capabilities.filter((item): item is string => typeof item === 'string')
        : [];
      return result({
        manifest: revokeSubsystemCapabilities(id, capabilities, controllerHome),
      });
    }
    case 'uninstall_extension': {
      const kind = String(input.kind ?? '') as ExtensionKind;
      const id = String(input.id ?? '').trim();
      const retainData = input.retainData === true;
      return result(uninstallExtension(kind, id, controllerHome, { retainData }));
    }
    case 'export_backup': {
      const mode = (input.mode === 'design_only' ? 'design_only' : 'full_backup') as ExtensionBackupMode;
      const outputDir =
        typeof input.outputDir === 'string' && input.outputDir.trim() ? input.outputDir.trim() : undefined;
      const filterKind =
        input.kind === 'component' || input.kind === 'subsystem' || input.kind === 'plugin'
          ? (input.kind as ExtensionKind)
          : undefined;
      const filterId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : undefined;
      const filter = filterKind && filterId ? { kind: filterKind, id: filterId } : undefined;
      return result(exportExtensionBackup({ mode, outputDir, controllerHome, filter }));
    }
    case 'import_backup': {
      const bundleDir = String(input.bundleDir ?? '').trim();
      return result(importExtensionBackup({ bundleDir, controllerHome }));
    }
    case 'list_mcp_servers': {
      const enabledOnly = input.enabledOnly === true;
      return result({ servers: listExternalMcpServers(controllerHome, { enabledOnly }) });
    }
    case 'upsert_mcp_server': {
      const raw =
        input.server && typeof input.server === 'object' && !Array.isArray(input.server)
          ? (input.server as Record<string, unknown>)
          : input;
      const transport = raw.transport === 'stdio' ? 'stdio' : 'http';
      const server = upsertExternalMcpServer(
        {
          id: String(raw.id ?? ''),
          title: String(raw.title ?? raw.id ?? ''),
          description: typeof raw.description === 'string' ? raw.description : undefined,
          enabled: raw.enabled !== false,
          transport,
          url: typeof raw.url === 'string' ? raw.url : undefined,
          bearerTokenEnvVar: typeof raw.bearerTokenEnvVar === 'string' ? raw.bearerTokenEnvVar : undefined,
          bearerTokenFile:
            raw.bearerTokenFile && typeof raw.bearerTokenFile === 'object' && !Array.isArray(raw.bearerTokenFile)
              ? {
                  path: String((raw.bearerTokenFile as Record<string, unknown>).path ?? ''),
                  jsonKey:
                    typeof (raw.bearerTokenFile as Record<string, unknown>).jsonKey === 'string'
                      ? ((raw.bearerTokenFile as Record<string, unknown>).jsonKey as string)
                      : undefined,
                }
              : undefined,
          headers: asStringRecord(raw.headers),
          oauthSupported: typeof raw.oauthSupported === 'boolean' ? raw.oauthSupported : undefined,
          command: typeof raw.command === 'string' ? raw.command : undefined,
          args: Array.isArray(raw.args)
            ? raw.args.filter((item): item is string => typeof item === 'string')
            : undefined,
          envKeys: Array.isArray(raw.envKeys)
            ? raw.envKeys.filter((item): item is string => typeof item === 'string')
            : undefined,
          requireHumanConfirmationForMutations: raw.requireHumanConfirmationForMutations !== false,
        },
        controllerHome,
      );
      return result({ server });
    }
    case 'set_mcp_server_enabled': {
      const id = String(input.id ?? '').trim();
      const enabled = Boolean(input.enabled);
      return result({ server: setExternalMcpServerEnabled(id, enabled, controllerHome) });
    }
    case 'remove_mcp_server': {
      const id = String(input.id ?? '').trim();
      return result(removeExternalMcpServer(id, controllerHome));
    }
    default:
      return result(
        {
          error: {
            code: 'CORE_CAPABILITY_ACTION_UNSUPPORTED',
            message: `Unsupported controller.extensions action: ${action || '<empty>'}`,
          },
        },
        true,
      );
  }
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function asQueryRecord(value: unknown): Record<string, string | number | boolean | undefined> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string | number | boolean | undefined> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === undefined) {
      out[k] = v;
    }
  }
  return out;
}

export async function executeControllerExtensionsActionAsync(
  controllerHome: string,
  action: string,
  input: Record<string, unknown>,
  deps?: ControllerExtensionsRuntimeDeps,
): Promise<CallToolResult> {
  if (action === 'probe_mcp_server') {
    const id = String(input.id ?? input.serverId ?? '').trim();
    const timeoutMs = typeof input.timeoutMs === 'number' ? input.timeoutMs : undefined;
    const outcome = await probeExternalMcpServer(id, controllerHome, { timeoutMs });
    return result(outcome as unknown as Record<string, unknown>);
  }
  if (action === 'list_mcp_tools') {
    const id = String(input.id ?? input.serverId ?? '').trim();
    const filter = typeof input.filter === 'string' ? input.filter : undefined;
    const limit = typeof input.limit === 'number' ? input.limit : undefined;
    const timeoutMs = typeof input.timeoutMs === 'number' ? input.timeoutMs : undefined;
    const outcome = await listExternalMcpTools(id, controllerHome, { filter, limit, timeoutMs });
    return result(outcome as unknown as Record<string, unknown>);
  }
  if (action === 'call_mcp_tool') {
    const id = String(input.id ?? input.serverId ?? '').trim();
    const toolName = String(input.toolName ?? input.tool ?? '').trim();
    const toolArgs = asObject(input.arguments ?? input.params);
    const timeoutMs = typeof input.timeoutMs === 'number' ? input.timeoutMs : undefined;
    const repoId =
      typeof input.repoId === 'string' && input.repoId.trim()
        ? input.repoId.trim()
        : typeof input.repo_id === 'string' && input.repo_id.trim()
          ? input.repo_id.trim()
          : undefined;
    const requestId =
      typeof input.requestId === 'string' && input.requestId.trim()
        ? input.requestId.trim()
        : typeof input.request_id === 'string' && input.request_id.trim()
          ? input.request_id.trim()
          : undefined;
    const outcome = await callExternalMcpTool({
      id,
      toolName,
      arguments: toolArgs,
      humanApprovalConfirmed: input.humanApprovalConfirmed === true,
      controllerHome,
      ...(repoId ? { repoId } : {}),
      ...(requestId ? { requestId } : {}),
      timeoutMs,
    });
    return result(outcome as unknown as Record<string, unknown>, outcome.isError);
  }
  if (action === 'ingest_plugin_webhook') {
    const id = String(input.id ?? input.extensionId ?? '').trim();
    const eventType = String(input.eventType ?? '').trim();
    const rawBody = typeof input.rawBody === 'string' ? input.rawBody : JSON.stringify(input.body ?? {});
    const headers = asStringRecord(input.headers) ?? {};
    const signingSecret = deps?.resolveWebhookSecret
      ? await deps.resolveWebhookSecret(id)
      : typeof input.signingSecret === 'string'
        ? input.signingSecret
        : '';
    const outcome = await verifyAndIngestUserPluginWebhook({
      id,
      controllerHome,
      eventType,
      rawBody,
      headers,
      signingSecret,
      deliveryId: typeof input.deliveryId === 'string' ? input.deliveryId : undefined,
      subjectKind: typeof input.subjectKind === 'string' ? input.subjectKind : undefined,
      subjectId: typeof input.subjectId === 'string' ? input.subjectId : undefined,
      receivedAt: typeof input.receivedAt === 'string' ? input.receivedAt : undefined,
      nowMs: typeof input.nowMs === 'number' ? input.nowMs : undefined,
    });
    return result(outcome as unknown as Record<string, unknown>);
  }
  if (action === 'query_subsystem' || action === 'invoke_subsystem') {
    const id = String(input.id ?? input.extensionId ?? '').trim();
    const actionName = String(input.actionName ?? input.action ?? '').trim();
    const params = parseActionParams(input.params);
    const repoId =
      typeof input.repoId === 'string' && input.repoId.trim()
        ? input.repoId.trim()
        : typeof input.repo_id === 'string' && input.repo_id.trim()
          ? input.repo_id.trim()
          : undefined;
    const requestId =
      typeof input.requestId === 'string' && input.requestId.trim()
        ? input.requestId.trim()
        : typeof input.request_id === 'string' && input.request_id.trim()
          ? input.request_id.trim()
          : undefined;
    const data = await invokeSubsystemActionAsync(id, actionName, params, controllerHome, {
      requireReadOnly: action === 'query_subsystem',
      ...(repoId ? { repoId } : {}),
      ...(requestId ? { requestId } : {}),
      deps: deps?.subsystemDeps,
    });
    return result({ id, actionName, data });
  }
  if (action === 'query_bot_tool' || action === 'invoke_bot_tool') {
    const toolName = String(input.toolName ?? input.tool ?? '').trim();
    const repoId =
      typeof input.repoId === 'string' && input.repoId.trim()
        ? input.repoId.trim()
        : typeof input.repo_id === 'string' && input.repo_id.trim()
          ? input.repo_id.trim()
          : undefined;
    const requestId =
      typeof input.requestId === 'string' && input.requestId.trim()
        ? input.requestId.trim()
        : typeof input.request_id === 'string' && input.request_id.trim()
          ? input.request_id.trim()
          : undefined;
    const challengeState =
      input.challengeState === 'none' ||
      input.challengeState === 'mfa_required' ||
      input.challengeState === 'captcha_required'
        ? (input.challengeState as CredentialChallengeState)
        : undefined;
    const invocation = await invokeBotExtensionTool({
      toolName,
      controllerHome,
      ...(repoId ? { repoId } : {}),
      ...(requestId ? { requestId } : {}),
      params: input.params !== undefined ? parseActionParams(input.params) : undefined,
      baseOrigin: typeof input.baseOrigin === 'string' ? input.baseOrigin : undefined,
      pathParams: asStringRecord(input.pathParams),
      query: asQueryRecord(input.query),
      headers: asStringRecord(input.headers),
      body: input.body,
      idempotencyKey: typeof input.idempotencyKey === 'string' ? input.idempotencyKey : undefined,
      requireReadOnly: action === 'query_bot_tool',
      executionNodeId: typeof input.executionNodeId === 'string' ? input.executionNodeId : undefined,
      account: typeof input.account === 'string' ? input.account : undefined,
      humanApprovalConfirmed: input.humanApprovalConfirmed === true,
      challengeState,
      resolveSecret: deps?.resolveSecret,
      fetchImpl: deps?.fetchImpl,
      subsystemDeps: deps?.subsystemDeps,
    });
    return result(invocation as unknown as Record<string, unknown>);
  }
  if (action === 'query_plugin' || action === 'invoke_plugin') {
    const id = String(input.id ?? input.extensionId ?? '').trim();
    const actionName = String(input.actionName ?? input.action ?? '').trim();
    const repoId =
      typeof input.repoId === 'string' && input.repoId.trim()
        ? input.repoId.trim()
        : typeof input.repo_id === 'string' && input.repo_id.trim()
          ? input.repo_id.trim()
          : undefined;
    const requestId =
      typeof input.requestId === 'string' && input.requestId.trim()
        ? input.requestId.trim()
        : typeof input.request_id === 'string' && input.request_id.trim()
          ? input.request_id.trim()
          : undefined;
    const manifest = getUserPlugin(id, controllerHome);
    const credRef = manifest?.credentialRef?.trim();
    const resolveSecret = credRef && deps?.resolveSecret ? () => deps.resolveSecret!(credRef) : undefined;
    const challengeState =
      input.challengeState === 'none' ||
      input.challengeState === 'mfa_required' ||
      input.challengeState === 'captcha_required'
        ? (input.challengeState as CredentialChallengeState)
        : undefined;
    const invocation = await invokeUserPluginAction({
      id,
      actionName,
      controllerHome,
      ...(repoId ? { repoId } : {}),
      ...(requestId ? { requestId } : {}),
      baseOrigin: typeof input.baseOrigin === 'string' ? input.baseOrigin : undefined,
      pathParams: asStringRecord(input.pathParams),
      query: asQueryRecord(input.query),
      headers: asStringRecord(input.headers),
      body: input.body,
      idempotencyKey: typeof input.idempotencyKey === 'string' ? input.idempotencyKey : undefined,
      requireReadOnly: action === 'query_plugin',
      executionNodeId: typeof input.executionNodeId === 'string' ? input.executionNodeId : undefined,
      account: typeof input.account === 'string' ? input.account : undefined,
      humanApprovalConfirmed: input.humanApprovalConfirmed === true,
      challengeState,
      resolveSecret,
      fetchImpl: deps?.fetchImpl,
    });
    return result(invocation as unknown as Record<string, unknown>);
  }
  return executeControllerExtensionsAction(controllerHome, action, input);
}
