/**
 * Browser unpacked-extension validation, native messaging host projection,
 * and CDP/managed-context extension installation and verification helpers.
 *
 * Extracted from plugins/browser-adapter.ts so extension lifecycle and
 * Vivaldi/Chromium CDP extension control stay decoupled from core page/session routing.
 */
import { createHash, randomUUID } from 'crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'fs';
import { homedir } from 'os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'path';
import type { CdpAttachAttempt } from '../../../packages/protocols/browser/index';
import {
  type BrowserPluginConfig,
  type BrowserProfileSelection,
  DEFAULT_TIMEOUT_MS,
  positiveNumber,
  requiredString,
  resolveConfiguredPath,
} from './browser-config-policy';
import { AssistantPluginError } from './errors';
import type { AssistantPluginActionExecutionInput } from './types';

export type BrowserExtensionTargetLike = { url(): string };

export type BrowserExtensionCdpSessionLike = {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach?(): Promise<void>;
};

export type BrowserExtensionContextLike = {
  browser?(): BrowserExtensionBrowserLike | null;
  serviceWorkers?(): BrowserExtensionTargetLike[];
  backgroundPages?(): BrowserExtensionTargetLike[];
};

export type BrowserExtensionBrowserLike = {
  newBrowserCDPSession?(): Promise<BrowserExtensionCdpSessionLike>;
  close?(): Promise<void>;
  disconnect?(): Promise<void> | void;
};

export interface ManagedNativeMessagingHost {
  name: string;
  manifest: string;
}

export interface BrowserExtensionInfo {
  id: string;
  name?: string;
  version?: string;
  path: string;
  enabled: boolean;
}

export interface BrowserLevelCdpHandle {
  browser: BrowserExtensionBrowserLike;
  session: BrowserExtensionCdpSessionLike;
  endpoint: string;
}

export interface BrowserExtensionRuntimeDeps {
  listProcesses(): Array<{ pid: number; command: string }>;
  signalProcess(pid: number, signal: NodeJS.Signals): void;
  allocateLoopbackPort(): Promise<number>;
  launchProcess(executable: string, args: string[]): { pid?: number };
  connectBrowserCdp(endpoint: string, timeoutMs: number): Promise<BrowserExtensionCdpSessionLike>;
  waitForCdpEndpoint(endpoint: string, timeoutMs: number): Promise<CdpAttachAttempt>;
  browserLevelCdp(repoRoot: string, config: BrowserPluginConfig): Promise<BrowserLevelCdpHandle | undefined>;
  closeBrowserLevelCdp(handle: {
    browser: BrowserExtensionBrowserLike;
    session: BrowserExtensionCdpSessionLike;
  }): Promise<void>;
}

const FORGE_NATIVE_MESSAGING_DECLARATION = 'forge-native-messaging-host.json';

