import { spawn } from 'child_process';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import {
  CHATGPT_BRIDGE_DEFAULT_PORT,
  CHATGPT_BRIDGE_EXTENSION_RELATIVE_PATH,
  writeChatgptBridgeExtension,
} from './bridge-extension';
import { DEFAULT_CHATGPT_URL, ensureBridgeToken, readBrowserBinding } from './binding';
import { hasBrowserCdpEndpoint, installBridgeExtensionViaCdp, resolveBrowserCdpEndpoint } from './bridge-cdp';
import {
  discoverWslWindowsHostEnvironment,
  hostPathToWindowsPath,
  windowsPathToHostPath,
  type WindowsHostEnvironment,
} from '../../../src/runtime/platform/windows-host-discovery';

export function bridgePort(): number {
  const raw = process.env.FORGE_CHATGPT_BRIDGE_PORT;
  if (!raw) return CHATGPT_BRIDGE_DEFAULT_PORT;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : CHATGPT_BRIDGE_DEFAULT_PORT;
}

export interface WslWindowsBridgeBrowserCandidate {
  executable: string;
  /** Absolute host-visible profile root. Preferred for discovered providers. */
  profileRoot?: string;
  /** Compatibility fallback relative to the discovered Windows user profile. */
  profileRelativeRoot?: string;
  controlled?: boolean;
  supportsUnpackedExtensionManagement?: boolean;
}

const WSL_WINDOWS_CONTROLLED_PROFILE_ROOT = 'Forge/ChromeAutomation';
export const WSL_WINDOWS_CONTROLLED_EXTENSION_ROOT = 'Forge/ChatGPT Bridge';

interface WslWindowsBrowserProductFallback {
  productId: string;
  executableRelativePath: string;
  profileRelativeToLocalAppData?: string;
  supportsUnpackedExtensionManagement?: boolean;
}

/** Bounded adapter fallbacks only. Host discovery and explicit provider registration take precedence. */
const WSL_WINDOWS_BROWSER_PRODUCT_FALLBACKS: readonly WslWindowsBrowserProductFallback[] = [
  {
    productId: 'google-chrome',
    executableRelativePath: 'Google/Chrome/Application/chrome.exe',
    profileRelativeToLocalAppData: 'Google/Chrome/User Data',
    supportsUnpackedExtensionManagement: true,
  },
  {
    productId: 'centbrowser',
    executableRelativePath: 'CentBrowser/Application/chrome.exe',
    profileRelativeToLocalAppData: 'CentBrowser/User Data',
    supportsUnpackedExtensionManagement: true,
  },
] as const;

export interface WslWindowsBridgeBrowserBinding {
  executable: string;
  profileDirectory: string;
  extensionDir: string;
  userDataDir?: string;
}

interface WslWindowsBridgeLaunchOptions {
  platform?: NodeJS.Platform;
  wslDistroName?: string;
  osRelease?: string;
  chromeExecutables?: readonly string[];
  browserBinding?: WslWindowsBridgeBrowserBinding;
  fileExists?: typeof existsSync;
  launch?: typeof spawn;
  hostEnvironment?: WindowsHostEnvironment;
  hostDiscovery?: () => WindowsHostEnvironment | undefined;
  toWindowsPath?: (value: string) => string | undefined;
}

function bridgeProfileDirectories(profileRoot: string): string[] {
  if (!existsSync(profileRoot)) return [];
  try {
    return readdirSync(profileRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/.test(entry.name)))
      .map((entry) => entry.name)
      .sort((left, right) => (left === 'Default' ? -1 : right === 'Default' ? 1 : left.localeCompare(right)))
      .slice(0, 20);
  } catch {
    return [];
  }
}

function hostBrowserCandidates(host: WindowsHostEnvironment): WslWindowsBridgeBrowserCandidate[] {
  const candidates: WslWindowsBridgeBrowserCandidate[] = [];
  for (const fallback of WSL_WINDOWS_BROWSER_PRODUCT_FALLBACKS) {
    for (const programFiles of host.programFiles) {
      const executable = join(programFiles, fallback.executableRelativePath);
      candidates.push({
        executable,
        ...(host.localAppData && fallback.profileRelativeToLocalAppData
          ? { profileRoot: join(host.localAppData, fallback.profileRelativeToLocalAppData) }
          : {}),
        ...(fallback.supportsUnpackedExtensionManagement ? { supportsUnpackedExtensionManagement: true } : {}),
      });
      if (host.localAppData && fallback.supportsUnpackedExtensionManagement) {
        candidates.push({
          executable,
          profileRoot: join(host.localAppData, WSL_WINDOWS_CONTROLLED_PROFILE_ROOT),
          controlled: true,
          supportsUnpackedExtensionManagement: true,
        });
      }
    }
  }
  return candidates;
}

