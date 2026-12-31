import { browserPluginAdapter } from './browser-registration';
import { computerPluginAdapter } from './computer-registration';
import { githubPluginAdapter } from './github-adapter';
import { gmailPluginAdapter } from './gmail-adapter';
import { iosPluginAdapter } from './ios-adapter';
import { localSystemPluginAdapter } from './local-system-adapter';
import { mailPluginAdapter } from './mail/mail-adapter';
import type { AssistantPluginAdapter } from './types';

export type PluginArchitectureLayer = 'driver' | 'retained_core' | 'external_connector' | 'management';

/**
 * Layer 1: Native OS & Device Drivers requiring local host permissions,
 * desktop IPC, browser automation, or hardware/simulator leases.
 */
export const OS_DEVICE_DRIVERS: readonly AssistantPluginAdapter[] = [
  computerPluginAdapter,
  browserPluginAdapter,
  iosPluginAdapter,
  localSystemPluginAdapter,
];

/**
 * Explicitly retained built-in communication & repository adapters.
 * Other SaaS integrations live externally via Standard MCP, Declarative HTTP
 * Connectors, or standalone imported bundles (e.g. forge-plugins).
 */
export const RETAINED_CORE_COMMUNICATION_ADAPTERS: readonly AssistantPluginAdapter[] = [
  githubPluginAdapter,
  gmailPluginAdapter,
  mailPluginAdapter,
];

const OS_DRIVER_IDS = new Set(OS_DEVICE_DRIVERS.map((adapter) => adapter.pluginId));
const RETAINED_CORE_IDS = new Set(RETAINED_CORE_COMMUNICATION_ADAPTERS.map((adapter) => adapter.pluginId));

export function classifyPluginArchitectureLayer(pluginId: string): PluginArchitectureLayer {
  const normalized = pluginId.trim();
  if (normalized === 'plugin_management') return 'management';
  if (OS_DRIVER_IDS.has(normalized)) return 'driver';
  if (RETAINED_CORE_IDS.has(normalized)) return 'retained_core';
  return 'external_connector';
}
