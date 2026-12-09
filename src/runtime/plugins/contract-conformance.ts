import { derivePluginReadiness } from './readiness';
import type {
  AssistantPluginActionConfirmation,
  AssistantPluginActionRisk,
  AssistantPluginEventDeliveryMode,
  AssistantPluginHealthState,
  AssistantPluginLifecycleState,
  AssistantPluginManifest,
  AssistantPluginResource,
} from './types';

export interface PluginContractViolation {
  code: string;
  path: string;
  message: string;
}

export interface PluginContractConformanceReport {
  pluginId: string;
  ok: boolean;
  checkedActions: number;
  checkedCapabilities: number;
  checkedEventSources: number;
  violations: PluginContractViolation[];
}

const VALID_LIFECYCLE_STATES = new Set<AssistantPluginLifecycleState>(['enabled', 'disabled', 'degraded', 'error']);
const VALID_HEALTH_STATES = new Set<AssistantPluginHealthState>(['ready', 'disabled', 'degraded', 'error']);
const VALID_RISKS = new Set<AssistantPluginActionRisk>(['readonly', 'workspace_write', 'remote_write', 'destructive']);
const VALID_CONFIRMATIONS = new Set<AssistantPluginActionConfirmation>(['none', 'authorization', 'strong_confirmation']);
const VALID_RESOURCES = new Set<AssistantPluginResource>(['repo-state', 'remote', 'git-refs', 'provider-state']);
const VALID_DELIVERY_MODES = new Set<AssistantPluginEventDeliveryMode>([
  'push',
  'webhook',
  'deterministic_poll',
  'internal_transition',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Incremental unified SDK/contract conformance validator (#744 P1-05).
 * Validates manifest version/authority, capability/action schemas, risk/confirmation/scope,
 * resource claims, idempotency/timeout/cancel, health/readiness, and event source descriptors.
 */
export function validatePluginManifestConformance(manifest: AssistantPluginManifest): PluginContractConformanceReport {
  const violations: PluginContractViolation[] = [];
  const push = (code: string, path: string, message: string) => {
    violations.push({ code, path, message });
  };

  if (manifest.schemaVersion !== 1) {
    push('SCHEMA_VERSION_INVALID', 'schemaVersion', `Expected schemaVersion=1, got ${String(manifest.schemaVersion)}`);
  }
  if (manifest.manifestVersion !== 1) {
    push(
      'MANIFEST_VERSION_INVALID',
      'manifestVersion',
      `Expected manifestVersion=1, got ${String(manifest.manifestVersion)}`,
    );
  }
  if (!manifest.pluginId || !manifest.pluginId.trim()) {
    push('PLUGIN_ID_MISSING', 'pluginId', 'pluginId must be a non-empty string.');
  }
  if (!manifest.displayName || !manifest.displayName.trim()) {
    push('DISPLAY_NAME_MISSING', 'displayName', 'displayName must be a non-empty string.');
  }
  if (!manifest.pluginVersion || !manifest.pluginVersion.trim()) {
    push('PLUGIN_VERSION_MISSING', 'pluginVersion', 'pluginVersion must be a non-empty string.');
  }
  if (!Number.isInteger(manifest.revision) || manifest.revision < 1) {
    push('REVISION_INVALID', 'revision', `revision must be a positive integer, got ${String(manifest.revision)}`);
  }
  if (manifest.authority?.duplicateStateAllowed !== false) {
    push('AUTHORITY_DUPLICATE_STATE', 'authority.duplicateStateAllowed', 'duplicateStateAllowed must be false.');
  }
  if (!VALID_LIFECYCLE_STATES.has(manifest.lifecycle?.state)) {
    push('LIFECYCLE_STATE_INVALID', 'lifecycle.state', `Invalid lifecycle state: ${String(manifest.lifecycle?.state)}`);
  }
  if (!VALID_HEALTH_STATES.has(manifest.health?.state)) {
    push('HEALTH_STATE_INVALID', 'health.state', `Invalid health state: ${String(manifest.health?.state)}`);
  }
  if (typeof manifest.health?.ready !== 'boolean' || typeof manifest.health?.probed !== 'boolean') {
    push('HEALTH_FLAGS_INVALID', 'health', 'health.ready and health.probed must be booleans.');
  }

  const declaredScopes = new Set<string>();
  for (const [idx, perm] of (manifest.permissions ?? []).entries()) {
    if (!perm.scope || !perm.scope.trim()) {
      push('PERMISSION_SCOPE_EMPTY', `permissions[${idx}].scope`, 'Permission scope must be non-empty.');
      continue;
    }
    declaredScopes.add(perm.scope);
  }

  const actionIds = new Set<string>();
  for (const [idx, action] of (manifest.actions ?? []).entries()) {
    const base = `actions[${idx}]`;
    if (!action.actionId || !action.actionId.trim()) {
      push('ACTION_ID_MISSING', `${base}.actionId`, 'Action actionId must be non-empty.');
    } else if (actionIds.has(action.actionId)) {
      push('ACTION_ID_DUPLICATE', `${base}.actionId`, `Duplicate actionId "${action.actionId}".`);
    } else {
      actionIds.add(action.actionId);
    }

    if (!VALID_RISKS.has(action.risk)) {
      push('ACTION_RISK_INVALID', `${base}.risk`, `Invalid risk "${String(action.risk)}".`);
    }
    if (!VALID_CONFIRMATIONS.has(action.confirmation)) {
      push('ACTION_CONFIRMATION_INVALID', `${base}.confirmation`, `Invalid confirmation "${String(action.confirmation)}".`);
    }
    if (action.readOnly && action.risk !== 'readonly') {
      push(
        'ACTION_READONLY_RISK_MISMATCH',
        `${base}.risk`,
        `Action "${action.actionId}" has readOnly=true but risk="${action.risk}".`,
      );
    }
    if (action.risk === 'destructive' && action.confirmation === 'none') {
      push(
        'DESTRUCTIVE_WITHOUT_CONFIRMATION',
        `${base}.confirmation`,
        `Destructive action "${action.actionId}" must not have confirmation="none".`,
      );
    }
    if (typeof action.cancellable !== 'boolean' || typeof action.idempotent !== 'boolean') {
      push(
        'ACTION_EXECUTION_FLAGS_INVALID',
        base,
        `Action "${action.actionId}" must declare boolean cancellable and idempotent.`,
      );
    }
    if (!Number.isFinite(action.defaultTimeoutMs) || action.defaultTimeoutMs < 100 || action.defaultTimeoutMs > 3_600_000) {
      push(
        'ACTION_TIMEOUT_INVALID',
        `${base}.defaultTimeoutMs`,
        `Action "${action.actionId}" defaultTimeoutMs must be within [100, 3600000].`,
      );
    }
    if (!isPlainObject(action.argumentsSchema)) {
      push('ACTION_SCHEMA_INVALID', `${base}.argumentsSchema`, `Action "${action.actionId}" argumentsSchema must be an object.`);
    } else if (JSON.stringify(action.argumentsSchema).includes('[bounded-depth]')) {
      push(
        'ACTION_SCHEMA_TRUNCATED',
        `${base}.argumentsSchema`,
        `Action "${action.actionId}" argumentsSchema contains [bounded-depth] truncation.`,
      );
    }
    if (!Array.isArray(action.resourceClaims)) {
      push('ACTION_RESOURCE_CLAIMS_INVALID', `${base}.resourceClaims`, `Action "${action.actionId}" resourceClaims must be an array.`);
    } else {
      for (const [cIdx, claim] of action.resourceClaims.entries()) {
        if (!VALID_RESOURCES.has(claim.resource)) {
          push(
            'ACTION_RESOURCE_INVALID',
            `${base}.resourceClaims[${cIdx}].resource`,
            `Invalid resource "${String(claim.resource)}".`,
          );
        }
      }
    }
    for (const scope of action.scopes ?? []) {
      if (!declaredScopes.has(scope)) {
        push(
          'ACTION_SCOPE_UNDECLARED',
          `${base}.scopes`,
          `Action "${action.actionId}" references undeclared scope "${scope}".`,
        );
      }
    }
  }

  for (const [idx, cap] of (manifest.capabilities ?? []).entries()) {
    const base = `capabilities[${idx}]`;
    if (!cap.capabilityId || !cap.capabilityId.trim()) {
      push('CAPABILITY_ID_MISSING', `${base}.capabilityId`, 'capabilityId must be non-empty.');
    }
    for (const actId of cap.actions ?? []) {
      if (!actionIds.has(actId)) {
        push(
          'CAPABILITY_ACTION_DANGLING',
          `${base}.actions`,
          `Capability "${cap.capabilityId}" references unknown action "${actId}".`,
        );
      }
    }
  }

  const eventSources = manifest.eventSources ?? [];
  for (const [idx, src] of eventSources.entries()) {
    const base = `eventSources[${idx}]`;
    if (!src.source || !src.provider) {
      push('EVENT_SOURCE_IDENTITY_MISSING', base, 'Event source must declare source and provider.');
    }
    if (!VALID_DELIVERY_MODES.has(src.deliveryMode)) {
      push('EVENT_DELIVERY_MODE_INVALID', `${base}.deliveryMode`, `Invalid deliveryMode "${String(src.deliveryMode)}".`);
    }
    if (!Array.isArray(src.eventTypes) || src.eventTypes.length === 0) {
      push('EVENT_TYPES_EMPTY', `${base}.eventTypes`, 'Event source must declare at least one eventType.');
    }
    if (typeof src.supportsCheckpoint !== 'boolean') {
      push('EVENT_CHECKPOINT_FLAG_INVALID', `${base}.supportsCheckpoint`, 'supportsCheckpoint must be boolean.');
    }
  }

  try {
    const readiness = derivePluginReadiness(manifest);
    if (!readiness.installation || !readiness.provider || !readiness.authorization || !readiness.resource) {
      push('READINESS_DIMENSIONS_INCOMPLETE', 'readiness', 'Derived readiness is missing required dimensions.');
    }
  } catch (error) {
    push(
      'READINESS_DERIVATION_FAILED',
      'readiness',
      error instanceof Error ? error.message : String(error),
    );
  }

  return {
    pluginId: manifest.pluginId,
    ok: violations.length === 0,
    checkedActions: manifest.actions?.length ?? 0,
    checkedCapabilities: manifest.capabilities?.length ?? 0,
    checkedEventSources: eventSources.length,
    violations,
  };
}
