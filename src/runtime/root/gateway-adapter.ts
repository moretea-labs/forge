import type { Server } from '@modelcontextprotocol/server';
import type { RuntimeControllerServices } from './controller-services';

export interface RuntimeGatewayServerOptions {
  controllerHome: string;
  runtimeInstanceId: string;
  runtimeSourceRoot: string;
  sessionId?: string;
  controllerType?: 'chatgpt' | 'codex' | 'claude' | 'grok';
}

export interface RuntimeGatewayProvider {
  createServer(
    controller: RuntimeControllerServices,
    principalId: string,
    options: RuntimeGatewayServerOptions,
  ): Server;
  computeToolSurfaceFingerprint(options: Omit<RuntimeGatewayServerOptions, 'sessionId'>): string;
}

let registeredGatewayProvider: RuntimeGatewayProvider | undefined;

export function registerRuntimeGatewayProvider(provider: RuntimeGatewayProvider): void {
  registeredGatewayProvider = provider;
}

function requireRuntimeGatewayProvider(): RuntimeGatewayProvider {
  if (!registeredGatewayProvider) {
    throw new Error('RUNTIME_GATEWAY_PROVIDER_UNREGISTERED');
  }
  return registeredGatewayProvider;
}

/**
 * Build the authoritative Controller MCP surface inside the Canonical Runtime.
 *
 * The public OAuth Gateway is intentionally a thin proxy. It must never execute
 * Runtime-owned write operations in its own source-checkout process. The Runtime
 * owns the write claim, Process Runtime leases, Scheduler, and source identity,
 * so all Controller tools ultimately execute here.
 */
export function createRuntimeGatewayServer(
  controller: RuntimeControllerServices,
  principalId: string,
  options: RuntimeGatewayServerOptions,
): Server {
  return requireRuntimeGatewayProvider().createServer(controller, principalId, options);
}

/** The Canonical Runtime is the sole publisher of the MCP schema fence. */
export function runtimeGatewayToolSurfaceFingerprint(options: Omit<RuntimeGatewayServerOptions, 'sessionId'>): string {
  return requireRuntimeGatewayProvider().computeToolSurfaceFingerprint(options);
}
