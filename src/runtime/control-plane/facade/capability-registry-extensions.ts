import { listExternalMcpServers } from '../../extensions/external-mcp-store';
import { getUserPlugin, listExtensions } from '../../extensions/store';
import type { CapabilityDescriptor } from './types';

export function externalConnectorCapabilityDescriptors(controllerHome?: string): CapabilityDescriptor[] {
  if (!controllerHome?.trim()) return [];
  const descriptors: CapabilityDescriptor[] = [];
  try {
    for (const server of listExternalMcpServers(controllerHome, { enabledOnly: true })) {
      descriptors.push({
        capabilityId: `mcp.${server.id}`,
        domain: 'plugin',
        group: 'plugin',
        operationClass: 'execute',
        risk: server.requireHumanConfirmationForMutations ? 'remote_write' : 'workspace_write',
        exposedVia: 'capability_execute',
        schemaExposure: 'plugin_manifest',
        summary: `External MCP (${server.transport}): ${server.title}. ${
          server.description ||
          'Discover tools via controller.extensions(list_mcp_tools) and call via controller.extensions(call_mcp_tool).'
        }`,
        semanticCapabilities: ['external_mcp', `mcp:${server.id}`],
      });
    }
  } catch {
    // Fail-soft when extensions storage is not initialized.
  }
  try {
    for (const entry of listExtensions(controllerHome)) {
      if (entry.kind !== 'plugin' || !entry.enabled) continue;
      const manifest = getUserPlugin(entry.id, controllerHome);
      if (!manifest?.enabled || manifest.pluginRuntime !== 'http_connector') continue;
      for (const action of manifest.actions) {
        const scope = action.httpEndpoint?.scope;
        const readOnly = action.readOnly || scope === 'read';
        descriptors.push({
          capabilityId: `connector.${manifest.id}.${action.name}`,
          domain: 'plugin',
          group: 'plugin',
          operationClass: readOnly ? 'read' : 'execute',
          risk: readOnly
            ? 'readonly'
            : scope === 'delete' || scope === 'payment'
              ? 'destructive_remote'
              : 'remote_write',
          exposedVia: 'capability_execute',
          schemaExposure: 'plugin_manifest',
          summary: `Connector ${manifest.title}: ${action.description || action.name}`,
          semanticCapabilities: ['declarative_connector', `connector:${manifest.id}`],
        });
      }
    }
  } catch {
    // Fail-soft when extensions storage is not initialized.
  }
  return descriptors;
}

export function getExternalConnectorCapabilitySchema(
  capabilityId: string,
  controllerHome?: string,
): Record<string, unknown> | undefined {
  if (!controllerHome?.trim()) return undefined;
  if (capabilityId.startsWith('mcp.')) {
    const serverId = capabilityId.slice('mcp.'.length);
    const server = listExternalMcpServers(controllerHome, { enabledOnly: true }).find((item) => item.id === serverId);
    if (!server) return undefined;
    return {
      capabilityId,
      connectorKind: 'external_mcp',
      serverId: server.id,
      title: server.title,
      ...(server.description ? { description: server.description } : {}),
      transport: server.transport,
      requireHumanConfirmationForMutations: server.requireHumanConfirmationForMutations,
      executeWith: 'capability_execute',
      targetCapabilityId: 'controller.extensions',
      actions: {
        list_mcp_tools: { readOnly: true, arguments: { id: server.id } },
        probe_mcp_server: { readOnly: true, arguments: { id: server.id } },
        call_mcp_tool: {
          readOnly: false,
          arguments: { id: server.id, toolName: '<tool_name>', arguments: {}, requestId: '<idempotency_id>' },
        },
      },
    };
  }
  if (capabilityId.startsWith('connector.')) {
    const rest = capabilityId.slice('connector.'.length);
    const dot = rest.indexOf('.');
    if (dot <= 0) return undefined;
    const pluginId = rest.slice(0, dot);
    const actionName = rest.slice(dot + 1);
    const manifest = getUserPlugin(pluginId, controllerHome);
    if (!manifest?.enabled || manifest.pluginRuntime !== 'http_connector') return undefined;
    const action = manifest.actions.find((item) => item.name === actionName);
    if (!action) return undefined;
    const readOnly = action.readOnly || action.httpEndpoint?.scope === 'read';
    return {
      capabilityId,
      connectorKind: 'declarative_connector',
      pluginId: manifest.id,
      title: manifest.title,
      actionName: action.name,
      description: action.description,
      readOnly,
      ...(action.httpEndpoint ? { httpEndpoint: action.httpEndpoint } : {}),
      ...(action.inputSchema ? { inputSchema: action.inputSchema } : {}),
      ...(action.outputSchema ? { outputSchema: action.outputSchema } : {}),
      executeWith: 'capability_execute',
      targetCapabilityId: 'controller.extensions',
      targetAction: readOnly ? 'query_plugin' : 'invoke_plugin',
    };
  }
  return undefined;
}
