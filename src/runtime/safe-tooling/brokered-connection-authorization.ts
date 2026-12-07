import {
  assertCredentialUseAuthorized,
  authorizeCredentialUse,
  revokeCredentialUse,
  type CredentialUseProvider,
} from './managed-credential-authorization';
import {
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
export type CredentialConnectionProtocol = 'oauth2' | 'api_key' | 'imap_smtp' | 'browser_session' | 'local_vault';

const HIGH_RISK_SCOPES = new Set<CredentialBusinessScope>(['publish', 'delete', 'payment']);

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

export interface BrokeredCredentialExecutionInput<TResult> {
  controllerHome: string;
  credentialRef: string;
  endpoint: string;
  executionNodeId: string;
  businessScope: CredentialBusinessScope;
  account?: string;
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

export function revokeBrokeredCredentialConnection(input: {
  controllerHome: string;
  credentialRef: string;
  reason?: string;
}) {
  return revokeCredentialUse(input);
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
    return {
      result,
      receipt: {
        credentialRef,
        grantId: grant.grantId,
        origin,
        protocol: binding.protocol,
        executionNodeId,
        businessScope: input.businessScope,
        credentialMaterialReturned: false,
      },
    };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    throw new Error(scrubSecretFromText(rawMessage, secretMaterial));
  }
}
