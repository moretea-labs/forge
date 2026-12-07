import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { setHostBuildCpuProbeForTest } from '../../src/runtime/resources/leases/host-build-admission';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { execFileSync, spawn } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { isProcessAlive } from '../../src/runtime/shared/process-tree';
import { buildIosPluginManifest, executeIosPluginAction } from '../../src/runtime/plugins/ios-adapter';
import { iosSimulatorResourceKey, IOS_SIMULATOR_TEST_RESOURCE } from '../../src/runtime/resources/claims/conflicts';
import { acquireExecutionLeases, releaseExecutionLeases } from '../../src/runtime/resources/leases/store';
import { getOwnedResource } from '../../packages/kernel/identity/api/index';
import { inspectRepositoryIosTestEvidence } from '../../src/runtime/control-plane/generated-cache-retention';
import {
  iosAppBuild,
  iosAppInstall,
  iosAppLaunch,
  iosAppPreflightCheck,
  iosProjectDiscover,
  iosSchemesList,
  iosSimulatorBoot,
  iosSimulatorLogTail,
  iosSimulatorScreenshot,
  iosSimulatorShutdown,
  iosSmokeReview,
  iosXcodeStatus,
  iosXcodeTest,
  resetIosDevelopmentHooksForTest,
  sanitizedIosToolEnvironment,
  setIosDevelopmentHooksForTest,
  type IosCommandResult,
} from '../../src/runtime/safe-tooling';

const roots: string[] = [];
beforeEach(() => setHostBuildCpuProbeForTest(() => ({ cpus: 10, load: 2.5, memoryFreePercent: 53 })));

