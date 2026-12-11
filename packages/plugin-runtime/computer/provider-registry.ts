import type {
  ComputerRuntimeProviderCapabilityId,
  ComputerRuntimeProviderExecutionRequest,
} from '../../protocols/computer/index';
import {
  assertValidComputerProviderResult,
  computerProviderSupports,
  type ComputerProvider,
  type ComputerProviderPlatform,
  type ComputerProviderRoutingHint,
} from './provider';
import { ComputerProviderError } from './provider-error';

export interface ComputerProviderSnapshot {
  providerId: string;
  capabilities: ComputerRuntimeProviderCapabilityId[];
  platform?: ComputerProviderPlatform;
  transport?: string;
  targetKinds?: string[];
}

export class ComputerProviderRegistry {
  private readonly providers = new Map<string, ComputerProvider>();
  private activeExecutions = 0;
  private disposed = false;
  private providersDisposed = false;

  register(provider: ComputerProvider): void {
    if (this.disposed) {
      throw new ComputerProviderError(
        'COMPUTER_PROVIDER_DISPOSED',
        `Cannot register Computer provider ${provider.providerId} on a disposed registry.`,
        { retryable: true, details: { providerId: provider.providerId } },
      );
    }
    if (this.providers.has(provider.providerId)) {
      throw new ComputerProviderError(
        'COMPUTER_PROVIDER_DUPLICATE_ID',
        `Computer provider ${provider.providerId} is already registered.`,
        { retryable: false, details: { providerId: provider.providerId } },
      );
    }
    this.providers.set(provider.providerId, provider);
  }

  resolve(capability: ComputerRuntimeProviderCapabilityId, routing?: ComputerProviderRoutingHint): ComputerProvider {
    if (this.disposed) {
      throw new ComputerProviderError(
        'COMPUTER_PROVIDER_DISPOSED',
        `Computer provider registry is disposed and cannot resolve ${capability}.`,
        { retryable: true, details: { capability } },
      );
    }

    let matches = [...this.providers.values()].filter((candidate) => computerProviderSupports(candidate, capability));

    if (routing?.providerId) {
      matches = matches.filter((candidate) => candidate.providerId === routing.providerId);
      if (matches.length === 0) {
        throw new ComputerProviderError(
          'COMPUTER_PROVIDER_UNAVAILABLE',
          `Requested Computer provider ${routing.providerId} is unavailable for ${capability}.`,
          {
            retryable: true,
            details: { capability, requestedProviderId: routing.providerId },
          },
        );
      }
    }
    if (routing?.platform) {
      matches = matches.filter((candidate) => candidate.platform === routing.platform);
    }
    if (routing?.transport) {
      matches = matches.filter((candidate) => candidate.transport === routing.transport);
    }
    if (routing?.targetKind) {
      matches = matches.filter((candidate) => candidate.targetKinds?.includes(routing.targetKind!) === true);
    }

    if (matches.length === 0) {
      throw new ComputerProviderError(
        'COMPUTER_PROVIDER_UNAVAILABLE',
        `No Computer provider is registered for ${capability}.`,
        {
          retryable: true,
          details: {
            capability,
            ...(routing?.providerId ? { requestedProviderId: routing.providerId } : {}),
            ...(routing?.platform ? { platform: routing.platform } : {}),
            ...(routing?.transport ? { transport: routing.transport } : {}),
            ...(routing?.targetKind ? { targetKind: routing.targetKind } : {}),
          },
        },
      );
    }
    if (matches.length > 1) {
      throw new ComputerProviderError(
        'COMPUTER_PROVIDER_AMBIGUOUS',
        `Multiple Computer providers are registered for ${capability} without an explicit selection policy.`,
        {
          retryable: false,
          details: {
            capability,
            providerIds: matches.map((provider) => provider.providerId).sort(),
            ...(routing?.platform ? { platform: routing.platform } : {}),
            ...(routing?.transport ? { transport: routing.transport } : {}),
            ...(routing?.targetKind ? { targetKind: routing.targetKind } : {}),
          },
        },
      );
    }
    return matches[0]!;
  }

  private async runTracked<T>(operation: () => Promise<T>): Promise<T> {
    this.activeExecutions += 1;
    try {
      return await operation();
    } finally {
      this.activeExecutions -= 1;
      if (this.disposed && this.activeExecutions === 0 && !this.providersDisposed) {
        this.finalizeDispose();
      }
    }
  }

  /**
   * Executes a provider-scoped compatibility operation under the registry's
   * in-flight lifecycle guard so disposal is deferred until the call settles.
   */
  async withActiveProvider<T>(providerId: string, operation: (provider: ComputerProvider) => Promise<T>): Promise<T> {
    if (this.disposed) {
      throw new ComputerProviderError(
        'COMPUTER_PROVIDER_DISPOSED',
        `Computer provider registry is disposed and cannot access ${providerId}.`,
        { retryable: true, details: { providerId } },
      );
    }
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new ComputerProviderError(
        'COMPUTER_PROVIDER_UNAVAILABLE',
        `Computer provider ${providerId} is not registered.`,
        { retryable: true, details: { providerId } },
      );
    }
    return await this.runTracked(() => operation(provider));
  }

  async execute(
    request: ComputerRuntimeProviderExecutionRequest,
    timeoutMs: number,
    routing?: ComputerProviderRoutingHint,
  ): Promise<Record<string, unknown>> {
    const provider = this.resolve(request.capability, routing);
    return await this.runTracked(async () => {
      const rawResult = await provider.execute(request, timeoutMs);
      return assertValidComputerProviderResult(request, rawResult);
    });
  }

  private finalizeDispose(): void {
    if (this.providersDisposed) return;
    this.providersDisposed = true;
    for (const provider of this.providers.values()) provider.dispose?.();
    this.providers.clear();
  }

  /**
   * Marks the registry disposed so no new executions start.
   * If actions are currently in-flight, underlying provider disposal is deferred
   * until the last active execution settles so live RPCs are never torn down mid-flight.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.activeExecutions === 0) {
      this.finalizeDispose();
    }
  }

  inFlightCount(): number {
    return this.activeExecutions;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  snapshot(): ComputerProviderSnapshot[] {
    return [...this.providers.values()]
      .map((provider) => ({
        providerId: provider.providerId,
        capabilities: [...provider.capabilities],
        ...(provider.platform ? { platform: provider.platform } : {}),
        ...(provider.transport ? { transport: provider.transport } : {}),
        ...(provider.targetKinds ? { targetKinds: [...provider.targetKinds] } : {}),
      }))
      .sort((left, right) => left.providerId.localeCompare(right.providerId));
  }
}
