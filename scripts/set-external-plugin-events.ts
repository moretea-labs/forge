#!/usr/bin/env bun
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  getExternalPluginRegistration,
  installExternalPluginRegistration,
  type ExternalPluginEventSourceDeclaration,
} from '../src/runtime/plugins/external-registration';

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1]?.trim();
  if (!value || value.startsWith('--')) {
    throw new Error(`EXTERNAL_PLUGIN_EVENTS_ARGUMENT_MISSING: ${name}`);
  }
  return value;
}

function usage(): never {
  throw new Error(
    'Usage: bun scripts/set-external-plugin-events.ts --plugin-id <id> --events-json \'[{"source":"acme.sensor","eventTypes":["sensor.updated"]}]\' [--controller-home <path>] [--expected-revision N]',
  );
}

const pluginId = argument('--plugin-id');
const eventsJson = argument('--events-json');
if (!pluginId || !eventsJson) usage();

const controllerHome =
  argument('--controller-home') ??
  process.env.FORGE_CONTROLLER_HOME?.trim() ??
  join(homedir(), '.forge', 'controller');

const expectedRevisionRaw = argument('--expected-revision');
const expectedRevision = expectedRevisionRaw === undefined ? undefined : Number(expectedRevisionRaw);
if (expectedRevisionRaw !== undefined && (!Number.isInteger(expectedRevision) || Number(expectedRevision) < 1)) {
  throw new Error('EXTERNAL_PLUGIN_EVENTS_EXPECTED_REVISION_INVALID');
}

const parsed = JSON.parse(eventsJson) as unknown;
if (!Array.isArray(parsed)) {
  throw new Error('EXTERNAL_PLUGIN_EVENTS_INVALID: --events-json must be a JSON array');
}
const events = parsed as ExternalPluginEventSourceDeclaration[];

const existing = getExternalPluginRegistration(controllerHome, pluginId);
if (!existing) {
  throw new Error(`EXTERNAL_PLUGIN_REGISTRATION_NOT_FOUND: ${pluginId}`);
}

const updated = installExternalPluginRegistration(
  controllerHome,
  {
    pluginId: existing.pluginId,
    providerPluginId: existing.providerPluginId,
    displayName: existing.displayName,
    provider: existing.provider,
    pluginVersion: existing.pluginVersion,
    protocolVersion: existing.protocolVersion,
    scope: existing.scope,
    enabled: existing.enabled,
    ...(existing.exposure !== undefined ? { exposure: existing.exposure } : {}),
    transport: structuredClone(existing.transport),
    lifecycle: existing.lifecycle ? structuredClone(existing.lifecycle) : undefined,
    permissions: structuredClone(existing.permissions),
    capabilities: structuredClone(existing.capabilities),
    actions: structuredClone(existing.actions),
    events,
    legacyIdentities: [...(existing.legacyIdentities ?? [])],
  },
  expectedRevision === undefined ? {} : { expectedRevision },
);

process.stdout.write(`${JSON.stringify({
  pluginId: updated.pluginId,
  revision: updated.revision,
  registrationFingerprint: updated.registrationFingerprint,
  events: updated.events ?? [],
}, null, 2)}\n`);