afterEach(() => {
  setHostBuildCpuProbeForTest(undefined);
  resetIosDevelopmentHooksForTest();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function result(command: string, args: string[], input: Partial<IosCommandResult> = {}): IosCommandResult {
  const defaultSimctlInventory =
    command === 'xcrun' && args[0] === 'simctl' && args[1] === 'list'
      ? JSON.stringify({
          devices: {
            'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
              { name: 'Test iPhone', udid: 'D', state: 'Shutdown', isAvailable: true },
              { name: 'Test iPhone 1', udid: 'D1', state: 'Shutdown', isAvailable: true },
              { name: 'Test iPhone 2', udid: 'D2', state: 'Shutdown', isAvailable: true },
            ],
          },
        })
      : '';
  return {
    ok: input.ok ?? true,
    status: input.status ?? (input.ok === false ? 1 : 0),
    stdout: input.stdout ?? defaultSimctlInventory,
    stderr: input.stderr ?? '',
    command: [command, ...args],
  };
}

function repository() {
  const root = mkdtempSync(join(tmpdir(), 'forge-ios-development-'));
  roots.push(root);
  mkdirSync(join(root, 'App.xcodeproj'), { recursive: true });
  const appPath = '.forge/ios/DerivedData/Test.app';
  mkdirSync(join(root, appPath), { recursive: true });
  writeFileSync(join(root, appPath, 'Info.plist'), '<plist/>', 'utf-8');
  return {
    root,
    appPath,
    record: { repoId: 'repo-test', canonicalRoot: root, activeCheckoutId: 'active' } as unknown as Parameters<
      typeof iosAppBuild
    >[0],
  };
}

describe('iOS development simulator reliability', () => {
  test('loads shared preview defaults and keeps XCTest out of the preview capability', async () => {
    const repo = repository();
    const controllerHome = join(repo.root, 'controller-home');
    mkdirSync(controllerHome, { recursive: true });
    mkdirSync(join(repo.root, '.forge'), { recursive: true });
    writeFileSync(
      join(repo.root, '.forge', 'ios-workflow.json'),
      JSON.stringify({
        schemaVersion: 1,
        project: { scheme: 'App', bundleId: 'com.example.app' },
        preview: { target: 'simulator', simulator: { udid: 'D' }, screenshotLabel: 'configured-preview' },
      }),
      'utf8',
    );
    const commands: string[][] = [];
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      sleep: () => {},
      runCommand: (command, args) => {
        commands.push([command, ...args]);
        if (command === 'xcodebuild' && args.includes('-list')) {
          return result(command, args, { stdout: JSON.stringify({ project: { schemes: ['App'] } }) });
        }
        if (command === 'plutil') {
          return result(command, args, {
            stdout: args.includes('CFBundleIdentifier') ? 'com.example.app\\n' : 'Example\\n',
          });
        }
        if (command === 'xcrun' && args[0] === 'simctl' && args[1] === 'io') {
          return result(command, args, { ok: false, stderr: 'screenshot deliberately unavailable in this test' });
        }
        if (command === 'xcrun' && args[1] === 'launch') {
          return result(command, args, { stdout: 'com.example.app: 4242\\n' });
        }
        if (command === 'xcrun' && args[1] === 'spawn' && args[3] === 'launchctl') {
          return result(command, args, { stdout: 'program path = /tmp/Example\\n' });
        }
        if (command === 'xcrun' && args[1] === 'spawn' && args[3] === 'log') {
          return result(command, args, { stdout: 'target app log\\n' });
        }
        return result(command, args);
      },
    });

    const manifest = buildIosPluginManifest(0, undefined, repo.root);
    const previewCapability = manifest.capabilities.find(
      (capability) => capability.capabilityId === 'ios-smoke-review',
    );
    const testingCapability = manifest.capabilities.find((capability) => capability.capabilityId === 'ios-testing');
    expect(previewCapability?.actions).not.toContain('xcode_test');
    expect(testingCapability?.actions).toContain('xcode_test');

    // A stage failure (screenshot unavailable) must now throw AssistantPluginError
    // rather than silently returning a ready=false object (fix for #734).
    let caughtError: { code?: string; details?: Record<string, unknown> } | undefined;
    try {
      await executeIosPluginAction({
        controllerHome,
        repoId: repo.record.repoId,
        repoRoot: repo.root,
        pluginId: 'ios',
        actionId: 'smoke_review',
        requestId: 'ios-preview-config-test',
        args: { skip_build: true, app_path: repo.appPath, launch_wait_ms: 0 },
        origin: { surface: 'cli' },
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error) {
        caughtError = error as { code?: string; details?: Record<string, unknown> };
      }
    }

    expect(caughtError?.code).toBe('IOS_SMOKE_REVIEW_FAILED');
    expect(caughtError?.details?.blockedStage).toBe('screenshot');
    expect(caughtError?.details?.overallStatus).toBe('failed');
    expect(commands.some((argv) => argv[0] === 'xcodebuild' && argv[1] === 'test')).toBe(false);
  });

  test('uses bounded Xcode version probing and resolves simctl without CLI help', () => {
    const probes: Array<{ command: string; args: string[]; timeoutMs: number }> = [];
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args, options) => {
        const timeoutMs = options?.timeoutMs ?? 0;
        probes.push({ command, args, timeoutMs });
        if (command === 'xcodebuild') {
          return result(command, args, {
            ok: timeoutMs >= 2_500,
            stderr: 'xcodebuild version probe exceeded its startup budget',
          });
        }
        if (command === 'xcrun') {
          return result(command, args, {
            ok: args[0] === '--find' && args[1] === 'simctl',
            stderr: 'expected xcrun path resolution',
          });
        }
        return result(command, args);
      },
    });

    const status = iosXcodeStatus({ forceRefresh: true });
    expect(probes).toEqual([
      { command: 'xcode-select', args: ['-p'], timeoutMs: 1_000 },
      { command: 'xcodebuild', args: ['-version'], timeoutMs: 3_000 },
      { command: 'xcrun', args: ['--find', 'simctl'], timeoutMs: 1_000 },
    ]);
    expect(status.ready).toBe(true);
    expect('simctlAvailable' in status ? status.simctlAvailable : undefined).toBe(true);
  });

  test('keeps the event loop responsive and reaps only owned compiler descendants on timeout or parent exit', async () => {
    if (process.platform === 'win32') return;
    const repo = repository();
    const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const pidPath = join(repo.root, 'compiler.pid');
    const executable = join(repo.root, 'xcodebuild');
    setIosDevelopmentHooksForTest({ platform: () => 'darwin', xcodebuildExecutable: executable });
    try {
      for (const orphan of [false, true]) {
        writeFileSync(
          executable,
          `#!${process.execPath}
          const fs = require('fs');
          if (process.argv.includes('-list')) {
            console.log(JSON.stringify({project:{schemes:['App']}})); process.exit(0);
          }
          const child = require('child_process').spawn(process.execPath,
            ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {stdio:'ignore'});
          fs.writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));
          process.on('SIGTERM', () => {});
          ${orphan ? 'setTimeout(() => process.exit(0), 100);' : ''}
          setInterval(() => {}, 1000);
        `,
        );
        chmodSync(executable, 0o700);
        let ticks = 0;
        const heartbeat = setInterval(() => {
          ticks += 1;
        }, 10);
        let built: Awaited<ReturnType<typeof iosAppBuild>> | undefined;
        try {
          built = await iosAppBuild(repo.record, { scheme: 'App', timeoutMs: 1_000 });
        } finally {
          clearInterval(heartbeat);
        }
        if (ticks === 0 || !built)
          throw new Error('build did not reach supervised execution: ' + JSON.stringify(built));
        expect(ticks).toBeGreaterThan(0);
        expect(built.ready).toBe(false);
        if (!('stderr' in built)) throw new Error('missing failure evidence');
        expect(built.stderr.content).toContain(
          orphan ? 'CHILD_SUPERVISOR_RESIDUAL_PROCESS' : 'CHILD_SUPERVISOR_WALL_TIMEOUT',
        );
        expect(isProcessAlive(Number(readFileSync(pidPath, 'utf8')))).toBe(false);
        expect(isProcessAlive(sentinel.pid)).toBe(true);
      }
    } finally {
      sentinel.kill('SIGKILL');
      // Failed assertions must not leave a fault-injected compiler behind.
      if (existsSync(pidPath)) {
        try {
          process.kill(Number(readFileSync(pidPath, 'utf8')), 'SIGKILL');
        } catch {
          /* already reaped */
        }
      }
    }
  }, 15_000);

  test('wall timeout kills a child compiler that escaped its process group via setpgid (Refs #736)', async () => {
    // Regression for #736: a swift-frontend descendant that calls setpgid(0,0) creates
    // a new process group and is unreachable by kill(-pgid). The bounded child supervisor
    // must snapshot PPID-lineage descendants BEFORE sending SIGTERM so it can signal them
    // directly even after the parent exits and they re-parent to PID 1.
    if (process.platform !== 'darwin') return; // setpgid escape is a macOS-specific scenario
    const repo = repository();
    const pidPath = join(repo.root, 'escaped.pid');
    const executable = join(repo.root, 'xcodebuild');
    setIosDevelopmentHooksForTest({ platform: () => 'darwin', xcodebuildExecutable: executable });
    // xcodebuild spawns a child that immediately calls setpgid(0,0) to escape the group.
    // The child ignores SIGTERM to simulate a stubborn swift-frontend.
    writeFileSync(
      executable,
      `#!${process.execPath}
      const fs = require('fs');
      if (process.argv.includes('-list')) {
        console.log(JSON.stringify({project:{schemes:['App']}})); process.exit(0);
      }
      const child = require('child_process').spawn(process.execPath, ['-e',
        "process.setpgid(0, 0); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
        {stdio:'ignore', detached: true});
      child.unref();
      fs.writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
    `,
    );
    chmodSync(executable, 0o700);
    const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const built = await iosAppBuild(repo.record, { scheme: 'App', timeoutMs: 1_500 });
      expect(built.ready).toBe(false);
      // Give the escaped compiler a moment to receive and process SIGKILL.
      await new Promise((r) => setTimeout(r, 300));
      const escapedPid = existsSync(pidPath) ? Number(readFileSync(pidPath, 'utf8')) : 0;
      expect(escapedPid).toBeGreaterThan(0);
      expect(isProcessAlive(escapedPid)).toBe(false);
      // The unrelated sentinel must never be touched.
      expect(isProcessAlive(sentinel.pid)).toBe(true);
    } finally {
      sentinel.kill('SIGKILL');
      if (existsSync(pidPath)) {
        try {
          process.kill(Number(readFileSync(pidPath, 'utf8')), 'SIGKILL');
        } catch { /* already gone */ }
      }
    }
  }, 20_000);

  test('does not treat generic simctl Unable failures as target-state success', () => {
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) =>
        result(command, args, {
          ok: false,
          stderr: args.includes('shutdown')
            ? 'Unable to shutdown device: operation failed'
            : 'Unable to boot device: runtime profile not found',
        }),
    });

    const boot = iosSimulatorBoot({ udid: 'D', openSimulator: false });
    expect(boot.ready).toBe(false);
    expect('alreadyBooted' in boot ? boot.alreadyBooted : undefined).toBe(false);
    expect('booted' in boot ? boot.booted : undefined).toBe(false);

    const shutdown = iosSimulatorShutdown({ udid: 'D' });
    expect(shutdown.ready).toBe(false);
    expect('alreadyShutdown' in shutdown ? shutdown.alreadyShutdown : undefined).toBe(false);
    expect('shutdown' in shutdown ? shutdown.shutdown : undefined).toBe(false);
  });

  test('does not report a simulator as booted when bootstatus cannot confirm readiness', () => {
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        if (args[1] === 'boot')
          return result(command, args, { ok: false, stderr: 'Unable to boot device in current state: Booted' });
        if (args[1] === 'bootstatus') return result(command, args, { ok: false, stderr: 'bootstatus timed out' });
        return result(command, args);
      },
    });

    const boot = iosSimulatorBoot({ udid: 'D', openSimulator: false });
    expect(boot.ready).toBe(false);
    expect('alreadyBooted' in boot ? boot.alreadyBooted : undefined).toBe(true);
    expect('booted' in boot ? boot.booted : undefined).toBe(false);
    expect('ownership' in boot ? boot.ownership : undefined).toBe('reused');
  });

  test('reuses the exact warm Simulator even at the two-device cap without another boot', () => {
    const commands: string[][] = [];
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        commands.push([command, ...args]);
        if (command === 'xcrun' && args[1] === 'list')
          return result(command, args, {
            stdout: JSON.stringify({
              devices: {
                'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
                  { name: 'First', udid: 'D1', state: 'Booted' },
                  { name: 'Second', udid: 'D2', state: 'Booted' },
                ],
              },
            }),
          });
        return result(command, args);
      },
    });
    const reused = iosSimulatorBoot({ udid: 'D1' });
    expect(reused.ready).toBe(true);
    expect('ownership' in reused ? reused.ownership : undefined).toBe('reused');
    expect('alreadyBooted' in reused ? reused.alreadyBooted : undefined).toBe(true);
    expect(commands.filter((argv) => argv[1] === 'simctl' && argv[2] === 'boot')).toHaveLength(0);
    expect(commands.filter((argv) => argv[2] === 'bootstatus')).toHaveLength(1);
    expect(commands.filter((argv) => argv[2] === 'shutdown')).toHaveLength(0);
    expect(commands.filter((argv) => argv[0] === 'open')).toHaveLength(0);
    const manual = iosSimulatorBoot({ udid: 'D2', openSimulator: true });
    expect(manual.ready).toBe(true);
    expect(commands.filter((argv) => argv[0] === 'open')).toHaveLength(1);
  });

  test('a new third iOS Simulator fails closed with current booted owners and never calls boot', () => {
    const commands: string[][] = [];
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        commands.push([command, ...args]);
        if (command === 'xcrun' && args[1] === 'list')
          return result(command, args, {
            stdout: JSON.stringify({
              devices: {
                'com.apple.CoreSimulator.SimRuntime.watchOS-27-0': [
                  { name: 'Watch', udid: 'W1', state: 'Booted', isAvailable: true },
                ],
                'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
                  { name: 'First', udid: 'D1', state: 'Booted', isAvailable: true },
                  { name: 'Second', udid: 'D2', state: 'Booted', isAvailable: true },
                  { name: 'Third', udid: 'D3', state: 'Shutdown', isAvailable: true },
                ],
              },
            }),
          });
        return result(command, args);
      },
    });
    const blocked = iosSimulatorBoot({ udid: 'D3', openSimulator: false });
    expect(blocked.ready).toBe(false);
    expect('error' in blocked ? blocked.error?.code : undefined).toBe('IOS_SIMULATOR_CAPACITY_REACHED');
    expect('bootedDevices' in blocked ? blocked.bootedDevices?.map((device) => device.udid) : undefined).toEqual([
      'D1',
      'D2',
    ]);
    expect(commands.some((argv) => argv[2] === 'boot' || argv[2] === 'shutdown')).toBe(false);
  });

  test('boots one new Simulator below the cap but never shuts down a successful warm device', () => {
    const commands: string[][] = [];
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        commands.push([command, ...args]);
        if (command === '/usr/sbin/sysctl' && args[1] === 'hw.logicalcpu')
          return result(command, args, { stdout: '10\n' });
        if (command === '/usr/sbin/sysctl' && args[1] === 'vm.loadavg')
          return result(command, args, { stdout: '{ 6.0 6.0 6.0 }' });
        if (command === 'xcrun' && args[1] === 'list')
          return result(command, args, {
            stdout: JSON.stringify({
              devices: {
                'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
                  { name: 'First', udid: 'D1', state: 'Booted', isAvailable: true },
                  { name: 'New', udid: 'D2', state: 'Shutdown', isAvailable: true },
                ],
              },
            }),
          });
        return result(command, args);
      },
    });
    const started = iosSimulatorBoot({ udid: 'D2', openSimulator: false });
    expect(started.ready).toBe(true);
    expect('ownership' in started ? started.ownership : undefined).toBe('started_by_work');
    expect(commands.filter((argv) => argv[2] === 'boot')).toHaveLength(1);
    expect(commands.filter((argv) => argv[2] === 'bootstatus')).toHaveLength(1);
    expect(commands.filter((argv) => argv[2] === 'shutdown')).toHaveLength(0);
  });

  test('idle 10-core Mac may boot a third independently owned Simulator without evicting others', () => {
    const commands: string[][] = [];
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        commands.push([command, ...args]);
        if (command === '/usr/sbin/sysctl')
          return result(command, args, { stdout: args[1] === 'hw.logicalcpu' ? '10' : '{ 2.0 2.5 3.0 }' });
        if (command === '/usr/bin/memory_pressure')
          return result(command, args, { stdout: 'System-wide memory free percentage: 45%' });
        if (command === 'xcrun' && args[1] === 'list')
          return result(command, args, {
            stdout: JSON.stringify({
              devices: {
                'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
                  { name: 'Avela', udid: 'D1', state: 'Booted' },
                  { name: 'Shenbaobao', udid: 'D2', state: 'Booted' },
                  { name: 'TempoVela', udid: 'D3', state: 'Shutdown' },
                ],
              },
            }),
          });
        return result(command, args);
      },
    });
    const admitted = iosSimulatorBoot({ udid: 'D3', openSimulator: false });
    expect(admitted.ready).toBe(true);
    expect('ownership' in admitted ? admitted.ownership : undefined).toBe('started_by_work');
    expect(commands.filter((cmd) => cmd[1] === 'simctl' && cmd[2] === 'boot')).toHaveLength(1);
    expect(commands.some((cmd) => cmd[2] === 'shutdown')).toBe(false);
  });

  test('critical CPU pressure blocks only new Simulator boot, not warm reuse', () => {
    const commands: string[][] = [];
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        commands.push([command, ...args]);
        if (command === '/usr/sbin/sysctl')
          return result(command, args, { stdout: args[1] === 'hw.logicalcpu' ? '10' : '{ 18.0 13.0 10.0 }' });
        if (command === '/usr/bin/memory_pressure')
          return result(command, args, { stdout: 'System-wide memory free percentage: 44%' });
        if (command === 'xcrun' && args[1] === 'list')
          return result(command, args, {
            stdout: JSON.stringify({
              devices: {
                'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
                  { name: 'Existing', udid: 'D1', state: 'Booted' },
                  { name: 'New', udid: 'D2', state: 'Shutdown' },
                ],
              },
            }),
          });
        return result(command, args);
      },
    });
    const denied = iosSimulatorBoot({ udid: 'D2', openSimulator: false });
    expect(denied.ready).toBe(false);
    expect('error' in denied ? denied.error?.code : undefined).toBe('IOS_SIMULATOR_CAPACITY_REACHED');
    expect('maxBootedDevices' in denied ? denied.maxBootedDevices : undefined).toBe(0);
    const reused = iosSimulatorBoot({ udid: 'D1', openSimulator: false });
    expect(reused.ready).toBe(true);
    expect(commands.filter((cmd) => cmd[1] === 'simctl' && cmd[2] === 'boot')).toHaveLength(0);
  });

  test('unknown inventory or device state fails closed without starting any Simulator', () => {
    for (const failure of ['inventory', 'state', 'absent'] as const) {
      const commands: string[][] = [];
      setIosDevelopmentHooksForTest({
        platform: () => 'darwin',
        runCommand: (command, args) => {
          commands.push([command, ...args]);
          if (command === 'xcrun' && args[1] === 'list') {
            if (failure === 'inventory') return result(command, args, { ok: false, stderr: 'simctl blocked' });
            return result(command, args, {
              stdout: JSON.stringify({
                devices: {
                  'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
                    { name: 'New', udid: 'D2', state: failure === 'state' ? 'Booting' : 'Shutdown', isAvailable: true },
                  ],
                },
              }),
            });
          }
          return result(command, args);
        },
      });
      const blocked = iosSimulatorBoot({ udid: 'D3', openSimulator: false });
      expect(blocked.ready).toBe(false);
      expect('error' in blocked ? blocked.error?.code : undefined).toBe(
        failure === 'inventory' ? 'IOS_SIMULATOR_INVENTORY_UNAVAILABLE' : 'IOS_SIMULATOR_UNAVAILABLE',
      );
      expect(commands.some((argv) => argv[2] === 'boot')).toBe(false);
      if (failure === 'state') {
        const unsettled = iosSimulatorBoot({ udid: 'D2', openSimulator: false });
        expect('error' in unsettled ? unsettled.error?.code : undefined).toBe('IOS_SIMULATOR_STATE_NOT_READY');
      }
    }
  });

  test('iOS xcode_test records exact producer ownership only for a real created result bundle', async () => {
    const repo = repository();
    execFileSync('git', ['init', '-q'], { cwd: repo.root });
    const controllerHome = join(repo.root, 'controller-home');
    let materializeResult = true;
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        if (command === 'xcodebuild' && args.includes('-list')) {
          return result(command, args, { stdout: JSON.stringify({ project: { schemes: ['AppTests'] } }) });
        }
        if (command === 'xcodebuild' && args[0] === 'test' && materializeResult) {
          const bundle = args[args.indexOf('-resultBundlePath') + 1]!;
          mkdirSync(bundle, { recursive: true });
          writeFileSync(join(bundle, 'Info.plist'), 'test result');
        }
        return result(command, args);
      },
    });
    const action = async (requestId: string) =>
      executeIosPluginAction({
        controllerHome,
        repoId: repo.record.repoId,
        repoRoot: repo.root,
        pluginId: 'ios',
        actionId: 'xcode_test',
        requestId,
        jobId: requestId,
        args: { scheme: 'AppTests', udid: 'D1' },
        origin: { surface: 'cli' },
      });
    const first = await action('JOB-ios-xcresult-1');
    expect(first.ready).toBe(true);
    const owner = first.resultBundleOwnership as { recorded: boolean; resourceId?: string };
    expect(owner.recorded).toBe(true);
    expect(owner.resourceId).toStartWith('ios-xcresult-');
    const ownedRecord = getOwnedResource(controllerHome, owner.resourceId!);
    expect(ownedRecord?.provenance.creator).toBe('forge:ios.xcode_test:JOB-ios-xcresult-1');
    const inventory = inspectRepositoryIosTestEvidence(
      { canonicalRoot: repo.root, checkouts: [] },
      {
        owner: { controllerHome, repoId: repo.record.repoId },
        maxEntries: 100,
      },
    );
    expect(inventory.verifiedOwnerCount).toBe(1);
    expect(inventory.ownershipUnverified).toBe(0);

    // Successful mocked command without an actual XCTest bundle cannot
    // create phantom ownership records or authorize future deletion.
    materializeResult = false;
    const missing = await action('JOB-ios-xcresult-2');
    expect(missing.ready).toBe(true);
    expect(missing.resultBundleOwnership).toMatchObject({
      recorded: false,
      reason: 'missing_or_untrusted_result_path',
    });
    expect(
      inspectRepositoryIosTestEvidence(
        { canonicalRoot: repo.root, checkouts: [] },
        {
          owner: { controllerHome, repoId: repo.record.repoId },
          maxEntries: 100,
        },
      ).verifiedOwnerCount,
    ).toBe(1);

    materializeResult = true;
    const second = await action('JOB-ios-xcresult-work');
    const secondOwner = second.resultBundleOwnership as { recorded: boolean; resourceId: string };
    expect(secondOwner.recorded).toBe(true);
  });

  test('simulator inventory reports exact cross-repository Lease ownership', async () => {
    const repo = repository();
    const controllerHome = join(repo.root, 'controller-home');
    const pro = '633B2CBC-B2A5-4DAD-A9AE-BC3B1E883A9A';
    const duo = '96EDA0C4-D3A9-407C-8692-BE28234C5F43';
    const inventory = {
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
          { name: 'iPhone 18 Pro', udid: pro, state: 'Booted', isAvailable: true },
          { name: 'iPhone Duo', udid: duo, state: 'Booted', isAvailable: true },
        ],
      },
    };
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) =>
        result(command, args, {
          stdout: command === 'xcrun' && args.includes('list') ? JSON.stringify(inventory) : '',
        }),
    });
    const list = async () =>
      executeIosPluginAction({
        controllerHome,
        repoId: repo.record.repoId,
        repoRoot: repo.root,
        pluginId: 'ios',
        actionId: 'list_simulators',
        requestId: 'discover-lease',
        args: {},
        origin: { surface: 'cli' },
      });
    const foreignRepo = 'another-project';
    const owner = 'agent-device:active-pro';
    expect(
      acquireExecutionLeases(
        controllerHome,
        foreignRepo,
        owner,
        [{ resourceKey: iosSimulatorResourceKey(pro), mode: 'write' }],
        { ttlMs: 60_000 },
      ).acquired,
    ).toBe(true);
    const devices = (await list()).devices as Array<{
      udid: string;
      forgeLease: { resourceKey: string; owners: Array<{ repoId: string; ownerJobId: string }> };
    }>;
    expect(devices.find((device) => device.udid === pro)?.forgeLease.owners).toEqual([
      expect.objectContaining({ repoId: foreignRepo, ownerJobId: owner }),
    ]);
    expect(devices.find((device) => device.udid === duo)?.forgeLease).toEqual({
      resourceKey: iosSimulatorResourceKey(duo),
      owners: [],
    });
    expect(releaseExecutionLeases(controllerHome, foreignRepo, owner)).toBe(1);
    const globalOwner = 'legacy-xctest';
    expect(
      acquireExecutionLeases(
        controllerHome,
        foreignRepo,
        globalOwner,
        [{ resourceKey: IOS_SIMULATOR_TEST_RESOURCE, mode: 'write' }],
        { ttlMs: 60_000 },
      ).acquired,
    ).toBe(true);
    const globallyBlocked = (await list()).devices as typeof devices;
    expect(
      globallyBlocked.every((device) => device.forgeLease.owners.some((lease) => lease.ownerJobId === globalOwner)),
    ).toBe(true);
    expect(releaseExecutionLeases(controllerHome, foreignRepo, globalOwner)).toBe(1);
    const unclaimed = (await list()).devices as typeof devices;
    expect(unclaimed.every((device) => device.forgeLease.owners.length === 0)).toBe(true);
  });

  test('XCTest uses an already booted exact UDID and refuses a third implicit destination', async () => {
    const repo = repository();
    const commands: string[][] = [];
    const inventory = {
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
          { name: 'First', udid: 'D1', state: 'Booted', isAvailable: true },
          { name: 'Second', udid: 'D2', state: 'Booted', isAvailable: true },
          { name: 'Third', udid: 'D3', state: 'Shutdown', isAvailable: true },
        ],
      },
    };
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        commands.push([command, ...args]);
        if (command === 'xcrun' && args[1] === 'list')
          return result(command, args, { stdout: JSON.stringify(inventory) });
        if (command === 'xcodebuild' && args.includes('-list'))
          return result(command, args, {
            stdout: JSON.stringify({ project: { schemes: ['AppTests'] } }),
          });
        return result(command, args);
      },
    });
    const blocked = await iosXcodeTest(repo.record, { scheme: 'AppTests', udid: 'D3' });
    expect(blocked.ready).toBe(false);
    expect('error' in blocked ? blocked.error?.code : undefined).toBe('IOS_SIMULATOR_CAPACITY_REACHED');
    expect(commands.some((argv) => argv[0] === 'xcodebuild' && argv[1] === 'test')).toBe(false);

    const reused = await iosXcodeTest(repo.record, { scheme: 'AppTests' });
    expect(reused.ready).toBe(true);
    const testCommand = commands.find((argv) => argv[0] === 'xcodebuild' && argv[1] === 'test');
    expect(testCommand).toContain('platform=iOS Simulator,id=D1');
    expect(commands.some((argv) => argv[2] === 'boot')).toBe(false);
    expect(commands.some((argv) => argv[2] === 'shutdown')).toBe(false);
  });

  test('discovers Xcode projects nested deeply in monorepos while pruning generated dependency trees', () => {
    const repo = repository();
    const deepProject = join(repo.root, 'packages', 'mobile', 'clients', 'apple', 'ios', 'Deep.xcodeproj');
    mkdirSync(deepProject, { recursive: true });
    mkdirSync(join(repo.root, 'packages', 'mobile', 'Pods', 'Ignored.xcodeproj'), { recursive: true });
    setIosDevelopmentHooksForTest({ platform: () => 'darwin' });

    const discovered = iosProjectDiscover(repo.record, { forceRefresh: true });
    expect(discovered.projects).toContain('packages/mobile/clients/apple/ios/Deep.xcodeproj');
    expect(discovered.projects.some((entry) => entry.includes('/Pods/'))).toBe(false);
  });

  test('prefers the configured app over hidden reference checkouts during project discovery', () => {
    const repo = repository();
    const preferredWorkspace = 'ios/Real.xcodeproj/project.xcworkspace';
    mkdirSync(join(repo.root, preferredWorkspace), { recursive: true });
    mkdirSync(join(repo.root, '.repo-harness', 'old.xcodeproj', 'project.xcworkspace'), { recursive: true });
    mkdirSync(join(repo.root, '.forge'), { recursive: true });
    writeFileSync(
      join(repo.root, '.forge', 'ios-workflow.json'),
      JSON.stringify({ schemaVersion: 1, project: { workspace: preferredWorkspace, project: 'ios/Real.xcodeproj' } }),
    );

    const discovered = iosProjectDiscover(repo.record, { forceRefresh: true });
    expect(discovered.workspace).toBe(preferredWorkspace);
    expect(discovered.project).toBe('ios/Real.xcodeproj');
    expect(discovered.defaultContainer).toEqual({ type: 'workspace', path: preferredWorkspace });
    expect(discovered.projects).not.toContain('.repo-harness/old.xcodeproj');
  });

  test('caches xcodebuild scheme inventory on the hot path', () => {
    const repo = repository();
    let listCalls = 0;
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-22T00:00:00.000Z'),
      runCommand: (command, args) => {
        if (command === 'xcodebuild' && args.includes('-list')) {
          listCalls += 1;
          return result(command, args, { stdout: JSON.stringify({ project: { schemes: ['App'] } }) });
        }
        return result(command, args);
      },
    });

    expect(iosSchemesList(repo.record).ready).toBe(true);
    expect(iosSchemesList(repo.record).ready).toBe(true);
    expect(listCalls).toBe(1);
  });

  test('reuses stable build DerivedData while preferring newly produced apps over stale cached products', async () => {
    const repo = repository();
    let buildCalls = 0;
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-22T00:00:00.000Z'),
      runCommand: (command, args) => {
        if (command === 'xcodebuild' && args.includes('-list')) {
          return result(command, args, { stdout: JSON.stringify({ project: { schemes: ['Old'] } }) });
        }
        if (command === 'xcodebuild' && args[0] === 'build') {
          buildCalls += 1;
          const derivedDataPath = args[args.indexOf('-derivedDataPath') + 1]!;
          const appName = buildCalls === 1 ? 'Old.app' : buildCalls === 2 ? 'New.app' : `Build${buildCalls}.app`;
          mkdirSync(join(derivedDataPath, 'Build', 'Products', 'Debug-iphonesimulator', appName), { recursive: true });
          return result(command, args);
        }
        return result(command, args);
      },
    });

    const first = await iosAppBuild(repo.record, { scheme: 'Old', udid: 'D1' });
    const second = await iosAppBuild(repo.record, { scheme: 'Old', udid: 'D1' });
    const otherConfiguration = await iosAppBuild(repo.record, { scheme: 'Old', udid: 'D1', configuration: 'Release' });
    const otherDestination = await iosAppBuild(repo.record, { scheme: 'Old', udid: 'D2' });

    expect(first.ready).toBe(true);
    expect(second.ready).toBe(true);
    if (!('command' in first) || !first.command) throw new Error('missing build command');
    expect(first.command.slice(first.command.indexOf('-jobs'), first.command.indexOf('-jobs') + 2)).toEqual([
      '-jobs',
      '5',
    ]);
    expect(first.command).toContain('OTHER_SWIFT_FLAGS=$(inherited) -j 1');
    expect(first.command).toContain('COMPILATION_CACHE_ENABLE_CACHING=NO');
    if (
      !(
        'derivedDataPath' in first &&
        'derivedDataPath' in second &&
        'derivedDataPath' in otherConfiguration &&
        'derivedDataPath' in otherDestination &&
        'derivedDataReused' in first &&
        'derivedDataReused' in second &&
        'newBuiltApps' in second &&
        'appPath' in second
      )
    )
      throw new Error('expected successful build evidence');
    expect(first.derivedDataPath).toBe(second.derivedDataPath);
    expect(first.derivedDataReused).toBe(false);
    expect(second.derivedDataReused).toBe(true);
    expect(second.appPath?.endsWith('/New.app')).toBe(true);
    expect(second.newBuiltApps.some((entry: string) => entry.endsWith('/New.app'))).toBe(true);
    expect(otherConfiguration.derivedDataPath).not.toBe(first.derivedDataPath);
    expect(otherDestination.derivedDataPath).toBe(first.derivedDataPath);
    const physical = await iosAppBuild(repo.record, { scheme: 'Old', udid: 'P1', destinationPlatform: 'ios' });
    const testRun = await iosXcodeTest(repo.record, { scheme: 'Old', udid: 'D2' });
    const repeatTestRun = await iosXcodeTest(repo.record, {
      scheme: 'Old',
      udid: 'D1',
      onlyTesting: ['OldTests/example'],
    });
    if (
      !(
        'derivedDataPath' in physical &&
        'derivedDataPath' in testRun &&
        'resultBundlePath' in testRun &&
        'resultBundlePath' in repeatTestRun
      )
    )
      throw new Error('expected cache evidence');
    expect(physical.derivedDataPath).not.toBe(first.derivedDataPath);
    expect(testRun.derivedDataPath).toBe(first.derivedDataPath);
    expect(repeatTestRun.resultBundlePath).not.toBe(testRun.resultBundlePath);
  });

  test('builds an exact physical iOS destination with provisioning credentials inside the runner while redacting returned evidence', async () => {
    const repo = repository();
    const commands: string[][] = [];
    const privateKeyPath = '/tmp/AuthKey_PRIVATE.p8';
    const keyId = 'KEY-ID-PRIVATE';
    const issuerId = 'ISSUER-ID-PRIVATE';
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        commands.push([command, ...args]);
        if (command === 'xcodebuild' && args.includes('-list')) {
          return result(command, args, { stdout: JSON.stringify({ project: { schemes: ['App'] } }) });
        }
        if (command === 'xcodebuild' && args[0] === 'build') {
          const derivedDataPath = args[args.indexOf('-derivedDataPath') + 1]!;
          mkdirSync(join(derivedDataPath, 'Build', 'Products', 'Debug-iphoneos', 'App.app'), { recursive: true });
          return result(command, args, { stdout: `used ${privateKeyPath} ${keyId}`, stderr: `issuer ${issuerId}` });
        }
        return result(command, args);
      },
    });

    const built = await iosAppBuild(repo.record, {
      scheme: 'App',
      udid: 'PHYSICAL-UDID',
      destinationPlatform: 'ios',
      provisioning: {
        allowUpdates: true,
        authentication: { privateKeyPath, keyId, issuerId },
      },
    });
    expect(built.ready).toBe(true);
    if (!('command' in built) || !('stdout' in built) || !('stderr' in built) || !('destination' in built)) {
      throw new Error('expected physical build evidence');
    }
    const internal = commands.find((entry) => entry[0] === 'xcodebuild' && entry[1] === 'build')!;
    expect(internal).toContain('platform=iOS,id=PHYSICAL-UDID');
    expect(internal).toContain('-allowProvisioningUpdates');
    expect(internal).toContain(privateKeyPath);
    expect(internal).toContain(keyId);
    expect(internal).toContain(issuerId);
    expect(built.destination).toBe('platform=iOS,id=PHYSICAL-UDID');
    expect(built.command).toContain('[REDACTED]');
    expect(built.command).not.toContain(privateKeyPath);
    expect(built.command).not.toContain(keyId);
    expect(built.command).not.toContain(issuerId);
    expect(built.stdout.content).not.toContain(privateKeyPath);
    expect(built.stdout.content).not.toContain(keyId);
    expect(built.stderr.content).not.toContain(issuerId);
  });

  test('keeps Xcode tests serial by default but supports bounded opt-in parallel workers', async () => {
    const repo = repository();
    const commands: string[][] = [];
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        commands.push([command, ...args]);
        if (command === 'xcodebuild' && args.includes('-list')) {
          return result(command, args, { stdout: JSON.stringify({ project: { schemes: ['AppTests'] } }) });
        }
        return result(command, args);
      },
    });

    const serial = await iosXcodeTest(repo.record, { scheme: 'AppTests', udid: 'D1' });
    const parallel = await iosXcodeTest(repo.record, {
      scheme: 'AppTests',
      udid: 'D1',
      parallelTesting: true,
      maxParallelTestingWorkers: 4,
    });
    expect(serial.ready).toBe(true);
    expect(parallel.ready).toBe(true);
    const testCommands = commands.filter((entry) => entry[0] === 'xcodebuild' && entry[1] === 'test');
    expect(testCommands[0]).toContain('NO');
    expect(testCommands[0]).toContain('1');
    expect(testCommands[1]).toContain('YES');
    expect(
      testCommands[1]!.slice(
        testCommands[1]!.indexOf('-maximum-parallel-testing-workers') + 1,
        testCommands[1]!.indexOf('-maximum-parallel-testing-workers') + 2,
      ),
    ).toEqual(['2']);
    for (const command of testCommands) {
      expect(command.slice(command.indexOf('-jobs'), command.indexOf('-jobs') + 2)).toEqual(['-jobs', '5']);
      expect(command).toContain('COMPILATION_CACHE_ENABLE_CACHING=NO');
    }
  });

  test('uses collision-resistant screenshot artifact names even with a fixed clock', () => {
    const repo = repository();
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-22T00:00:00.000Z'),
      runCommand: (command, args) => result(command, args),
    });

    const first = iosSimulatorScreenshot(repo.record, { udid: 'D', label: 'same' });
    const second = iosSimulatorScreenshot(repo.record, { udid: 'D', label: 'same' });
    expect(first.ready).toBe(true);
    expect(second.ready).toBe(true);
    expect('screenshot' in first ? first.screenshot : undefined).not.toBe(
      'screenshot' in second ? second.screenshot : undefined,
    );
  });

  test('Duo multi-display screenshots select the reported primary and allow exact alternate display', () => {
    const repo = repository();
    const calls: string[][] = [];
    const ambiguity = [
      'Cannot choose between 2 displays. Specify one with --display:',
      '    --display=3  LCD-1 (primary-1) 2007x2853',
      '    --display=1  LCD (primary) 1398x2034',
    ].join('\n');
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        calls.push([command, ...args]);
        return result(
          command,
          args,
          !args.some((arg) => arg.startsWith('--display=')) ? { ok: false, stderr: ambiguity } : {},
        );
      },
    });

    const primary = iosSimulatorScreenshot(repo.record, { udid: 'DUO', label: 'duo-primary' });
    expect(primary.ready).toBe(true);
    expect('display' in primary ? primary.display : undefined).toBe(1);
    expect(calls).toHaveLength(2);
    expect(calls[0]).not.toContain('--display=1');
    expect(calls[1]).toContain('--display=1');
    expect(calls[1]).not.toContain('--display=3');

    const alternate = iosSimulatorScreenshot(repo.record, { udid: 'DUO', label: 'duo-secondary', display: 3 });
    expect(alternate.ready).toBe(true);
    expect('display' in alternate ? alternate.display : undefined).toBe(3);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toContain('--display=3');
    expect(() => iosSimulatorScreenshot(repo.record, { udid: 'DUO', display: 17 })).toThrow(
      'IOS_SIMULATOR_DISPLAY_INVALID',
    );
    expect(() => iosSimulatorScreenshot(repo.record, { udid: 'DUO', display: 1.5 })).toThrow(
      'IOS_SIMULATOR_DISPLAY_INVALID',
    );
  });

  test('ambiguous multi-display capture without a unique primary fails closed', () => {
    const repo = repository();
    let attempts = 0;
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        attempts += 1;
        return result(command, args, {
          ok: false,
          stderr:
            'Cannot choose between 2 displays. Specify one with --display:\n--display=3 External\n--display=4 Inner',
        });
      },
    });
    const screenshot = iosSimulatorScreenshot(repo.record, { udid: 'DUO' });
    expect(screenshot.ready).toBe(false);
    expect(attempts).toBe(1);
    expect(screenshot.error?.code).toBe('IOS_SCREENSHOT_FAILED');
  });

  test('accepts Controller-owned prebuilt apps for skip-build smoke while rejecting arbitrary external paths', async () => {
    const repo = repository();
    const artifactRoot = mkdtempSync(join(tmpdir(), 'forge-ios-controller-artifacts-'));
    const outsideRoot = mkdtempSync(join(tmpdir(), 'forge-ios-untrusted-app-'));
    roots.push(artifactRoot, outsideRoot);
    const controllerApp = join(artifactRoot, 'prebuilt', 'Example.app');
    const outsideApp = join(outsideRoot, 'Outside.app');
    mkdirSync(controllerApp, { recursive: true });
    mkdirSync(outsideApp, { recursive: true });
    writeFileSync(join(controllerApp, 'Info.plist'), '<plist/>', 'utf-8');
    writeFileSync(join(outsideApp, 'Info.plist'), '<plist/>', 'utf-8');
    let installedPath = '';
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      sleep: () => {},
      runCommand: (command, args) => {
        if (command === 'xcodebuild' && args.includes('-list')) {
          return result(command, args, { stdout: JSON.stringify({ project: { schemes: ['App'] } }) });
        }
        if (command === 'plutil') {
          return result(command, args, {
            stdout: args.includes('CFBundleIdentifier') ? 'com.example.app\n' : 'Example\n',
          });
        }
        if (command === 'xcrun' && args[1] === 'install') {
          installedPath = args[3] ?? '';
          return result(command, args);
        }
        if (command === 'xcrun' && args[1] === 'launch')
          return result(command, args, { stdout: 'com.example.app: 4242\n' });
        if (command === 'xcrun' && args[1] === 'spawn' && args[3] === 'launchctl') {
          return result(command, args, { stdout: 'program path = /tmp/Example\n' });
        }
        if (command === 'xcrun' && args[1] === 'spawn' && args[3] === 'log') {
          return result(command, args, { stdout: 'target app log\n' });
        }
        return result(command, args);
      },
    });

    const review = await iosSmokeReview(repo.record, {
      scheme: 'App',
      udid: 'D',
      skipBuild: true,
      appPath: 'controller-artifacts/ios/prebuilt/Example.app',
      artifactRoot,
      launchWaitMs: 0,
    });

    expect(review.ready).toBe(true);
    expect(installedPath).toBe(controllerApp);
    expect(review.appExecutable).toBe('Example');
    expect('appPath' in review.install! ? review.install!.appPath : undefined).toBe(
      'controller-artifacts/ios/prebuilt/Example.app',
    );
    expect(() => iosAppInstall(repo.record, { udid: 'D', appPath: outsideApp, artifactRoot })).toThrow(
      'IOS_APP_PATH_NOT_BOUNDED',
    );
  });

  test('keeps smoke stages unique, rechecks Simulator capacity, and filters logs by app executable', async () => {
    const repo = repository();
    let simulatorListCalls = 0;
    let logPredicate = '';
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      sleep: () => {},
      runCommand: (command, args) => {
        if (command === 'xcodebuild' && args.includes('-list')) {
          return result(command, args, { stdout: JSON.stringify({ project: { schemes: ['App'] } }) });
        }
        if (command === 'plutil') {
          return result(command, args, {
            stdout: args.includes('CFBundleIdentifier') ? 'com.example.app\n' : 'Example\n',
          });
        }
        if (command === 'open') return result(command, args);
        if (command === 'xcrun' && args[0] === 'simctl' && args[1] === 'list') {
          simulatorListCalls += 1;
          return result(command, args, {
            stdout: JSON.stringify({
              devices: {
                'com.apple.CoreSimulator.SimRuntime.watchOS-11-0': [
                  { name: 'Apple Watch Series 10', udid: 'WATCH-BOOTED', state: 'Booted', isAvailable: true },
                ],
                'com.apple.CoreSimulator.SimRuntime.iOS-18-4': [
                  { name: 'iPhone 15 Pro', udid: 'BOOTED', state: 'Booted', isAvailable: true },
                  { name: 'iPhone 16 Pro', udid: 'SHUTDOWN', state: 'Shutdown', isAvailable: true },
                ],
              },
            }),
          });
        }
        if (command === 'xcrun' && args[1] === 'boot') {
          return result(command, args, { ok: false, stderr: 'Unable to boot device in current state: Booted' });
        }
        if (command === 'xcrun' && args[1] === 'bootstatus') return result(command, args);
        if (command === 'xcrun' && args[1] === 'install') return result(command, args);
        if (command === 'xcrun' && args[1] === 'launch')
          return result(command, args, { stdout: 'com.example.app: 4242\n' });
        if (command === 'xcrun' && args[1] === 'spawn' && args[3] === 'launchctl') {
          return result(command, args, { stdout: 'program path = /tmp/Example\n' });
        }
        if (command === 'xcrun' && args[1] === 'io')
          return result(command, args, { ok: false, stderr: 'screenshot failed' });
        if (command === 'xcrun' && args[1] === 'spawn' && args[3] === 'log') {
          logPredicate = args[args.indexOf('--predicate') + 1] ?? '';
          return result(command, args, { stdout: 'target app log\n' });
        }
        return result(command, args);
      },
    });

    const review = await iosSmokeReview(repo.record, {
      scheme: 'App',
      appPath: repo.appPath,
      skipBuild: true,
      launchWaitMs: 0,
    });

    expect(review.ready).toBe(false);
    expect(review.blockedStage).toBe('screenshot');
    expect(review.udid).toBe('BOOTED');
    expect(simulatorListCalls).toBe(2);
    expect(logPredicate).toContain('process == "Example"');
    const stageIds = review.stages.map((stage) => stage.stage);
    expect(new Set(stageIds).size).toBe(stageIds.length);
    expect(review.stages.find((stage) => stage.stage === 'logs')?.status).toBe('passed');
  });

  test('marks an immediately exited launched app as not ready', () => {
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      sleep: () => {},
      runCommand: (command, args) => {
        if (command === 'xcrun' && args[1] === 'launch')
          return result(command, args, { stdout: 'com.example.app: 4242\n' });
        if (command === 'xcrun' && args[1] === 'spawn' && args[3] === 'launchctl') {
          return result(command, args, {
            stdout: 'program path = (could not resolve path)\n',
            stderr: 'Could not get proc info PID 4242: 3: No such process\n',
          });
        }
        return result(command, args);
      },
    });

    const launch = iosAppLaunch({ udid: 'D', bundleId: 'com.example.app', waitMs: 0 });
    expect(launch.ready).toBe(false);
    expect('launched' in launch ? launch.launched : undefined).toBe(true);
    expect('alive' in launch ? launch.alive : undefined).toBe(false);
    expect('error' in launch ? launch.error?.code : undefined).toBe('IOS_LAUNCH_PROCESS_EXITED');
  });

  test('treats host log fallback as diagnostic evidence, not simulator log success', () => {
    const repo = repository();
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        if (command === 'xcrun') return result(command, args, { ok: false, stderr: 'simulator log unavailable' });
        if (command === '/usr/bin/log') return result(command, args, { stdout: 'host diagnostic log\n' });
        return result(command, args);
      },
    });

    const logs = iosSimulatorLogTail(repo.record, { udid: 'D', process: 'Example' });
    expect(logs.ready).toBe(false);
    expect('source' in logs ? logs.source : undefined).toBe('host_unified_log_diagnostic_fallback');
    expect('content' in logs ? logs.content : '').toContain('host diagnostic log');
    expect('path' in logs && typeof logs.path === 'string' ? existsSync(join(repo.root, logs.path)) : false).toBe(true);
  });

  test('sanitizedIosToolEnvironment strips Forge runtime authority and Xcode/DYLD pollution while keeping DEVELOPER_DIR', () => {
    const clean = sanitizedIosToolEnvironment({
      PATH: '/usr/bin:/bin',
      HOME: '/Users/dev',
      DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer',
      FORGE_RUNTIME_INSTANCE_ID: 'rt-1',
      FORGE_WRITER_CLAIM: 'writer-1',
      FORGE_CONTROLLER_HOME: '/tmp/controller',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      DYLD_LIBRARY_PATH: '/tmp/lib',
      OBJROOT: '/tmp/obj',
      SYMROOT: '/tmp/sym',
      XCODE_XCCONFIG_FILE: '/tmp/override.xcconfig',
    });

    expect(clean.PATH).toBe('/usr/bin:/bin');
    expect(clean.HOME).toBe('/Users/dev');
    expect(clean.DEVELOPER_DIR).toBe('/Applications/Xcode.app/Contents/Developer');
    expect(clean.FORGE_RUNTIME_INSTANCE_ID).toBeUndefined();
    expect(clean.FORGE_WRITER_CLAIM).toBeUndefined();
    expect(clean.FORGE_CONTROLLER_HOME).toBeUndefined();
    expect(clean.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(clean.DYLD_LIBRARY_PATH).toBeUndefined();
    expect(clean.OBJROOT).toBeUndefined();
    expect(clean.SYMROOT).toBeUndefined();
    expect(clean.XCODE_XCCONFIG_FILE).toBeUndefined();
  });

  test('iosAppPreflightCheck verifies signature, Bundle ID, Team ID, and Entitlements consistency', async () => {
    const repo = repository();
    const plistXml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>aps-environment</key>
  <string>production</string>
  <key>com.apple.developer.applesignin</key>
  <array>
    <string>Default</string>
  </array>
  <key>com.apple.security.app-sandbox</key>
  <true/>
</dict>
</plist>`;

    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        if (command === 'plutil') return result(command, args, { stdout: 'com.example.app\n' });
        if (command === 'codesign' && args.includes('--verify')) return result(command, args);
        if (command === 'codesign' && args.includes('--entitlements')) {
          return result(command, args, { stdout: plistXml });
        }
        if (command === 'codesign' && args.includes('--verbose=4')) {
          return result(command, args, {
            stderr: [
              'Identifier=com.example.app',
              'TeamIdentifier=TEAM12345',
              'CDHash=0123456789abcdef0123456789abcdef',
              'Authority=Apple Development: Forge Tester (TEAM12345)',
            ].join('\n'),
          });
        }
        return result(command, args);
      },
    });

    const okCheck = iosAppPreflightCheck(repo.record, {
      appPath: repo.appPath,
      expectedBundleId: 'com.example.app',
      expectedTeamId: 'TEAM12345',
      requiredEntitlements: {
        'aps-environment': 'production',
        'com.apple.developer.applesignin': ['Default'],
        'com.apple.security.app-sandbox': true,
      },
    });
    expect(okCheck.ready).toBe(true);
    expect(okCheck.ok).toBe(true);
    expect(okCheck.bundleId).toBe('com.example.app');
    expect(okCheck.teamId).toBe('TEAM12345');
    expect(okCheck.checks).toEqual({
      signature: 'passed',
      bundleId: 'passed',
      teamId: 'passed',
      entitlements: 'passed',
    });

    const mismatchCheck = iosAppPreflightCheck(repo.record, {
      appPath: repo.appPath,
      expectedBundleId: 'com.other.app',
      expectedTeamId: 'OTHERTEAM',
      requiredEntitlements: {
        'aps-environment': 'development',
      },
    });
    expect(mismatchCheck.ready).toBe(false);
    expect(mismatchCheck.checks.bundleId).toBe('failed');
    expect(mismatchCheck.checks.teamId).toBe('failed');
    expect(mismatchCheck.checks.entitlements).toBe('failed');
    expect(mismatchCheck.mismatches.length).toBe(3);

    mkdirSync(join(repo.root, '.forge'), { recursive: true });
    writeFileSync(
      join(repo.root, '.forge', 'ios-workflow.json'),
      JSON.stringify({
        schemaVersion: 1,
        project: { bundleId: 'com.example.app' },
        signing: {
          expectedTeamId: 'TEAM12345',
          expectedBundleId: 'com.example.app',
          requiredEntitlements: { 'aps-environment': 'production' },
        },
      }),
      'utf8',
    );
    const pluginPreflight = await executeIosPluginAction({
      controllerHome: repo.root,
      repoId: repo.record.repoId,
      repoRoot: repo.root,
      pluginId: 'ios',
      actionId: 'preflight_app',
      requestId: 'req-preflight-1',
      args: { app_path: repo.appPath },
      origin: { surface: 'mcp', actor: 'test' },
    });
    expect(pluginPreflight.ready).toBe(true);
    expect(pluginPreflight.teamId).toBe('TEAM12345');

    const workflowInspection = await executeIosPluginAction({
      controllerHome: repo.root,
      repoId: repo.record.repoId,
      repoRoot: repo.root,
      pluginId: 'ios',
      actionId: 'workflow_config',
      requestId: 'req-workflow-1',
      args: {},
      origin: { surface: 'mcp', actor: 'test' },
    });
    expect((workflowInspection.workflowConfig as { configured?: boolean }).configured).toBe(true);
    expect(
      (workflowInspection.gitPolicy as { gitCommitReminder?: string[] }).gitCommitReminder?.some((line) =>
        line.includes('.forge/ios-workflow.json'),
      ),
    ).toBe(true);
  });

  test('never returns a stale cached appPath when xcodebuild fails in reused DerivedData', async () => {
    const repo = repository();
    let call = 0;
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      now: () => new Date('2026-08-22T00:00:00.000Z'),
      runCommand: (command, args) => {
        if (command === 'xcodebuild' && args.includes('-list')) {
          return result(command, args, { stdout: JSON.stringify({ project: { schemes: ['Old'] } }) });
        }
        if (command === 'xcodebuild' && args[0] === 'build') {
          call += 1;
          const dd = args[args.indexOf('-derivedDataPath') + 1]!;
          if (call === 1) {
            mkdirSync(join(dd, 'Build', 'Products', 'Debug-iphoneos', 'Old.app'), { recursive: true });
            return result(command, args, { stdout: 'BUILD SUCCEEDED' });
          }
          return result(command, args, { ok: false, status: 65, stderr: 'error: cannot find symbol in scope' });
        }
        return result(command, args);
      },
    });
    const first = await iosAppBuild(repo.record, { scheme: 'Old', udid: 'P1', destinationPlatform: 'ios' });
    expect('ok' in first ? first.ok : false).toBe(true);
    expect('appPath' in first ? first.appPath : undefined).toBeTruthy();

    const failed = await iosAppBuild(repo.record, { scheme: 'Old', udid: 'P1', destinationPlatform: 'ios' });
    expect('ok' in failed ? failed.ok : false).toBe(false);
    expect('appPath' in failed ? failed.appPath : undefined).toBeUndefined();
    expect('error' in failed ? failed.error?.code : undefined).toBe('IOS_BUILD_FAILED');
  });

  test('executeIosPluginAction raises AssistantPluginError when smoke_review stage fails', async () => {
    // Regression for #734: a ready=false iosSmokeReview result (e.g. simulator at
    // capacity) must surface as a thrown AssistantPluginError, not a silent success.
    const repo = repository();
    const controllerHome = join(repo.root, 'controller-home');
    mkdirSync(controllerHome, { recursive: true });
    setIosDevelopmentHooksForTest({
      platform: () => 'darwin',
      runCommand: (command, args) => {
        if (command === 'xcodebuild' && args.includes('-list')) {
          return result(command, args, { stdout: JSON.stringify({ project: { schemes: ['App'] } }) });
        }
        // Two iOS Simulators already booted — third is blocked by capacity.
        if (command === 'xcrun' && args[1] === 'list') {
          return result(command, args, {
            stdout: JSON.stringify({
              devices: {
                'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
                  { name: 'First', udid: 'D1', state: 'Booted', isAvailable: true },
                  { name: 'Second', udid: 'D2', state: 'Booted', isAvailable: true },
                  { name: 'Third', udid: 'D3', state: 'Shutdown', isAvailable: true },
                ],
              },
            }),
          });
        }
        return result(command, args);
      },
    });

    let threw = false;
    let caughtCode: string | undefined;
    let caughtDetails: Record<string, unknown> | undefined;
    try {
      await executeIosPluginAction({
        controllerHome,
        repoId: repo.record.repoId,
        repoRoot: repo.root,
        pluginId: 'ios',
        actionId: 'smoke_review',
        requestId: 'ios-smoke-review-stage-fail-734',
        args: { skip_build: true, app_path: repo.appPath, udid: 'D3', launch_wait_ms: 0 },
        origin: { surface: 'cli' },
      });
    } catch (error) {
      threw = true;
      if (error && typeof error === 'object' && 'code' in error) {
        caughtCode = String((error as { code: unknown }).code);
        const e = error as { details?: Record<string, unknown> };
        caughtDetails = e.details;
      }
    }
    expect(threw).toBe(true);
    expect(caughtCode).toBe('IOS_SMOKE_REVIEW_FAILED');
    expect(caughtDetails?.blockedStage).toBe('simulator_preparation');
    expect(caughtDetails?.overallStatus).toBe('failed');
    // Stages summary must be present and contain the blocked stage entry.
    const stages = caughtDetails?.stages as Array<{ stage: string; status: string }> | undefined;
    expect(Array.isArray(stages)).toBe(true);
    expect(stages?.some((s) => s.stage === 'simulator_preparation' && s.status === 'failed')).toBe(true);
  });
});
