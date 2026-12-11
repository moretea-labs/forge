import type {
  ComputerRuntimeProviderCapabilityId,
  ComputerRuntimeProviderExecutionRequest,
} from '../../protocols/computer/index';
import { ComputerProviderError } from './provider-error';

export type ComputerProviderPlatform = 'darwin' | 'linux' | 'win32';

/** Explicit fail-closed routing constraints supplied by the caller or target authority. */
export interface ComputerProviderRoutingHint {
  providerId?: string;
  platform?: ComputerProviderPlatform;
  transport?: string;
  targetKind?: string;
}

/**
 * Strongly typed provider execution result base.
 * Concrete capabilities return structured payloads while preserving forward-compatible
 * provider-specific diagnostic keys without falling back to `any`.
 */
export interface ComputerProviderResultRecord {
  readonly [key: string]: unknown;
}

export interface ComputerObserveProviderResult extends ComputerProviderResultRecord {
  observed?: boolean;
  observationOnly?: boolean;
  interactionId?: string;
  tree?: unknown;
  root?: unknown;
}

export interface ComputerElementObserveProviderResult extends ComputerProviderResultRecord {
  root?: unknown;
  target?: unknown;
}

export interface ComputerElementActionProviderResult extends ComputerProviderResultRecord {
  performed?: boolean;
  action?: string;
}

export interface ComputerInputProviderResult extends ComputerProviderResultRecord {
  performed?: boolean;
}

export interface ComputerCaptureProviderResult extends ComputerProviderResultRecord {
  path?: string;
  imagePath?: string;
  width?: number;
  height?: number;
}

export interface ComputerConsoleUnlockProviderResult extends ComputerProviderResultRecord {
  status?: string;
  unlocked?: boolean;
  credentialHandle?: string;
}

export type ComputerProviderExecutionResult =
  | ComputerObserveProviderResult
  | ComputerElementObserveProviderResult
  | ComputerElementActionProviderResult
  | ComputerInputProviderResult
  | ComputerCaptureProviderResult
  | ComputerConsoleUnlockProviderResult;

/** Concrete OS/browser implementations live in adapters. Plugin Runtime owns typed dispatch only. */
export interface ComputerProvider {
  providerId: string;
  capabilities: readonly ComputerRuntimeProviderCapabilityId[];
  readonly platform?: ComputerProviderPlatform;
  readonly transport?: string;
  readonly targetKinds?: readonly string[];
  execute(
    request: ComputerRuntimeProviderExecutionRequest,
    timeoutMs: number,
  ): Promise<ComputerProviderExecutionResult>;
  dispose?(): void;
}

export function computerProviderSupports(
  provider: ComputerProvider,
  capability: ComputerRuntimeProviderCapabilityId,
): boolean {
  return provider.capabilities.includes(capability);
}

export function assertValidComputerProviderResult(
  request: ComputerRuntimeProviderExecutionRequest,
  result: unknown,
): Record<string, unknown> {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new ComputerProviderError(
      'COMPUTER_PROVIDER_INVALID_RESULT',
      `Computer provider returned a non-object result for ${request.capability}/${request.action}.`,
      {
        retryable: false,
        effectOutcome: 'outcome_unknown',
        details: {
          capability: request.capability,
          action: request.action,
          receivedType: result === null ? 'null' : Array.isArray(result) ? 'array' : typeof result,
        },
      },
    );
  }
  const record = result as Record<string, unknown>;
  if ('error' in record && record.error && typeof record.error === 'object' && !Array.isArray(record.error)) {
    const err = record.error as Record<string, unknown>;
    if (typeof err.code === 'string' && err.code.trim()) {
      throw new ComputerProviderError(
        err.code.trim(),
        typeof err.message === 'string' && err.message.trim()
          ? err.message.trim()
          : `Computer provider reported ${err.code.trim()} for ${request.capability}/${request.action}.`,
        {
          retryable: err.retryable === true,
          effectOutcome: err.effectOutcome === 'outcome_unknown' ? 'outcome_unknown' : 'failed',
          details: { capability: request.capability, action: request.action },
        },
      );
    }
  }
  return record;
}
