import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { deflateSync } from 'zlib';
import {
  executeIosPhysicalDeviceAction,
  iosPhysicalDeviceActions,
  resetIosPhysicalDeviceRuntimeHooksForTest,
  resolveIosPhysicalDeviceAuthorizationContext,
  setIosPhysicalDeviceRuntimeHooksForTest,
} from '../../src/runtime/plugins/ios-physical-device';
import { setComputerPlatformForTest } from '../../src/runtime/platform/computer-platform';
import { resetRemoteXpcHidForTest, setRemoteXpcHidExecutorForTest } from '../../src/runtime/plugins/ios/remote-xpc-hid';
import { AssistantPluginError } from '../../src/runtime/plugins/errors';
import { readInteractionSession, writeInteractionSession } from '../../src/runtime/plugins/interaction-session';
import { registerRepository } from '../../src/runtime/repositories/registry';
import {
  submitAssistantPluginAction,
  getAssistantPluginManifest,
  readPluginActionReceiptForRequest,
} from '../../src/runtime/plugins/store';
import { computerPluginAdapter } from '../../src/runtime/plugins/computer-registration';
import { executeAssistantPluginActionApplication } from '../../src/runtime/plugins/action-application';
import { executeIosPluginAction } from '../../src/runtime/plugins/ios-adapter';
import { listPluginCapabilityAuthorizations } from '../../src/runtime/plugins/capability-authorization-grants';
import {
  acquireControllerLock,
  readControllerLock,
  releaseControllerLock,
  renewControllerLock,
} from '../../src/effects/controller-locks';
import {
  ensureIosDeviceOwnership,
  iosCoreDeviceOwnershipId,
  releaseIosDeviceOwnership,
} from '../../src/runtime/plugins/ios-device-ownership';
import { claimsForAssistantPluginAction } from '../../src/runtime/plugins/action-resource-leases';
import { claimRepositoryState } from '../../src/runtime/execution/process-runtime/resource-claims';
import { resourceClaimsConflict } from '../../src/runtime/resources/claims/conflicts';

const roots: string[] = [];

function fixture() {
  const repoRoot = mkdtempSync(join(tmpdir(), 'forge-ios-physical-'));
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-ios-physical-controller-'));
  roots.push(repoRoot, controllerHome);
  return { repoRoot, controllerHome, repoId: 'repo-ios-physical-test' };
}

function input(value: ReturnType<typeof fixture>, actionId: string, args: Record<string, unknown>) {
  return {
    controllerHome: value.controllerHome,
    repoId: value.repoId,
    repoRoot: value.repoRoot,
    pluginId: 'ios',
    actionId,
    requestId: `request-${actionId}`,
    args,
    origin: { surface: 'local-ui' as const, actor: 'test' },
  };
}

function json(result: Record<string, unknown>): string {
  return JSON.stringify({ info: { outcome: 'success' }, result });
}

// The existing screenshot mock must produce a real bounded PNG: invalid text
// fixtures would bypass the exact evidence gate being exercised here.
function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  const footer = Buffer.alloc(4);
  footer.writeUInt32BE(~crc >>> 0);
  return Buffer.concat([header, body, footer]);
}
const screenWidth = 1206;
const screenHeight = 2622;
const pngHeader = Buffer.alloc(13);
pngHeader.writeUInt32BE(screenWidth, 0);
pngHeader.writeUInt32BE(screenHeight, 4);
pngHeader[8] = 1; // 1-bit grayscale
const syntheticScreenshotPng = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  pngChunk('IHDR', pngHeader),
  pngChunk('IDAT', deflateSync(Buffer.alloc((Math.ceil(screenWidth / 8) + 1) * screenHeight))),
  pngChunk('IEND', Buffer.alloc(0)),
]);

function maybeScreenshotCommand(command: string, args: string[]) {
  if (!args.join(' ').includes('device capture screenshot')) return undefined;
  const destination = args[args.indexOf('--destination') + 1]!;
  writeFileSync(destination, syntheticScreenshotPng);
  return { ok: true, status: 0, stdout: json({ destination }), stderr: '', command: [command, ...args] };
}

async function observeAndConfirmForeground(
  value: ReturnType<typeof fixture>,
  interactionId: string,
  bundleId = 'com.xingin.discover',
) {
  const screenshot = await executeIosPhysicalDeviceAction(
    input(value, 'physical_device_screenshot', {
      interaction_id: interactionId,
      label: 'foreground-proof',
    }),
  );
  const observation = screenshot.observation as { observationId: string };
  await executeIosPhysicalDeviceAction(
    input(value, 'physical_device_confirm_foreground', {
      interaction_id: interactionId,
      observation_id: observation.observationId,
      bundle_id: bundleId,
    }),
  );
  return observation.observationId;
}

function deviceEntry() {
  return {
    identifier: 'CORE-DEVICE-1',
    hardwareProperties: {
      udid: '00008150-TEST',
      marketingName: 'iPhone 17',
      productType: 'iPhone18,3',
      reality: 'physical',
      platform: 'iOS',
    },
    deviceProperties: {
      name: 'greyson',
      osVersionNumber: '27.0',
      osBuildUpdate: '24A000',
      bootState: 'booted',
      developerModeStatus: 'enabled',
      ddiServicesAvailable: true,
      screenViewingURL: 'devices://device/open?id=CORE-DEVICE-1',
    },
    connectionProperties: {
      pairingState: 'paired',
      tunnelState: 'connected',
      transportType: 'usb',
    },
    capabilities: [
      { name: 'Application Control' },
      { name: 'Capture Screenshot' },
      { name: 'Get Display Information' },
      { name: 'Get Lock State' },
      { name: 'View Device Screen' },
      { name: 'HID Digitizer' },
      { name: 'HID Keyboard' },
      { name: 'HID Scroll' },
      { name: 'HID Button' },
      { name: 'Universal HID Service Pool' },
    ],
  };
}

beforeEach(() => {
  // The physical iPhone provider is a darwin product surface: pin the
  // Computer composition platform seam too, not only the iOS runtime hooks,
  // so the suite is platform-independent (Linux CI must see the same
  // manifest surface as macOS).
  setComputerPlatformForTest('darwin');
});