async function delay(ms: number): Promise<void> {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function pathWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

export function unpackedExtensionPath(input: AssistantPluginActionExecutionInput): {
  path: string;
  expectedId?: string;
  nativeHost?: ManagedNativeMessagingHost;
} {
  const requested = requiredString(input.args.extension_path, 'extension_path');
  if (!isAbsolute(requested))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'extension_path must be absolute.', {
      retryable: false,
    });
  if (!existsSync(requested) || !statSync(requested).isDirectory()) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'extension_path must reference an existing directory.',
      { retryable: false },
    );
  }
  const realPath = realpathSync(requested);
  const trustedRoots = [realpathSync(input.repoRoot)];
  const controllerBrowserRoot = join(resolve(input.controllerHome), 'supervisor', 'browser-adapter');
  if (existsSync(controllerBrowserRoot)) trustedRoots.push(realpathSync(controllerBrowserRoot));
  if (!trustedRoots.some((root) => pathWithin(root, realPath))) {
    throw new AssistantPluginError(
      'PLUGIN_POLICY_BLOCKED',
      'Unpacked extensions must resolve inside the repository or Controller-owned browser-adapter root.',
      { retryable: false },
    );
  }
  const manifestPath = join(realPath, 'manifest.json');
  if (
    !existsSync(manifestPath) ||
    !statSync(manifestPath).isFile() ||
    !pathWithin(realPath, realpathSync(manifestPath))
  ) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'Unpacked extension requires a regular manifest.json inside the extension directory.',
      { retryable: false },
    );
  }
  let manifest: { key?: unknown };
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { key?: unknown };
  } catch {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'Unpacked extension manifest.json must contain valid JSON.',
      { retryable: false },
    );
  }
  let expectedId: string | undefined;
  if (typeof manifest.key === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(manifest.key.trim())) {
    const bytes = Buffer.from(manifest.key.trim(), 'base64');
    if (bytes.length > 0)
      expectedId = createHash('sha256')
        .update(bytes)
        .digest('hex')
        .slice(0, 32)
        .replace(/[0-9a-f]/g, (nibble) => String.fromCharCode(97 + Number.parseInt(nibble, 16)));
  }
  const declarationPath = join(realPath, FORGE_NATIVE_MESSAGING_DECLARATION);
  let nativeHost: ManagedNativeMessagingHost | undefined;
  if (existsSync(declarationPath)) {
    if (!expectedId || !statSync(declarationPath).isFile() || !pathWithin(realPath, realpathSync(declarationPath))) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Managed native messaging declaration requires a regular file and stable extension manifest key.',
        { retryable: false },
      );
    }
    let declaration: {
      name?: unknown;
      description?: unknown;
      path?: unknown;
      type?: unknown;
      allowed_origins?: unknown;
    };
    try {
      declaration = JSON.parse(readFileSync(declarationPath, 'utf8')) as typeof declaration;
    } catch {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'forge-native-messaging-host.json must contain valid JSON.',
        { retryable: false },
      );
    }
    const name = typeof declaration.name === 'string' ? declaration.name.trim() : '';
    const hostPath = typeof declaration.path === 'string' ? declaration.path.trim() : '';
    const expectedOrigin = `chrome-extension://${expectedId}/`;
    if (
      !/^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/.test(name) ||
      declaration.type !== 'stdio' ||
      !isAbsolute(hostPath) ||
      !Array.isArray(declaration.allowed_origins) ||
      declaration.allowed_origins.length !== 1 ||
      declaration.allowed_origins[0] !== expectedOrigin
    ) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Managed native messaging declaration must bind one valid host name, stdio transport, absolute executable, and the exact stable extension origin.',
        { retryable: false },
      );
    }
    if (!existsSync(hostPath) || !statSync(hostPath).isFile()) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Managed native messaging host executable must exist as a regular file.',
        { retryable: false },
      );
    }
    const realHostPath = realpathSync(hostPath);
    if (!trustedRoots.some((root) => pathWithin(root, realHostPath))) {
      throw new AssistantPluginError(
        'PLUGIN_POLICY_BLOCKED',
        'Managed native messaging host executable must resolve inside an already trusted extension, repository, or Controller browser-adapter root.',
        { retryable: false },
      );
    }
    if (process.platform !== 'win32' && (statSync(realHostPath).mode & 0o111) === 0) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Managed native messaging host must be executable.',
        { retryable: false },
      );
    }
    nativeHost = {
      name,
      manifest: `${JSON.stringify(
        {
          name,
          description: typeof declaration.description === 'string' ? declaration.description.slice(0, 512) : '',
          path: realHostPath,
          type: 'stdio',
          allowed_origins: [expectedOrigin],
        },
        null,
        2,
      )}\n`,
    };
  }
  return { path: realPath, expectedId, nativeHost };
}

export function projectManagedNativeMessagingHost(
  profileDir: string,
  host: ManagedNativeMessagingHost | undefined,
): boolean {
  if (!host) return false;
  const root = join(profileDir, 'NativeMessagingHosts');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const target = join(root, `${host.name}.json`);
  if (existsSync(target) && readFileSync(target, 'utf8') === host.manifest) return false;
  const temporary = `${target}.${randomUUID().slice(0, 12)}.tmp`;
  writeFileSync(temporary, host.manifest, { mode: 0o600 });
  renameSync(temporary, target);
  return true;
}

export function extensionTargets(context: BrowserExtensionContextLike): string[] {
  return [...(context.serviceWorkers?.() ?? []), ...(context.backgroundPages?.() ?? [])].map((target) => target.url());
}

