import {
  assertCredentialUseAuthorized,
  authorizeCredentialUse,
  credentialUseStatus,
  revokeCredentialUse,
  type CredentialUseProvider,
} from './managed-credential-authorization';
import {
  listControlPlaneRecords,
  readControlPlaneRecord,
  withControlPlaneTransaction,
  readControlPlaneRecordWithinTransaction,
  writeControlPlaneRecordWithinTransaction,
  type ControlPlaneRecord,
} from '../control-plane/persistence/sqlite-store';

export const CREDENTIAL_BROKER_BINDING_NAMESPACE = 'credential_broker_binding' as const;
export const CREDENTIAL_BROKER_SCHEMA_VERSION = 1 as const;
const SCOPE = 'global';

export type CredentialBusinessScope = 'read' | 'draft' | 'write' | 'publish' | 'delete' | 'payment';
export type CredentialConnectionProtocol =
  | 'oauth2'
  | 'api_key'
  | 'imap_smtp'
  | 'browser_session'
  | 'local_vault'
  | 'totp';
export type CredentialExecutionChannel = 'direct_api' | 'browser_fallback';
export type CredentialChallengeState = 'none' | 'mfa_required' | 'captcha_required';

const HIGH_RISK_SCOPES = new Set<CredentialBusinessScope>(['publish', 'delete', 'payment']);
const DIRECT_API_PROTOCOLS = new Set<CredentialConnectionProtocol>(['oauth2', 'api_key', 'imap_smtp']);

export interface CredentialConnectionBindingV1 {
  schemaVersion: typeof CREDENTIAL_BROKER_SCHEMA_VERSION;
  credentialRef: string;
  origin: string;
  protocol: CredentialConnectionProtocol;
  provider: CredentialUseProvider;
  account?: string;
  executionNodeId: string;
  allowedBusinessScopes: CredentialBusinessScope[];
  mfaOrHumanGateRequiredForHighRisk: boolean;
  grantId: string;
  expiresAt: string;
  updatedAt: string;
  refreshCount?: number;
}

export interface EnrollCredentialConnectionInput {
  controllerHome: string;
  credentialRef: string;
  endpoint: string;
  protocol: CredentialConnectionProtocol;
  provider?: CredentialUseProvider;
  account?: string;
  executionNodeId: string;
  allowedBusinessScopes?: CredentialBusinessScope[];
  mfaOrHumanGateRequiredForHighRisk?: boolean;
  confirmAuthorization: boolean;
  expiresInMinutes?: number;
  principalId?: string;
}

export interface BrokeredCredentialConnectionMetadata extends CredentialConnectionBindingV1 {
  status: 'active' | 'inactive';
}

export interface ListBrokeredCredentialConnectionsFilter {
  origin?: string;
  protocol?: CredentialConnectionProtocol;
  provider?: CredentialUseProvider;
  executionNodeId?: string;
  account?: string;
  includeInactive?: boolean;
}

export interface BrokeredCredentialExecutionInput<TResult> {
  controllerHome: string;
  credentialRef: string;
  endpoint: string;
  executionNodeId: string;
  businessScope: CredentialBusinessScope;
  account?: string;
  executionChannel?: CredentialExecutionChannel;
  browserFallbackReason?: string;
  challengeState?: CredentialChallengeState;
  humanApprovalConfirmed?: boolean;
  resolveSecret: () => Promise<string> | string;
  execute: (secretMaterial: string, binding: CredentialConnectionBindingV1) => Promise<TResult> | TResult;
}

export interface BrokeredCredentialExecutionResult<TResult> {
  result: TResult;
  receipt: {
    credentialRef: string;
    grantId: string;
    origin: string;
    protocol: CredentialConnectionProtocol;
    executionNodeId: string;
    businessScope: CredentialBusinessScope;
    executionChannel: CredentialExecutionChannel;
    credentialMaterialReturned: false;
  };
}

export function normalizeCredentialOrigin(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed) throw new Error('CREDENTIAL_ENDPOINT_REQUIRED');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('CREDENTIAL_ENDPOINT_INVALID');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('CREDENTIAL_ENDPOINT_PROTOCOL_UNSUPPORTED');
  }
  return parsed.origin;
}

function bindingKey(credentialRef: string): string {
  return `cred_binding:${credentialRef.trim()}`;
}

