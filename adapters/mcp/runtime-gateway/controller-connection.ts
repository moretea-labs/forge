import { openSetupSessionViaPort, readSetupSessionSnapshot, type SetupSessionSnapshot } from '../setup-session-port';
import { runMcpSetupChatgpt } from '../setup';
import {
  configureSetupProfile,
  detectSetupPlatform,
  readSetupProfile,
  resolveControllerGuidance,
  resolveControllerGuidanceAsync,
  resolveTunnelGuidance,
  resolveTunnelGuidanceAsync,
  setupConnectorAuthMode,
  type SetupControllerKind,
  type SetupPlatformSnapshot,
  type SetupTunnelProvider,
} from '../setup-profile';

export interface ControllerConnectionSnapshot {
  schemaVersion: 1;
  configured: boolean;
  ready: boolean;
  profile?: {
    primaryController: SetupControllerKind;
    controllers: SetupControllerKind[];
    tunnelProvider: SetupTunnelProvider;
  };
  controller: {
    ready: boolean;
    controller?: SetupControllerKind;
    title: string;
    detail: string;
  };
  tunnel: {
    ready: boolean;
    provider: SetupTunnelProvider;
    title: string;
    detail: string;
  };
  repair: {
    available: boolean;
    action: 'repair_connector';
    label: string;
  };
  setup?: {
    status: SetupSessionSnapshot['status'];
    nextAction?: {
      id: string;
      summary: string;
      risk: string;
      requiresUser: boolean;
    };
  };
}

function setupProjection(session: SetupSessionSnapshot | undefined): ControllerConnectionSnapshot['setup'] | undefined {
  if (!session) return undefined;
  const bootstrapAction = session.nextAction
    ? session.bootstrap?.actions.find((entry) => entry.id === session.nextAction?.id)
    : undefined;
  return {
    status: session.status,
    ...(session.nextAction
      ? {
          nextAction: {
            id: session.nextAction.id,
            summary: session.nextAction.reason,
            risk: session.nextAction.risk,
            requiresUser: bootstrapAction?.owner === 'user',
          },
        }
      : {}),
  };
}

export interface ControllerConnectionOptions {
  setupRoot?: string;
  platform?: SetupPlatformSnapshot;
  env?: NodeJS.ProcessEnv;
  bypassCache?: boolean;
}

const CONNECTION_SNAPSHOT_CACHE_TTL_MS = 30_000;
const connectionSnapshotCache = new Map<
  string,
  { snapshot: ControllerConnectionSnapshot; expiresAt: number }
>();
const connectionSnapshotInFlight = new Map<string, Promise<ControllerConnectionSnapshot>>();

function connectionCacheKey(controllerHome: string, setupRoot?: string): string {
  return `${controllerHome}::${setupRoot ?? ''}`;
}

export function invalidateControllerConnectionSnapshotCache(controllerHome?: string): void {
  if (!controllerHome) {
    connectionSnapshotCache.clear();
    return;
  }
  const prefix = `${controllerHome}::`;
  for (const key of connectionSnapshotCache.keys()) {
    if (key.startsWith(prefix)) connectionSnapshotCache.delete(key);
  }
}

function buildUnconfiguredSnapshot(setup: ControllerConnectionSnapshot['setup']): ControllerConnectionSnapshot {
  return {
    schemaVersion: 1,
    configured: false,
    ready: false,
    controller: {
      ready: false,
      title: 'Configure a Forge controller',
      detail:
        'No Forge setup profile is configured yet. Choose the controller and transport through Forge setup before connecting this client.',
    },
    tunnel: {
      ready: false,
      provider: 'none',
      title: 'Remote connection not configured',
      detail: 'Remote transport status becomes available after Forge setup has a controller profile.',
    },
    repair: { available: false, action: 'repair_connector', label: 'Refresh Forge Connector' },
    ...(setup ? { setup } : {}),
  };
}