export async function waitForManagedExtension(
  context: BrowserExtensionContextLike,
  extensionId: string,
  timeoutMs: number,
): Promise<string> {
  const prefix = `chrome-extension://${extensionId}/`;
  const deadline = Date.now() + Math.min(Math.max(timeoutMs, 250), 10_000);
  while (Date.now() <= deadline) {
    const url = extensionTargets(context).find((candidate) => candidate.startsWith(prefix));
    if (url) return url;
    await delay(100);
  }
  throw new AssistantPluginError(
    'PLUGIN_BROWSER_EXTENSION_POSTCONDITION_FAILED',
    'Managed browser did not expose an exact runtime target for the requested extension id.',
    { retryable: true, details: { extensionId } },
  );
}

export async function browserCdpExtensionTarget(
  session: BrowserExtensionCdpSessionLike,
  extensionId: string,
): Promise<string | undefined> {
  const response = (await session.send('Target.getTargets')) as { targetInfos?: Array<{ url?: unknown }> };
  const prefix = `chrome-extension://${extensionId}/`;
  return (response.targetInfos ?? [])
    .map((target) => (typeof target.url === 'string' ? target.url : ''))
    .find((url) => url.startsWith(prefix));
}

export async function waitForBrowserCdpExtensionTarget(
  session: BrowserExtensionCdpSessionLike,
  extensionId: string,
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + Math.min(Math.max(timeoutMs, 250), 10_000);
  while (Date.now() <= deadline) {
    const target = await browserCdpExtensionTarget(session, extensionId);
    if (target) return target;
    await delay(100);
  }
  throw new AssistantPluginError(
    'PLUGIN_BROWSER_EXTENSION_POSTCONDITION_FAILED',
    'Browser-level CDP did not expose an exact runtime target for the requested extension id.',
    {
      retryable: true,
      details: { extensionId },
    },
  );
}

export async function cdpExtensionList(
  repoRoot: string,
  config: BrowserPluginConfig,
  deps: Pick<BrowserExtensionRuntimeDeps, 'browserLevelCdp' | 'closeBrowserLevelCdp'>,
): Promise<{ provider: string; endpoint: string; extensions: BrowserExtensionInfo[] } | undefined> {
  const handle = await deps.browserLevelCdp(repoRoot, config);
  if (!handle) return undefined;
  try {
    const result = (await handle.session.send('Extensions.getExtensions')) as { extensions?: BrowserExtensionInfo[] };
    return {
      provider: 'playwright-cdp',
      endpoint: handle.endpoint,
      extensions: Array.isArray(result.extensions) ? result.extensions : [],
    };
  } finally {
    await deps.closeBrowserLevelCdp(handle);
  }
}

export async function loadAndVerifyUnpackedExtension(
  session: BrowserExtensionCdpSessionLike,
  extensionPath: string,
  expectedId: string | undefined,
  enableInIncognito: boolean,
): Promise<BrowserExtensionInfo> {
  const loaded = (await session.send('Extensions.loadUnpacked', {
    path: extensionPath,
    ...(enableInIncognito ? { enableInIncognito: true } : {}),
  })) as { id?: string };
  const id = typeof loaded.id === 'string' && loaded.id.trim() ? loaded.id.trim() : undefined;
  if (!id)
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_EXTENSION_POSTCONDITION_FAILED',
      'Browser did not return an extension id after loadUnpacked.',
      { retryable: true },
    );
  if (expectedId && id !== expectedId) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_EXTENSION_POSTCONDITION_FAILED',
      'Browser returned an unpacked extension id that does not match the manifest-derived stable id.',
      {
        retryable: false,
        details: { extensionId: id, expectedExtensionId: expectedId },
      },
    );
  }
  const listed = (await session.send('Extensions.getExtensions')) as { extensions?: BrowserExtensionInfo[] };
  const exact = (listed.extensions ?? []).find((entry) => {
    if (entry.id !== id || entry.enabled !== true) return false;
    try {
      return realpathSync(entry.path) === extensionPath;
    } catch {
      return false;
    }
  });
  if (!exact)
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_EXTENSION_POSTCONDITION_FAILED',
      'Browser did not verify the exact enabled unpacked extension id/path after loadUnpacked.',
      { retryable: true, details: { extensionId: id } },
    );
  return exact;
}