export function scrubSecretFromText(text: string, secretMaterial: string): string {
  if (!secretMaterial || !text) return text;
  return text.split(secretMaterial).join('[REDACTED_SECRET]');
}

function containsSecretMaterial(value: unknown, secretMaterial: string, seen = new WeakSet<object>()): boolean {
  if (!secretMaterial || secretMaterial.length < 4) return false;
  if (typeof value === 'string') return value.includes(secretMaterial);
  if (value && typeof value === 'object') {
    if (seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) {
      return value.some((item) => containsSecretMaterial(item, secretMaterial, seen));
    }
    for (const [k, v] of Object.entries(value)) {
      if (k.includes(secretMaterial) || containsSecretMaterial(v, secretMaterial, seen)) {
        return true;
      }
    }
  }
  return false;
}

export function enrollBrokeredCredentialConnection(
  input: EnrollCredentialConnectionInput,
): ControlPlaneRecord<CredentialConnectionBindingV1> {
  const credentialRef = input.credentialRef.trim();
  if (!credentialRef) throw new Error('CREDENTIAL_REF_REQUIRED');
  const executionNodeId = input.executionNodeId.trim();
  if (!executionNodeId) throw new Error('CREDENTIAL_EXECUTION_NODE_REQUIRED');
  const origin = normalizeCredentialOrigin(input.endpoint);

  const enrolled = authorizeCredentialUse({
    controllerHome: input.controllerHome,
    credentialRef,
    endpoint: origin,
    provider: input.provider,
    account: input.account,
    confirmAuthorization: input.confirmAuthorization,
    expiresInMinutes: input.expiresInMinutes,
    principalId: input.principalId,
  });

  const allowedBusinessScopes: CredentialBusinessScope[] =
    input.allowedBusinessScopes && input.allowedBusinessScopes.length > 0
      ? [...new Set(input.allowedBusinessScopes)]
      : ['read'];

  const value: CredentialConnectionBindingV1 = {
    schemaVersion: CREDENTIAL_BROKER_SCHEMA_VERSION,
    credentialRef,
    origin,
    protocol: input.protocol,
    provider: (enrolled.grant.constraints?.provider as CredentialUseProvider) ?? input.provider ?? 'api',
    ...(input.account?.trim() ? { account: input.account.trim() } : {}),
    executionNodeId,
    allowedBusinessScopes,
    mfaOrHumanGateRequiredForHighRisk: input.mfaOrHumanGateRequiredForHighRisk !== false,
    grantId: enrolled.grant.grantId,
    expiresAt: enrolled.grant.expiresAt,
    updatedAt: new Date().toISOString(),
  };

  return withControlPlaneTransaction(input.controllerHome, (database) => {
    const existing = readControlPlaneRecordWithinTransaction<CredentialConnectionBindingV1>(
      database,
      CREDENTIAL_BROKER_BINDING_NAMESPACE,
      SCOPE,
      bindingKey(credentialRef),
    );
    return writeControlPlaneRecordWithinTransaction(database, {
      namespace: CREDENTIAL_BROKER_BINDING_NAMESPACE,
      scope: SCOPE,
      key: bindingKey(credentialRef),
      schemaVersion: CREDENTIAL_BROKER_SCHEMA_VERSION,
      value,
      action: 'credential_connection_enrolled',
      expectedRevision: existing?.revision ?? null,
    });
  });
}

export function readBrokeredCredentialBinding(
  controllerHome: string,
  credentialRef: string,
): CredentialConnectionBindingV1 | undefined {
  return readControlPlaneRecord<CredentialConnectionBindingV1>(
    controllerHome,
    CREDENTIAL_BROKER_BINDING_NAMESPACE,
    SCOPE,
    bindingKey(credentialRef),
  )?.value;
}

