import { createHash, randomUUID } from 'crypto';
import {
  CONTROLLER_PLUGIN_SCOPE_KEY,
  canonicalJsonValue,
} from '../plugins/action-admission';
import {
  pluginActionReceiptPath,
  pluginActionRequestPath,
  publishPluginRecordOnce,
  readPluginActionReceipt,
  readPluginActionReceiptForRequestInStorage,
  recoverOrphanedPluginRequest,
  type PluginActionReceipt,
  type PluginActionRequestIndex,
} from '../plugins/action-receipt-store';
import { resolveEffectiveDelegationEnvelope } from '../bots/delegation-envelope';
import { getBotRepoPolicy } from '../bots/store';
import { readJsonFile } from '../shared/json-files';

export type EffectProviderKind = 'driver' | 'external_mcp' | 'declarative_connector' | 'micro_app' | 'plugin';
export type EffectClass = 'readonly' | 'workspace_write' | 'remote_write' | 'destructive';

const EFFECT_CLASS_RANK: Record<EffectClass, number> = {
  readonly: 0,
  workspace_write: 1,
  remote_write: 2,
  destructive: 3,
};

export interface GovernedEffectInput<TResult> {
  controllerHome?: string;
  repoId?: string;
  providerKind: EffectProviderKind;
  providerId: string;
  actionId: string;
  requestId?: string;
  readOnly: boolean;
  effectClass: EffectClass;
  requireHumanConfirmation?: boolean;
  humanApprovalConfirmed?: boolean;
  confirmationErrorMessage?: string;
  argumentsSummary?: unknown;
  origin?: { surface: string; actor?: string; correlationId?: string };
  execute: () => Promise<TResult>;
}

export interface GovernedEffectResult<TResult> {
  data: TResult;
  receiptId?: string;
  replayed: boolean;
  effectOutcome: 'succeeded' | 'failed' | 'outcome_unknown';
}