export function customVivaldiExtensionInstall(
  config: BrowserPluginConfig,
  repoRoot: string,
): { executable: string } | undefined {
  if (config.profileMode !== 'custom' || !config.executablePath) return undefined;
  const executable = resolveConfiguredPath(repoRoot, config.executablePath);
  return basename(executable).toLowerCase() === 'vivaldi' ? { executable } : undefined;
}

function processUsesUserDataDir(command: string, profileDir: string): boolean {
  const expected = resolve(profileDir);
  const forms = [`--user-data-dir=${expected}`, `--user-data-dir="${expected}"`, `--user-data-dir='${expected}'`];
  return forms.some((form) => {
    const index = command.indexOf(form);
    if (index < 0) return false;
    const next = command[index + form.length];
    return next === undefined || /\s/.test(next);
  });
}

function exactCustomVivaldiProfileOwner(
  executable: string,
  profile: BrowserProfileSelection,
  deps: Pick<BrowserExtensionRuntimeDeps, 'listProcesses'>,
): { pid: number; command: string } | undefined {
  let lockTarget: string;
  try {
    lockTarget = readlinkSync(join(profile.profileDir, 'SingletonLock'));
  } catch {
    return undefined;
  }
  const pidText = /(?:^|-)(\d+)$/.exec(lockTarget.trim())?.[1];
  const pid = pidText ? Number(pidText) : 0;
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const proc = deps.listProcesses().find((entry) => entry.pid === pid && !entry.command.includes('--type='));
  if (!proc || !proc.command.includes(executable)) return undefined;
  const hasExplicitProfileDir = processUsesUserDataDirCheck(proc.command, profile.profileDir);
  if (!hasExplicitProfileDir) return undefined;
  return proc;
}

function processUsesUserDataDirCheck(command: string, profileDir: string): boolean {
  if (command.includes('--user-data-dir=')) {
    return processUsesUserDataDir(command, profileDir);
  }
  const defaultVivaldiProfileDir = resolve(join(homedir(), 'Library', 'Application Support', 'Vivaldi'));
  return resolve(profileDir) === defaultVivaldiProfileDir;
}

async function gracefullyRestartExactCustomVivaldiOwner(
  executable: string,
  profile: BrowserProfileSelection,
  timeoutMs: number,
  deps: Pick<BrowserExtensionRuntimeDeps, 'listProcesses' | 'signalProcess'>,
): Promise<{ restarted: boolean; pid?: number }> {
  const owner = exactCustomVivaldiProfileOwner(executable, profile, deps);
  if (!owner) return { restarted: false };
  deps.signalProcess(owner.pid, 'SIGTERM');
  const deadline = Date.now() + Math.max(500, Math.min(timeoutMs, 10_000));
  while (Date.now() < deadline) {
    const alive = deps.listProcesses().some((entry) => entry.pid === owner.pid && !entry.command.includes('--type='));
    if (!alive) return { restarted: true, pid: owner.pid };
    await delay(50);
  }
  throw new AssistantPluginError(
    'PLUGIN_BROWSER_PROFILE_IN_USE',
    'The exact Vivaldi custom-profile owner did not exit after a bounded graceful restart request.',
    {
      retryable: true,
      details: { pid: owner.pid, profileDir: profile.profileDir },
    },
  );
}