export function listBrokeredCredentialConnections(
  controllerHome: string,
  filter: ListBrokeredCredentialConnectionsFilter = {},
): BrokeredCredentialConnectionMetadata[] {
  const normalizedOrigin = filter.origin ? normalizeCredentialOrigin(filter.origin) : undefined;
  const records = listControlPlaneRecords<CredentialConnectionBindingV1>(controllerHome, {
    namespace: CREDENTIAL_BROKER_BINDING_NAMESPACE,
    scope: SCOPE,
  });
  const results: BrokeredCredentialConnectionMetadata[] = [];
  for (const record of records) {
    const binding = record.value;
    if (normalizedOrigin && binding.origin !== normalizedOrigin) continue;
    if (filter.protocol && binding.protocol !== filter.protocol) continue;
    if (filter.provider && binding.provider !== filter.provider) continue;
    if (filter.executionNodeId && binding.executionNodeId !== filter.executionNodeId) continue;
    if (filter.account && binding.account !== filter.account.trim()) continue;
    const liveStatus = credentialUseStatus({
      controllerHome,
      credentialRef: binding.credentialRef,
      endpoint: binding.origin,
      provider: binding.provider,
      account: binding.account,
    });
    const status: 'active' | 'inactive' = liveStatus.authorized ? 'active' : 'inactive';
    if (!filter.includeInactive && status !== 'active') continue;
    results.push({
      ...binding,
      status,
    });
  }
  return results.sort((a, b) => a.credentialRef.localeCompare(b.credentialRef));
}

export function revokeBrokeredCredentialConnection(input: {
  controllerHome: string;
  credentialRef: string;
  reason?: string;
}) {
  return revokeCredentialUse(input);
}

export interface RefreshBrokeredCredentialConnectionInput {
  controllerHome: string;
  credentialRef: string;
  executionNodeId: string;
  expiresInMinutes?: number;
  principalId?: string;
  reason?: string;
}

export interface RefreshBrokeredCredentialConnectionResult {
  previousGrantId: string;
  grantId: string;
  expiresAt: string;
  refreshCount: number;
  binding: CredentialConnectionBindingV1;
  record: ControlPlaneRecord<CredentialConnectionBindingV1>;
}

export function refreshBrokeredCredentialConnection(
  input: RefreshBrokeredCredentialConnectionInput,
): RefreshBrokeredCredentialConnectionResult {
  const credentialRef = input.credentialRef.trim();
  if (!credentialRef) throw new Error('CREDENTIAL_REF_REQUIRED');
  const executionNodeId = input.executionNodeId.trim();
  if (!executionNodeId) throw new Error('CREDENTIAL_EXECUTION_NODE_REQUIRED');

  const binding = readBrokeredCredentialBinding(input.controllerHome, credentialRef);
  if (!binding) throw new Error('CREDENTIAL_BINDING_NOT_FOUND');
  if (binding.executionNodeId !== executionNodeId) {
    throw new Error(
      `CREDENTIAL_EXECUTION_NODE_MISMATCH: bound to ${binding.executionNodeId}, requested by ${executionNodeId}`,
    );
  }

  // Must currently be authorized; refresh never resurrects a revoked or expired binding.
  const currentGrant = assertCredentialUseAuthorized({
    controllerHome: input.controllerHome,
    credentialRef,
    endpoint: binding.origin,
    provider: binding.provider,
    account: binding.account,
  });

  revokeCredentialUse({
    controllerHome: input.controllerHome,
    credentialRef,
    reason: input.reason?.trim() || 'credential authorization refreshed',
  });

  const renewed = authorizeCredentialUse({
    controllerHome: input.controllerHome,
    credentialRef,
    endpoint: binding.origin,
    provider: binding.provider,
    account: binding.account,
    confirmAuthorization: true,
    expiresInMinutes: input.expiresInMinutes,
    principalId: input.principalId,
  });

  const nextRefreshCount = (binding.refreshCount ?? 0) + 1;
  const updatedBinding: CredentialConnectionBindingV1 = {
    ...binding,
    grantId: renewed.grant.grantId,
    expiresAt: renewed.grant.expiresAt,
    updatedAt: new Date().toISOString(),
    refreshCount: nextRefreshCount,
  };

  const record = withControlPlaneTransaction(input.controllerHome, (database) => {
    const existing = readControlPlaneRecordWithinTransaction<CredentialConnectionBindingV1>(
      database,
      CREDENTIAL_BROKER_BINDING_NAMESPACE,
      SCOPE,
      bindingKey(credentialRef),
    );
    return writeControlPlaneRecordWithinTransaction(database, {
      namespace: CREDENTIAL_BROKER_BINDING_NAMESPACE,
      scope: SCOPE,
      key: bindingKey(credentialRef),
      schemaVersion: CREDENTIAL_BROKER_SCHEMA_VERSION,
      value: updatedBinding,
      action: 'credential_connection_refreshed',
      expectedRevision: existing?.revision ?? null,
    });
  });

  return {
    previousGrantId: currentGrant.grantId,
    grantId: renewed.grant.grantId,
    expiresAt: renewed.grant.expiresAt,
    refreshCount: nextRefreshCount,
    binding: updatedBinding,
    record,
  };
}

