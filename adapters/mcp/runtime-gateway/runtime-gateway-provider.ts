import type { Server } from '@modelcontextprotocol/server';
import type { RuntimeControllerServices } from '../../../src/runtime/root/controller-services';
import {
  registerRuntimeGatewayProvider,
  type RuntimeGatewayProvider,
  type RuntimeGatewayServerOptions,
} from '../../../src/runtime/root/gateway-adapter';
import { createForgeMcpServerFromContext, createMcpToolContext } from '../server';
import { controllerExposureSnapshot } from '../toolset';
import { registerDefaultAutopilotToolRouter } from './autopilot-tool-router';

export const runtimeGatewayProvider: RuntimeGatewayProvider = {
  createServer(
    _controller: RuntimeControllerServices,
    principalId: string,
    options: RuntimeGatewayServerOptions,
  ): Server {
    const context = createMcpToolContext({
      controllerHome: options.controllerHome,
      profile: 'controller',
      principalId,
      sessionId: options.sessionId,
      controllerType: options.controllerType,
      controllerInstanceId: options.runtimeInstanceId,
      runtimeSourceRoot: options.runtimeSourceRoot,
    });
    return createForgeMcpServerFromContext(context);
  },
  computeToolSurfaceFingerprint(options: Omit<RuntimeGatewayServerOptions, 'sessionId'>): string {
    const context = createMcpToolContext({
      controllerHome: options.controllerHome,
      profile: 'controller',
      controllerInstanceId: options.runtimeInstanceId,
      runtimeSourceRoot: options.runtimeSourceRoot,
    });
    return controllerExposureSnapshot(context).fingerprint;
  },
};

export function registerDefaultRuntimeGatewayProvider(): void {
  registerRuntimeGatewayProvider(runtimeGatewayProvider);
  registerDefaultAutopilotToolRouter();
}