export async function readControllerConnectionSnapshotAsync(
  controllerHome: string,
  options: ControllerConnectionOptions = {},
): Promise<ControllerConnectionSnapshot> {
  const canCache = !options.bypassCache && !options.platform && !options.env;
  const key = connectionCacheKey(controllerHome, options.setupRoot);
  if (canCache) {
    const cached = connectionSnapshotCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.snapshot;
    }
    const existing = connectionSnapshotInFlight.get(key);
    if (existing) return existing;
  }

  const run = (async (): Promise<ControllerConnectionSnapshot> => {
    const profile = readSetupProfile({ setupRoot: options.setupRoot });
    const setup = setupProjection(readSetupSessionSnapshot({ setupRoot: options.setupRoot, env: options.env }));
    if (!profile) {
      return buildUnconfiguredSnapshot(setup);
    }
    const platform = options.platform ?? detectSetupPlatform({ env: options.env });
    const [controllerGuidance, tunnelGuidance] = await Promise.all([
      resolveControllerGuidanceAsync(profile, { controllerHome }),
      resolveTunnelGuidanceAsync(profile, platform, { controllerHome, env: options.env }),
    ]);
    const repairAvailable =
      controllerGuidance?.ready === false &&
      (controllerGuidance.controller === 'chatgpt' || controllerGuidance.controller === 'mcp');
    const controllerReady = controllerGuidance === undefined;
    const snapshot: ControllerConnectionSnapshot = {
      schemaVersion: 1,
      configured: true,
      ready: controllerReady && tunnelGuidance.ready,
      profile: {
        primaryController: profile.primaryController,
        controllers: [...profile.controllers],
        tunnelProvider: profile.tunnel.provider,
      },
      controller: controllerGuidance ?? {
        ready: true,
        controller: profile.primaryController,
        title: 'Forge controller configured',
        detail: 'The configured controller endpoints match the current Forge setup profile.',
      },
      tunnel: {
        ready: tunnelGuidance.ready,
        provider: tunnelGuidance.provider,
        title: tunnelGuidance.title,
        detail: tunnelGuidance.detail,
      },
      repair: {
        available: repairAvailable,
        action: 'repair_connector',
        label: 'Refresh Forge Connector',
      },
      ...(setup ? { setup } : {}),
    };
    if (canCache) {
      connectionSnapshotCache.set(key, {
        snapshot,
        expiresAt: Date.now() + CONNECTION_SNAPSHOT_CACHE_TTL_MS,
      });
    }
    return snapshot;
  })();

  if (canCache) {
    connectionSnapshotInFlight.set(key, run);
  }
  try {
    return await run;
  } finally {
    if (canCache) {
      connectionSnapshotInFlight.delete(key);
    }
  }
}

export function readControllerConnectionSnapshot(
  controllerHome: string,
  options: ControllerConnectionOptions = {},
): ControllerConnectionSnapshot {
  const profile = readSetupProfile({ setupRoot: options.setupRoot });
  const setup = setupProjection(readSetupSessionSnapshot({ setupRoot: options.setupRoot, env: options.env }));
  if (!profile) {
    return {
      schemaVersion: 1,
      configured: false,
      ready: false,
      controller: {
        ready: false,
        title: 'Configure a Forge controller',
        detail:
          'No Forge setup profile is configured yet. Choose the controller and transport through Forge setup before connecting this client.',
      },
      tunnel: {
        ready: false,
        provider: 'none',
        title: 'Remote connection not configured',
        detail: 'Remote transport status becomes available after Forge setup has a controller profile.',
      },
      repair: { available: false, action: 'repair_connector', label: 'Refresh Forge Connector' },
      ...(setup ? { setup } : {}),
    };
  }

  const controllerGuidance = resolveControllerGuidance(profile, { controllerHome });
  const tunnelGuidance = resolveTunnelGuidance(profile, options.platform ?? detectSetupPlatform({ env: options.env }), {
    controllerHome,
    env: options.env,
  });
  const repairAvailable =
    controllerGuidance?.ready === false &&
    (controllerGuidance.controller === 'chatgpt' || controllerGuidance.controller === 'mcp');
  const controllerReady = controllerGuidance === undefined;

  return {
    schemaVersion: 1,
    configured: true,
    ready: controllerReady && tunnelGuidance.ready,
    profile: {
      primaryController: profile.primaryController,
      controllers: [...profile.controllers],
      tunnelProvider: profile.tunnel.provider,
    },
    controller: controllerGuidance ?? {
      ready: true,
      controller: profile.primaryController,
      title: 'Forge controller configured',
      detail: 'The configured controller endpoints match the current Forge setup profile.',
    },
    tunnel: {
      ready: tunnelGuidance.ready,
      provider: tunnelGuidance.provider,
      title: tunnelGuidance.title,
      detail: tunnelGuidance.detail,
    },
    repair: {
      available: repairAvailable,
      action: 'repair_connector',
      label: 'Refresh Forge Connector',
    },
    ...(setup ? { setup } : {}),
  };
}