export class GovernedEffectError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, options?: { retryable?: boolean; details?: Record<string, unknown> }) {
    super(message);
    this.name = 'GovernedEffectError';
    this.code = code;
    this.retryable = options?.retryable === true;
    this.details = options?.details;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function buildSemanticKey(
  scopeKey: string,
  providerKind: EffectProviderKind,
  providerId: string,
  actionId: string,
  argumentsSummary: unknown,
): string {
  const argsHash = createHash('sha256')
    .update(JSON.stringify(canonicalJsonValue(argumentsSummary ?? {})))
    .digest('hex')
    .slice(0, 16);
  return `effect:${scopeKey}:${providerKind}:${providerId}:${actionId}:${argsHash}`;
}

export function assertDelegationEnvelopeForEffect(
  controllerHome: string | undefined,
  repoId: string | undefined,
  effectClass: EffectClass,
  label: string,
): void {
  if (!controllerHome?.trim() || !repoId?.trim() || effectClass === 'readonly') return;
  const policy = getBotRepoPolicy(controllerHome, repoId.trim());
  const envelope = resolveEffectiveDelegationEnvelope(policy);
  if (envelope.expired) {
    throw new GovernedEffectError(
      'EFFECT_ENVELOPE_EXPIRED',
      `EFFECT_ENVELOPE_EXPIRED: ${label} blocked because repository Delegation Envelope expired at ${envelope.expiresAt}.`,
      { details: { repoId: repoId.trim(), effectClass, expiresAt: envelope.expiresAt } },
    );
  }
  const ceilingRank = EFFECT_CLASS_RANK[envelope.effectiveMaxEffectClass] ?? 0;
  const requiredRank = EFFECT_CLASS_RANK[effectClass] ?? 3;
  if (requiredRank > ceilingRank) {
    throw new GovernedEffectError(
      'EFFECT_ENVELOPE_DENIED',
      `EFFECT_ENVELOPE_DENIED: ${label} requires "${effectClass}" which exceeds Delegation Envelope ceiling "${envelope.effectiveMaxEffectClass}".`,
      {
        details: {
          repoId: repoId.trim(),
          effectClass,
          effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
        },
      },
    );
  }
}

/**
 * Unified Effect Broker: enforces DelegationEnvelope, human confirmation, and
 * atomic idempotent EffectReceipt + outcome_unknown replay protection for all
 * non-core execution providers (External MCP, Declarative HTTP Connectors, etc.).
 */
export async function executeGovernedEffect<TResult>(
  input: GovernedEffectInput<TResult>,
): Promise<GovernedEffectResult<TResult>> {
  const label = `${input.providerKind}:${input.providerId}.${input.actionId}`;

  if (!input.readOnly) {
    assertDelegationEnvelopeForEffect(input.controllerHome, input.repoId, input.effectClass, label);
    if (input.requireHumanConfirmation && input.humanApprovalConfirmed !== true) {
      throw new GovernedEffectError(
        'EFFECT_CONFIRMATION_REQUIRED',
        input.confirmationErrorMessage ??
          `EFFECT_CONFIRMATION_REQUIRED: ${label} requires humanApprovalConfirmed=true`,
        { details: { providerKind: input.providerKind, providerId: input.providerId, actionId: input.actionId } },
      );
    }
  }

  const controllerHome = input.controllerHome?.trim();
  const requestId = input.requestId?.trim();
  const trackReceipt = Boolean(controllerHome && requestId && !input.readOnly);

  if (!trackReceipt || !controllerHome || !requestId) {
    const data = await input.execute();
    return { data, replayed: false, effectOutcome: 'succeeded' };
  }

  const scopeKey = input.repoId?.trim() || CONTROLLER_PLUGIN_SCOPE_KEY;
  const pluginTag = `${input.providerKind}:${input.providerId}`;
  const semanticKey = buildSemanticKey(
    scopeKey,
    input.providerKind,
    input.providerId,
    input.actionId,
    input.argumentsSummary,
  );
  const requestPath = pluginActionRequestPath(controllerHome, requestId);

  // 1. Check for existing terminal receipt or recover an orphaned pre-dispatch claim.
  const existingReceipt = readPluginActionReceiptForRequestInStorage(controllerHome, requestId);
  if (existingReceipt) {
    if (existingReceipt.effectOutcome === 'outcome_unknown') {
      throw new GovernedEffectError(
        'EFFECT_OUTCOME_UNKNOWN',
        existingReceipt.error?.message ??
          `EFFECT_OUTCOME_UNKNOWN: ${label} (requestId=${requestId}) ended without a terminal receipt; reconcile before retrying.`,
        { details: { receiptId: existingReceipt.receiptId, requestId } },
      );
    }
    if (existingReceipt.status === 'failed') {
      throw new GovernedEffectError(
        existingReceipt.error?.code ?? 'EFFECT_PREVIOUSLY_FAILED',
        existingReceipt.error?.message ?? `EFFECT_PREVIOUSLY_FAILED: ${label}`,
        { retryable: existingReceipt.error?.retryable === true, details: { receiptId: existingReceipt.receiptId, requestId } },
      );
    }
    return {
      data: (existingReceipt.result?.data ?? existingReceipt.result) as TResult,
      receiptId: existingReceipt.receiptId,
      replayed: true,
      effectOutcome: 'succeeded',
    };
  }

  // 2. Atomically claim the requestId before invoking the external side effect.
  const receiptId = `rcpt_eff_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const createdAt = nowIso();
  const claimIndex: PluginActionRequestIndex = {
    requestId,
    scopeKey,
    ...(scopeKey !== CONTROLLER_PLUGIN_SCOPE_KEY ? { repoId: scopeKey } : {}),
    receiptId,
    semanticKey,
    createdAt,
    pluginId: pluginTag,
    actionId: input.actionId,
    claimOwnerPid: process.pid,
  };
  const claimed = publishPluginRecordOnce(requestPath, claimIndex);
  if (!claimed) {
    const existingIndex = readJsonFile<PluginActionRequestIndex>(requestPath);
    const recovered =
      readPluginActionReceipt(controllerHome, existingIndex.scopeKey, existingIndex.receiptId) ??
      recoverOrphanedPluginRequest(controllerHome, requestPath, existingIndex);
    if (recovered) {
      if (recovered.effectOutcome === 'outcome_unknown') {
        throw new GovernedEffectError(
          'EFFECT_OUTCOME_UNKNOWN',
          recovered.error?.message ?? `EFFECT_OUTCOME_UNKNOWN: ${label}`,
          { details: { receiptId: recovered.receiptId, requestId } },
        );
      }
      if (recovered.status === 'succeeded') {
        return {
          data: (recovered.result?.data ?? recovered.result) as TResult,
          receiptId: recovered.receiptId,
          replayed: true,
          effectOutcome: 'succeeded',
        };
      }
    }
    throw new GovernedEffectError(
      'EFFECT_REQUEST_IN_FLIGHT',
      `EFFECT_REQUEST_IN_FLIGHT: requestId=${requestId} is already in progress on PID ${existingIndex.claimOwnerPid ?? 'unknown'}.`,
      { retryable: true, details: { requestId, claimOwnerPid: existingIndex.claimOwnerPid } },
    );
  }

  // 3. Execute the external provider and publish the terminal receipt.
  const receiptPath = pluginActionReceiptPath(controllerHome, scopeKey, receiptId);
  try {
    const data = await input.execute();
    const receipt: PluginActionReceipt = {
      schemaVersion: 1,
      receiptId,
      requestId,
      scopeKey,
      ...(scopeKey !== CONTROLLER_PLUGIN_SCOPE_KEY ? { repoId: scopeKey } : {}),
      pluginId: pluginTag,
      actionId: input.actionId,
      semanticKey,
      status: 'succeeded',
      createdAt,
      origin: input.origin ?? { surface: 'effect_broker', actor: input.providerKind, correlationId: requestId },
      result: { data },
    };
    publishPluginRecordOnce(receiptPath, receipt);
    return {
      data,
      receiptId,
      replayed: false,
      effectOutcome: 'succeeded',
    };
  } catch (error) {
    const err = error as { code?: string; message?: string; retryable?: boolean };
    const failure = {
      code: typeof err?.code === 'string' ? err.code : 'EFFECT_EXECUTION_FAILED',
      message: error instanceof Error ? error.message : String(error),
      retryable: err?.retryable === true,
    };
    const receipt: PluginActionReceipt = {
      schemaVersion: 1,
      receiptId,
      requestId,
      scopeKey,
      ...(scopeKey !== CONTROLLER_PLUGIN_SCOPE_KEY ? { repoId: scopeKey } : {}),
      pluginId: pluginTag,
      actionId: input.actionId,
      semanticKey,
      status: 'failed',
      effectOutcome: 'failed',
      createdAt,
      origin: input.origin ?? { surface: 'effect_broker', actor: input.providerKind, correlationId: requestId },
      error: failure,
    };
    publishPluginRecordOnce(receiptPath, receipt);
    throw error;
  }
}