export function resolvedWslHost(
  options: { hostEnvironment?: WindowsHostEnvironment; hostDiscovery?: () => WindowsHostEnvironment | undefined } = {},
): WindowsHostEnvironment | undefined {
  return options.hostEnvironment ?? options.hostDiscovery?.() ?? discoverWslWindowsHostEnvironment();
}

function installedBridgeExtensionPath(
  setting: any,
  bridgeUrl: string,
  token: string,
  host?: WindowsHostEnvironment,
): string | undefined {
  const disableReasons = setting?.disable_reasons;
  const enabled =
    setting?.state === 1 ||
    (setting?.state === undefined && Array.isArray(disableReasons) && disableReasons.length === 0);
  if (
    !enabled ||
    (Array.isArray(disableReasons) && disableReasons.length > 0) ||
    (disableReasons !== undefined && !Array.isArray(disableReasons))
  )
    return undefined;
  const rawPath = setting?.path ?? setting?.path_safe ?? setting?.location_path;
  if (typeof rawPath !== 'string') return undefined;
  const extensionDir = rawPath.startsWith('/')
    ? rawPath
    : host
      ? windowsPathToHostPath(rawPath, host.driveMounts)
      : undefined;
  if (!extensionDir) return undefined;
  const contentScript = join(extensionDir, 'content-script.js');
  if (!existsSync(contentScript)) return undefined;
  try {
    const source = readFileSync(contentScript, 'utf8');
    return source.includes(bridgeUrl) && source.includes(token) ? extensionDir : undefined;
  } catch {
    return undefined;
  }
}

export function findInstalledWslWindowsBridgeBrowser(
  bridgeUrl: string,
  token: string,
  options: {
    userName?: string;
    userRoot?: string;
    controlledProfileDir?: string;
    extensionDir?: string;
    candidates?: readonly WslWindowsBridgeBrowserCandidate[];
    hostEnvironment?: WindowsHostEnvironment;
    hostDiscovery?: () => WindowsHostEnvironment | undefined;
  } = {},
): WslWindowsBridgeBrowserBinding | undefined {
  const host = resolvedWslHost(options);
  const candidates = options.candidates ?? (host ? hostBrowserCandidates(host) : []);
  const orderedCandidates = candidates.filter((candidate) => candidate.controlled);
  const controlledExtensionRoot = host?.localAppData
    ? join(host.localAppData, WSL_WINDOWS_CONTROLLED_EXTENSION_ROOT)
    : undefined;
  for (const candidate of orderedCandidates) {
    if (!existsSync(candidate.executable)) continue;
    if (
      options.controlledProfileDir &&
      candidate.profileRoot &&
      resolve(options.controlledProfileDir) !== resolve(candidate.profileRoot)
    )
      continue;
    const profileRoot = candidate.profileRoot;
    if (!profileRoot || !controlledExtensionRoot) continue;
    const expectedExtensionDir = resolve(
      options.extensionDir ?? join(controlledExtensionRoot, CHATGPT_BRIDGE_EXTENSION_RELATIVE_PATH),
    ).toLowerCase();
    for (const profileDirectory of bridgeProfileDirectories(profileRoot).filter((name) => name === 'Default')) {
      for (const fileName of ['Preferences', 'Secure Preferences']) {
        const statePath = join(profileRoot, profileDirectory, fileName);
        if (!existsSync(statePath)) continue;
        try {
          const state = JSON.parse(readFileSync(statePath, 'utf8')) as any;
          const settings = state?.extensions?.settings ?? {};
          for (const setting of Object.values(settings)) {
            const extensionDir = installedBridgeExtensionPath(setting, bridgeUrl, token, host);
            if (extensionDir && resolve(extensionDir).toLowerCase() === expectedExtensionDir)
              return {
                executable: candidate.executable,
                profileDirectory,
                extensionDir,
                userDataDir: profileRoot,
              };
          }
        } catch {
          // Keep scanning other bounded profiles/state files.
        }
      }
    }
  }
  return undefined;
}

export function isWslWindowsRuntime(
  platform: NodeJS.Platform = process.platform,
  wslDistroName?: string,
  osRelease?: string,
): boolean {
  if (platform !== 'linux') return false;
  const observedDistroName = wslDistroName ?? (osRelease === undefined ? process.env.WSL_DISTRO_NAME : undefined);
  if (observedDistroName?.trim()) return true;
  let observedRelease = osRelease;
  if (observedRelease === undefined) {
    try {
      observedRelease = readFileSync('/proc/sys/kernel/osrelease', 'utf8');
    } catch {
      observedRelease = '';
    }
  }
  return /microsoft|wsl/i.test(observedRelease ?? '');
}

