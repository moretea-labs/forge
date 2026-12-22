import { createHash } from 'crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  executeRemoteXpcHidInput,
  normalizeRemoteXpcHidPoint,
  parseMacOSTrustedRsdEndpoints,
  remoteXpcHidDaemonSocketPathForTest,
  remoteXpcHidDiscoveryWindowsForTest,
  remoteXpcHidEndpointCacheForTest,
  remoteXpcHidNovelEndpointsForTest,
  remoteXpcHidPersistentEndpointCacheForTest,
  remoteXpcHidPersistedEndpointActiveForTest,
  remoteXpcHidPersistedEndpointActiveInInterfacesForTest,
  remoteXpcHidWarmupFailureErrorForTest,
  remoteXpcHidWorkerSourceForTest,
  remoteXpcHidStatus,
  remoteXpcHidCachedStatus,
  resetRemoteXpcHidForTest,
  setRemoteXpcHidExecutorForTest,
  tryRemoteXpcDaemonScreenshot,
} from '../../src/runtime/plugins/ios/remote-xpc-hid';

afterEach(() => resetRemoteXpcHidForTest());

describe('RemoteXPC HID backend', () => {
  it('pairs RSD ports only with the latest trusted macOS tunnel host', () => {
    const udid = '00008150-000429063E01401C';
    const log = [
      `2026-08-17 16:40:00 remotepairingd device-21 (${udid}): Tunnel established - interface: utun10, local fd00:1::2-> remote fd00:1::1`,
      `2026-08-17 16:40:00 remotepairingd device-21 (${udid}): Creating RSD backend client device for server port 53190`,
      `2026-08-17 16:44:08 remotepairingd device-21 (${udid}): Tunnel established - interface: utun10, local fd00:2::2-> remote fd00:2::1`,
      `2026-08-17 16:44:08 remotepairingd device-21 (${udid}): Creating RSD backend client device for server port 53194`,
    ].join('\n');
    expect(parseMacOSTrustedRsdEndpoints(log, udid)).toEqual([{ host: 'fd00:2::1', port: 53194 }]);
  });

  it('keeps ASCII, backspace, and modifier chords on the connected CoreDevice keyboard', () => {
    const source = remoteXpcHidWorkerSourceForTest();
    expect(source).toContain(
      "'keyboardSource': 'connected_coredevice' if direct_keyboard_service is not None else 'none'",
    );
    expect(source).toContain(
      "'modifierKeyboardSource': 'connected_coredevice' if direct_keyboard_service is not None else 'none'",
    );
    expect(source).toContain("result = await dispatch_text(hid, direct_keyboard_service, 'connected_coredevice', 0.0)");
    expect(source).not.toContain('isolated_modifier_keyboard');
    expect(source).not.toContain('create_keyboard_service');
  });

  it('keeps only recent ports from the latest tunnel host and never falls back to an older host', () => {
    const udid = '00008150-000429063E01401C';
    const log = [
      `2026-08-17 16:40:00 remotepairingd (${udid}): Tunnel established - interface: utun10, local fd00:1::2-> remote fd00:1::1`,
      `2026-08-17 16:40:00 remotepairingd (${udid}): Creating RSD backend client device for server port 51001`,
      `2026-08-17 16:50:00 remotepairingd (${udid}): Tunnel established - interface: utun11, local fd00:2::2-> remote fd00:2::1`,
      `2026-08-17 16:50:00 remotepairingd (${udid}): Creating RSD backend client device for server port 52001`,
      `2026-08-17 16:51:00 remotepairingd (${udid}): Creating RSD backend client device for server port 52002`,
    ].join('\n');
    expect(parseMacOSTrustedRsdEndpoints(log, udid)).toEqual([
      { host: 'fd00:2::1', port: 52002 },
      { host: 'fd00:2::1', port: 52001 },
    ]);
  });

  it('reuses fresh RSD endpoints briefly and expires stale cached tunnel data', () => {
    const endpoints = [{ host: 'fd00:2::1', port: 52002 }];
    expect(remoteXpcHidEndpointCacheForTest('UDID-CACHE', endpoints, 0)).toEqual(endpoints);
    expect(remoteXpcHidEndpointCacheForTest('UDID-CACHE', endpoints, 30_001)).toBeUndefined();
  });

  it('retries only newly discovered RSD endpoints after a cached tunnel generation fails', () => {
    const cached = [
      { host: 'fd00:old::1', port: 51001 },
      { host: 'fd00:old::1', port: 51002 },
    ];
    const refreshed = [
      { host: 'fd00:new::1', port: 52001 },
      { host: 'fd00:old::1', port: 51002 },
    ];
    expect(remoteXpcHidNovelEndpointsForTest(cached, refreshed)).toEqual([{ host: 'fd00:new::1', port: 52001 }]);
  });

  it('does not pay a second worker startup when forced RSD refresh returns only already-tried endpoints', () => {
    const attempted = [{ host: 'fd00:same::1', port: 53001 }];
    expect(
      remoteXpcHidNovelEndpointsForTest(attempted, [
        { host: 'fd00:same::1', port: 53001 },
        { host: 'fd00:same::1', port: 53001 },
      ]),
    ).toEqual([]);
  });

  it('persists only a short-lived successful RSD endpoint across Runtime memory loss', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-rxpc-endpoint-cache-'));
    try {
      const endpoint = { host: 'fd00:cafe::1', port: 54001 };
      expect(remoteXpcHidPersistentEndpointCacheForTest(controllerHome, 'UDID-PERSIST', endpoint, 0)).toEqual(endpoint);
      expect(remoteXpcHidPersistentEndpointCacheForTest(controllerHome, 'UDID-PERSIST')).toEqual(endpoint);
      expect(
        remoteXpcHidPersistentEndpointCacheForTest(controllerHome, 'UDID-PERSIST', endpoint, 10 * 60_000 + 1),
      ).toBeUndefined();
      expect(remoteXpcHidPersistentEndpointCacheForTest(controllerHome, 'UDID-PERSIST')).toBeUndefined();
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  it('recognizes a persisted RSD endpoint only when the matching /64 CoreDevice utun is still active', () => {
    const ifconfig = [
      'utun4: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1380',
      '\tinet6 fd7a:115c:a1e0::9901:1ab0 prefixlen 48',
      'utun10: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1380',
      '\tinet6 fd7f:efe1:538::2 prefixlen 64',
    ].join('\n');
    expect(remoteXpcHidPersistedEndpointActiveForTest('fd7f:efe1:538::1', ifconfig)).toBe(true);
    expect(remoteXpcHidPersistedEndpointActiveForTest('fd54:542:99e1::1', ifconfig)).toBe(false);
  });

  it('keeps persisted endpoint validation conservative when the host shape or interface data is unsupported', () => {
    expect(
      remoteXpcHidPersistedEndpointActiveForTest('fd7f:efe1:538::99', 'utun10:\n\tinet6 fd7f:efe1:538::2 prefixlen 64'),
    ).toBeUndefined();
    expect(
      remoteXpcHidPersistedEndpointActiveForTest('fd7f:efe1:538::1', 'en0:\n\tinet6 fe80::1 prefixlen 64'),
    ).toBeUndefined();
  });

  it('surfaces the bounded warmup failure instead of degrading it to a generic still-warming error', () => {
    const error = remoteXpcHidWarmupFailureErrorForTest('device-1', 'RSD handshake closed before ready');
    expect(error).toMatchObject({
      code: 'IOS_HID_INPUT_NOT_SENT',
      retryable: true,
      details: {
        deviceIdentifier: 'device-1',
        mutationDispatched: false,
        phase: 'worker_warmup',
      },
    });
    expect(error.message).toContain('RSD handshake closed before ready');
  });

  it('reports a controller-owned toolchain and never claims Runner ownership', () => {
    const status = remoteXpcHidStatus('/controller', {
      FORGE_IOS_HID_PYTHON: '/does/not/exist',
    });
    expect(status).toMatchObject({
      backend: 'remote-xpc-hid',
      available: false,
      toolchainVersion: '11.24.0',
      transport: 'macos-trusted-coredevice-rsd',
      runnerOwned: false,
    });
    const folder = mkdtempSync(join(tmpdir(), 'forge-hid-no-eager-'));
    try {
      const executable = join(folder, 'mock-python');
      const marker = join(folder, 'launched');
      writeFileSync(executable, `#!/bin/sh\nprintf launched > "${marker}"\nexit 1\n`);
      chmodSync(executable, 0o700);
      const env = { FORGE_IOS_HID_PYTHON: executable };
      const passive = remoteXpcHidCachedStatus('/controller', env);
      expect(passive).toMatchObject({ available: false, toolchainVersion: '11.24.0' });
      expect(existsSync(marker)).toBe(false);
      // Explicit readiness is still verified by the sole pinned Python probe.
      expect(remoteXpcHidStatus('/controller', env).available).toBe(false);
      expect(existsSync(marker)).toBe(true);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('types without requiring display geometry', async () => {
    let observed: Record<string, unknown> | undefined;
    setRemoteXpcHidExecutorForTest(async (input) => {
      observed = { ...input, text: '<redacted>' };
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: input.action },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 40, hidMs: 36 },
      };
    });
    await executeRemoteXpcHidInput({
      controllerHome: '/controller',
      deviceIdentifier: 'device',
      udid: 'UDID',
      action: 'type',
      text: 'Forge123',
    });
    expect(observed).toMatchObject({ action: 'type', text: '<redacted>' });
    expect(observed).not.toHaveProperty('width');
    expect(observed).not.toHaveProperty('height');
  });

  it('accepts Unicode in auto pasteboard-capable text mode without display geometry', async () => {
    let observed: Record<string, unknown> | undefined;
    setRemoteXpcHidExecutorForTest(async (input) => {
      observed = { ...input, text: '<redacted>' };
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: input.action, inputMode: 'pasteboard' },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 55, hidMs: 50 },
      };
    });
    await executeRemoteXpcHidInput({
      controllerHome: '/controller',
      deviceIdentifier: 'device',
      udid: 'UDID',
      action: 'type',
      text: '小红书资料',
      textMode: 'auto',
      replaceExisting: true,
    });
    expect(observed).toMatchObject({ action: 'type', text: '<redacted>', textMode: 'auto', replaceExisting: true });
    expect(observed).not.toHaveProperty('width');
    expect(observed).not.toHaveProperty('height');
  });

  it('maps backspace through the direct built-in keyboard report path', () => {
    const source = remoteXpcHidWorkerSourceForTest();
    expect(source).toContain('KEY_BACKSPACE');
    expect(source).toContain("if char == '\\b':");
    expect(source).toContain('return (KEY_BACKSPACE, False)');
    expect(source).toContain('mapping = keyboard_mapping(char)');
    expect(source).toContain("result = await dispatch_text(hid, direct_keyboard_service, 'connected_coredevice', 0.0)");
    expect(source).toContain("raise RuntimeError('Connected CoreDevice keyboard service is unavailable')");
  });

  it('always attempts keyboard release in finally and preserves the primary chord error', () => {
    const source = remoteXpcHidWorkerSourceForTest();
    const helperStart = source.indexOf('async def send_keyboard_chord');
    const helperEnd = source.indexOf('def normalized_point', helperStart);
    const helper = source.slice(helperStart, helperEnd);
    expect(helper).toContain('finally:');
    expect(helper).toContain('await hid.send_keyboard(service_id, [])');
    expect(helper).toContain('primary_error = error');
    expect(helper).toContain('release_error = error');
    expect(helper).toContain('raise KeyboardChordError(primary_error or release_error, release_error)');
    expect(source).toContain('primary_error = error.primary_error if isinstance(error, KeyboardChordError) else error');
    expect(source).toContain(
      "error_details['releaseFailure'] = f'{type(release_error).__name__}: {release_error}'[:512]",
    );
    expect(source).toContain("error=f'{type(primary_error).__name__}: {primary_error}'");
  });

  it('reuses the connected CoreDevice keyboard for Command-A and Command-V whole-field replacement', () => {
    const source = remoteXpcHidWorkerSourceForTest();
    expect(source).toContain("raise RuntimeError('Connected CoreDevice keyboard service is unavailable')");
    expect(source).toContain("result = await dispatch_text(hid, direct_keyboard_service, 'connected_coredevice', 0.0)");
    expect(source).toContain("phase = 'hid_keyboard_select_all'");
    expect(source).toContain('await send_keyboard_chord(keyboard_hid, keyboard_service, [select_usage, KEY_LEFT_GUI])');
    expect(source).toContain("phase = 'hid_keyboard_paste'");
    expect(source).toContain(
      'await send_keyboard_chord(keyboard_hid, keyboard_service, [paste_usage, KEY_LEFT_GUI], settle_s=0.120)',
    );
    expect(source).not.toContain('create_keyboard_service');
    expect(source).not.toContain('isolated_modifier_keyboard');
    expect(source).not.toContain("phase = 'replace_existing_preflight'");
  });

  it('isolates pasteboard transport while keeping modifier chords on the connected keyboard and stages text before selecting existing content', () => {
    const source = remoteXpcHidWorkerSourceForTest();
    expect(source).toContain('async with RemoteServiceDiscoveryService((args.host, args.port)) as pasteboard_rsd:');
    expect(source).toContain('async with PasteboardService(pasteboard_rsd) as pasteboard:');
    expect(source).not.toContain('async with PasteboardService(rsd) as pasteboard:');
    expect(source).toContain(
      "'modifierKeyboardSource': 'connected_coredevice' if direct_keyboard_service is not None else 'none'",
    );
    expect(source.indexOf('await pasteboard.set_text(text)')).toBeLessThan(
      source.indexOf("phase = 'hid_keyboard_select_all'"),
    );
    expect(source).toContain("'pasteboardTransport': 'independent_rsd'");
    expect(source).not.toContain('async with UniversalHIDServiceService(modifier_rsd) as modifier_hid:');
  });

  it('fails clipboard-preserving text input closed when snapshot or restoration cannot be proven', () => {
    const source = remoteXpcHidWorkerSourceForTest();
    expect(source).toContain(
      "raise RuntimeError('CoreDevice pasteboard snapshot is not restorable; refusing temporary clipboard overwrite')",
    );
    expect(source.indexOf('if not isinstance(previous_items, list):')).toBeLessThan(
      source.indexOf('await pasteboard.set_text(text)'),
    );
    const setTextIndex = source.indexOf('await pasteboard.set_text(text)');
    expect(source.lastIndexOf('mutation_dispatched = True', setTextIndex)).toBeGreaterThan(
      source.indexOf("phase = 'pasteboard_set_text'"),
    );
    expect(source).toContain('class PasteboardOperationError(RuntimeError):');
    expect(source).toContain(
      'raise PasteboardOperationError(primary_error, primary_phase, restore_error) from primary_error',
    );
    expect(source).toContain(
      "error_details['pasteboardRestoreFailure'] = f'{type(pasteboard_restore_error).__name__}: {pasteboard_restore_error}'[:512]",
    );
  });

  it('rejects Unicode only when explicit direct-key mode is requested', async () => {
    let dispatched = false;
    setRemoteXpcHidExecutorForTest(async (input) => {
      dispatched = true;
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: input.action },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 0, hidMs: 0 },
      };
    });
    await expect(
      executeRemoteXpcHidInput({
        controllerHome: '/controller',
        deviceIdentifier: 'device',
        udid: 'UDID',
        action: 'type',
        text: '中文',
        textMode: 'keys',
      }),
    ).rejects.toMatchObject({ code: 'IOS_HID_UNICODE_TEXT_UNSUPPORTED', retryable: false });
    expect(dispatched).toBe(false);
  });

  it('rejects off-screen coordinates before dispatching to the input worker', async () => {
    let dispatched = false;
    setRemoteXpcHidExecutorForTest(async (input) => {
      dispatched = true;
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: false,
        endpoint: { host: 'fd00::1', port: 53194 },
        result: { action: input.action },
        timings: { workerStartupMs: 0, workerReadyMs: 0, requestMs: 0, foregroundMs: 0, hidMs: 0 },
      };
    });
    await expect(
      executeRemoteXpcHidInput({
        controllerHome: '/controller',
        deviceIdentifier: 'device',
        udid: 'UDID',
        width: 1206,
        height: 2622,
        action: 'tap',
        x: 1206,
        y: 100,
      }),
    ).rejects.toMatchObject({ code: 'IOS_HID_COORDINATE_OUT_OF_BOUNDS' });
    expect(dispatched).toBe(false);
  });

  it('uses tiered short-to-long macOS unified log windows for RSD tunnel discovery', () => {
    const windows = remoteXpcHidDiscoveryWindowsForTest();
    expect(windows.map((entry) => entry.window)).toEqual(['5m', '1h', '12h']);
    expect(windows[0]!.timeoutMs).toBeLessThan(windows[2]!.timeoutMs);
  });

  it('checks persisted CoreDevice utun liveness in-process via network interfaces without spawning ifconfig', () => {
    const interfaces = {
      utun4: [
        {
          address: 'fd7a:115c:a1e0::9901:1ab0',
          netmask: 'ffff:ffff:ffff::',
          family: 'IPv6' as const,
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: 'fd7a:115c:a1e0::9901:1ab0/48',
          scopeid: 0,
        },
      ],
      utun10: [
        {
          address: 'fd7f:efe1:538::2',
          netmask: 'ffff:ffff:ffff:ffff::',
          family: 'IPv6' as const,
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: 'fd7f:efe1:538::2/64',
          scopeid: 0,
        },
      ],
    };
    expect(remoteXpcHidPersistedEndpointActiveInInterfacesForTest('fd7f:efe1:538::1', interfaces)).toBe(true);
    expect(remoteXpcHidPersistedEndpointActiveInInterfacesForTest('fd54:542:99e1::1', interfaces)).toBe(false);
    expect(remoteXpcHidPersistedEndpointActiveInInterfacesForTest('fd7f:efe1:538::1', {})).toBeUndefined();
  });

  it('keeps UDS daemon socket paths under macOS sockaddr_un length limits even for deep controller homes', () => {
    const shortHome = mkdtempSync(join(tmpdir(), 'forge-hid-short-'));
    const deepHome = join(shortHome, 'a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40));
    try {
      const shortPath = remoteXpcHidDaemonSocketPathForTest(shortHome, 'device-1');
      const deepPath = remoteXpcHidDaemonSocketPathForTest(deepHome, 'device-1');
      expect(Buffer.byteLength(shortPath)).toBeLessThan(104);
      expect(Buffer.byteLength(deepPath)).toBeLessThan(104);
    } finally {
      rmSync(shortHome, { recursive: true, force: true });
    }
  });

  it('includes detached UDS daemon server mode with request lock, ping, shutdown, and ready-file signaling', () => {
    const source = remoteXpcHidWorkerSourceForTest();
    expect(source).toContain("parser.add_argument('--socket', default='')");
    expect(source).toContain("parser.add_argument('--idle-seconds', type=int, default=900)");
    expect(source).toContain("parser.add_argument('--ready-file', default='')");
    expect(source).toContain('asyncio.start_unix_server(handle_client, path=args.socket)');
    expect(source).toContain('request_lock = asyncio.Lock()');
    expect(source).toContain("if action == 'ping':");
    expect(source).toContain("if action == 'shutdown':");
  });

  it('reuses a live cross-sidecar UDS daemon with zero startup cost before falling back to cold start', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-hid-uds-'));
    const deviceId = 'device-uds-reuse-1';
    const socketPath = remoteXpcHidDaemonSocketPathForTest(controllerHome, deviceId);
    const runtimeDir = join(controllerHome, 'runtime', 'device-input');
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    const received: Array<Record<string, unknown>> = [];
    const server = createServer((socket) => {
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        buffer += chunk;
        const newline = buffer.indexOf('\n');
        if (newline === -1) return;
        const req = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
        received.push(req);
        socket.write(
          `${JSON.stringify({
            id: req.id,
            ok: true,
            result: {
              action: req.action,
              hid: [100, 200],
              timings: { hidMs: 12.5, requestMs: 14.2 },
              mutationDispatched: true,
            },
          })}\n`,
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const scriptHash = createHash('sha256').update(remoteXpcHidWorkerSourceForTest()).digest('hex').slice(0, 16);
      const identity = createHash('sha256').update(deviceId).digest('hex').slice(0, 24);
      writeFileSync(
        join(runtimeDir, `hid-daemon-${identity}.json`),
        JSON.stringify({
          schemaVersion: 1,
          pid: process.pid,
          scriptHash,
          host: '::1',
          port: 53194,
          socketPath,
          startedAt: Date.now(),
        }),
        { encoding: 'utf8', mode: 0o600 },
      );
      const result = await executeRemoteXpcHidInput({
        controllerHome,
        deviceIdentifier: deviceId,
        udid: 'UDID-UDS-1',
        width: 1206,
        height: 2622,
        action: 'tap',
        x: 500,
        y: 800,
      });
      expect(result.reusedWorker).toBe(true);
      expect(result.timings.workerStartupMs).toBe(0);
      expect(result.timings.hidMs).toBe(12.5);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ action: 'tap', x: 500, y: 800, width: 1206, height: 2622 });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  it('captures screenshots over a warm UDS daemon fast-path and returns undefined when no daemon is active', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-hid-shot-'));
    const deviceId = 'device-uds-shot-1';
    const dest = join(controllerHome, 'screen.png');
    try {
      // No daemon -> seamless undefined fallback for devicectl
      expect(
        await tryRemoteXpcDaemonScreenshot({ controllerHome, deviceIdentifier: deviceId, destination: dest }),
      ).toBeUndefined();

      const socketPath = remoteXpcHidDaemonSocketPathForTest(controllerHome, deviceId);
      const runtimeDir = join(controllerHome, 'runtime', 'device-input');
      mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
      const server = createServer((socket) => {
        let buffer = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => {
          buffer += chunk;
          const newline = buffer.indexOf('\n');
          if (newline === -1) return;
          const req = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
          if (req.action === 'screenshot' && typeof req.destination === 'string') {
            writeFileSync(req.destination, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
            socket.write(
              `${JSON.stringify({
                id: req.id,
                ok: true,
                result: {
                  action: 'screenshot',
                  bytes: 16,
                  captureMs: 95.4,
                  timings: { captureMs: 95.4, requestMs: 98.1 },
                  mutationDispatched: false,
                },
              })}\n`,
            );
          }
        });
      });
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      try {
        const scriptHash = createHash('sha256').update(remoteXpcHidWorkerSourceForTest()).digest('hex').slice(0, 16);
        const identity = createHash('sha256').update(deviceId).digest('hex').slice(0, 24);
        writeFileSync(
          join(runtimeDir, `hid-daemon-${identity}.json`),
          JSON.stringify({
            schemaVersion: 1,
            pid: process.pid,
            scriptHash,
            host: '::1',
            port: 53194,
            socketPath,
            startedAt: Date.now(),
          }),
          { encoding: 'utf8', mode: 0o600 },
        );
        const shot = await tryRemoteXpcDaemonScreenshot({
          controllerHome,
          deviceIdentifier: deviceId,
          destination: dest,
        });
        expect(shot).toMatchObject({
          backend: 'remote-xpc-dvt-screenshot',
          reusedWorker: true,
          bytes: 16,
          captureMs: 95.4,
        });
        expect(existsSync(dest)).toBe(true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  it('rotates display pixel coordinates across portrait and landscape digitizer orientations', () => {
    // Portrait iPhone default (no rotation)
    expect(normalizeRemoteXpcHidPoint(2228, 133, 2360, 1640, 'none')).toEqual([61895, 5317]);
    // Landscape iPad Air 4 (2360x1640) verified against hardware cw90 digitizer mapping
    expect(normalizeRemoteXpcHidPoint(2228, 133, 2360, 1640, 'cw90')).toEqual([60217, 61895]);
    expect(normalizeRemoteXpcHidPoint(1000, 1500, 2360, 1640, 'cw90')).toEqual([5557, 27780]);
    // ccw90 and 180 symmetry checks
    expect(normalizeRemoteXpcHidPoint(0, 0, 2360, 1640, 'ccw90')).toEqual([0, 65535]);
    expect(normalizeRemoteXpcHidPoint(2359, 0, 2360, 1640, 'ccw90')).toEqual([0, 0]);
    expect(normalizeRemoteXpcHidPoint(0, 0, 2360, 1640, '180')).toEqual([65535, 65535]);
    expect(normalizeRemoteXpcHidPoint(2359, 1639, 2360, 1640, '180')).toEqual([0, 0]);
    // Embedded Python worker carries the same rotation logic and landscape warning
    const worker = remoteXpcHidWorkerSourceForTest();
    expect(worker).toContain("def normalized_point(x, y, width, height, rotation='none'):");
    expect(worker).toContain('landscape_rotation_unset');
  });

  it('rejects unsupported rotation values before dispatching RemoteXPC HID input', async () => {
    await expect(
      executeRemoteXpcHidInput({
        controllerHome: tmpdir(),
        deviceIdentifier: 'test-device',
        udid: '00008101-000565C03A46001E',
        width: 2360,
        height: 1640,
        action: 'tap',
        x: 100,
        y: 100,
        rotation: 'diagonal' as never,
      }),
    ).rejects.toThrow('Unsupported RemoteXPC HID rotation');
  });
});