export async function executeWithBrokeredCredential<TResult>(
  input: BrokeredCredentialExecutionInput<TResult>,
): Promise<BrokeredCredentialExecutionResult<TResult>> {
  const credentialRef = input.credentialRef.trim();
  if (!credentialRef) throw new Error('CREDENTIAL_REF_REQUIRED');
  const executionNodeId = input.executionNodeId.trim();
  if (!executionNodeId) throw new Error('CREDENTIAL_EXECUTION_NODE_REQUIRED');
  const origin = normalizeCredentialOrigin(input.endpoint);

  const binding = readBrokeredCredentialBinding(input.controllerHome, credentialRef);
  if (!binding) throw new Error('CREDENTIAL_BINDING_NOT_FOUND');
  if (binding.origin !== origin) {
    throw new Error(`CREDENTIAL_TARGET_ORIGIN_MISMATCH: expected ${binding.origin}, got ${origin}`);
  }
  if (binding.executionNodeId !== executionNodeId) {
    throw new Error(
      `CREDENTIAL_EXECUTION_NODE_MISMATCH: bound to ${binding.executionNodeId}, requested by ${executionNodeId}`,
    );
  }
  if (input.account !== undefined && binding.account !== input.account.trim()) {
    throw new Error('CREDENTIAL_ACCOUNT_MISMATCH');
  }
  if (!binding.allowedBusinessScopes.includes(input.businessScope)) {
    throw new Error(`CREDENTIAL_BUSINESS_SCOPE_DENIED: ${input.businessScope} is not authorized`);
  }
  const executionChannel: CredentialExecutionChannel =
    input.executionChannel ?? (DIRECT_API_PROTOCOLS.has(binding.protocol) ? 'direct_api' : 'browser_fallback');
  if (
    DIRECT_API_PROTOCOLS.has(binding.protocol) &&
    executionChannel === 'browser_fallback' &&
    !input.browserFallbackReason?.trim()
  ) {
    throw new Error(
      `CREDENTIAL_DIRECT_API_PREFERRED: protocol ${binding.protocol} requires direct_api unless browserFallbackReason is explicitly justified`,
    );
  }
  if (
    (input.challengeState === 'mfa_required' || input.challengeState === 'captcha_required') &&
    input.humanApprovalConfirmed !== true
  ) {
    throw new Error(
      `CREDENTIAL_CHALLENGE_HANDOFF_REQUIRED: ${input.challengeState} requires explicit human handoff or approval`,
    );
  }
  if (
    HIGH_RISK_SCOPES.has(input.businessScope) &&
    binding.mfaOrHumanGateRequiredForHighRisk &&
    input.humanApprovalConfirmed !== true
  ) {
    throw new Error(`CREDENTIAL_HUMAN_APPROVAL_REQUIRED: ${input.businessScope} requires explicit human approval`);
  }

  const grant = assertCredentialUseAuthorized({
    controllerHome: input.controllerHome,
    credentialRef,
    endpoint: origin,
    provider: binding.provider,
    account: binding.account,
  });

  const secretMaterial = await input.resolveSecret();
  if (!secretMaterial || typeof secretMaterial !== 'string') {
    throw new Error('CREDENTIAL_SECRET_UNAVAILABLE');
  }

  try {
    const result = await input.execute(secretMaterial, binding);
    if (containsSecretMaterial(result, secretMaterial)) {
      throw new Error('CREDENTIAL_SECRET_LEAK_BLOCKED: execution result attempted to return secret material');
    }
    return {
      result,
      receipt: {
        credentialRef,
        grantId: grant.grantId,
        origin,
        protocol: binding.protocol,
        executionNodeId,
        businessScope: input.businessScope,
        executionChannel,
        credentialMaterialReturned: false,
      },
    };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    throw new Error(scrubSecretFromText(rawMessage, secretMaterial));
  }
}
