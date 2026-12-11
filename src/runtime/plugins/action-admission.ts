import { createHash } from 'crypto';
import { MAX_PLUGIN_ACTION_TIMEOUT_MS } from '../../../packages/plugin-runtime/external/index';
import type { RepositoryRecord } from '../../core/repository/types';
import { FORGE_INSTANCE_SCOPE_KEY } from '../../effects/controller-home';
import {
  findActivePluginCapabilityAuthorizationById,
  type PluginCapabilityAuthorizationGrant,
} from './capability-authorization-grants';
import { AssistantPluginError } from './errors';
import type {
  AssistantPluginActionDescriptor,
  AssistantPluginActionExecutionInput,
  AssistantPluginActionRequest,
  AssistantPluginAdapter,
  AssistantPluginAuthorizationContext,
  AssistantPluginManifest,
} from './types';

export const CONTROLLER_PLUGIN_CACHE_SCOPE = 'controller';
export const CONTROLLER_PLUGIN_GRANT_SCOPE = 'controller:global';
export const CONTROLLER_PLUGIN_SCOPE_KEY = FORGE_INSTANCE_SCOPE_KEY;

export interface PluginActionScopeContext {
  kind: 'controller' | 'repository';
  scopeKey: string;
  grantRepoId: string;
  root: string;
  checkoutId?: string;
  repository?: RepositoryRecord;
}

export function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalJsonValue(entry)]),
    );
  }
  return value;
}

export function clampPluginActionTimeoutMs(requestedTimeoutMs: number | undefined, defaultTimeoutMs: number): number {
  const effective = Number.isFinite(requestedTimeoutMs) ? requestedTimeoutMs! : defaultTimeoutMs;
  return Math.min(Math.max(1_000, Math.trunc(effective)), MAX_PLUGIN_ACTION_TIMEOUT_MS);
}

export function semanticKey(
  scope: PluginActionScopeContext,
  pluginId: string,
  actionId: string,
  args: Record<string, unknown>,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(canonicalJsonValue(args)))
    .digest('hex')
    .slice(0, 20);
  return `plugin-action:${scope.scopeKey}:${pluginId}:${actionId}:${digest}`;
}

function validatePrimitive(type: string, value: unknown): boolean {
  if (type === 'string') return typeof value === 'string';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'object') return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (type === 'array') return Array.isArray(value);
  return true;
}