export async function installExtensionThroughCustomVivaldiCdpPort(
  input: AssistantPluginActionExecutionInput,
  config: BrowserPluginConfig,
  profile: BrowserProfileSelection,
  extensionPath: string,
  expectedId: string,
  deps: Pick<
    BrowserExtensionRuntimeDeps,
    | 'listProcesses'
    | 'signalProcess'
    | 'allocateLoopbackPort'
    | 'launchProcess'
    | 'connectBrowserCdp'
    | 'waitForCdpEndpoint'
  >,
): Promise<Record<string, unknown>> {
  const vivaldi = customVivaldiExtensionInstall(config, input.repoRoot);
  if (!vivaldi) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_EXTENSION_CONTROL_UNAVAILABLE',
      'Custom Vivaldi unpacked-extension install requires the configured Vivaldi executable.',
      { retryable: true },
    );
  }
  const timeoutMs = positiveNumber(input.args.timeout_ms, config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
  await gracefullyRestartExactCustomVivaldiOwner(vivaldi.executable, profile, timeoutMs, deps);
  const port = await deps.allocateLoopbackPort();
  const endpoint = `http://127.0.0.1:${port}`;
  const args = [
    `--user-data-dir=${profile.profileDir}`,
    ...(profile.profileDirectory ? [`--profile-directory=${profile.profileDirectory}`] : []),
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${port}`,
    '--enable-unsafe-extension-debugging',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  const launched = deps.launchProcess(vivaldi.executable, args);
  const pid = launched.pid;
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_EXTENSION_CONTROL_UNAVAILABLE',
      'Vivaldi launcher did not return a process identity for bounded cleanup.',
      { retryable: true },
    );
  }
  let session: BrowserExtensionCdpSessionLike | undefined;
  let keepBrowser = false;
  try {
    const discovered = await deps.waitForCdpEndpoint(endpoint, timeoutMs);
    const browserEndpoint = discovered.discoveredEndpoint ?? endpoint;
    session = await deps.connectBrowserCdp(browserEndpoint, Math.max(1_000, Math.min(timeoutMs, 30_000)));
    const listed = (await session.send('Extensions.getExtensions')) as { extensions?: BrowserExtensionInfo[] };
    let verifiedExtension = (listed.extensions ?? []).find((entry) => {
      if (entry.id !== expectedId || entry.enabled !== true) return false;
      try {
        return realpathSync(entry.path) === extensionPath;
      } catch {
        return false;
      }
    });
    let runtimeTarget = await browserCdpExtensionTarget(session, expectedId);
    if (!verifiedExtension || !runtimeTarget) {
      verifiedExtension = await loadAndVerifyUnpackedExtension(
        session,
        extensionPath,
        expectedId,
        input.args.enable_in_incognito === true,
      );
      if (!runtimeTarget) runtimeTarget = await waitForBrowserCdpExtensionTarget(session, expectedId, timeoutMs);
    }
    keepBrowser = true;
    return {
      provider: 'native-cdp-vivaldi-custom',
      endpoint,
      extension: { ...verifiedExtension, runtimeTarget },
      verified: true,
    };
  } finally {
    await session?.detach?.().catch(() => undefined);
    if (!keepBrowser) deps.signalProcess(pid, 'SIGTERM');
  }
}

export async function managedCdpInstallExtension(
  input: AssistantPluginActionExecutionInput,
  context: BrowserExtensionContextLike,
  extensionPath: string,
  expectedId: string,
  runtimeTargetPresent: boolean,
): Promise<BrowserExtensionInfo> {
  const browser = context.browser?.();
  if (!browser || typeof browser.newBrowserCDPSession !== 'function') {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_EXTENSION_CONTROL_UNAVAILABLE',
      'Managed unpacked-extension install requires browser-level CDP on the launched Chromium context.',
      { retryable: true },
    );
  }
  const session = await browser.newBrowserCDPSession();
  try {
    const listed = (await session.send('Extensions.getExtensions')) as { extensions?: BrowserExtensionInfo[] };
    const exact = (listed.extensions ?? []).find((entry) => {
      if (entry.id !== expectedId || entry.enabled !== true) return false;
      try {
        return realpathSync(entry.path) === extensionPath;
      } catch {
        return false;
      }
    });
    if (exact && runtimeTargetPresent) return exact;
    return await loadAndVerifyUnpackedExtension(
      session,
      extensionPath,
      expectedId,
      input.args.enable_in_incognito === true,
    );
  } finally {
    await session.detach?.().catch(() => undefined);
  }
}

export async function cdpInstallExtension(
  input: AssistantPluginActionExecutionInput,
  config: BrowserPluginConfig,
  extensionPath: string,
  expectedId: string | undefined,
  deps: Pick<BrowserExtensionRuntimeDeps, 'browserLevelCdp' | 'closeBrowserLevelCdp'>,
): Promise<Record<string, unknown> | undefined> {
  const handle = await deps.browserLevelCdp(input.repoRoot, config);
  if (!handle) return undefined;
  try {
    const exact = await loadAndVerifyUnpackedExtension(
      handle.session,
      extensionPath,
      expectedId,
      input.args.enable_in_incognito === true,
    );
    return { provider: 'playwright-cdp', endpoint: handle.endpoint, extension: exact, verified: true };
  } finally {
    await deps.closeBrowserLevelCdp(handle);
  }
}