export interface WslWindowsBridgeBrowserReadiness {
  required: boolean;
  ready: boolean;
  automatic: boolean;
  summary: string;
  binding?: WslWindowsBridgeBrowserBinding;
}

export function chatgptBridgeUrl(): string {
  return `http://127.0.0.1:${bridgePort()}`;
}

export function observeWslWindowsBridgeBrowser(
  repoRoot: string,
  options: {
    userName?: string;
    userRoot?: string;
    candidates?: readonly WslWindowsBridgeBrowserCandidate[];
    fileExists?: typeof existsSync;
    platform?: NodeJS.Platform;
    wslDistroName?: string;
    osRelease?: string;
    hostEnvironment?: WindowsHostEnvironment;
    hostDiscovery?: () => WindowsHostEnvironment | undefined;
  } = {},
): WslWindowsBridgeBrowserReadiness {
  if (!isWslWindowsRuntime(options.platform, options.wslDistroName, options.osRelease))
    return {
      required: false,
      ready: true,
      automatic: false,
      summary: 'Windows bridge browser is not required outside WSL2.',
    };
  const host = resolvedWslHost(options);
  const current = readBrowserBinding(repoRoot).binding;
  const bridgeUrl = chatgptBridgeUrl();
  if (current?.bridgeToken) {
    const binding = findInstalledWslWindowsBridgeBrowser(bridgeUrl, current.bridgeToken, {
      ...options,
      ...(host ? { hostEnvironment: host } : {}),
    });
    if (binding) {
      const cdpReady = hasBrowserCdpEndpoint(repoRoot);
      return {
        required: true,
        ready: cdpReady,
        automatic: cdpReady,
        binding,
        summary: cdpReady
          ? 'The Forge-controlled Windows Chrome profile has the current ChatGPT bridge installed.'
          : 'The Bridge extension is installed in the Forge ChromeAutomation profile, but its configured loopback CDP endpoint is unavailable.',
      };
    }
  }
  const fileExists = options.fileExists ?? existsSync;
  const candidates = options.candidates ?? (host ? hostBrowserCandidates(host) : []);
  const automatic =
    hasBrowserCdpEndpoint(repoRoot) &&
    candidates.some(
      (candidate) =>
        candidate.controlled &&
        candidate.supportsUnpackedExtensionManagement === true &&
        fileExists(candidate.executable),
    );
  return {
    required: true,
    ready: false,
    automatic,
    summary: automatic
      ? 'Forge can provision a dedicated Windows Chromium profile with the ChatGPT bridge extension without modifying the user browser profile.'
      : host
        ? 'No supported automatic Windows Chromium bridge transport was discovered. Register an extension-capable Chromium provider or load the Forge bridge extension in a dedicated browser profile.'
        : 'Windows host discovery is unavailable from WSL. Configure an explicit Windows host/browser binding before using the ChatGPT bridge.',
  };
}

