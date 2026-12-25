import { resolveRepoPreferredControllerHome } from '../../../src/effects/controller-home';
import { readControllerPluginConfig } from '../../../src/runtime/plugins/config-store';

interface BrowserPluginCdpConfig {
  enabled?: boolean;
  browserMode?: string;
  cdpEndpoint?: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function normalizeBrowserCdpEndpoint(rawEndpoint: string): string {
  let endpoint: URL;
  try {
    endpoint = new URL(rawEndpoint);
  } catch {
    throw new Error('CHATGPT_BRIDGE_BROWSER_CDP_ENDPOINT_INVALID');
  }
  if (
    endpoint.protocol !== 'http:' ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    (endpoint.pathname !== '/' && endpoint.pathname !== '') ||
    !LOOPBACK_HOSTS.has(endpoint.hostname.toLowerCase())
  ) {
    throw new Error('CHATGPT_BRIDGE_BROWSER_CDP_ENDPOINT_INVALID');
  }
  return endpoint.toString().replace(/\/+$/, '');
}

export function validateBrowserCdpWebSocketUrl(rawUrl: string, endpoint?: string): string {
  let wsUrl: URL;
  try {
    wsUrl = new URL(rawUrl);
  } catch {
    throw new Error('CHATGPT_BRIDGE_CDP_WEBSOCKET_INVALID');
  }
  if (
    wsUrl.protocol !== 'ws:' ||
    wsUrl.username ||
    wsUrl.password ||
    !LOOPBACK_HOSTS.has(wsUrl.hostname.toLowerCase())
  ) {
    throw new Error('CHATGPT_BRIDGE_CDP_WEBSOCKET_INVALID');
  }
  if (endpoint) {
    const base = new URL(endpoint);
    if (wsUrl.host.toLowerCase() !== base.host.toLowerCase()) {
      throw new Error('CHATGPT_BRIDGE_CDP_WEBSOCKET_ORIGIN_MISMATCH');
    }
  }
  return wsUrl.toString();
}

export function resolveBrowserCdpEndpoint(repoRoot: string): string {
  const config = readControllerPluginConfig<BrowserPluginCdpConfig>(
    resolveRepoPreferredControllerHome(repoRoot),
    'browser',
  );
  if (!config?.enabled || config.browserMode !== 'attach_preferred' || !config.cdpEndpoint) {
    throw new Error('CHATGPT_BRIDGE_BROWSER_CDP_NOT_CONFIGURED');
  }
  return normalizeBrowserCdpEndpoint(config.cdpEndpoint);
}

export function hasBrowserCdpEndpoint(repoRoot: string): boolean {
  try {
    resolveBrowserCdpEndpoint(repoRoot);
    return true;
  } catch {
    return false;
  }
}

interface BridgeCdpConnection {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any>;
  close(): void;
}

async function connectBridgeCdp(endpoint: string): Promise<BridgeCdpConnection> {
  const normalizedEndpoint = normalizeBrowserCdpEndpoint(endpoint);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  let response: Response;
  try {
    response = await fetch(new URL('/json/version', normalizedEndpoint), {
      redirect: 'manual',
      signal: controller.signal,
    });
  } catch {
    throw new Error('CHATGPT_BRIDGE_CDP_UNAVAILABLE');
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) throw new Error('CHATGPT_BRIDGE_CDP_UNAVAILABLE');
  const version = (await response.json()) as { webSocketDebuggerUrl?: string };
  if (!version.webSocketDebuggerUrl) throw new Error('CHATGPT_BRIDGE_CDP_WEBSOCKET_MISSING');

  const safeWsUrl = validateBrowserCdpWebSocketUrl(version.webSocketDebuggerUrl, normalizedEndpoint);
  const socket = new WebSocket(safeWsUrl);
  await new Promise<void>((resolveConnection, rejectConnection) => {
    const timer = setTimeout(() => {
      socket.close();
      rejectConnection(new Error('CHATGPT_BRIDGE_CDP_CONNECT_TIMEOUT'));
    }, 5000);
    socket.onopen = () => {
      clearTimeout(timer);
      resolveConnection();
    };
    socket.onerror = () => {
      clearTimeout(timer);
      rejectConnection(new Error('CHATGPT_BRIDGE_CDP_CONNECT_FAILED'));
    };
  });

  let nextId = 1;
  const pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const rejectPending = (message: string) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
    pending.clear();
  };
  socket.onmessage = (event) => {
    let message: any;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (typeof message.id !== 'number') return;
    const waiting = pending.get(message.id);
    if (!waiting) return;
    clearTimeout(waiting.timer);
    pending.delete(message.id);
    if (message.error) waiting.reject(new Error(message.error.message ?? JSON.stringify(message.error)));
    else waiting.resolve(message.result);
  };
  socket.onerror = () => rejectPending('CHATGPT_BRIDGE_CDP_CONNECTION_LOST');
  socket.onclose = () => rejectPending('CHATGPT_BRIDGE_CDP_CONNECTION_CLOSED');