afterEach(() => {
  setComputerPlatformForTest(undefined);
  resetIosPhysicalDeviceRuntimeHooksForTest();
  resetRemoteXpcHidForTest();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('CoreDevice-first physical iPhone provider', () => {
  it('renews a controller lock without changing its identity', () => {
    const value = fixture();
    const key = { scope: 'global' as const, resource: 'ios-device:phone-1' };
    const lock = acquireControllerLock(value.controllerHome, key, 'owner-a', 60_000);
    const renewed = renewControllerLock(value.controllerHome, key, lock.lockId, 120_000);
    expect(renewed.lockId).toBe(lock.lockId);
    expect(renewed.owner).toBe('owner-a');
    expect(Date.parse(renewed.expiresAt!)).toBeGreaterThanOrEqual(Date.parse(lock.expiresAt!));
    releaseControllerLock(value.controllerHome, key, lock.lockId);
  });

  it('fences the same physical iPhone across CoreDevice, XCTest and repository scopes by UDID', () => {
    const value = fixture();
    const coreDevice = { identifier: 'CORE-DEVICE-1', udid: '00008150-TEST' };
    const canonical = iosCoreDeviceOwnershipId(coreDevice);
    expect(canonical).toBe('00008150-TEST');
    expect(() => iosCoreDeviceOwnershipId({ identifier: coreDevice.identifier })).toThrow('IOS_DEVICE_UDID_REQUIRED');
    const first = ensureIosDeviceOwnership(value.controllerHome, 'repo-a', 'coredevice-session', canonical);
    expect(first.acquired).toBe(true);
    const agent = ensureIosDeviceOwnership(value.controllerHome, 'repo-b', 'agent-device-session', '00008150-test');
    expect(agent.acquired).toBe(false);
    expect(agent.blocker?.owner).toBe('ios-device-session:repo-a:coredevice-session');
    const other = ensureIosDeviceOwnership(value.controllerHome, 'repo-b', 'other-device', '00008150-OTHER');
    expect(other.acquired).toBe(true);
    expect(releaseIosDeviceOwnership(value.controllerHome, 'repo-b', 'agent-device-session', canonical)).toBe(false);
    expect(releaseIosDeviceOwnership(value.controllerHome, 'repo-b', 'other-device', '00008150-OTHER')).toBe(true);
    expect(releaseIosDeviceOwnership(value.controllerHome, 'repo-a', 'coredevice-session', canonical)).toBe(true);
    expect(
      readControllerLock(value.controllerHome, { scope: 'global', resource: 'ios-device:00008150-TEST' }),
    ).toBeUndefined();
  });

  it('runs physical mutation actions in the Runtime so the HID worker can persist across calls', () => {
    const mutations = iosPhysicalDeviceActions().filter((action) => !action.readOnly);
    expect(mutations.length).toBeGreaterThan(0);
    expect(mutations.every((action) => action.executionMode === 'runtime')).toBe(true);
  });

  it('reuses the same session but always reactivates its target app', async () => {
    const value = fixture();
    let launches = 0;
    const launchArgs: string[][] = [];
    let displayQueries = 0;
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-17T08:00:00.000Z'),
      runCommand: (command, args) => {
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\\n', stderr: '', command: [command, ...args] };
        throw new Error(`unexpected sync command: ${[command, ...args].join(' ')}`);
      },
      runCommandAsync: async (command, args) => {
        const screenshot = maybeScreenshotCommand(command, args);
        if (screenshot) return screenshot;
        const joined = args.join(' ');
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\\n', stderr: '', command: [command, ...args] };
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info displays')) {
          displayQueries += 1;
          return {
            ok: true,
            status: 0,
            stdout: json({
              displays: [
                {
                  bounds: [
                    [0, 0],
                    [1206, 2622],
                  ],
                  pointScale: 3,
                  primary: true,
                },
              ],
            }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device process launch')) {
          launches += 1;
          launchArgs.push(args);
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        }
        throw new Error(`unexpected async command: ${joined}`);
      },
    });
    const first = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'CORE-DEVICE-1',
        bundle_id: 'com.xingin.discover',
        observe_after_open: true,
        prewarm_input: true,
      }),
    );
    const interactionId = (first.interaction as { interactionId: string }).interactionId;
    const firstId = (first.observation as { observationId: string }).observationId;
    await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_confirm_foreground', {
        interaction_id: interactionId,
        observation_id: firstId,
        bundle_id: 'com.xingin.discover',
      }),
    );
    const second = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'CORE-DEVICE-1',
        bundle_id: 'com.xingin.discover',
        observe_after_open: true,
        prewarm_input: true,
      }),
    );
    expect(launches).toBe(2);
    expect(second.reusedSession).toBe(true);
    expect(second.foregroundVerification).toMatchObject({ authority: 'screenshot_observation', required: true });
    expect((second.interaction as { interactionId: string }).interactionId).toBe(interactionId);
    expect((second.observation as { observationId: string }).observationId).not.toBe(firstId);
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_confirm_foreground', {
          interaction_id: interactionId,
          observation_id: firstId,
          bundle_id: 'com.xingin.discover',
        }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_SCREEN_OBSERVATION_REQUIRED' });
    const third = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'CORE-DEVICE-1',
        bundle_id: 'com.xingin.discover',
        relaunch: true,
        observe_after_open: true,
      }),
    );
    expect((third.interaction as { interactionId: string }).interactionId).toBe(interactionId);
    expect(third.reusedSession).toBe(true);
    expect(launches).toBe(3);
    expect(launchArgs[2]).toContain('--terminate-existing');
    expect(launchArgs[1]).not.toContain('--terminate-existing');
    expect(displayQueries).toBe(0); // Validated PNG geometry replaces the open-time CoreDevice display query.
    await executeIosPhysicalDeviceAction(input(value, 'physical_device_close', { interaction_id: interactionId }));
  });

  it('keeps standalone phone smoke on the sole Computer path and never sends unreviewed app input', () => {
    const source = readFileSync(join(process.cwd(), 'scripts/smoke-ios-physical-device.ts'), 'utf8');
    expect(source).toContain("pluginId: 'computer'");
    expect(source).toContain('computerPluginAdapter.executeAction(');
    expect(source).toContain('relaunch: false');
    expect(source).toContain('prewarm_input: false');
    expect(source).not.toContain('prewarm_input: true');
    expect(source).toContain('reusedSession ? undefined');
    expect(source).toContain('if (interactionId && !reusedSession)');
    expect(source).toContain("verificationLevel: 'source_computer_adapter_open_and_capture_only'");
    expect(source).toContain('device.connected !== true || device.screenshotAvailable !== true');
    expect(source).toContain("createHash('sha256').update(image).digest('hex')");
    expect(source).toContain('artifact?.sha256 !== screenshotSha256');
    expect(source).toContain('semanticPriceVerified: false');
    expect(source).not.toContain('executeIosPluginAction');
    expect(source).not.toContain("invoke('physical_device_observed_tap'");
    expect(source).not.toContain("invoke('physical_device_batch'");
    const systemNavigation = iosPhysicalDeviceActions().find(
      (action) => action.actionId === 'physical_device_observed_tap',
    );
    expect(systemNavigation?.description).toContain('Observation freshness is not app identity');
  });

  it('rejects the old direct iOS physical-device execution route before CoreDevice dispatch', async () => {
    const value = fixture();
    await expect(
      executeIosPluginAction(
        input(value, 'physical_device_open', {
          device: 'CORE-DEVICE-1',
          bundle_id: 'com.xingin.discover',
        }),
      ),
    ).rejects.toMatchObject({ code: 'PLUGIN_ACTION_NOT_SUPPORTED', retryable: false });
  });

  it('defers isolated HID worker startup to the first real input action', () => {
    const source = readFileSync(join(process.cwd(), 'src/runtime/plugins/ios-physical-device.ts'), 'utf8');
    expect(source).toContain("state: 'deferred_to_first_input'");
    expect(source).not.toContain('prewarmRemoteXpcHid({');
    expect(source).not.toContain('awaitRemoteXpcHidPrewarm');
  });

  it('overlaps independent open preflights while keeping display readiness ahead of app activation', async () => {
    const value = fixture();
    const order: string[] = [];
    let preflightStarted = 0;
    let releasePreflight!: () => void;
    const preflightGate = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });
    const waitForPeer = async (label: string) => {
      order.push(`${label}-start`);
      preflightStarted += 1;
      if (preflightStarted === 2) releasePreflight();
      await Promise.race([
        preflightGate,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`${label} did not overlap peer preflight`)), 250),
        ),
      ]);
      order.push(`${label}-end`);
    };
    setRemoteXpcHidExecutorForTest(async (request) => ({
      backend: 'remote-xpc-hid',
      reusedWorker: true,
      endpoint: { host: 'fd00::1', port: 53194 },
      result: { action: request.action },
      timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 1, hidMs: 1 },
    }));
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-17T08:00:00.000Z'),
      runCommand: (command, args) => {
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        throw new Error(`unexpected sync command: ${[command, ...args].join(' ')}`);
      },
      runCommandAsync: async (command, args) => {
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps')) {
          await waitForPeer('apps');
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info lockState')) {
          await waitForPeer('lock');
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info displays')) {
          order.push('display-start');
          await new Promise((resolve) => setTimeout(resolve, 5));
          order.push('display-end');
          return {
            ok: true,
            status: 0,
            stdout: json({
              displays: [
                {
                  bounds: [
                    [0, 0],
                    [1206, 2622],
                  ],
                  nativeSize: [1206, 2622],
                  pointScale: 3,
                  primary: true,
                },
              ],
            }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device process launch')) {
          order.push('launch-start');
          expect(order).toContain('display-end');
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        }
        throw new Error(`unexpected async command: ${[command, ...args].join(' ')}`);
      },
    });

    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'greyson',
        bundle_id: 'com.xingin.discover',
        prewarm_input: true,
      }),
    );
    expect(order.indexOf('apps-start')).toBeLessThan(order.indexOf('apps-end'));
    expect(order.indexOf('lock-start')).toBeLessThan(order.indexOf('lock-end'));
    expect(order.indexOf('apps-start')).toBeLessThan(Math.min(order.indexOf('apps-end'), order.indexOf('lock-end')));
    expect(order.indexOf('lock-start')).toBeLessThan(Math.min(order.indexOf('apps-end'), order.indexOf('lock-end')));
    expect(order.indexOf('display-end')).toBeLessThan(order.indexOf('launch-start'));
    expect(opened.inputPrewarm).toMatchObject({ backend: 'remote-xpc-hid', state: 'deferred_to_first_input' });
    const timing = opened.timing as { totalMs: number; stages: Record<string, { ms: number }> };
    expect(timing.stages.installedAppLookup.ms).toBeGreaterThanOrEqual(0);
    expect(timing.stages.lockState.ms).toBeGreaterThanOrEqual(0);
    expect(timing.stages.displayInfo.ms).toBeGreaterThanOrEqual(0);
    expect(timing.stages.activationRequest.ms).toBeGreaterThanOrEqual(0);
  });

  it('yields the event loop while a CoreDevice action subprocess is pending', async () => {
    const value = fixture();
    let releaseList!: () => void;
    let markListStarted!: () => void;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const listStarted = new Promise<void>((resolve) => {
      markListStarted = resolve;
    });

    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      runCommandAsync: async (command, args) => {
        if (args[0] === 'devicectl' && args[1] === '--version') {
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        }
        if (args.join(' ').includes('list devices')) {
          markListStarted();
          await listGate;
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        throw new Error(`unexpected async command: ${[command, ...args].join(' ')}`);
      },
    });

    const action = executeIosPhysicalDeviceAction(input(value, 'physical_device_list', {}));
    await listStarted;
    let timerFired = false;
    setTimeout(() => {
      timerFired = true;
    }, 0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(timerFired).toBe(true);

    releaseList();
    const result = await action;
    expect((result.devices as Array<{ identifier: string }>)[0]?.identifier).toBe('CORE-DEVICE-1');
  });

  it('installs a repository-built app on an exact physical iPhone through CoreDevice', async () => {
    const value = fixture();
    spawnSync('git', ['init', '-b', 'main'], { cwd: value.repoRoot, stdio: 'ignore' });
    const repository = registerRepository({ path: value.repoRoot, controllerHome: value.controllerHome });
    value.repoId = repository.repoId;
    const appPath = join(
      value.repoRoot,
      '.forge',
      'ios',
      'DerivedData',
      'Build',
      'Products',
      'Debug-iphoneos',
      'Example.app',
    );
    mkdirSync(appPath, { recursive: true });
    const commands: string[][] = [];

    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        commands.push([command, ...args]);
        if (args[0] === 'devicectl' && args[1] === '--version') {
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        }
        if (command === 'codesign' && args[0] === '--verify') {
          return { ok: true, status: 0, stdout: '', stderr: '', command: [command, ...args] };
        }
        if (command === 'codesign' && args[0] === '-d') {
          return {
            ok: true,
            status: 0,
            stdout: '',
            stderr: `Identifier=com.example.app\nCDHash=${'a'.repeat(40)}\n`,
            command: [command, ...args],
          };
        }
        const joined = args.join(' ');
        if (joined.includes('list devices')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device install app')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ installedApplications: [{ bundleIdentifier: 'com.example.app' }] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const authorization = await resolveIosPhysicalDeviceAuthorizationContext(
      input(value, 'physical_device_install', { device: 'greyson', app_path: appPath }),
    );
    expect(authorization?.target).toMatchObject({ kind: 'ios-physical-device', id: 'CORE-DEVICE-1' });

    const result = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_install', { device: 'greyson', app_path: appPath }),
    );
    expect(result).toMatchObject({ provider: 'coredevice', installed: true });
    expect(
      commands.some((command) => command.join(' ').includes('devicectl device install app --device CORE-DEVICE-1')),
    ).toBe(true);
    const computerManifest = getAssistantPluginManifest(value.controllerHome, repository, 'computer');
    expect(computerManifest.actions.some((action) => action.actionId === 'physical_device_install')).toBe(true);
  });

  it('binds production physical installs to the exact signed artifact before devicectl mutation', async () => {
    const value = fixture();
    spawnSync('git', ['init', '-b', 'main'], { cwd: value.repoRoot, stdio: 'ignore' });
    const repository = registerRepository({ path: value.repoRoot, controllerHome: value.controllerHome });
    value.repoId = repository.repoId;
    mkdirSync(join(value.repoRoot, '.forge'), { recursive: true });
    writeFileSync(
      join(value.repoRoot, '.forge', 'ios-workflow.json'),
      JSON.stringify({ schemaVersion: 1, project: { bundleId: 'com.example.production' } }),
    );
    const appPath = join(value.repoRoot, '.forge', 'ios', 'Products', 'Production.app');
    mkdirSync(appPath, { recursive: true });
    const commands: string[][] = [];
    let cdHash = 'b'.repeat(40);

    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        commands.push([command, ...args]);
        if (args[0] === 'devicectl' && args[1] === '--version') {
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        }
        if (command === 'codesign' && args[0] === '--verify') {
          return { ok: true, status: 0, stdout: '', stderr: '', command: [command, ...args] };
        }
        if (command === 'codesign' && args[0] === '-d') {
          return {
            ok: true,
            status: 0,
            stdout: '',
            stderr: `Identifier=com.example.production\nCDHash=${cdHash}\n`,
            command: [command, ...args],
          };
        }
        const joined = args.join(' ');
        if (joined.includes('list devices')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device install app')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ installedApplications: [{ bundleIdentifier: 'com.example.production' }] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const args = { device: 'greyson', app_path: appPath };
    const authorization = await resolveIosPhysicalDeviceAuthorizationContext(
      input(value, 'physical_device_install', args),
    );
    expect(authorization?.target.kind).toBe('ios-physical-device-production-install');
    expect(authorization?.target.id).toContain('com.example.production');
    expect(authorization?.target.id).toContain(cdHash);

    await expect(executeIosPhysicalDeviceAction(input(value, 'physical_device_install', args))).rejects.toMatchObject({
      code: 'IOS_DEVICE_PRODUCTION_INSTALL_AUTHORIZATION_REQUIRED',
    });
    expect(commands.filter((command) => command.join(' ').includes('device install app'))).toHaveLength(0);

    const authorizedInput = {
      ...input(value, 'physical_device_install', args),
      authorizedTarget: authorization!.target,
    };
    await expect(executeIosPhysicalDeviceAction(authorizedInput)).resolves.toMatchObject({ installed: true });
    expect(commands.filter((command) => command.join(' ').includes('device install app'))).toHaveLength(1);

    cdHash = 'c'.repeat(40);
    await expect(executeIosPhysicalDeviceAction(authorizedInput)).rejects.toMatchObject({
      code: 'IOS_DEVICE_PRODUCTION_INSTALL_AUTHORIZATION_REQUIRED',
    });
    expect(commands.filter((command) => command.join(' ').includes('device install app'))).toHaveLength(1);
  });

  it('fails closed when a physical install artifact has no complete signed identity', async () => {
    const value = fixture();
    const appPath = join(value.repoRoot, '.forge', 'ios', 'Products', 'Malformed.app');
    mkdirSync(appPath, { recursive: true });
    const commands: string[][] = [];
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        commands.push([command, ...args]);
        if (args[0] === 'devicectl' && args[1] === '--version') {
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        }
        if (command === 'codesign' && args[0] === '--verify') {
          return { ok: true, status: 0, stdout: '', stderr: '', command: [command, ...args] };
        }
        if (command === 'codesign' && args[0] === '-d') {
          return {
            ok: true,
            status: 0,
            stdout: '',
            stderr: 'Identifier=com.example.malformed\n',
            command: [command, ...args],
          };
        }
        const joined = args.join(' ');
        if (joined.includes('list devices')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device install app')) {
          throw new Error('devicectl install must not be reached for malformed identity');
        }
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    await expect(
      resolveIosPhysicalDeviceAuthorizationContext(
        input(value, 'physical_device_install', { device: 'greyson', app_path: appPath }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_APP_IDENTITY_INVALID' });
    expect(commands.filter((command) => command.join(' ').includes('device install app'))).toHaveLength(0);
  });

  it('opens, types, and screenshots without probing or creating a semantic Runner session', async () => {
    const value = fixture();
    spawnSync('git', ['init', '-b', 'main'], { cwd: value.repoRoot, stdio: 'ignore' });
    const repository = registerRepository({ path: value.repoRoot, controllerHome: value.controllerHome });
    value.repoId = repository.repoId;
    const commands: string[][] = [];
    setRemoteXpcHidExecutorForTest(async (request) => ({
      backend: 'remote-xpc-hid',
      reusedWorker: true,
      endpoint: { host: 'fd00::1', port: 53194 },
      result: { action: request.action },
      timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 40, hidMs: 36 },
    }));

    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-17T08:00:00.000Z'),
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        commands.push([command, ...args]);
        if (args[0] === 'devicectl' && args[1] === '--version') {
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        }
        const joined = args.join(' ');
        if (joined.includes('list devices')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info apps')) {
          return {
            ok: true,
            status: 0,
            stdout: json({
              apps: [
                {
                  name: '小红书',
                  bundleIdentifier: 'com.xingin.discover',
                  bundleVersion: '1',
                  version: '1.0',
                  removable: true,
                },
              ],
            }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info lockState')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device process launch')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        }
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const openAuthorization = await resolveIosPhysicalDeviceAuthorizationContext(
      input(value, 'physical_device_open', {
        device: 'greyson',
        bundle_id: 'com.xingin.discover',
      }),
    );
    expect(openAuthorization?.target).toMatchObject({
      kind: 'ios-physical-device',
      id: 'CORE-DEVICE-1',
    });
    expect(openAuthorization?.target.identityFingerprint).toHaveLength(64);
    const deviceReadiness = await executeIosPhysicalDeviceAction(input(value, 'physical_device_status', {}));
    expect(deviceReadiness.coreDeviceReady).toBe(true);

    const computerManifest = getAssistantPluginManifest(value.controllerHome, repository, 'computer');
    const iosManifest = getAssistantPluginManifest(value.controllerHome, repository, 'ios');
    expect(computerManifest.actions.some((action) => action.actionId === 'physical_device_open')).toBe(true);
    expect(computerManifest.actions.some((action) => action.actionId === 'physical_device_batch')).toBe(true);
    expect(computerManifest.health.details?.iphone).toMatchObject({
      provider: 'coredevice',
      observationReady: true,
      inputReady: false,
      ready: false,
      toolchainVersion: '11.24.0',
    });
    // Passive manifest reads never launch Python: with no recent verified
    // probe in this process, inputReady=false must be reported as
    // "unverified", never as a missing pymobiledevice3 toolchain (#289).
    expect(
      computerManifest.health.warnings.some((warning) =>
        warning.includes('RemoteXPC HID input readiness is unverified in this process'),
      ),
    ).toBe(true);
    expect(
      computerManifest.health.warnings.some((warning) =>
        warning.includes('does not indicate a missing pymobiledevice3 toolchain'),
      ),
    ).toBe(true);
    expect(
      computerManifest.health.warnings.some((warning) =>
        warning.includes('RemoteXPC HID input requires Controller-owned'),
      ),
    ).toBe(false);
    expect(iosManifest.actions.some((action) => action.actionId.startsWith('physical_device_'))).toBe(false);
    expect(iosManifest.actions.some((action) => action.actionId === 'xcode_test')).toBe(true);
    expect(iosManifest.actions.some((action) => action.actionId === 'launch_simulator')).toBe(true);
    const controllerManifest = computerPluginAdapter.buildManifest(1, undefined, value.repoRoot, {
      controllerHome: value.controllerHome,
      repoId: value.repoId,
      repoRoot: value.repoRoot,
      controllerScoped: true,
    });
    expect(controllerManifest.actions.some((action) => action.actionId.startsWith('physical_device_'))).toBe(false);
    expect(computerManifest.actions.find((action) => action.actionId === 'physical_device_batch')).toMatchObject({
      confirmation: 'authorization',
      executionMode: 'runtime',
      idempotent: false,
    });
    await expect(
      submitAssistantPluginAction(value.controllerHome, repository, {
        pluginId: 'ios',
        actionId: 'physical_device_open',
        requestId: 'old-ios-physical-entry-rejected',
        args: { device: 'greyson', bundle_id: 'com.xingin.discover' },
        origin: { surface: 'mcp', actor: 'principal:test-user' },
      }),
    ).rejects.toThrow('PLUGIN_ACTION_NOT_FOUND');

    // Unrelated broken Controller config must not block the repository phone path.
    const peer = fixture();
    spawnSync('git', ['init', '-b', 'main'], { cwd: peer.repoRoot, stdio: 'ignore' });
    registerRepository({ path: peer.repoRoot, controllerHome: value.controllerHome });
    const configRoot = join(value.controllerHome, 'system', 'plugins', 'config');
    mkdirSync(configRoot, { recursive: true });
    const brokenGmail = join(configRoot, 'gmail.json');
    writeFileSync(brokenGmail, '{invalid');
    expect(() => getAssistantPluginManifest(value.controllerHome, repository, 'gmail')).toThrow(
      'PLUGIN_CONFIG_AUTHORITY_INVALID',
    );
    const openRequest = {
      pluginId: 'computer',
      actionId: 'physical_device_open',
      requestId: 'physical-open-grant',
      args: { device: 'greyson', bundle_id: 'com.xingin.discover' },
      origin: { surface: 'mcp' as const, actor: 'principal:test-user' },
    };
    const application = await executeAssistantPluginActionApplication({
      controllerHome: value.controllerHome,
      scope: { kind: 'repository', repository },
      request: openRequest,
    });
    if (application.kind !== 'submitted') throw new Error(`Unexpected phone path: ${application.kind}`);
    const openedSubmission = application.submitted;
    expect(openedSubmission.authorization).toMatchObject({
      source: 'host_permission_model',
      reusable: true,
      established: true,
      capabilityId: 'ios-physical-device',
    });
    const opened = openedSubmission.result?.result as Record<string, unknown>;
    const interactionId = String((opened.interaction as Record<string, unknown>).interactionId);
    expect(opened.provider).toBe('coredevice');
    expect(opened.controlPlane).toMatchObject({
      lifecycle: 'coredevice',
      observation: 'coredevice',
      semanticFallback: 'agent-device',
      runnerOwned: false,
    });
    expect(opened.foregroundVerification).toMatchObject({ authority: 'screenshot_observation', required: true });
    const sessionAuthorization = await resolveIosPhysicalDeviceAuthorizationContext(
      input(value, 'physical_device_type_text', {
        interaction_id: interactionId,
        text: 'Forge123',
      }),
    );
    expect(sessionAuthorization?.target).toEqual(openAuthorization?.target);

    await observeAndConfirmForeground(value, interactionId);
    const automatedTyped = await submitAssistantPluginAction(value.controllerHome, repository, {
      pluginId: 'computer',
      actionId: 'physical_device_type_text',
      requestId: 'physical-type-workflow',
      args: { interaction_id: interactionId, text: 'Forge123' },
      authorizationGrantRefs: [String(openedSubmission.authorization?.grantId)],
      origin: { surface: 'system', actor: 'workflow-runtime' },
    });
    expect(automatedTyped.authorization).toMatchObject({
      source: 'capability_grant',
      grantId: openedSubmission.authorization?.grantId,
    });
    const automatedTypedResult = automatedTyped.result?.result as Record<string, unknown> | undefined;
    expect(automatedTypedResult?.text).toBe('<redacted>');
    await observeAndConfirmForeground(value, interactionId);
    const typed = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_type_text', {
        interaction_id: interactionId,
        text: 'Forge123',
      }),
    );
    expect(typed.text).toBe('<redacted>');
    expect(commands.some((argv) => argv.join(' ').includes('device info displays'))).toBe(false);

    const screenshotSubmission = await submitAssistantPluginAction(value.controllerHome, repository, {
      pluginId: 'computer',
      actionId: 'physical_device_screenshot',
      requestId: 'physical-screenshot-grant',
      args: { interaction_id: interactionId, label: 'xhs' },
      origin: { surface: 'mcp', actor: 'principal:test-user' },
    });
    expect(screenshotSubmission.authorization).toMatchObject({
      source: 'capability_grant',
      grantId: openedSubmission.authorization?.grantId,
    });
    expect(listPluginCapabilityAuthorizations(value.controllerHome)).toHaveLength(1);
    const screenshot = screenshotSubmission.result?.result as Record<string, unknown>;
    const artifact = (screenshot.artifactCandidates as Array<Record<string, unknown>>)[0]!;
    expect(existsSync(String(artifact.path))).toBe(true);
    expect(statSync(String(artifact.path)).mode & 0o777).toBe(0o600);
    expect(statSync(join(String(artifact.path), '..')).mode & 0o777).toBe(0o700);
    expect(commands.some((argv) => argv.includes('xcodebuild'))).toBe(false);
    expect(commands.some((argv) => argv.includes('prepare'))).toBe(false);

    // A later unrelated migration preserves phone receipts/grants and replay never launches again.
    rmSync(brokenGmail);
    expect(readPluginActionReceiptForRequest(value.controllerHome, openRequest.requestId)).toMatchObject({
      scopeKey: repository.repoId,
      repoId: repository.repoId,
      pluginId: 'computer',
      actionId: 'physical_device_open',
    });
    expect(listPluginCapabilityAuthorizations(value.controllerHome)[0]?.repoId).toBe(repository.repoId);
    const launchesBeforeReplay = commands.filter((argv) => argv.join(' ').includes('device process launch')).length;
    const replay = await executeAssistantPluginActionApplication({
      controllerHome: value.controllerHome,
      scope: { kind: 'repository', repository },
      request: openRequest,
    });
    if (replay.kind !== 'submitted') throw new Error(`Unexpected phone replay path: ${replay.kind}`);
    expect(replay.submitted.deduplicated).toBe(true);
    expect(replay.submitted.receipt.receiptId).toBe(openedSubmission.receipt.receiptId);
    expect(commands.filter((argv) => argv.join(' ').includes('device process launch'))).toHaveLength(
      launchesBeforeReplay,
    );

    const originalSession = readInteractionSession(value.repoRoot, 'ios-device', interactionId)!;
    writeInteractionSession(value.repoRoot, { ...originalSession, targetId: 'CORE-DEVICE-2' });
    try {
      await resolveIosPhysicalDeviceAuthorizationContext(
        input(value, 'physical_device_type_text', {
          interaction_id: interactionId,
          text: 'must-not-authorize',
        }),
      );
      throw new Error('expected tampered session target to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(AssistantPluginError);
      expect((error as AssistantPluginError).code).toBe('IOS_DEVICE_AUTHORIZATION_TARGET_MISMATCH');
    } finally {
      writeInteractionSession(value.repoRoot, originalSession);
    }

    const closed = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_close', { interaction_id: interactionId }),
    );
    expect(closed.inputWorkerRelease).toMatchObject({
      backend: 'remote-xpc-hid',
      state: 'stopped',
      runnerOwned: false,
    });
  });

  it('reconciles an expired physical session before resource-conflict detection', async () => {
    const value = fixture();
    let now = new Date('2026-08-17T08:00:00.000Z');
    let launchCount = 0;
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => now,
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device process launch')) {
          launchCount += 1;
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 100 + launchCount, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        }
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const first = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'greyson',
        bundle_id: 'com.xingin.discover',
      }),
    );
    const firstInteractionId = String((first.interaction as Record<string, unknown>).interactionId);
    now = new Date('2026-08-17T10:00:01.000Z');

    const second = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'greyson',
        bundle_id: 'com.xingin.discover',
      }),
    );
    expect((second.interaction as Record<string, unknown>).status).toBe('waiting_for_user');
    expect(launchCount).toBe(2);

    const oldClose = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_close', { interaction_id: firstInteractionId }),
    );
    expect(oldClose.alreadyClosed).toBe(true);
    expect((oldClose.interaction as Record<string, unknown>).status).toBe('failed');
  });

  it('treats CoreDevice activation metadata as a hint rather than foreground authority', async () => {
    const value = fixture();
    let launchCount = 0;
    let hidDispatched = false;
    setRemoteXpcHidExecutorForTest(async (request) => {
      hidDispatched = true;
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: request.action },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 1, hidMs: 1 },
      };
    });
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device process launch')) {
          launchCount += 1;
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: false } }),
            stderr: '',
            command: [command, ...args],
          };
        }
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'greyson',
        bundle_id: 'com.xingin.discover',
      }),
    );
    const interactionId = String((opened.interaction as Record<string, unknown>).interactionId);
    expect(opened.foregroundVerification).toEqual({
      authority: 'screenshot_observation',
      required: true,
      coreDeviceActivatedWhenStartedHint: false,
    });
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_type_text', {
          interaction_id: interactionId,
          text: 'must-not-dispatch',
        }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_FOREGROUND_OBSERVATION_REQUIRED', retryable: true });
    expect(hidDispatched).toBe(false);
    expect(launchCount).toBe(1);
  });

  it('fails early for locked, unknown-lock, and disconnected iPhones without attempting app activation', async () => {
    const value = fixture();
    const commands: string[][] = [];
    let lockResponse: Record<string, unknown> = { passcodeRequired: true, unlockedSinceBoot: true };
    let deviceOnline = true;
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        commands.push([command, ...args]);
        if (args[0] === 'devicectl' && args[1] === '--version') {
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        }
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({
              devices: [
                deviceOnline
                  ? deviceEntry()
                  : {
                      ...deviceEntry(),
                      connectionProperties: {
                        pairingState: 'paired',
                        tunnelState: 'disconnected',
                        transportType: 'localNetwork',
                      },
                      deviceProperties: { ...deviceEntry().deviceProperties, ddiServicesAvailable: false },
                      capabilities: [],
                    },
              ],
            }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: 'Test', bundleIdentifier: 'com.example.locked' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return { ok: true, status: 0, stdout: json(lockResponse), stderr: '', command: [command, ...args] };
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    try {
      await executeIosPhysicalDeviceAction(
        input(value, 'physical_device_open', { device: 'greyson', bundle_id: 'com.example.locked' }),
      );
      throw new Error('expected physical_device_open to reject');
    } catch (error) {
      expect(error).toMatchObject({ code: 'IOS_DEVICE_LOCKED', retryable: true });
    }
    lockResponse = { unlockedSinceBoot: true }; // Unknown lock schema cannot authorize activation.
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_open', { device: 'greyson', bundle_id: 'com.example.locked' }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_LOCK_STATE_UNVERIFIED', retryable: false });
    deviceOnline = false;
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_open', { device: 'greyson', bundle_id: 'com.example.locked' }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_NOT_CONNECTED', retryable: true });
    expect(commands.some((argv) => argv.join(' ').includes('device process launch'))).toBe(false);
  });

  it('routes tap, swipe, and text through runnerless RemoteXPC HID with current display pixels', async () => {
    const value = fixture();
    const commands: string[][] = [];
    const hidCalls: Array<Record<string, unknown>> = [];
    let callCount = 0;
    setRemoteXpcHidExecutorForTest(async (request) => {
      hidCalls.push({ ...request, text: request.text === undefined ? undefined : '<redacted>' });
      callCount += 1;
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: callCount > 1,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: request.action },
        timings: {
          workerStartupMs: callCount === 1 ? 420 : 0,
          workerReadyMs: callCount === 1 ? 80 : 0,
          requestMs: request.action === 'swipe' ? 310 : 120,
          hidMs: request.action === 'swipe' ? 280 : 60,
        },
      };
    });
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-17T08:00:00.000Z'),
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        commands.push([command, ...args]);
        if (args[0] === 'devicectl' && args[1] === '--version') {
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        }
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device process launch'))
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info displays')) {
          return {
            ok: true,
            status: 0,
            stdout: json({
              displays: [
                {
                  bounds: [
                    [0, 0],
                    [1206, 2622],
                  ],
                  nativeSize: [1206, 2622],
                  pointScale: 3,
                  primary: true,
                },
              ],
            }),
            stderr: '',
            command: [command, ...args],
          };
        }
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'greyson',
        bundle_id: 'com.xingin.discover',
        relaunch: true,
        prewarm_input: true,
      }),
    );
    const interactionId = String((opened.interaction as Record<string, unknown>).interactionId);
    expect(opened.controlPlane).toMatchObject({ input: 'remote-xpc-hid', runnerOwned: false });
    expect(opened.inputPrewarm).toMatchObject({
      backend: 'remote-xpc-hid',
      state: 'deferred_to_first_input',
      runnerOwned: false,
    });

    await observeAndConfirmForeground(value, interactionId);
    const tapped = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_tap', {
        interaction_id: interactionId,
        x: 1082,
        y: 2456,
      }),
    );
    expect(tapped.inputBackend).toBe('remote-xpc-hid');
    expect(tapped.display).toEqual({ width: 1206, height: 2622, pointScale: 3 });

    await observeAndConfirmForeground(value, interactionId);
    await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_swipe', {
        interaction_id: interactionId,
        x: 600,
        y: 2100,
        to_x: 600,
        to_y: 600,
        duration_ms: 280,
      }),
    );
    await observeAndConfirmForeground(value, interactionId);
    const typed = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_type_text', {
        interaction_id: interactionId,
        text: 'Forge123',
      }),
    );
    expect(typed.text).toBe('<redacted>');
    expect(hidCalls).toHaveLength(3);
    expect(hidCalls[0]).toMatchObject({
      controllerHome: value.controllerHome,
      deviceIdentifier: 'CORE-DEVICE-1',
      udid: '00008150-TEST',
      width: 1206,
      height: 2622,
      action: 'tap',
      x: 1082,
      y: 2456,
    });
    expect(hidCalls[1]).toMatchObject({ action: 'swipe', x: 600, y: 2100, x2: 600, y2: 600, durationMs: 280 });
    expect(hidCalls[2]).toMatchObject({ action: 'type', text: '<redacted>' });
    expect(hidCalls[2]).not.toHaveProperty('width');
    expect(hidCalls[2]).not.toHaveProperty('height');
    const launches = commands.filter((argv) => argv.join(' ').includes('device process launch'));
    expect(launches).toHaveLength(1);
    expect(launches[0]).toContain('--terminate-existing');
    expect(launches[0]).toContain('--activate');
    const versions = commands.filter(
      (argv) => argv[0] === 'xcrun' && argv[1] === 'devicectl' && argv[2] === '--version',
    );
    const locks = commands.filter((argv) => argv.join(' ').includes('device info lockState'));
    const displays = commands.filter((argv) => argv.join(' ').includes('device info displays'));
    expect(versions).toHaveLength(1);
    expect(locks).toHaveLength(1);
    expect(displays).toHaveLength(1); // Initial CoreDevice display preflight remains authoritative.
    expect(commands.some((argv) => argv.includes('xcodebuild'))).toBe(false);
    expect(commands.some((argv) => argv.includes('prepare'))).toBe(false);
    expect(commands.some((argv) => argv.some((arg) => arg.includes('agent-device')))).toBe(false);

    const events = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_events', { interaction_id: interactionId }),
    );
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('Forge123');
    expect(serialized).toContain('type_text');
  });

  it('batches known form edits under one confirmed screenshot fence with runnerless Unicode replacement', async () => {
    const value = fixture();
    const commands: string[][] = [];
    const hidCalls: Array<Record<string, unknown>> = [];
    setRemoteXpcHidExecutorForTest(async (request) => {
      hidCalls.push({ ...request, text: request.text === undefined ? undefined : '<redacted>' });
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: hidCalls.length > 1,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: request.action, ...(request.action === 'type' ? { inputMode: 'pasteboard' } : {}) },
        timings: { workerStartupMs: hidCalls.length === 1 ? 120 : 0, workerReadyMs: 0, requestMs: 50, hidMs: 40 },
      };
    });
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-17T08:00:00.000Z'),
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        commands.push([command, ...args]);
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device process launch'))
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info displays'))
          return {
            ok: true,
            status: 0,
            stdout: json({
              displays: [
                {
                  bounds: [
                    [0, 0],
                    [1206, 2622],
                  ],
                  nativeSize: [1206, 2622],
                  pointScale: 3,
                  primary: true,
                },
              ],
            }),
            stderr: '',
            command: [command, ...args],
          };
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'greyson',
        bundle_id: 'com.xingin.discover',
      }),
    );
    const interactionId = String((opened.interaction as Record<string, unknown>).interactionId);
    await observeAndConfirmForeground(value, interactionId);
    const batched = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_batch', {
        interaction_id: interactionId,
        steps: [
          { kind: 'tap', x: 600, y: 900 },
          { kind: 'wait', duration_ms: 0 },
          { kind: 'type', text: '小红书资料', input_mode: 'auto', replace_existing: true },
          { kind: 'swipe', x: 600, y: 1800, to_x: 600, to_y: 900, duration_ms: 200 },
        ],
      }),
    );

    expect(hidCalls).toHaveLength(3);
    expect(hidCalls[0]).toMatchObject({ action: 'tap', width: 1206, height: 2622, x: 600, y: 900 });
    expect(hidCalls[1]).toMatchObject({ action: 'type', text: '<redacted>', textMode: 'auto', replaceExisting: true });
    expect(hidCalls[1]).not.toHaveProperty('width');
    expect(hidCalls[1]).not.toHaveProperty('height');
    expect(hidCalls[2]).toMatchObject({
      action: 'swipe',
      width: 1206,
      height: 2622,
      x: 600,
      y: 1800,
      x2: 600,
      y2: 900,
    });
    expect(batched.executionPlan).toEqual({
      foregroundActivations: 0,
      foregroundObservationChecks: 1,
      foregroundObservationSource: 'explicit_confirmation',
      unlockChecks: 0,
      displayLookups: 1,
      pluginRoundTrips: 1,
      runnerOwned: false,
    });
    expect((batched.completed as Array<Record<string, unknown>>)[2]).toMatchObject({
      kind: 'type',
      inputMode: 'pasteboard',
    });

    const launches = commands.filter((argv) => argv.join(' ').includes('device process launch'));
    const locks = commands.filter((argv) => argv.join(' ').includes('device info lockState'));
    const displays = commands.filter((argv) => argv.join(' ').includes('device info displays'));
    expect(launches).toHaveLength(1);
    expect(locks).toHaveLength(1);
    expect(displays).toHaveLength(0); // Valid screenshot geometry avoids the external display command.
    expect(commands.some((argv) => argv.includes('xcodebuild'))).toBe(false);
    expect(commands.some((argv) => argv.some((arg) => arg.includes('agent-device')))).toBe(false);

    const events = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_events', { interaction_id: interactionId }),
    );
    expect(JSON.stringify(events)).not.toContain('小红书资料');
    expect(JSON.stringify(events)).toContain('batch_input');
  });

  it('requires independently confirmed app foreground before fused batch and follow-up screenshots', async () => {
    const value = fixture();
    const hidCalls: Array<Record<string, unknown>> = [];
    setRemoteXpcHidExecutorForTest(async (request) => {
      hidCalls.push({ ...request, text: request.text === undefined ? undefined : '<redacted>' });
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: request.action, ...(request.action === 'type' ? { inputMode: 'pasteboard' } : {}) },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 5, hidMs: 3 },
      };
    });
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-17T08:00:00.000Z'),
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device process launch'))
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'greyson',
        bundle_id: 'com.xingin.discover',
        observe_after_open: true,
      }),
    );
    const interactionId = String((opened.interaction as Record<string, unknown>).interactionId);
    expect(opened.postActionCapture).toMatchObject({ status: 'captured' });
    const screenshot = opened;
    const observation = screenshot.observation as Record<string, unknown>;
    const observationId = String(observation.observationId);
    expect(observation.ttlMs).toBe(30_000);
    expect(screenshot.foregroundConfirmation).toEqual({
      actionId: 'physical_device_confirm_foreground',
      arguments: { interaction_id: interactionId, observation_id: observationId, bundle_id: 'com.xingin.discover' },
      requires: ['independent visual confirmation of target app'],
      ttlMs: 30_000,
    });
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_batch', {
          interaction_id: interactionId,
          observation_id: observationId,
          steps: [{ kind: 'type', text: 'must-not-send-before-confirmation' }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_FOREGROUND_OBSERVATION_REQUIRED', retryable: true });
    expect(hidCalls).toHaveLength(0);
    await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_confirm_foreground', {
        interaction_id: interactionId,
        observation_id: observationId,
        bundle_id: 'com.xingin.discover',
      }),
    );

    const batched = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_batch', {
        interaction_id: interactionId,
        observation_id: observationId,
        capture_after: true,
        steps: [{ kind: 'type', text: '慢慢变富', input_mode: 'auto', replace_existing: true }],
      }),
    );
    expect(hidCalls).toHaveLength(1);
    expect(hidCalls[0]).toMatchObject({ action: 'type', text: '<redacted>', textMode: 'auto', replaceExisting: true });
    expect(batched.foregroundObservation).toMatchObject({
      observationId,
      source: 'explicit_confirmation',
      consumed: true,
    });
    expect(batched.executionPlan).toMatchObject({
      foregroundObservationChecks: 1,
      foregroundObservationSource: 'explicit_confirmation',
      pluginRoundTrips: 1,
    });
    expect(batched.postActionCapture).toMatchObject({ status: 'captured' });
    expect(batched.artifactCandidates as Array<Record<string, unknown>>).toHaveLength(1);
    const nextObservationId = String((batched.observation as Record<string, unknown>).observationId);
    expect(nextObservationId).not.toBe(observationId);
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_batch', {
          interaction_id: interactionId,
          observation_id: nextObservationId,
          steps: [{ kind: 'type', text: 'blocked-followup-unconfirmed' }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_FOREGROUND_OBSERVATION_REQUIRED', retryable: true });
    await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_confirm_foreground', {
        interaction_id: interactionId,
        observation_id: nextObservationId,
        bundle_id: 'com.xingin.discover',
      }),
    );
    const followup = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_batch', {
        interaction_id: interactionId,
        observation_id: nextObservationId,
        steps: [{ kind: 'type', text: 'second screen', input_mode: 'keys' }],
      }),
    );
    expect(followup.foregroundObservation).toMatchObject({
      observationId: nextObservationId,
      source: 'explicit_confirmation',
      consumed: true,
    });
    expect(hidCalls).toHaveLength(2);

    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_batch', {
          interaction_id: interactionId,
          observation_id: observationId,
          steps: [{ kind: 'type', text: 'must-not-replay' }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_SCREEN_OBSERVATION_REQUIRED', retryable: true });
    expect(hidCalls).toHaveLength(2);

    const events = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_events', { interaction_id: interactionId }),
    );
    expect(JSON.stringify(events)).not.toContain('慢慢变富');
    expect(JSON.stringify(events)).toContain('foreground_confirmed');
  });

  it('does not mark an applied input batch replayable when follow-up screenshot fails', async () => {
    const value = fixture();
    let hidCalls = 0;
    let screenshotCalls = 0;
    let failedScreenshotPath: string | undefined;
    setRemoteXpcHidExecutorForTest(async (request) => {
      hidCalls += 1;
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: request.action },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 1, hidMs: 1 },
      };
    });
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        if (args.join(' ').includes('device capture screenshot')) {
          screenshotCalls += 1;
          if (screenshotCalls > 1) {
            failedScreenshotPath = args[args.indexOf('--destination') + 1];
            writeFileSync(failedScreenshotPath!, Buffer.from('partial-sensitive-screen'));
            return { ok: false, status: 1, stdout: '', stderr: 'screen unavailable', command: [command, ...args] };
          }
          return maybeScreenshotCommand(command, args)!;
        }
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device process launch'))
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123 }),
            stderr: '',
            command: [command, ...args],
          };
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });
    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'greyson',
        bundle_id: 'com.xingin.discover',
        observe_after_open: true,
      }),
    );
    const interactionId = String((opened.interaction as Record<string, unknown>).interactionId);
    const observationId = String((opened.observation as Record<string, unknown>).observationId);
    await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_confirm_foreground', {
        interaction_id: interactionId,
        observation_id: observationId,
        bundle_id: 'com.xingin.discover',
      }),
    );
    const batch = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_batch', {
        interaction_id: interactionId,
        observation_id: observationId,
        capture_after: true,
        steps: [{ kind: 'type', text: 'once' }],
      }),
    );
    expect(batch.completed).toHaveLength(1);
    expect(batch.postActionCapture).toMatchObject({
      status: 'failed',
      mutationAlreadyApplied: true,
      retryOnly: 'physical_device_screenshot',
    });
    expect(batch).not.toHaveProperty('observation');
    expect(hidCalls).toBe(1);
    expect(screenshotCalls).toBe(2);
    expect(failedScreenshotPath).toBeDefined();
    expect(existsSync(failedScreenshotPath!)).toBe(false);
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_confirm_foreground', {
          interaction_id: interactionId,
          observation_id: observationId,
          bundle_id: 'com.xingin.discover',
        }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_SCREEN_OBSERVATION_REQUIRED' });
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_batch', {
          interaction_id: interactionId,
          observation_id: observationId,
          steps: [{ kind: 'type', text: 'do-not-repeat' }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_SCREEN_OBSERVATION_REQUIRED' });
    expect(hidCalls).toBe(1);
  });

  it('rejects superseded and stale atomic batch observations before HID dispatch', async () => {
    const value = fixture();
    let now = new Date('2026-08-17T08:00:00.000Z');
    let hidCalls = 0;
    setRemoteXpcHidExecutorForTest(async (request) => {
      hidCalls += 1;
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: request.action },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 1, hidMs: 1 },
      };
    });
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => now,
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device process launch'))
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', { device: 'greyson', bundle_id: 'com.xingin.discover' }),
    );
    const interactionId = String((opened.interaction as Record<string, unknown>).interactionId);
    const first = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_screenshot', { interaction_id: interactionId, label: 'first' }),
    );
    const firstId = String((first.observation as Record<string, unknown>).observationId);
    const second = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_screenshot', { interaction_id: interactionId, label: 'second' }),
    );
    const secondId = String((second.observation as Record<string, unknown>).observationId);

    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_batch', {
          interaction_id: interactionId,
          observation_id: firstId,
          steps: [{ kind: 'type', text: 'must-not-dispatch' }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_SCREEN_OBSERVATION_REQUIRED', retryable: true });
    expect(hidCalls).toBe(0);

    now = new Date('2026-08-17T08:00:31.000Z');
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_batch', {
          interaction_id: interactionId,
          observation_id: secondId,
          steps: [{ kind: 'type', text: 'must-not-dispatch' }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_SCREEN_OBSERVATION_REQUIRED', retryable: true });
    expect(hidCalls).toBe(0);
  });

  it('rejects an observation from a closed prior session before HID dispatch', async () => {
    const value = fixture();
    let hidCalls = 0;
    setRemoteXpcHidExecutorForTest(async (request) => {
      hidCalls += 1;
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: request.action },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 1, hidMs: 1 },
      };
    });
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-17T08:00:00.000Z'),
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device process launch'))
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const first = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', { device: 'greyson', bundle_id: 'com.xingin.discover' }),
    );
    const firstInteractionId = String((first.interaction as Record<string, unknown>).interactionId);
    const screenshot = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_screenshot', { interaction_id: firstInteractionId, label: 'prior-session' }),
    );
    const oldObservationId = String((screenshot.observation as Record<string, unknown>).observationId);
    await executeIosPhysicalDeviceAction(input(value, 'physical_device_close', { interaction_id: firstInteractionId }));

    const second = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', { device: 'greyson', bundle_id: 'com.xingin.discover' }),
    );
    const secondInteractionId = String((second.interaction as Record<string, unknown>).interactionId);
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_batch', {
          interaction_id: secondInteractionId,
          observation_id: oldObservationId,
          steps: [{ kind: 'type', text: 'must-not-dispatch' }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_SCREEN_OBSERVATION_REQUIRED', retryable: true });
    expect(hidCalls).toBe(0);
  });

  it('preflights every touch coordinate before dispatching any batch mutation', async () => {
    const value = fixture();
    const commands: string[][] = [];
    let hidCalls = 0;
    setRemoteXpcHidExecutorForTest(async (request) => {
      hidCalls += 1;
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: request.action },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 1, hidMs: 1 },
      };
    });
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-17T08:00:00.000Z'),
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        commands.push([command, ...args]);
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device process launch'))
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info displays'))
          return {
            ok: true,
            status: 0,
            stdout: json({
              displays: [
                {
                  bounds: [
                    [0, 0],
                    [1206, 2622],
                  ],
                  primary: true,
                },
              ],
            }),
            stderr: '',
            command: [command, ...args],
          };
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });
    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'greyson',
        bundle_id: 'com.xingin.discover',
      }),
    );
    const interactionId = String((opened.interaction as Record<string, unknown>).interactionId);
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_batch', {
          interaction_id: interactionId,
          steps: [
            { kind: 'tap', x: 600, y: 900 },
            { kind: 'tap', x: 5000, y: 900 },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_HID_COORDINATE_OUT_OF_BOUNDS', retryable: false });
    expect(hidCalls).toBe(0);
    const launches = commands.filter((argv) => argv.join(' ').includes('device process launch'));
    expect(launches).toHaveLength(1);
  });

  it('allows a whole-batch retry only when the input backend proves no mutation was sent', async () => {
    const value = fixture();
    let hidCalls = 0;
    setRemoteXpcHidExecutorForTest(async () => {
      hidCalls += 1;
      throw new AssistantPluginError('IOS_HID_INPUT_NOT_READY', 'worker still warming', {
        retryable: true,
        details: { mutationDispatched: false, phase: 'worker_warmup' },
      });
    });
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-17T08:00:00.000Z'),
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device process launch'))
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });
    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'greyson',
        bundle_id: 'com.xingin.discover',
      }),
    );
    const interactionId = String((opened.interaction as Record<string, unknown>).interactionId);
    await observeAndConfirmForeground(value, interactionId);
    try {
      await executeIosPhysicalDeviceAction(
        input(value, 'physical_device_batch', {
          interaction_id: interactionId,
          steps: [{ kind: 'type', text: '资料', replace_existing: true }],
        }),
      );
      throw new Error('expected physical_device_batch to reject');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'IOS_HID_BATCH_FAILED',
        retryable: true,
        details: {
          completedMutations: 0,
          retryWholeBatch: true,
          causeCode: 'IOS_HID_INPUT_NOT_READY',
          causePhase: 'worker_warmup',
          mutationDispatched: false,
          causeMessage: 'worker still warming',
        },
      });
    }
    expect(hidCalls).toBe(1);
  });

  it('stops a partially-mutated physical batch without retrying earlier steps', async () => {
    const value = fixture();
    const commands: string[][] = [];
    let hidCalls = 0;
    setRemoteXpcHidExecutorForTest(async (request) => {
      hidCalls += 1;
      if (hidCalls === 2) throw new Error('synthetic type failure');
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: request.action },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 10, hidMs: 8 },
      };
    });
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-17T08:00:00.000Z'),
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        commands.push([command, ...args]);
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device process launch'))
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info displays'))
          return {
            ok: true,
            status: 0,
            stdout: json({
              displays: [
                {
                  bounds: [
                    [0, 0],
                    [1206, 2622],
                  ],
                  primary: true,
                },
              ],
            }),
            stderr: '',
            command: [command, ...args],
          };
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });
    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'greyson',
        bundle_id: 'com.xingin.discover',
      }),
    );
    const interactionId = String((opened.interaction as Record<string, unknown>).interactionId);
    await observeAndConfirmForeground(value, interactionId);
    try {
      await executeIosPhysicalDeviceAction(
        input(value, 'physical_device_batch', {
          interaction_id: interactionId,
          steps: [
            { kind: 'tap', x: 600, y: 900 },
            { kind: 'type', text: '不会重放', replace_existing: true },
            { kind: 'tap', x: 900, y: 2200 },
          ],
        }),
      );
      throw new Error('expected physical_device_batch to reject');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'IOS_HID_BATCH_FAILED',
        retryable: false,
        details: { failedStepIndex: 1, completedSteps: 1, completedMutations: 1, retryWholeBatch: false },
      });
    }
    expect(hidCalls).toBe(2);
    const launches = commands.filter((argv) => argv.join(' ').includes('device process launch'));
    expect(launches).toHaveLength(1);
  });

  it('fails closed before HID when launch claims activation but no screenshot foreground fence exists', async () => {
    const value = fixture();
    const commands: string[][] = [];
    let hidDispatched = false;
    let launchCount = 0;
    setRemoteXpcHidExecutorForTest(async (request) => {
      hidDispatched = true;
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: request.action },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 0, hidMs: 0 },
      };
    });
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-17T08:00:00.000Z'),
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        commands.push([command, ...args]);
        if (args[0] === 'devicectl' && args[1] === '--version') {
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        }
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info displays')) {
          return {
            ok: true,
            status: 0,
            stdout: json({
              displays: [
                {
                  bounds: [
                    [0, 0],
                    [1206, 2622],
                  ],
                  nativeSize: [1206, 2622],
                  pointScale: 3,
                  primary: true,
                },
              ],
            }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device process launch')) {
          launchCount += 1;
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: launchCount === 1 } }),
            stderr: '',
            command: [command, ...args],
          };
        }
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'greyson',
        bundle_id: 'com.xingin.discover',
        prewarm_input: true,
      }),
    );
    const interactionId = String((opened.interaction as Record<string, unknown>).interactionId);
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_tap', {
          interaction_id: interactionId,
          x: 1082,
          y: 2456,
        }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_FOREGROUND_OBSERVATION_REQUIRED', retryable: true });
    expect(hidDispatched).toBe(false);
    const launches = commands.filter((argv) => argv.join(' ').includes('device process launch'));
    expect(launches).toHaveLength(1);
  });

  it('rejects a screenshot foreground confirmation for a different bundle before HID', async () => {
    const value = fixture();
    let hidDispatched = false;
    setRemoteXpcHidExecutorForTest(async (request) => {
      hidDispatched = true;
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: request.action },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 1, hidMs: 1 },
      };
    });
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-17T08:00:00.000Z'),
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device process launch'))
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', { device: 'greyson', bundle_id: 'com.xingin.discover' }),
    );
    const interactionId = String((opened.interaction as Record<string, unknown>).interactionId);
    const screenshot = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_screenshot', { interaction_id: interactionId, label: 'wrong-bundle-proof' }),
    );
    const observationId = String((screenshot.observation as Record<string, unknown>).observationId);
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_confirm_foreground', {
          interaction_id: interactionId,
          observation_id: observationId,
          bundle_id: 'com.apple.mobilesafari',
        }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_FOREGROUND_OBSERVATION_MISMATCH', retryable: false });
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_type_text', { interaction_id: interactionId, text: 'must-not-dispatch' }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_FOREGROUND_OBSERVATION_REQUIRED', retryable: true });
    expect(hidDispatched).toBe(false);
  });

  it('expires a confirmed screenshot foreground fence before HID dispatch', async () => {
    const value = fixture();
    let now = new Date('2026-08-17T08:00:00.000Z');
    let hidDispatched = false;
    setRemoteXpcHidExecutorForTest(async (request) => {
      hidDispatched = true;
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: request.action },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 1, hidMs: 1 },
      };
    });
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => now,
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device process launch'))
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', { device: 'greyson', bundle_id: 'com.xingin.discover' }),
    );
    const interactionId = String((opened.interaction as Record<string, unknown>).interactionId);
    await observeAndConfirmForeground(value, interactionId);
    now = new Date('2026-08-17T08:00:31.000Z');
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_type_text', { interaction_id: interactionId, text: 'must-not-dispatch' }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_FOREGROUND_OBSERVATION_REQUIRED', retryable: true });
    expect(hidDispatched).toBe(false);
  });

  it('uses a screenshot-bound observed tap once without any CoreDevice reactivation', async () => {
    const value = fixture();
    const commands: string[][] = [];
    const hidCalls: Array<Record<string, unknown>> = [];
    setRemoteXpcHidExecutorForTest(async (request) => {
      hidCalls.push({ ...request });
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: request.action },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 1, hidMs: 1 },
      };
    });
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-17T08:00:00.000Z'),
      runCommand: (command, args) => {
        commands.push([command, ...args]);
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        if (args[0] === 'devicectl' && args[1] === '--version')
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        const joined = args.join(' ');
        if (joined.includes('list devices'))
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info apps'))
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: '小红书', bundleIdentifier: 'com.xingin.discover' }] }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info lockState'))
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device info displays'))
          return {
            ok: true,
            status: 0,
            stdout: json({
              displays: [
                {
                  bounds: [
                    [0, 0],
                    [1206, 2622],
                  ],
                  primary: true,
                },
              ],
            }),
            stderr: '',
            command: [command, ...args],
          };
        if (joined.includes('device process launch'))
          return {
            ok: true,
            status: 0,
            stdout: json({ processIdentifier: 123, launchOptions: { activatedWhenStarted: true } }),
            stderr: '',
            command: [command, ...args],
          };
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'greyson',
        bundle_id: 'com.xingin.discover',
        prewarm_input: true,
      }),
    );
    const interactionId = String((opened.interaction as Record<string, unknown>).interactionId);
    const screenshot = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_screenshot', { interaction_id: interactionId, label: 'spotlight' }),
    );
    const observationId = String((screenshot.observation as Record<string, unknown>).observationId);
    const tapped = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_observed_tap', {
        interaction_id: interactionId,
        observation_id: observationId,
        x: 1010,
        y: 720,
        capture_after: true,
      }),
    );
    expect(tapped.observationConsumed).toBe(true);
    expect(tapped.postActionCapture).toMatchObject({ status: 'captured' });
    const afterTap = String((tapped.observation as Record<string, unknown>).observationId);
    expect(afterTap).not.toBe(observationId);
    expect(tapped.artifactCandidates).toHaveLength(1);
    expect(hidCalls).toHaveLength(1);
    expect(hidCalls[0]).toMatchObject({ action: 'tap', x: 1010, y: 720, width: 1206, height: 2622 });
    const launches = commands.filter((argv) => argv.join(' ').includes('device process launch'));
    expect(launches).toHaveLength(1);
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_observed_tap', {
          interaction_id: interactionId,
          observation_id: observationId,
          x: 1010,
          y: 720,
        }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_SCREEN_OBSERVATION_REQUIRED', retryable: true });
    expect(hidCalls).toHaveLength(1);
  });

  it('surfaces CoreDevice display, lock, View Device Screen, and HID capabilities without a Runner', async () => {
    const value = fixture();
    mkdirSync(join(value.repoRoot, '.forge'), { recursive: true });
    writeFileSync(
      join(value.repoRoot, '.forge', 'ios-workflow.json'),
      JSON.stringify({
        schemaVersion: 1,
        preview: { target: 'physical_device', physicalDevice: { selector: 'greyson', udid: '00008150-TEST' } },
      }),
      'utf8',
    );
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        if (args[0] === 'devicectl' && args[1] === '--version') {
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        }
        const joined = args.join(' ');
        if (joined.includes('list devices')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info details')) {
          return { ok: true, status: 0, stdout: json(deviceEntry()), stderr: '', command: [command, ...args] };
        }
        if (joined.includes('device info lockState')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info displays')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ displays: [{ nativeBounds: { width: 1206, height: 2622 }, pointScale: 3 }] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const info = await executeIosPhysicalDeviceAction(input(value, 'physical_device_info', {}));
    expect(info.screenViewingURL).toBe('devices://device/open?id=CORE-DEVICE-1');
    expect(info.capabilities).toEqual({
      applicationControl: true,
      screenshot: true,
      displayInfo: true,
      lockState: true,
      viewDeviceScreen: true,
      hidDigitizer: true,
      hidKeyboard: true,
      hidScroll: true,
      hidButton: true,
      universalHid: true,
    });
  });

  it('requires strong confirmation for physical device document listing and export actions (#745)', () => {
    const actions = iosPhysicalDeviceActions();
    const listAction = actions.find((action) => action.actionId === 'physical_device_documents_list');
    const exportAction = actions.find((action) => action.actionId === 'physical_device_document_export');
    expect(listAction?.confirmation).toBe('strong_confirmation');
    expect(listAction?.requiredConfirmationText).toBe('list-iphone-app-documents');
    expect(exportAction?.confirmation).toBe('strong_confirmation');
    expect(exportAction?.requiredConfirmationText).toBe('export-iphone-app-document');
  });

  it('rejects invalid PNG screenshots, deletes partial files, and enforces 0o700/0o600 permissions (#745)', async () => {
    const value = fixture();
    let corruptNextScreenshot = false;
    let capturedDest = '';
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        const joined = args.join(' ');
        if (joined.includes('device capture screenshot')) {
          capturedDest = args[args.indexOf('--destination') + 1]!;
          writeFileSync(
            capturedDest,
            corruptNextScreenshot
              ? syntheticScreenshotPng.subarray(0, syntheticScreenshotPng.length - 8)
              : syntheticScreenshotPng,
          );
          return {
            ok: true,
            status: 0,
            stdout: json({ destination: capturedDest }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (args[0] === 'devicectl' && args[1] === '--version') {
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        }
        if (joined.includes('list devices')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info details')) {
          return { ok: true, status: 0, stdout: json(deviceEntry()), stderr: '', command: [command, ...args] };
        }
        if (joined.includes('device info lockState')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info displays')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ displays: [{ nativeBounds: { width: 1206, height: 2622 }, pointScale: 3 }] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info apps')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ bundleIdentifier: 'com.example.app', name: 'Example' }] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device process launch')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ process: { processIdentifier: 123 } }),
            stderr: '',
            command: [command, ...args],
          };
        }
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: 'CORE-DEVICE-1',
        bundle_id: 'com.example.app',
        observe_after_open: true,
      }),
    );
    const interactionId = (opened.interaction as { interactionId: string }).interactionId;
    const obs = opened.observation as { screenshotSha256: string; screenshotBytes: number };
    expect(obs.screenshotSha256).toHaveLength(64);
    expect(obs.screenshotBytes).toBe(syntheticScreenshotPng.length);
    const screenshotDir = join(capturedDest, '..');
    expect(statSync(screenshotDir).mode & 0o777).toBe(0o700);
    expect(statSync(capturedDest).mode & 0o777).toBe(0o600);

    corruptNextScreenshot = true;
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_screenshot', { interaction_id: interactionId, label: 'corrupt' }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_SCREENSHOT_INVALID' });
    expect(existsSync(capturedDest)).toBe(false);
    const persisted = readInteractionSession(value.repoRoot, 'ios-device', interactionId);
    expect((persisted as { state?: { lastScreenshot?: unknown } } | undefined)?.state?.lastScreenshot).toBeUndefined();
  });

  it('validates document listing bundle scope, CoreDevice error redaction, and entry names (#745)', async () => {
    const value = fixture();
    let listMode: 'fail' | 'bad_entry' | 'ok' = 'fail';
    const seenArgs: string[][] = [];
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        const joined = args.join(' ');
        if (args[0] === 'devicectl' && args[1] === '--version') {
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        }
        if (joined.includes('list devices')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info details')) {
          return { ok: true, status: 0, stdout: json(deviceEntry()), stderr: '', command: [command, ...args] };
        }
        if (joined.includes('device info lockState')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info displays')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ displays: [{ nativeBounds: { width: 1206, height: 2622 }, pointScale: 3 }] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info apps')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ bundleIdentifier: 'com.example.app', name: 'Example' }] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device process launch')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ process: { processIdentifier: 123 } }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info files')) {
          seenArgs.push(args);
          if (listMode === 'fail') {
            return { ok: false, status: 1, stdout: '', stderr: 'secret-patient-file.pdf', command: [command, ...args] };
          }
          if (listMode === 'bad_entry') {
            return { ok: true, status: 0, stdout: json({ files: ['   '] }), stderr: '', command: [command, ...args] };
          }
          return {
            ok: true,
            status: 0,
            stdout: json({ files: ['report.pdf'] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', { device: 'CORE-DEVICE-1', bundle_id: 'com.example.app' }),
    );
    const interactionId = (opened.interaction as { interactionId: string }).interactionId;

    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_documents_list', { interaction_id: interactionId, bundle_id: 'com.other.app' }),
      ),
    ).rejects.toThrow();

    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_documents_list', { interaction_id: interactionId, bundle_id: 'com.example.app' }),
      ),
    ).rejects.toMatchObject({ code: 'IOS_DEVICE_DOCUMENT_LIST_UNVERIFIED' });
    expect(seenArgs[0]).toContain('--domain-type');
    expect(seenArgs[0]).toContain('appDataContainer');
    expect(seenArgs[0]).toContain('--domain-identifier');
    expect(seenArgs[0]).toContain('com.example.app');

    listMode = 'bad_entry';
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_documents_list', { interaction_id: interactionId, bundle_id: 'com.example.app' }),
      ),
    ).rejects.toThrow();

    listMode = 'ok';
    const listed = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_documents_list', { interaction_id: interactionId, bundle_id: 'com.example.app' }),
    );
    expect(listed.names).toEqual(['report.pdf']);
  });

  it('validates exported document framing, index.json bounds/ownership, and 0o600 permissions (#745)', async () => {
    const value = fixture();
    let exportPayload: Buffer = syntheticScreenshotPng;
    let lastDest = '';
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        const screenshotResult = maybeScreenshotCommand(command, args);
        if (screenshotResult) return screenshotResult;
        const joined = args.join(' ');
        if (args[0] === 'devicectl' && args[1] === '--version') {
          return { ok: true, status: 0, stdout: '636.3\n', stderr: '', command: [command, ...args] };
        }
        if (joined.includes('list devices')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ devices: [deviceEntry()] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info details')) {
          return { ok: true, status: 0, stdout: json(deviceEntry()), stderr: '', command: [command, ...args] };
        }
        if (joined.includes('device info lockState')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false, unlockedSinceBoot: true }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info displays')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ displays: [{ nativeBounds: { width: 1206, height: 2622 }, pointScale: 3 }] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device info apps')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ bundleIdentifier: 'com.example.app', name: 'Example' }] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device process launch')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ process: { processIdentifier: 123 } }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('device copy from')) {
          lastDest = args[args.indexOf('--destination') + 1]!;
          writeFileSync(lastDest, exportPayload);
          return {
            ok: true,
            status: 0,
            stdout: json({ destination: lastDest }),
            stderr: '',
            command: [command, ...args],
          };
        }
        throw new Error(`unexpected command: ${[command, ...args].join(' ')}`);
      },
    });

    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', { device: 'CORE-DEVICE-1', bundle_id: 'com.example.app' }),
    );
    const interactionId = (opened.interaction as { interactionId: string }).interactionId;

    // 1. Truncated JPG rejected & partial file removed
    exportPayload = Buffer.from('ffd8ffe00010', 'hex');
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_document_export', {
          interaction_id: interactionId,
          bundle_id: 'com.example.app',
          path: 'Documents/scan.jpg',
        }),
      ),
    ).rejects.toMatchObject({
      code: 'IOS_DEVICE_DOCUMENT_EXPORT_UNVERIFIED',
      details: { causeCode: 'IOS_DEVICE_DOCUMENT_FORMAT_INVALID', cleanup: 'partial_artifact_deleted' },
    });
    expect(existsSync(lastDest)).toBe(false);

    // 2. Invalid HEIC box size rejected
    const badHeic = Buffer.alloc(16);
    badHeic.writeUInt32BE(8, 0);
    badHeic.write('ftypheic', 4, 'ascii');
    exportPayload = badHeic;
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_document_export', {
          interaction_id: interactionId,
          bundle_id: 'com.example.app',
          path: 'Documents/photo.heic',
        }),
      ),
    ).rejects.toMatchObject({
      code: 'IOS_DEVICE_DOCUMENT_EXPORT_UNVERIFIED',
      details: { causeCode: 'IOS_DEVICE_DOCUMENT_FORMAT_INVALID', cleanup: 'partial_artifact_deleted' },
    });

    // 3. Valid PNG export creates 0o600 index.json and returns organizedIndex
    exportPayload = syntheticScreenshotPng;
    const exported = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_document_export', {
        interaction_id: interactionId,
        bundle_id: 'com.example.app',
        path: 'Documents/scan.png',
      }),
    );
    const organizedIndex = exported.organizedIndex as { localArtifact: string; entryCount: number };
    expect(organizedIndex.entryCount).toBe(1);
    expect(statSync(organizedIndex.localArtifact).mode & 0o777).toBe(0o600);
    expect(statSync(lastDest).mode & 0o777).toBe(0o600);

    // 4. Oversized index.json is rejected
    writeFileSync(organizedIndex.localArtifact, Buffer.alloc(512 * 1024 + 1, ' '));
    await expect(
      executeIosPhysicalDeviceAction(
        input(value, 'physical_device_document_export', {
          interaction_id: interactionId,
          bundle_id: 'com.example.app',
          path: 'Documents/scan2.png',
        }),
      ),
    ).rejects.toThrow();
  });
});