export async function bootstrapWslWindowsBridgeBrowser(
  repoRoot: string,
  options: {
    userName?: string;
    userRoot?: string;
    controlledRoot?: string;
    userDataDir?: string;
    candidates?: readonly WslWindowsBridgeBrowserCandidate[];
    fileExists?: typeof existsSync;
    launch?: typeof spawn;
    platform?: NodeJS.Platform;
    wslDistroName?: string;
    osRelease?: string;
    toWindowsPath?: (value: string) => string | undefined;
    bridgeToken?: () => string;
    writeExtension?: typeof writeChatgptBridgeExtension;
    hostEnvironment?: WindowsHostEnvironment;
    hostDiscovery?: () => WindowsHostEnvironment | undefined;
  } = {},
): Promise<WslWindowsBridgeBrowserBinding> {
  if (!isWslWindowsRuntime(options.platform, options.wslDistroName, options.osRelease))
    throw new Error('CHATGPT_BRIDGE_BOOTSTRAP_WSL_REQUIRED');
  const fileExists = options.fileExists ?? existsSync;
  const host = resolvedWslHost(options);
  const candidates = options.candidates ?? (host ? hostBrowserCandidates(host) : []);
  const executable = Array.from(
    new Set(
      candidates
        .filter((candidate) => candidate.controlled && candidate.supportsUnpackedExtensionManagement === true)
        .map((candidate) => candidate.executable),
    ),
  ).find((candidate) => fileExists(candidate));
  if (!executable)
    throw new Error(
      'CHATGPT_BRIDGE_USER_ACTION_REQUIRED: no supported controlled Windows Chromium runtime is installed',
    );
  const userRoot = options.userRoot ?? host?.userProfile;
  const localAppData = host?.localAppData;
  if (!userRoot && !localAppData) throw new Error('CHATGPT_BRIDGE_WINDOWS_HOST_DISCOVERY_REQUIRED');
  const controlledRoot =
    options.controlledRoot ?? join(localAppData ?? userRoot!, WSL_WINDOWS_CONTROLLED_EXTENSION_ROOT);
  const configuredProfileDir = options.userDataDir ?? readBrowserBinding(repoRoot).binding?.profileDir;
  const userDataDir = configuredProfileDir ?? join(localAppData ?? userRoot!, WSL_WINDOWS_CONTROLLED_PROFILE_ROOT);
  if (localAppData && !resolve(userDataDir).startsWith(`${resolve(localAppData, 'Forge')}/`))
    throw new Error('CHATGPT_BRIDGE_PROFILE_MUST_BE_FORGE_CONTROLLED');
  const bridgeUrl = chatgptBridgeUrl();
  const token = (options.bridgeToken ?? (() => ensureBridgeToken(repoRoot)))();
  const extension = (options.writeExtension ?? writeChatgptBridgeExtension)(controlledRoot, bridgeUrl, token);
  const toWindowsPath =
    options.toWindowsPath ?? ((value: string) => (host ? hostPathToWindowsPath(value, host.driveMounts) : undefined));
  const windowsUserDataDir = toWindowsPath(userDataDir);
  const windowsExtensionDir = toWindowsPath(extension.extensionDir);
  if (!windowsUserDataDir || !windowsExtensionDir) throw new Error('CHATGPT_BRIDGE_WINDOWS_PATH_TRANSLATION_FAILED');
  await installBridgeExtensionViaCdp(
    resolveBrowserCdpEndpoint(repoRoot),
    windowsExtensionDir,
    windowsUserDataDir + '\\Default',
  );
  const binding = findInstalledWslWindowsBridgeBrowser(bridgeUrl, token, {
    controlledProfileDir: userDataDir,
    extensionDir: extension.extensionDir,
    hostEnvironment: host,
  });
  if (!binding?.userDataDir || resolve(binding.userDataDir) !== resolve(userDataDir)) {
    throw new Error('CHATGPT_BRIDGE_PROFILE_INSTALL_NOT_PERSISTED');
  }
  const launch = options.launch ?? spawn;
  await new Promise<void>((resolve, reject) => {
    const launched = launch(
      executable,
      [`--user-data-dir=${windowsUserDataDir}`, '--new-window', DEFAULT_CHATGPT_URL],
      { windowsHide: true, stdio: 'ignore', detached: true },
    );
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      error ? reject(error) : resolve();
    };
    launched.once('error', (error) => finish(error));
    launched.once('spawn', () => {
      launched.unref();
      finish();
    });
  });
  return binding;
}

export function normalizeWslWindowsBridgeTargetUrl(targetUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new Error(`CHATGPT_BRIDGE_TARGET_INVALID: ${targetUrl}`);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    !['chatgpt.com', 'www.chatgpt.com', 'chat.openai.com'].includes(parsed.hostname)
  ) {
    throw new Error(`CHATGPT_BRIDGE_TARGET_INVALID: ${targetUrl}`);
  }
  return parsed;
}

export async function openWslWindowsBridgeTarget(
  targetUrl: string,
  options: WslWindowsBridgeLaunchOptions = {},
): Promise<void> {
  if (!isWslWindowsRuntime(options.platform, options.wslDistroName, options.osRelease)) return;
  const parsed = normalizeWslWindowsBridgeTargetUrl(targetUrl);
  const fileExists = options.fileExists ?? existsSync;
  const legacyChrome = options.chromeExecutables?.find((candidate) => fileExists(candidate));
  const browser = options.browserBinding;
  const executable = browser?.executable ?? legacyChrome;
  if (!executable) {
    throw new Error(
      'CHATGPT_BRIDGE_USER_ACTION_REQUIRED: no enabled Windows Chromium profile with the current Forge bridge extension is available',
    );
  }
  const host = resolvedWslHost(options);
  const toWindowsPath =
    options.toWindowsPath ?? ((value: string) => (host ? hostPathToWindowsPath(value, host.driveMounts) : undefined));
  const args = browser
    ? [
        ...(browser.userDataDir
          ? [`--user-data-dir=${toWindowsPath(browser.userDataDir) ?? browser.userDataDir}`]
          : []),
        `--profile-directory=${browser.profileDirectory}`,
        '--new-tab',
        parsed.toString(),
      ]
    : ['--new-tab', parsed.toString()];
  const launch = options.launch ?? spawn;
  await new Promise<void>((resolve, reject) => {
    const launched = launch(executable, args, {
      windowsHide: true,
      stdio: 'ignore',
      detached: true,
    });
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    launched.once('error', (error) => finish(error));
    launched.once('spawn', () => {
      launched.unref();
      finish();
    });
  });
}