function validateSchemaNode(schema: Record<string, unknown>, value: unknown, path: string): void {
  const type = typeof schema.type === 'string' ? schema.type : undefined;
  if (type && !validatePrimitive(type, value)) {
    throw new Error(`PLUGIN_ACTION_ARGUMENT_INVALID: ${path} must be ${type}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => entry === value)) {
    throw new Error(`PLUGIN_ACTION_ARGUMENT_INVALID: ${path} must be one of ${schema.enum.join(', ')}`);
  }
  if (type === 'object') {
    const objectValue = value as Record<string, unknown>;
    const properties =
      schema.properties && typeof schema.properties === 'object'
        ? (schema.properties as Record<string, Record<string, unknown>>)
        : {};
    const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
    for (const key of required) {
      if (!(key in objectValue)) throw new Error(`PLUGIN_ACTION_ARGUMENT_INVALID: ${path}.${key} is required`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(objectValue)) {
        if (!(key in properties)) throw new Error(`PLUGIN_ACTION_ARGUMENT_INVALID: ${path}.${key} is not allowed`);
      }
    }
    for (const [key, childSchema] of Object.entries(properties)) {
      if (key in objectValue && objectValue[key] !== undefined) {
        validateSchemaNode(childSchema, objectValue[key], `${path}.${key}`);
      }
    }
  }
  if (type === 'array' && Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    for (const [index, entry] of value.entries()) {
      validateSchemaNode(schema.items as Record<string, unknown>, entry, `${path}[${index}]`);
    }
  }
}

export function validateActionArguments(
  action: AssistantPluginActionDescriptor,
  args: Record<string, unknown>,
): Record<string, unknown> {
  validateSchemaNode(action.argumentsSchema, args, 'arguments');
  return canonicalJsonValue(args) as Record<string, unknown>;
}

export function enforceConfirmation(
  action: AssistantPluginActionDescriptor,
  request: AssistantPluginActionRequest,
): void {
  // Ordinary authorization is delegated to the host AI/tool permission model.
  // Forge keeps only the explicit strong-confirmation boundary for
  // destructive or irreversible plugin operations.
  if (action.confirmation === 'none') return;
  if (action.confirmation === 'authorization') {
    if (action.requiredConfirmationText) {
      if (request.confirmAuthorization !== true) {
        throw new Error(
          `PLUGIN_CONFIRMATION_REQUIRED: ${request.pluginId}/${request.actionId} requires confirmAuthorization=true`,
        );
      }
      if (request.confirmationText !== action.requiredConfirmationText) {
        throw new Error(
          `PLUGIN_CONFIRMATION_TEXT_REQUIRED: provide confirmationText=${action.requiredConfirmationText}`,
        );
      }
    }
    return;
  }
  if (action.confirmation === 'strong_confirmation') {
    if (request.confirmAuthorization !== true) {
      throw new Error(
        `PLUGIN_CONFIRMATION_REQUIRED: ${request.pluginId}/${request.actionId} requires confirmAuthorization=true`,
      );
    }
    if (!action.requiredConfirmationText || request.confirmationText !== action.requiredConfirmationText) {
      throw new Error(
        `PLUGIN_CONFIRMATION_TEXT_REQUIRED: provide confirmationText=${action.requiredConfirmationText ?? ''}`,
      );
    }
  }
}

export interface PluginActionAuthorizationEvidence {
  source: 'none' | 'host_permission_model' | 'capability_grant' | 'strong_confirmation';
  reusable: boolean;
  capabilityId?: string;
  target?: { kind: string; id: string };
  grantId?: string;
  established?: boolean;
  lookupError?: string;
  persistenceError?: string;
}

export function actionForManifest(
  manifest: AssistantPluginManifest,
  actionId: string,
): AssistantPluginActionDescriptor {
  const action = manifest.actions.find((entry) => entry.actionId === actionId);
  if (!action) throw new Error(`PLUGIN_ACTION_NOT_FOUND: ${manifest.pluginId}/${actionId}`);
  return action;
}

export function reusableCapabilityId(
  manifest: AssistantPluginManifest,
  action: AssistantPluginActionDescriptor,
): string {
  const matches = manifest.capabilities
    .filter((capability) => capability.actions.includes(action.actionId))
    .map((capability) => capability.capabilityId)
    .filter(Boolean)
    .sort();
  if (matches.length === 1) return matches[0]!;
  // One Computer capability covers every action in that capability. A provider
  // group that lists the same action is not a second permission.
  const computerCapabilities = matches.filter((capabilityId) => capabilityId.startsWith('computer.'));
  if (computerCapabilities.length === 1) return computerCapabilities[0]!;
  // Remaining overlaps are ambiguous privilege boundaries. Fall back to
  // action-local reuse instead of silently choosing a broader capability.
  return `action:${action.actionId}`;
}

const INTERACTIVE_PLUGIN_AUTHORIZATION_SURFACES = new Set(['mcp', 'local-ui', 'chatgpt-action']);

export function originMayEstablishCapabilityAuthorization(
  origin: AssistantPluginActionExecutionInput['origin'],
): boolean {
  return INTERACTIVE_PLUGIN_AUTHORIZATION_SURFACES.has(origin.surface);
}

export function requiresAutomatedWriteAuthorization(origin: AssistantPluginActionExecutionInput['origin']): boolean {
  return ['schedule', 'reconciliation', 'system'].includes(origin.surface);
}

const AUTHORIZATION_RISK_RANK: Record<AssistantPluginActionDescriptor['risk'], number> = {
  readonly: 0,
  workspace_write: 1,
  remote_write: 2,
  destructive: 3,
};

function authorizationTargetMatches(
  left: PluginCapabilityAuthorizationGrant['target'],
  right: PluginCapabilityAuthorizationGrant['target'],
): boolean {
  return (
    left.kind === right.kind &&
    left.id === right.id &&
    (left.identityFingerprint ?? '') === (right.identityFingerprint ?? '')
  );
}

export async function resolveAutomatedWriteAuthorization(input: {
  controllerHome: string;
  scope: PluginActionScopeContext;
  adapter: AssistantPluginAdapter;
  manifest: AssistantPluginManifest;
  action: AssistantPluginActionDescriptor;
  args: Record<string, unknown>;
  origin: AssistantPluginActionExecutionInput['origin'];
  requestId: string;
  jobId?: string;
  authorizationGrantRefs?: readonly string[];
}): Promise<PluginCapabilityAuthorizationGrant | undefined> {
  if (input.action.readOnly) return undefined;
  if (input.action.confirmation === 'strong_confirmation') {
    throw new AssistantPluginError(
      'EXTERNAL_EFFECT_AUTHORIZATION_REQUIRED',
      `${input.manifest.pluginId}/${input.action.actionId} requires an interactive strong confirmation.`,
      { retryable: false },
    );
  }
  const refs = [...new Set((input.authorizationGrantRefs ?? []).map((ref) => ref.trim()).filter(Boolean))];
  if (refs.length === 0 || !input.adapter.resolveAuthorizationContext) {
    throw new AssistantPluginError(
      'EXTERNAL_EFFECT_AUTHORIZATION_REQUIRED',
      `${input.manifest.pluginId}/${input.action.actionId} requires an active Workflow capability grant.`,
      { retryable: false },
    );
  }
  const targetContext = await input.adapter.resolveAuthorizationContext({
    controllerHome: input.controllerHome,
    repoId: input.scope.grantRepoId,
    repoRoot: input.scope.root,
    pluginId: input.manifest.pluginId,
    actionId: input.action.actionId,
    requestId: input.requestId,
    args: input.args,
    origin: input.origin,
    jobId: input.jobId,
    authorizationGrantRefs: refs,
  });
  if (!targetContext) {
    throw new AssistantPluginError(
      'PLUGIN_CAPABILITY_GRANT_TARGET_UNAVAILABLE',
      `${input.manifest.pluginId}/${input.action.actionId} did not resolve an exact authorization target.`,
      { retryable: false },
    );
  }
  const capabilityId = reusableCapabilityId(input.manifest, input.action);
  const grant = refs
    .map((ref) => findActivePluginCapabilityAuthorizationById(input.controllerHome, ref))
    .find(
      (candidate) =>
        candidate &&
        candidate.repoId === input.scope.grantRepoId &&
        candidate.pluginId === input.manifest.pluginId &&
        candidate.capabilityId === capabilityId &&
        authorizationTargetMatches(candidate.target, targetContext.target) &&
        input.action.scopes.every((scope) => candidate.scopes.includes(scope)) &&
        AUTHORIZATION_RISK_RANK[candidate.riskCeiling] >= AUTHORIZATION_RISK_RANK[input.action.risk],
    );
  if (!grant) {
    throw new AssistantPluginError(
      'PLUGIN_CAPABILITY_GRANT_NOT_FOUND',
      `${input.manifest.pluginId}/${input.action.actionId} has no active grant for this exact target.`,
      { retryable: false },
    );
  }
  return grant;
}

export function authorizationTargetSummary(context: AssistantPluginAuthorizationContext): { kind: string; id: string } {
  return { kind: context.target.kind, id: context.target.id };
}

export function authorizationError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}

export function initialAuthorizationEvidence(
  manifest: AssistantPluginManifest,
  action: AssistantPluginActionDescriptor,
): PluginActionAuthorizationEvidence {
  if (action.confirmation === 'none') return { source: 'none', reusable: false };
  const capabilityId = reusableCapabilityId(manifest, action);
  if (action.confirmation === 'strong_confirmation') {
    return { source: 'strong_confirmation', reusable: false, capabilityId };
  }
  return { source: 'host_permission_model', reusable: false, capabilityId };
}

export function isDirectPluginReadAction(action: AssistantPluginActionDescriptor): boolean {
  return (
    action.executionMode !== 'direct_non_persistent' &&
    action.remoteEffectCompletion === undefined &&
    action.readOnly === true &&
    action.risk === 'readonly' &&
    action.confirmation === 'none' &&
    action.idempotent === true
  );
}

export function isDirectNonPersistentPluginAction(action: AssistantPluginActionDescriptor): boolean {
  if (
    action.executionMode !== 'direct_non_persistent' ||
    action.remoteEffectCompletion !== undefined ||
    action.resourceClaims.length !== 0
  ) {
    return false;
  }

  // Direct non-persistent actions are provider-local operations that must never
  // enter the durable effect/receipt path. They are intentionally limited to
  // either a pure provider read or a provider-local workspace effect. Remote
  // writes/destructive effects still require the normal durable application
  // path and its reconciliation authority.
  if (action.readOnly) {
    return (
      action.risk === 'readonly' &&
      (action.confirmation === 'none' || action.confirmation === 'authorization') &&
      action.idempotent === true
    );
  }
  return (
    action.risk === 'workspace_write' && (action.confirmation === 'authorization' || action.confirmation === 'none')
  );
}