describe('ios physical device stability optimizations', () => {
  it('waits 700ms settle delay before post-action screenshot on physical_device_open', async () => {
    const value = fixture();
    const sleeps: number[] = [];
    const dev = deviceEntry();
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      runCommand: (command, args) => {
        const joined = args.join(' ');
        if (joined.includes('list devices')) {
          return { ok: true, status: 0, stdout: json({ devices: [dev] }), stderr: '', command: [command, ...args] };
        }
        if (joined.includes('info apps')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ apps: [{ name: 'TestFlight', bundleIdentifier: 'com.apple.TestFlight' }] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('info lockState')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ passcodeRequired: false }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('process launch')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ process: { processIdentifier: 42 } }),
            stderr: '',
            command: [command, ...args],
          };
        }
        const shot = maybeScreenshotCommand(command, args);
        if (shot) return shot;
        return { ok: true, status: 0, stdout: json({}), stderr: '', command: [command, ...args] };
      },
    });
    const opened = await executeIosPhysicalDeviceAction(
      input(value, 'physical_device_open', {
        device: dev.identifier,
        bundle_id: 'com.apple.TestFlight',
        observe_after_open: true,
      }),
    );
    expect(sleeps).toContain(700);
    expect((opened.timing as { stages: Record<string, unknown> }).stages.postActionSettle).toBeDefined();
    expect((opened.postActionCapture as { status: string }).status).toBe('captured');
  });

  it('retries transient 0xE8000003 lockState errors and maps 4016 (0xFB0) to retryable IOS_DEVICE_LOCKED', async () => {
    const value = fixture();
    let lockStateCalls = 0;
    const sleeps: number[] = [];
    const dev = deviceEntry();
    setIosPhysicalDeviceRuntimeHooksForTest({
      platform: () => 'darwin',
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      runCommand: (command, args) => {
        const joined = args.join(' ');
        if (joined.includes('list devices')) {
          return { ok: true, status: 0, stdout: json({ devices: [dev] }), stderr: '', command: [command, ...args] };
        }
        if (joined.includes('info details')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ capabilities: [{ name: 'Get Lock State' }], deviceProperties: {} }),
            stderr: '',
            command: [command, ...args],
          };
        }
        if (joined.includes('info lockState')) {
          lockStateCalls += 1;
          if (lockStateCalls === 1) {
            return {
              ok: false,
              status: 1,
              stdout: '',
              stderr: 'Could not allocate a resource. (com.apple.mobiledevice error -402653181 (0xE8000003))',
              command: [command, ...args],
            };
          }
          if (lockStateCalls === 2) {
            return {
              ok: true,
              status: 0,
              stdout: json({ passcodeRequired: false }),
              stderr: '',
              command: [command, ...args],
            };
          }
          return {
            ok: false,
            status: 1,
            stdout: '',
            stderr:
              'ERROR: The device is not able to fulfill the requested usage assertion requirements. (com.apple.dt.CoreDeviceError error 4016 (0xFB0))',
            command: [command, ...args],
          };
        }
        if (joined.includes('info displays')) {
          return {
            ok: true,
            status: 0,
            stdout: json({ displays: [{ primary: true, nativeSize: [1206, 2622] }] }),
            stderr: '',
            command: [command, ...args],
          };
        }
        return { ok: true, status: 0, stdout: json({}), stderr: '', command: [command, ...args] };
      },
    });

    const info = await executeIosPhysicalDeviceAction(input(value, 'physical_device_info', { device: dev.identifier }));
    expect(lockStateCalls).toBe(2);
    expect(sleeps).toContain(250);
    expect((info.lockState as { passcodeRequired: boolean }).passcodeRequired).toBe(false);

    await expect(
      executeIosPhysicalDeviceAction(input(value, 'physical_device_info', { device: dev.identifier })),
    ).rejects.toMatchObject({
      code: 'IOS_DEVICE_LOCKED',
      retryable: true,
    });
  });

  it('does not contend with same-repo Simulator XCTest repo-state write when opening an installed app', () => {
    const value = fixture();
    const actions = iosPhysicalDeviceActions();
    const openAction = actions.find((action) => action.actionId === 'physical_device_open')!;
    const installAction = actions.find((action) => action.actionId === 'physical_device_install')!;

    expect(openAction.confirmation).toBe('authorization');
    expect(openAction.idempotent).toBe(false);
    expect(openAction.resourceClaims).toEqual([]);

    const repoRecord = {
      repoId: value.repoId,
      canonicalRoot: value.repoRoot,
      activeCheckoutId: 'checkout-main',
    } as Parameters<typeof claimsForAssistantPluginAction>[1];

    const openClaims = claimsForAssistantPluginAction(openAction, repoRecord, 'computer', {
      device: 'CORE-DEVICE-1',
      bundle_id: 'com.example.installed',
    });
    const installClaims = claimsForAssistantPluginAction(installAction, repoRecord, 'computer', {
      device: 'CORE-DEVICE-1',
      app_path: '.forge/ios/App.app',
    });
    const simRepoWrite = claimRepositoryState(value.repoId, 'write');

    // Independent Simulator XCTest holding repo-state write must not block physical_device_open.
    expect(openClaims.some((claim) => resourceClaimsConflict(claim, simRepoWrite))).toBe(false);
    // physical_device_install still reads repo-built .forge/ios artifacts and keeps repo-state write.
    expect(installClaims.some((claim) => resourceClaimsConflict(claim, simRepoWrite))).toBe(true);

    // Same-UDID exclusive ownership remains protected, while a distinct UDID proceeds independently.
    const ownA = ensureIosDeviceOwnership(value.controllerHome, value.repoId, 'sess-a', '00008140-0001');
    expect(ownA.acquired).toBe(true);
    const conflictA = ensureIosDeviceOwnership(value.controllerHome, value.repoId, 'sess-b', '00008140-0001');
    expect(conflictA.acquired).toBe(false);
    const ownB = ensureIosDeviceOwnership(value.controllerHome, value.repoId, 'sess-b', '00008140-0002');
    expect(ownB.acquired).toBe(true);
    releaseIosDeviceOwnership(value.controllerHome, value.repoId, 'sess-a', '00008140-0001');
    releaseIosDeviceOwnership(value.controllerHome, value.repoId, 'sess-b', '00008140-0002');
  });
});