  return {
    send(method, params = {}, sessionId) {
      if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CHATGPT_BRIDGE_CDP_NOT_OPEN'));
      const id = nextId++;
      return new Promise((resolveCommand, rejectCommand) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectCommand(new Error('CDP command timed out: ' + method));
        }, 10000);
        pending.set(id, { resolve: resolveCommand, reject: rejectCommand, timer });
        try {
          socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          rejectCommand(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    close() {
      socket.close();
    },
  };
}

async function readBridgeBrowserProfilePath(cdp: BridgeCdpConnection): Promise<string> {
  const target = (await cdp.send('Target.createTarget', { url: 'chrome://version', background: true })) as {
    targetId?: string;
  };
  if (!target.targetId) throw new Error('CHATGPT_BRIDGE_CDP_PROFILE_TARGET_UNAVAILABLE');
  let sessionId: string | undefined;
  try {
    const attached = (await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })) as {
      sessionId?: string;
    };
    sessionId = attached.sessionId;
    if (!sessionId) throw new Error('CHATGPT_BRIDGE_CDP_PROFILE_SESSION_UNAVAILABLE');
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Page.navigate', { url: 'chrome://version' }, sessionId);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const evaluated = (await cdp.send(
        'Runtime.evaluate',
        {
          expression: "document.querySelector('#profile_path')?.textContent?.trim() || ''",
          returnByValue: true,
        },
        sessionId,
      )) as { result?: { value?: unknown } };
      const profilePath = evaluated.result?.value;
      if (typeof profilePath === 'string' && profilePath.trim()) return profilePath.trim();
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    throw new Error('CHATGPT_BRIDGE_CDP_PROFILE_UNVERIFIED');
  } finally {
    if (sessionId) await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
    await cdp.send('Target.closeTarget', { targetId: target.targetId }).catch(() => undefined);
  }
}

function normalizeBridgeWindowsPath(value: string): string {
  let normalized = value.trim().replace(/^"|"$/g, '').replaceAll('/', '\\').toLowerCase();
  while (normalized.endsWith('\\')) normalized = normalized.slice(0, -1);
  return normalized;
}

export async function installBridgeExtensionViaCdp(
  endpoint: string,
  extensionPath: string,
  expectedProfilePath: string,
): Promise<void> {
  const cdp = await connectBridgeCdp(endpoint);
  try {
    const actualProfilePath = await readBridgeBrowserProfilePath(cdp);
    if (normalizeBridgeWindowsPath(actualProfilePath) !== normalizeBridgeWindowsPath(expectedProfilePath)) {
      throw new Error('CHATGPT_BRIDGE_CDP_PROFILE_MISMATCH');
    }
    const before = (await cdp.send('Extensions.getExtensions')) as {
      extensions?: Array<{ id: string; path: string; enabled: boolean }>;
    };
    const existing = (before.extensions ?? []).find(
      (entry) => normalizeBridgeWindowsPath(entry.path) === normalizeBridgeWindowsPath(extensionPath),
    );
    if (existing && !existing.enabled) throw new Error('CHATGPT_BRIDGE_EXTENSION_DISABLED');
    await cdp.send('Extensions.loadUnpacked', { path: extensionPath });

    const after = (await cdp.send('Extensions.getExtensions')) as {
      extensions?: Array<{ id: string; path: string; enabled: boolean }>;
    };
    const installed = (after.extensions ?? []).find(
      (entry) => normalizeBridgeWindowsPath(entry.path) === normalizeBridgeWindowsPath(extensionPath),
    );
    if (!installed || !installed.enabled) throw new Error('CHATGPT_BRIDGE_EXTENSION_INSTALL_NOT_CONFIRMED');
  } finally {
    cdp.close();
  }
}
