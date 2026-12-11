import { describe, expect, test } from 'bun:test';
import {
  COMPUTER_CAPTURE_CAPABILITY,
  COMPUTER_INPUT_CAPABILITY,
  COMPUTER_OBSERVE_CAPABILITY,
  type ComputerExecutionRequest,
  type ComputerRuntimeProviderCapabilityId,
} from '../../packages/protocols/computer/index';
import {
  ComputerProviderError,
  ComputerProviderRegistry,
  type ComputerProvider,
} from '../../packages/plugin-runtime/computer/index';
import { AssistantPluginError } from '../../src/runtime/plugins/errors';
import { rethrowNormalizedComputerProviderError } from '../../src/runtime/root/computer-composition';

function provider(
  providerId: string,
  capabilities: ComputerRuntimeProviderCapabilityId[] = [COMPUTER_OBSERVE_CAPABILITY],
  seen: ComputerExecutionRequest[] = [],
): ComputerProvider {
  return {
    providerId,
    capabilities,
    execute: async (request) => {
      seen.push(request);
      return { providerId, capability: request.capability };
    },
  };
}

describe('ComputerProviderRegistry authority', () => {
  test('rejects duplicate provider identity instead of silently replacing authority', () => {
    const registry = new ComputerProviderRegistry();
    registry.register(provider('native-a'));
    expect(() => registry.register(provider('native-a'))).toThrow(ComputerProviderError);
    try {
      registry.register(provider('native-a'));
    } catch (error) {
      expect(error).toMatchObject({ code: 'COMPUTER_PROVIDER_DUPLICATE_ID', retryable: false });
    }
  });

  test('fails with a typed unavailable error when no provider owns the capability', () => {
    const registry = new ComputerProviderRegistry();
    expect(() => registry.resolve(COMPUTER_CAPTURE_CAPABILITY)).toThrow(ComputerProviderError);
    try {
      registry.resolve(COMPUTER_CAPTURE_CAPABILITY);
    } catch (error) {
      expect(error).toMatchObject({ code: 'COMPUTER_PROVIDER_UNAVAILABLE', retryable: true });
    }
  });

  test('fails closed when capability ownership is ambiguous', () => {
    const registry = new ComputerProviderRegistry();
    registry.register(provider('native-b'));
    registry.register(provider('native-a'));
    try {
      registry.resolve(COMPUTER_OBSERVE_CAPABILITY);
      throw new Error('expected ambiguous provider resolution to fail');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'COMPUTER_PROVIDER_AMBIGUOUS',
        retryable: false,
        details: { providerIds: ['native-a', 'native-b'] },
      });
    }
  });

  test('dispatches declared Unified Computer capabilities through their provider', async () => {
    const registry = new ComputerProviderRegistry();
    const seen: ComputerExecutionRequest[] = [];
    registry.register(
      provider(
        'native-all',
        [COMPUTER_OBSERVE_CAPABILITY, COMPUTER_INPUT_CAPABILITY, COMPUTER_CAPTURE_CAPABILITY],
        seen,
      ),
    );

    await registry.execute(
      { capability: COMPUTER_OBSERVE_CAPABILITY, action: 'observe', interactionId: 'interaction-1' },
      1_000,
    );
    await registry.execute(
      { capability: COMPUTER_INPUT_CAPABILITY, action: 'key', interactionId: 'interaction-1', keys: ['ENTER'] },
      1_000,
    );
    await registry.execute(
      { capability: COMPUTER_CAPTURE_CAPABILITY, action: 'screenshot', scope: 'window', windowId: 7 },
      1_000,
    );

    expect(seen.map((request) => request.capability)).toEqual([
      COMPUTER_OBSERVE_CAPABILITY,
      COMPUTER_INPUT_CAPABILITY,
      COMPUTER_CAPTURE_CAPABILITY,
    ]);
  });

  test('does not dispatch an undeclared partial capability to an otherwise healthy provider', async () => {
    const registry = new ComputerProviderRegistry();
    registry.register(provider('observe-only'));
    await expect(
      registry.execute(
        { capability: COMPUTER_INPUT_CAPABILITY, action: 'key', interactionId: 'interaction-1', keys: ['ENTER'] },
        1_000,
      ),
    ).rejects.toMatchObject({ code: 'COMPUTER_PROVIDER_UNAVAILABLE' });
  });

  test('keeps provider snapshots deterministic without making insertion order authority', () => {
    const registry = new ComputerProviderRegistry();
    registry.register(provider('native-b'));
    registry.register(provider('native-a'));
    expect(registry.snapshot().map((entry) => entry.providerId)).toEqual(['native-a', 'native-b']);
  });

  test('routes unambiguously by explicit providerId, platform, transport, or targetKind without fallback', async () => {
    const registry = new ComputerProviderRegistry();
    const seenMac: ComputerExecutionRequest[] = [];
    const seenWin: ComputerExecutionRequest[] = [];
    registry.register({
      ...provider('macos-native', [COMPUTER_OBSERVE_CAPABILITY], seenMac),
      platform: 'darwin',
      transport: 'macos-native-ax',
      targetKinds: ['desktop', 'element'],
    });
    registry.register({
      ...provider('windows-uia', [COMPUTER_OBSERVE_CAPABILITY], seenWin),
      platform: 'linux',
      transport: 'wsl-windows-uia-powershell',
      targetKinds: ['desktop', 'window'],
    });

    // Without routing hint, still fails closed as ambiguous.
    expect(() => registry.resolve(COMPUTER_OBSERVE_CAPABILITY)).toThrow(ComputerProviderError);

    // Explicit providerId / platform / transport / targetKind disambiguates deterministically.
    expect(registry.resolve(COMPUTER_OBSERVE_CAPABILITY, { providerId: 'windows-uia' }).providerId).toBe('windows-uia');
    expect(registry.resolve(COMPUTER_OBSERVE_CAPABILITY, { platform: 'darwin' }).providerId).toBe('macos-native');
    expect(registry.resolve(COMPUTER_OBSERVE_CAPABILITY, { transport: 'wsl-windows-uia-powershell' }).providerId).toBe(
      'windows-uia',
    );
    expect(registry.resolve(COMPUTER_OBSERVE_CAPABILITY, { targetKind: 'element' }).providerId).toBe('macos-native');

    // Non-matching explicit providerId fails closed instead of falling back to the other provider.
    try {
      registry.resolve(COMPUTER_OBSERVE_CAPABILITY, { providerId: 'missing-provider' });
      throw new Error('expected missing explicit provider to fail closed');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'COMPUTER_PROVIDER_UNAVAILABLE',
        details: { requestedProviderId: 'missing-provider' },
      });
    }

    await registry.execute(
      { capability: COMPUTER_OBSERVE_CAPABILITY, action: 'observe', interactionId: 'win-1' },
      1_000,
      { transport: 'wsl-windows-uia-powershell' },
    );
    expect(seenWin).toHaveLength(1);
    expect(seenMac).toHaveLength(0);
  });

  test('validates provider results at the typed boundary and surfaces structured provider errors', async () => {
    const registry = new ComputerProviderRegistry();
    registry.register({
      providerId: 'bad-result-provider',
      capabilities: [COMPUTER_OBSERVE_CAPABILITY],
      execute: async () => null as unknown as Record<string, unknown>,
    });
    await expect(
      registry.execute({ capability: COMPUTER_OBSERVE_CAPABILITY, action: 'observe', interactionId: 'i-1' }, 1_000),
    ).rejects.toMatchObject({
      code: 'COMPUTER_PROVIDER_INVALID_RESULT',
      retryable: false,
      effectOutcome: 'outcome_unknown',
    });

    const errRegistry = new ComputerProviderRegistry();
    errRegistry.register({
      providerId: 'err-payload-provider',
      capabilities: [COMPUTER_OBSERVE_CAPABILITY],
      execute: async () => ({
        error: { code: 'TARGET_LOST', message: 'Target vanished', retryable: true, effectOutcome: 'outcome_unknown' },
      }),
    });
    await expect(
      errRegistry.execute({ capability: COMPUTER_OBSERVE_CAPABILITY, action: 'observe', interactionId: 'i-2' }, 1_000),
    ).rejects.toMatchObject({
      code: 'TARGET_LOST',
      retryable: true,
      effectOutcome: 'outcome_unknown',
    });
  });

  test('defers provider disposal until in-flight executions settle and rejects new work once disposed', async () => {
    const registry = new ComputerProviderRegistry();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let disposedCount = 0;

    registry.register({
      providerId: 'slow-native',
      capabilities: [COMPUTER_OBSERVE_CAPABILITY],
      execute: async () => {
        await gate;
        return { observed: true };
      },
      dispose: () => {
        disposedCount += 1;
      },
    });

    const inFlight = registry.execute(
      { capability: COMPUTER_OBSERVE_CAPABILITY, action: 'observe', interactionId: 'live-1' },
      1_000,
    );
    expect(registry.inFlightCount()).toBe(1);

    // Disposing while in-flight must NOT tear down the underlying provider yet.
    registry.dispose();
    expect(registry.isDisposed()).toBe(true);
    expect(disposedCount).toBe(0);

    // New work on the disposed registry is rejected immediately.
    await expect(
      registry.execute({ capability: COMPUTER_OBSERVE_CAPABILITY, action: 'observe', interactionId: 'live-2' }, 1_000),
    ).rejects.toMatchObject({ code: 'COMPUTER_PROVIDER_DISPOSED', retryable: true });

    // Once the in-flight execution completes, disposal finalizes cleanly.
    release();
    const result = await inFlight;
    expect(result).toEqual({ observed: true });
    expect(registry.inFlightCount()).toBe(0);
    expect(disposedCount).toBe(1);
  });

  test('withActiveProvider tracks in-flight compatibility calls and fails closed for unknown or disposed providers', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let disposedCount = 0;

    const registry = new ComputerProviderRegistry();
    registry.register({
      providerId: 'desktop_operator',
      capabilities: [COMPUTER_OBSERVE_CAPABILITY],
      platform: 'darwin',
      transport: 'macos-native-ax',
      execute: async () => ({ ok: true }),
      dispose: () => {
        disposedCount += 1;
      },
    });

    await expect(registry.withActiveProvider('missing_provider', async () => ({ ok: true }))).rejects.toMatchObject({
      code: 'COMPUTER_PROVIDER_UNAVAILABLE',
    });

    const inFlight = registry.withActiveProvider('desktop_operator', async (provider) => {
      await gate;
      return { providerId: provider.providerId };
    });
    expect(registry.inFlightCount()).toBe(1);

    registry.dispose();
    expect(disposedCount).toBe(0);
    await expect(registry.withActiveProvider('desktop_operator', async () => ({ ok: true }))).rejects.toMatchObject({
      code: 'COMPUTER_PROVIDER_DISPOSED',
    });

    release();
    expect(await inFlight).toEqual({ providerId: 'desktop_operator' });
    expect(registry.inFlightCount()).toBe(0);
    expect(disposedCount).toBe(1);
  });

  test('rethrowNormalizedComputerProviderError preserves typed effect outcomes and honors unavailable overrides', () => {
    const unknownOutcome = new ComputerProviderError('COMPUTER_PROVIDER_TIMEOUT', 'Provider timed out after click.', {
      retryable: false,
      effectOutcome: 'outcome_unknown',
      details: { providerId: 'desktop_operator' },
    });
    let caught: unknown;
    try {
      rethrowNormalizedComputerProviderError(unknownOutcome);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AssistantPluginError);
    expect(caught).toMatchObject({
      code: 'COMPUTER_PROVIDER_TIMEOUT',
      retryable: false,
      effectOutcome: 'outcome_unknown',
      details: { providerId: 'desktop_operator' },
    });

    const unavailable = new ComputerProviderError('COMPUTER_PROVIDER_UNAVAILABLE', 'No provider registered.', {
      retryable: true,
    });
    let overridden: unknown;
    try {
      rethrowNormalizedComputerProviderError(unavailable, {
        code: 'PLUGIN_BROWSER_NATIVE_COMPATIBILITY_PROVIDER_UNAVAILABLE',
        message: 'Native Browser compatibility requires the macOS Desktop Operator provider.',
        details: { providerId: 'desktop_operator' },
      });
    } catch (error) {
      overridden = error;
    }
    expect(overridden).toBeInstanceOf(AssistantPluginError);
    expect(overridden).toMatchObject({
      code: 'PLUGIN_BROWSER_NATIVE_COMPATIBILITY_PROVIDER_UNAVAILABLE',
      retryable: true,
      details: { providerId: 'desktop_operator' },
    });
  });
});