export function configureInitialControllerConnection(
  controllerHome: string,
  input: { controller: string; tunnel?: string },
  options: ControllerConnectionOptions = {},
): { connection: ControllerConnectionSnapshot } {
  if (readSetupProfile({ setupRoot: options.setupRoot })) {
    throw new Error('CONTROLLER_CONNECTION_ALREADY_CONFIGURED');
  }
  const controller = input.controller.trim();
  const tunnel = input.tunnel?.trim() || (controller === 'chatgpt' || controller === 'mcp' ? 'auto' : 'none');
  if (!['chatgpt', 'codex', 'claude', 'mcp'].includes(controller)) {
    throw new Error('CONTROLLER_CONNECTION_CONTROLLER_INVALID');
  }
  if (!['auto', 'none'].includes(tunnel)) {
    throw new Error('CONTROLLER_CONNECTION_TUNNEL_INVALID');
  }
  const profile = configureSetupProfile({
    setupRoot: options.setupRoot,
    controller,
    tunnel,
  });
  if (profile.controllers.some((entry) => entry === 'chatgpt' || entry === 'mcp')) {
    runMcpSetupChatgpt({
      controllerHome,
      userLevel: true,
      ...(profile.tunnel.endpoint ? { endpoint: profile.tunnel.endpoint } : {}),
      clearEndpoint: !profile.tunnel.endpoint,
      connectorAuthMode: setupConnectorAuthMode(profile),
    });
  }
  openSetupSessionViaPort({
    setupRoot: options.setupRoot,
    env: options.env,
    controllerHome,
    profile,
  });
  invalidateControllerConnectionSnapshotCache(controllerHome);
  return { connection: readControllerConnectionSnapshot(controllerHome, options) };
}

export function repairControllerConnection(
  controllerHome: string,
  options: ControllerConnectionOptions = {},
): { changed: boolean; changedCount: number; connection: ControllerConnectionSnapshot } {
  const profile = readSetupProfile({ setupRoot: options.setupRoot });
  if (!profile) throw new Error('CONTROLLER_CONNECTION_PROFILE_REQUIRED');
  const guidance = resolveControllerGuidance(profile, { controllerHome });
  if (!guidance || (guidance.controller !== 'chatgpt' && guidance.controller !== 'mcp')) {
    throw new Error('CONTROLLER_CONNECTION_REPAIR_UNAVAILABLE');
  }

  const repaired = runMcpSetupChatgpt({
    controllerHome,
    userLevel: true,
    connectorAuthMode: setupConnectorAuthMode(profile),
    ...(profile.tunnel.endpoint ? { endpoint: profile.tunnel.endpoint } : { clearEndpoint: true }),
  });
  invalidateControllerConnectionSnapshotCache(controllerHome);
  return {
    changed: repaired.changed.length > 0,
    changedCount: repaired.changed.length,
    connection: readControllerConnectionSnapshot(controllerHome, options),
  };
}
