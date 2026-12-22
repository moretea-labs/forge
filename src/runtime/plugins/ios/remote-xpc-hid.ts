import { createHash, randomUUID } from 'crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { createConnection } from 'net';
import { networkInterfaces, tmpdir, type NetworkInterfaceInfo } from 'os';
import { dirname, join } from 'path';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'child_process';
import { createInterface } from 'readline';
import { performance } from 'perf_hooks';
import { resolveControllerHome } from '../../../effects/controller-home';
import { AssistantPluginError } from '../errors';

export const IOS_HID_TOOLCHAIN_VERSION = '11.24.0';
const WORKER_IDLE_MS = 15 * 60_000;
const WORKER_IDLE_SECONDS = Math.floor(WORKER_IDLE_MS / 1000);
const WORKER_STARTUP_MS = 12_000;
const DAEMON_READY_POLL_MS = 25;
const DAEMON_MAX_SOCKET_PATH_BYTES = 96;
const REQUEST_TIMEOUT_MS = 12_000;
const RSD_ENDPOINT_CACHE_TTL_MS = 30_000;
const RSD_ENDPOINT_PERSISTED_TTL_MS = 10 * 60_000;
const RSD_DISCOVERY_WINDOWS = [
  { window: '5m', timeoutMs: 4_000 },
  { window: '1h', timeoutMs: 6_000 },
  { window: '12h', timeoutMs: 15_000 },
] as const;
const MAX_TEXT_LENGTH = 2048;
const MAX_STDERR = 8 * 1024;
const TOOLCHAIN_PROBE_TTL_MS = 60_000;
const TOOLCHAIN_PROBE_TIMEOUT_MS = 5_000;

export type RemoteXpcHidRotation = 'none' | 'cw90' | 'ccw90' | '180';

export const REMOTE_XPC_HID_ROTATIONS: readonly RemoteXpcHidRotation[] = ['none', 'cw90', 'ccw90', '180'] as const;

export function normalizeRemoteXpcHidPoint(
  x: number,
  y: number,
  width: number,
  height: number,
  rotation: RemoteXpcHidRotation = 'none',
): [number, number] {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 1 || height <= 1) {
    throw new Error('display dimensions must be > 1');
  }
  const u = Math.max(0, Math.min(1, x / (width - 1)));
  const v = Math.max(0, Math.min(1, y / (height - 1)));
  let nu = u;
  let nv = v;
  if (rotation === 'cw90') {
    nu = 1 - v;
    nv = u;
  } else if (rotation === 'ccw90') {
    nu = v;
    nv = 1 - u;
  } else if (rotation === '180') {
    nu = 1 - u;
    nv = 1 - v;
  } else if (rotation !== 'none') {
    throw new Error(`unsupported rotation: ${String(rotation)}`);
  }
  const nx = Math.max(0, Math.min(65535, Math.trunc(nu * 65535)));
  const ny = Math.max(0, Math.min(65535, Math.trunc(nv * 65535)));
  return [nx, ny];
}

export interface RemoteXpcHidInput {
  controllerHome: string;
  deviceIdentifier: string;
  udid: string;
  width?: number;
  height?: number;
  rotation?: RemoteXpcHidRotation;
  action: 'tap' | 'swipe' | 'type';
  textMode?: 'auto' | 'keys' | 'pasteboard';
  replaceExisting?: boolean;
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  durationMs?: number;
  text?: string;
}

export interface RemoteXpcScreenshotInput {
  controllerHome: string;
  deviceIdentifier: string;
  destination: string;
  timeoutMs?: number;
}

export interface RemoteXpcScreenshotResult {
  backend: 'remote-xpc-dvt-screenshot';
  reusedWorker: true;
  endpoint: { host: string; port: number };
  bytes: number;
  requestMs: number;
  captureMs?: number;
}

export interface RemoteXpcHidResult {
  backend: 'remote-xpc-hid';
  reusedWorker: boolean;
  endpoint: { host: string; port: number };
  result: Record<string, unknown>;
  timings: {
    workerStartupMs: number;
    workerReadyMs: number;
    requestMs: number;
    hidMs?: number;
  };
}

interface RsdEndpoint {
  host: string;
  port: number;
}

interface PendingRequest {
  resolve(value: Record<string, unknown>): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

class WorkerRequestError extends Error {
  readonly phase?: string;
  readonly mutationDispatched?: boolean;

  constructor(message: string, details: { phase?: string; mutationDispatched?: boolean } = {}) {
    super(message);
    this.name = 'WorkerRequestError';
    this.phase = details.phase;
    this.mutationDispatched = details.mutationDispatched;
  }
}

interface WarmupFailure {
  generation: number;
  recordedAt: number;
  message: string;
}

interface EndpointCacheEntry {
  observedAt: number;
  endpoints: RsdEndpoint[];
}

interface WorkerRecord {
  key: string;
  endpoint: RsdEndpoint;
  process: ChildProcessWithoutNullStreams;
  pending: Map<string, PendingRequest>;
  ready: Promise<Record<string, unknown>>;
  readyState: 'starting' | 'ready' | 'failed';
  lastUsedAt: number;
  stderrTail: string;
  idleTimer?: NodeJS.Timeout;
}

type TestExecutor = (input: RemoteXpcHidInput) => Promise<RemoteXpcHidResult>;
let testExecutor: TestExecutor | undefined;
const workers = new Map<string, WorkerRecord>();
const warmups = new Map<string, Promise<void>>();
const workerGenerations = new Map<string, number>();
const warmupFailures = new Map<string, WarmupFailure>();
interface DaemonRecord {
  schemaVersion: 1;
  pid: number;
  scriptHash: string;
  host: string;
  port: number;
  socketPath: string;
  startedAt: number;
}

const endpointCache = new Map<string, EndpointCacheEntry>();
const lastControllerHomes = new Map<string, string>();
const toolchainProbeCache = new Map<
  string,
  { checkedAt: number; installedVersion?: string; available: boolean; reason?: string }
>();

export function setRemoteXpcHidExecutorForTest(executor: TestExecutor | undefined): void {
  testExecutor = executor;
}

export function resetRemoteXpcHidForTest(): void {
  testExecutor = undefined;
  for (const worker of workers.values()) stopWorker(worker);
  workers.clear();
  warmups.clear();
  workerGenerations.clear();
  warmupFailures.clear();
  endpointCache.clear();
  lastControllerHomes.clear();
  toolchainProbeCache.clear();
}

const TOOLCHAIN_PROBE_SCRIPT = [
  'from importlib.metadata import version',
  'from pymobiledevice3.remote.remote_service_discovery import RemoteServiceDiscoveryService',
  'from pymobiledevice3.remote.core_device.pasteboard_service import PasteboardService',
  'from pymobiledevice3.remote.core_device.hid_service import UniversalHIDServiceService, touch_session',
  "print(version('pymobiledevice3'))",
].join('; ');

function probeHidToolchain(python: string): { installedVersion?: string; available: boolean; reason?: string } {
  const cached = toolchainProbeCache.get(python);
  if (cached && Date.now() - cached.checkedAt <= TOOLCHAIN_PROBE_TTL_MS) return cached;
  const result = spawnSync(python, ['-c', TOOLCHAIN_PROBE_SCRIPT], {
    encoding: 'utf8',
    timeout: TOOLCHAIN_PROBE_TIMEOUT_MS,
    maxBuffer: 8 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const installedVersion = typeof result.stdout === 'string' ? result.stdout.trim() : undefined;
  const available = result.status === 0 && installedVersion === IOS_HID_TOOLCHAIN_VERSION && !result.error;
  const reason = available
    ? undefined
    : (result.error?.message ??
      (result.status === 0
        ? `Expected pymobiledevice3 ${IOS_HID_TOOLCHAIN_VERSION}, found ${installedVersion || 'unknown'}.`
        : `pymobiledevice3 import/version probe failed (exit ${result.status ?? 'unknown'}).`));
  const probe = { checkedAt: Date.now(), installedVersion, available, reason };
  // A failed probe is not durable: an explicitly authorized installer may
  // finish immediately afterward without requiring a Runtime restart.
  if (available) toolchainProbeCache.set(python, probe);
  else toolchainProbeCache.delete(python);
  return probe;
}

function hidToolchainStatus(
  controllerHome: string,
  env: NodeJS.ProcessEnv,
  allowProbe: boolean,
): Record<string, unknown> {
  const python = resolvePython(controllerHome, env);
  const cached = python ? toolchainProbeCache.get(python) : undefined;
  const validCached =
    cached?.available === true && Date.now() - cached.checkedAt <= TOOLCHAIN_PROBE_TTL_MS ? cached : undefined;
  const probe = python ? (allowProbe ? probeHidToolchain(python) : validCached) : undefined;
  return {
    backend: 'remote-xpc-hid',
    available: probe?.available === true,
    // Passive reads distinguish "no recent verified probe in this process"
    // from "the authoritative probe ran and failed": unverified never implies
    // the toolchain is missing, and only an explicit HID action may probe
    // (#289).
    probeState: probe?.available === true ? 'verified-recent' : probe?.reason ? 'probe-failed' : 'unverified',
    python,
    toolchainVersion: IOS_HID_TOOLCHAIN_VERSION,
    ...(probe?.installedVersion ? { installedVersion: probe.installedVersion } : {}),
    ...(probe?.reason ? { reason: probe.reason } : {}),
    transport: 'macos-trusted-coredevice-rsd',
    runnerOwned: false,
  };
}

// Manifest reads are passive: only an explicit HID action may start Python.
// This is a view of the same short-lived successful probe cache, not a second
// readiness authority or a durable grant.
export function remoteXpcHidCachedStatus(
  controllerHome: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  return hidToolchainStatus(controllerHome, env, false);
}

export function remoteXpcHidStatus(
  controllerHome: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  return hidToolchainStatus(controllerHome, env, true);
}

function resolvePython(controllerHome: string, env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env.FORGE_IOS_HID_PYTHON?.trim();
  const candidates = [
    explicit,
    join(controllerHome, 'toolchains', `pymobiledevice3-${IOS_HID_TOOLCHAIN_VERSION}`, 'bin', 'python'),
  ].filter((value): value is string => Boolean(value));
  return candidates.find((candidate) => existsSync(candidate));
}

function workerSource(): string {
  return String.raw`#!/usr/bin/env python3
import argparse
import asyncio
from contextlib import asynccontextmanager
import json
import os
import signal
import sys
import time
from importlib.metadata import version as package_version

from pymobiledevice3.remote.remote_service_discovery import RemoteServiceDiscoveryService
from pymobiledevice3.remote.core_device.pasteboard_service import PasteboardService
from pymobiledevice3.remote.core_device.hid_service import (
    ASCII_TO_HID,
    DIGITIZER_SURFACE_MAIN_TOUCHSCREEN,
    KEY_BACKSPACE,
    KEY_LEFT_GUI,
    KEY_LEFT_SHIFT,
    TOUCHSCREEN_STATE_CONTACT,
    TOUCHSCREEN_STATE_RELEASE,
    UniversalHIDServiceService,
    touch_session,
)


def keyboard_mapping(char):
    if char == '\b':
        return (KEY_BACKSPACE, False)
    return ASCII_TO_HID.get(char)


class KeyboardChordError(RuntimeError):
    def __init__(self, primary_error, release_error=None):
        super().__init__(str(primary_error))
        self.primary_error = primary_error
        self.release_error = release_error


class PasteboardOperationError(RuntimeError):
    def __init__(self, primary_error, primary_phase, restore_error=None):
        super().__init__(str(primary_error))
        self.primary_error = primary_error
        self.primary_phase = primary_phase
        self.restore_error = restore_error


async def send_keyboard_chord(hid, service_id, usage_codes, hold_s=0.040, settle_s=0.040):
    primary_error = None
    release_error = None
    try:
        try:
            await hid.send_keyboard(service_id, usage_codes)
            await asyncio.sleep(hold_s)
        except Exception as error:
            primary_error = error
    finally:
        try:
            await hid.send_keyboard(service_id, [])
        except Exception as error:
            release_error = error
    if primary_error is not None or release_error is not None:
        raise KeyboardChordError(primary_error or release_error, release_error) from (primary_error or release_error)
    await asyncio.sleep(settle_s)


def normalized_point(x, y, width, height, rotation='none'):
    if width <= 1 or height <= 1:
        raise ValueError('display dimensions must be > 1')
    u = max(0.0, min(1.0, x / (width - 1)))
    v = max(0.0, min(1.0, y / (height - 1)))
    if rotation == 'cw90':
        nu, nv = 1.0 - v, u
    elif rotation == 'ccw90':
        nu, nv = v, 1.0 - u
    elif rotation == '180':
        nu, nv = 1.0 - u, 1.0 - v
    elif rotation in ('none', '', None):
        nu, nv = u, v
    else:
        raise ValueError(f'unsupported rotation: {rotation}')
    nx = max(0, min(65535, int(nu * 65535)))
    ny = max(0, min(65535, int(nv * 65535)))
    return nx, ny


def build_response(request_id, ok, result=None, error=None, details=None):
    payload = {'id': request_id, 'ok': ok}
    if result is not None:
        payload['result'] = result
    if error is not None:
        payload['error'] = error
    if details is not None:
        payload['details'] = details
    return payload


def write_ready_file(path, payload):
    if not path:
        return
    tmp = f'{path}.{os.getpid()}.tmp'
    with open(tmp, 'w', encoding='utf-8') as handle:
        json.dump(payload, handle, ensure_ascii=False)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


@asynccontextmanager
async def open_rsd_with_retry(host, port, attempts=4, delay=0.25):
    last_error = None
    rsd = None
    for attempt in range(attempts):
        candidate = RemoteServiceDiscoveryService((host, port))
        try:
            await candidate.__aenter__()
            rsd = candidate
            break
        except ConnectionRefusedError as exc:
            last_error = exc
            try:
                await candidate.__aexit__(None, None, None)
            except Exception:
                pass
            if attempt + 1 < attempts:
                await asyncio.sleep(delay)
    if rsd is None:
        raise last_error
    try:
        yield rsd
    finally:
        await rsd.__aexit__(None, None, None)


async def run_worker(args):
    actual_version = package_version('pymobiledevice3')
    if actual_version != args.expected_version:
        raise RuntimeError(f'RemoteXPC HID pymobiledevice3 version mismatch: {actual_version} != {args.expected_version}')
    async with open_rsd_with_retry(args.host, args.port) as rsd:
        async with touch_session(rsd) as hid:
            connected = await hid.list_connected_services()
            service_rows = connected.get('connectedServices', []) if isinstance(connected, dict) else []
            service_ids = [row.get('_ServiceID') for row in service_rows if isinstance(row, dict)]
            rsd_services = sorted((getattr(rsd, 'peer_info', {}) or {}).get('Services', {}).keys())
            direct_keyboard_service = None
            direct_keyboard_product = None
            for row in service_rows:
                if not isinstance(row, dict):
                    continue
                service_id = row.get('_ServiceID')
                if not isinstance(service_id, int) or service_id <= 0:
                    continue
                device_hint = str(row.get('DeviceTypeHint') or '').lower()
                product = str(row.get('Product') or '')
                if device_hint == 'keyboard' or 'keyboard' in product.lower():
                    direct_keyboard_service = service_id
                    direct_keyboard_product = product or None
                    break
            ready_payload = {
                'ready': True,
                'pid': os.getpid(),
                'serviceIds': service_ids,
                'keyboardReady': direct_keyboard_service is not None,
                'keyboardReused': direct_keyboard_service is not None,
                'keyboardSource': 'connected_coredevice' if direct_keyboard_service is not None else 'none',
                'keyboardProduct': direct_keyboard_product,
                'modifierKeyboardSource': 'connected_coredevice' if direct_keyboard_service is not None else 'none',
                'pasteboardAvailable': 'com.apple.coredevice.pasteboardservice' in rsd_services,
                'pasteboardTransport': 'independent_rsd',
            }
            shutdown_event = asyncio.Event()
            screenshot_state = {'dvt': None, 'channel': None}

            async def close_screenshot_channel():
                for key in ('channel', 'dvt'):
                    obj = screenshot_state.get(key)
                    screenshot_state[key] = None
                    if obj is not None:
                        try:
                            await obj.__aexit__(None, None, None)
                        except Exception:
                            pass

            async def capture_dvt_screenshot(destination):
                from pymobiledevice3.services.dvt.instruments.dvt_provider import DvtProvider
                from pymobiledevice3.services.dvt.instruments.screenshot import Screenshot
                if not destination:
                    raise ValueError('screenshot destination path is required')
                for attempt in range(2):
                    try:
                        if screenshot_state['channel'] is None:
                            s_dvt = DvtProvider(rsd)
                            await s_dvt.__aenter__()
                            screenshot_state['dvt'] = s_dvt
                            s_chan = Screenshot(s_dvt)
                            await s_chan.__aenter__()
                            screenshot_state['channel'] = s_chan
                        cap_started = time.perf_counter()
                        png_bytes = await screenshot_state['channel'].get_screenshot()
                        capture_ms = (time.perf_counter() - cap_started) * 1000.0
                        if not isinstance(png_bytes, (bytes, bytearray)) or len(png_bytes) < 64:
                            raise RuntimeError('DVT screenshot returned empty or truncated payload')
                        tmp_dest = f'{destination}.{os.getpid()}.tmp'
                        with open(tmp_dest, 'wb') as out_file:
                            out_file.write(png_bytes)
                        os.chmod(tmp_dest, 0o600)
                        os.replace(tmp_dest, destination)
                        return {
                            'action': 'screenshot',
                            'bytes': len(png_bytes),
                            'captureMs': round(capture_ms, 2),
                            'transport': 'dvt_screenshot',
                        }
                    except Exception:
                        await close_screenshot_channel()
                        if attempt == 1:
                            raise

            async def handle_request_line(line):
                request = None
                phase = 'request_decode'
                mutation_dispatched = False
                try:
                    request = json.loads(line)
                    request_id = str(request.get('id', ''))
                    action = request.get('action')
                    request_started = time.perf_counter()
                    hid_started = time.perf_counter()
                    if action == 'ping':
                        return build_response(request_id, True, {'action': 'ping', 'pid': os.getpid()})
                    if action == 'shutdown':
                        shutdown_event.set()
                        return build_response(request_id, True, {'action': 'shutdown', 'pid': os.getpid()})
                    if action == 'screenshot':
                        phase = 'dvt_screenshot'
                        result = await capture_dvt_screenshot(str(request.get('destination', '')))
                        result['timings'] = {
                            'captureMs': result.get('captureMs'),
                            'requestMs': round((time.perf_counter() - request_started) * 1000.0, 2),
                        }
                        result['mutationDispatched'] = False
                        return build_response(request_id, True, result)
                    if action == 'tap':
                        phase = 'hid_prepare_tap'
                        width, height = int(request['width']), int(request['height'])
                        rotation = str(request.get('rotation', 'none') or 'none')
                        nx, ny = normalized_point(int(request['x']), int(request['y']), width, height, rotation)
                        phase = 'hid_tap_contact'
                        mutation_dispatched = True
                        await hid.send_touchscreen(TOUCHSCREEN_STATE_CONTACT, nx, ny, DIGITIZER_SURFACE_MAIN_TOUCHSCREEN)
                        await asyncio.sleep(0.055)
                        await hid.send_touchscreen(TOUCHSCREEN_STATE_RELEASE, nx, ny, DIGITIZER_SURFACE_MAIN_TOUCHSCREEN)
                        result = {'action': 'tap', 'hid': [nx, ny], 'rotation': rotation}
                        if width > height and rotation == 'none':
                            result['warning'] = 'landscape_rotation_unset'
                    elif action == 'swipe':
                        x, y = int(request['x']), int(request['y'])
                        x2, y2 = int(request['x2']), int(request['y2'])
                        width, height = int(request['width']), int(request['height'])
                        rotation = str(request.get('rotation', 'none') or 'none')
                        duration_ms = max(80, min(int(request.get('durationMs', 250)), 3000))
                        duration = duration_ms / 1000.0
                        steps = max(4, min(60, round(duration * 60)))
                        phase = 'hid_swipe_contact'
                        mutation_dispatched = True
                        for index in range(steps + 1):
                            ratio = index / steps
                            px = round(x + (x2 - x) * ratio)
                            py = round(y + (y2 - y) * ratio)
                            nx, ny = normalized_point(px, py, width, height, rotation)
                            await hid.send_touchscreen(TOUCHSCREEN_STATE_CONTACT, nx, ny, DIGITIZER_SURFACE_MAIN_TOUCHSCREEN)
                            await asyncio.sleep(duration / steps)
                        nx2, ny2 = normalized_point(x2, y2, width, height, rotation)
                        await hid.send_touchscreen(TOUCHSCREEN_STATE_RELEASE, nx2, ny2, DIGITIZER_SURFACE_MAIN_TOUCHSCREEN)
                        result = {'action': 'swipe', 'durationMs': duration_ms, 'rotation': rotation}
                        if width > height and rotation == 'none':
                            result['warning'] = 'landscape_rotation_unset'
                    elif action == 'type':
                        text = str(request.get('text', ''))
                        text_mode = str(request.get('textMode', 'auto'))
                        if text_mode not in ('auto', 'keys', 'pasteboard'):
                            raise ValueError('unsupported textMode')
                        key_supported = all(keyboard_mapping(char) is not None for char in text)
                        replace_existing = bool(request.get('replaceExisting', False))
                        pasteboard_available = 'com.apple.coredevice.pasteboardservice' in rsd_services
                        use_pasteboard = text_mode == 'pasteboard' or (text_mode == 'auto' and (not key_supported or len(text) >= 32))
                        if use_pasteboard and not pasteboard_available:
                            if text_mode == 'auto' and key_supported:
                                use_pasteboard = False
                            else:
                                raise RuntimeError('CoreDevice pasteboard service is unavailable for Unicode/pasteboard text input')
                        if text_mode == 'keys' and not key_supported:
                            raise ValueError('unsupported HID character in keys mode')

                        if direct_keyboard_service is None:
                            raise RuntimeError('Connected CoreDevice keyboard service is unavailable')

                        async def dispatch_text(keyboard_hid, keyboard_service, keyboard_source, keyboard_create_ms):
                            nonlocal phase, mutation_dispatched
                            if use_pasteboard:
                                phase = 'pasteboard_connect'
                                pasteboard_restored = True
                                async with RemoteServiceDiscoveryService((args.host, args.port)) as pasteboard_rsd:
                                    async with PasteboardService(pasteboard_rsd) as pasteboard:
                                        phase = 'pasteboard_snapshot'
                                        previous = await pasteboard.get()
                                        previous_snapshot = previous.get('pasteboard') if isinstance(previous.get('pasteboard'), dict) else previous
                                        previous_items = previous_snapshot.get('items') if isinstance(previous_snapshot, dict) else None
                                        previous_source = previous_snapshot.get('sourceMetadata') if isinstance(previous_snapshot, dict) else None
                                        if not isinstance(previous_items, list):
                                            raise RuntimeError('CoreDevice pasteboard snapshot is not restorable; refusing temporary clipboard overwrite')
                                        operation_error = None
                                        operation_phase = None
                                        restore_error = None
                                        try:
                                            phase = 'pasteboard_set_text'
                                            mutation_dispatched = True
                                            await pasteboard.set_text(text)
                                            if replace_existing:
                                                select_mapping = keyboard_mapping('a')
                                                if select_mapping is None:
                                                    raise RuntimeError('HID A key mapping unavailable')
                                                select_usage, _ = select_mapping
                                                phase = 'hid_keyboard_select_all'
                                                await send_keyboard_chord(keyboard_hid, keyboard_service, [select_usage, KEY_LEFT_GUI])
                                            paste_mapping = keyboard_mapping('v')
                                            if paste_mapping is None:
                                                raise RuntimeError('HID V key mapping unavailable')
                                            paste_usage, _ = paste_mapping
                                            phase = 'hid_keyboard_paste'
                                            await send_keyboard_chord(keyboard_hid, keyboard_service, [paste_usage, KEY_LEFT_GUI], settle_s=0.120)
                                        except Exception as error:
                                            operation_error = error
                                            operation_phase = phase
                                        finally:
                                            phase = 'pasteboard_restore'
                                            try:
                                                await pasteboard.set(previous_items, source_metadata=previous_source if isinstance(previous_source, dict) else None)
                                            except Exception as error:
                                                pasteboard_restored = False
                                                restore_error = error
                                        if operation_error is not None or restore_error is not None:
                                            primary_error = operation_error or restore_error
                                            primary_phase = operation_phase or 'pasteboard_restore'
                                            raise PasteboardOperationError(primary_error, primary_phase, restore_error) from primary_error
                                return {
                                    'action': 'type',
                                    'length': len(text),
                                    'inputMode': 'pasteboard',
                                    'replaceExisting': replace_existing,
                                    'keyboardSource': keyboard_source,
                                    'keyboardCreateMs': round(keyboard_create_ms, 2),
                                    'pasteboardTransport': 'independent_rsd',
                                    'pasteboardRestored': pasteboard_restored,
                                }

                            if replace_existing:
                                select_mapping = keyboard_mapping('a')
                                if select_mapping is None:
                                    raise RuntimeError('HID A key mapping unavailable')
                                select_usage, _ = select_mapping
                                phase = 'hid_keyboard_select_all'
                                mutation_dispatched = True
                                await send_keyboard_chord(keyboard_hid, keyboard_service, [select_usage, KEY_LEFT_GUI])
                            if replace_existing and not text:
                                phase = 'hid_keyboard_delete_selection'
                                mutation_dispatched = True
                                await send_keyboard_chord(keyboard_hid, keyboard_service, [KEY_BACKSPACE])
                            else:
                                for char in text:
                                    mapping = keyboard_mapping(char)
                                    if mapping is None:
                                        raise ValueError('unsupported HID character in keys mode')
                                    usage, shifted = mapping
                                    pressed = [usage]
                                    if shifted:
                                        pressed.append(KEY_LEFT_SHIFT)
                                    phase = 'hid_keyboard_write'
                                    mutation_dispatched = True
                                    await send_keyboard_chord(keyboard_hid, keyboard_service, pressed, hold_s=0.018, settle_s=0.018)
                            await keyboard_hid.send_keyboard(keyboard_service, [])
                            return {
                                'action': 'type',
                                'length': len(text),
                                'inputMode': 'keys',
                                'replaceExisting': replace_existing,
                                'keyboardSource': keyboard_source,
                                'keyboardCreateMs': round(keyboard_create_ms, 2),
                            }

                        result = await dispatch_text(hid, direct_keyboard_service, 'connected_coredevice', 0.0)
                    else:
                        raise ValueError('unsupported action')
                    hid_ms = (time.perf_counter() - hid_started) * 1000.0
                    result['timings'] = {
                        'hidMs': round(hid_ms, 2),
                        'requestMs': round((time.perf_counter() - request_started) * 1000.0, 2),
                    }
                    result['mutationDispatched'] = mutation_dispatched
                    return build_response(request_id, True, result)
                except Exception as error:
                    if isinstance(error, PasteboardOperationError):
                        primary_error = error.primary_error
                        error_phase = error.primary_phase
                        release_error = None
                        pasteboard_restore_error = error.restore_error
                    else:
                        primary_error = error.primary_error if isinstance(error, KeyboardChordError) else error
                        error_phase = phase
                        release_error = error.release_error if isinstance(error, KeyboardChordError) else None
                        pasteboard_restore_error = None
                    error_details = {'phase': error_phase, 'mutationDispatched': mutation_dispatched}
                    if release_error is not None:
                        error_details['releaseFailure'] = f'{type(release_error).__name__}: {release_error}'[:512]
                    if pasteboard_restore_error is not None:
                        error_details['pasteboardRestoreFailure'] = f'{type(pasteboard_restore_error).__name__}: {pasteboard_restore_error}'[:512]
                    return build_response(
                        str(request.get('id', '')) if isinstance(request, dict) else '',
                        False,
                        error=f'{type(primary_error).__name__}: {primary_error}',
                        details=error_details,
                    )

            if args.socket:
                request_lock = asyncio.Lock()
                last_activity = time.monotonic()

                def _signal_shutdown():
                    shutdown_event.set()

                loop = asyncio.get_running_loop()
                for sig in (signal.SIGTERM, signal.SIGINT):
                    try:
                        loop.add_signal_handler(sig, _signal_shutdown)
                    except NotImplementedError:
                        pass

                async def handle_client(reader, writer):
                    nonlocal last_activity
                    try:
                        while True:
                            raw = await reader.readline()
                            if not raw:
                                break
                            last_activity = time.monotonic()
                            async with request_lock:
                                payload = await handle_request_line(raw.decode('utf-8', errors='replace'))
                            last_activity = time.monotonic()
                            writer.write((json.dumps(payload, ensure_ascii=False) + '\n').encode('utf-8'))
                            await writer.drain()
                            if shutdown_event.is_set():
                                break
                    finally:
                        try:
                            writer.close()
                            await writer.wait_closed()
                        except Exception:
                            pass

                if os.path.exists(args.socket):
                    try:
                        os.unlink(args.socket)
                    except OSError:
                        pass
                server = await asyncio.start_unix_server(handle_client, path=args.socket)
                os.chmod(args.socket, 0o600)
                if args.ready_file:
                    write_ready_file(args.ready_file, ready_payload)
                else:
                    print(json.dumps(ready_payload, ensure_ascii=False), flush=True)

                async def idle_watchdog():
                    idle_limit = max(30, int(args.idle_seconds))
                    while not shutdown_event.is_set():
                        await asyncio.sleep(5)
                        if time.monotonic() - last_activity >= idle_limit:
                            shutdown_event.set()
                            return

                watchdog_task = asyncio.create_task(idle_watchdog())
                try:
                    await shutdown_event.wait()
                finally:
                    watchdog_task.cancel()
                    await close_screenshot_channel()
                    server.close()
                    try:
                        await server.wait_closed()
                    except Exception:
                        pass
                    if os.path.exists(args.socket):
                        try:
                            os.unlink(args.socket)
                        except OSError:
                            pass
            else:
                if args.ready_file:
                    write_ready_file(args.ready_file, ready_payload)
                else:
                    print(json.dumps(ready_payload, ensure_ascii=False), flush=True)
                while not shutdown_event.is_set():
                    line = await asyncio.to_thread(sys.stdin.readline)
                    if not line:
                        return
                    payload = await handle_request_line(line)
                    print(json.dumps(payload, ensure_ascii=False), flush=True)


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', required=True)
    parser.add_argument('--port', required=True, type=int)
    parser.add_argument('--expected-version', required=True)
    parser.add_argument('--socket', default='')
    parser.add_argument('--idle-seconds', type=int, default=900)
    parser.add_argument('--ready-file', default='')
    args = parser.parse_args()
    try:
        await run_worker(args)
    except Exception as startup_error:
        if args.ready_file:
            try:
                write_ready_file(args.ready_file, {
                    'ready': False,
                    'error': f'{type(startup_error).__name__}: {startup_error}',
                })
            except Exception:
                pass
        raise


if __name__ == '__main__':
    asyncio.run(main())
`;
}

export function remoteXpcHidWorkerSourceForTest(): string {
  return workerSource();
}

function deviceInputRoot(controllerHome: string): string {
  const root = join(controllerHome, 'runtime', 'device-input');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

let cachedWorkerScriptHash: string | undefined;

function workerScriptHash(): string {
  if (!cachedWorkerScriptHash) {
    cachedWorkerScriptHash = createHash('sha256').update(workerSource()).digest('hex').slice(0, 16);
  }
  return cachedWorkerScriptHash;
}

function materializeWorker(controllerHome: string): { path: string; scriptHash: string } {
  const source = workerSource();
  const scriptHash = workerScriptHash();
  const path = join(deviceInputRoot(controllerHome), `remote-xpc-hid-${scriptHash}.py`);
  if (!existsSync(path)) writeFileSync(path, source, { encoding: 'utf8', mode: 0o700 });
  return { path, scriptHash };
}

function daemonMetadataPath(controllerHome: string, deviceIdentifier: string): string {
  const identity = createHash('sha256').update(deviceIdentifier).digest('hex').slice(0, 24);
  return join(deviceInputRoot(controllerHome), `hid-daemon-${identity}.json`);
}

function daemonSocketPath(controllerHome: string, deviceIdentifier: string): string {
  const shortHash = createHash('sha256').update(deviceIdentifier).digest('hex').slice(0, 16);
  const primary = join(deviceInputRoot(controllerHome), `h-${shortHash}.sock`);
  if (Buffer.byteLength(primary) < DAEMON_MAX_SOCKET_PATH_BYTES) return primary;
  const fallbackHash = createHash('sha256').update(`${controllerHome}:${deviceIdentifier}`).digest('hex').slice(0, 20);
  return join(tmpdir(), `forge-hid-${fallbackHash}.sock`);
}

export function remoteXpcHidDaemonSocketPathForTest(controllerHome: string, deviceIdentifier: string): string {
  return daemonSocketPath(controllerHome, deviceIdentifier);
}

function errorCodeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function ignoreUnlinkIfMissing(path: string, context: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (errorCodeOf(error) !== 'ENOENT') {
      console.warn(
        `[remote-xpc-hid] ${context}: failed to remove ${path}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

function ignoreSignalIfExited(pid: number, signal: NodeJS.Signals, context: string): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (errorCodeOf(error) !== 'ESRCH') {
      console.warn(
        `[remote-xpc-hid] ${context}: failed to signal pid ${pid}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
    return false;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCodeOf(error) === 'EPERM';
  }
}

function readDaemonRecord(controllerHome: string, deviceIdentifier: string): DaemonRecord | undefined {
  const metaPath = daemonMetadataPath(controllerHome, deviceIdentifier);
  if (!existsSync(metaPath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    const endpoint = validEndpoint({ host: raw.host, port: raw.port });
    if (
      raw.schemaVersion !== 1 ||
      typeof raw.pid !== 'number' ||
      !Number.isInteger(raw.pid) ||
      typeof raw.scriptHash !== 'string' ||
      !endpoint ||
      typeof raw.socketPath !== 'string' ||
      typeof raw.startedAt !== 'number'
    ) {
      ignoreUnlinkIfMissing(metaPath, 'readDaemonRecord.invalid');
      return undefined;
    }
    const record: DaemonRecord = {
      schemaVersion: 1,
      pid: raw.pid,
      scriptHash: raw.scriptHash,
      host: endpoint.host,
      port: endpoint.port,
      socketPath: raw.socketPath,
      startedAt: raw.startedAt,
    };
    if (record.scriptHash !== workerScriptHash() || !isProcessAlive(record.pid) || !existsSync(record.socketPath)) {
      cleanupDaemonRecord(controllerHome, deviceIdentifier, record);
      return undefined;
    }
    return record;
  } catch (error) {
    if (errorCodeOf(error) !== 'ENOENT') {
      console.warn(
        '[remote-xpc-hid] readDaemonRecord: corrupt or unreadable metadata:',
        error instanceof Error ? error.message : String(error),
      );
    }
    ignoreUnlinkIfMissing(metaPath, 'readDaemonRecord.cleanup');
    return undefined;
  }
}

function writeDaemonRecord(controllerHome: string, deviceIdentifier: string, record: DaemonRecord): void {
  const metaPath = daemonMetadataPath(controllerHome, deviceIdentifier);
  const tmp = `${metaPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, metaPath);
  } catch (error) {
    console.warn('[remote-xpc-hid] writeDaemonRecord failed:', error instanceof Error ? error.message : String(error));
    ignoreUnlinkIfMissing(tmp, 'writeDaemonRecord.rollback');
  }
}

function cleanupDaemonRecord(controllerHome: string, deviceIdentifier: string, record?: DaemonRecord): boolean {
  let stopped = false;
  if (record && isProcessAlive(record.pid)) {
    stopped = ignoreSignalIfExited(record.pid, 'SIGTERM', 'cleanupDaemonRecord');
  }
  const metaPath = daemonMetadataPath(controllerHome, deviceIdentifier);
  ignoreUnlinkIfMissing(metaPath, 'cleanupDaemonRecord.meta');
  const sockPath = record?.socketPath ?? daemonSocketPath(controllerHome, deviceIdentifier);
  if (existsSync(sockPath)) {
    ignoreUnlinkIfMissing(sockPath, 'cleanupDaemonRecord.socket');
  }
  return stopped;
}

function persistentEndpointPath(controllerHome: string, udid: string): string {
  const identity = createHash('sha256').update(udid).digest('hex').slice(0, 24);
  return join(deviceInputRoot(controllerHome), `rsd-endpoint-${identity}.json`);
}

function validEndpoint(value: unknown): RsdEndpoint | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const endpoint = value as Record<string, unknown>;
  if (typeof endpoint.host !== 'string' || !/^[0-9a-fA-F:]+$/.test(endpoint.host)) return undefined;
  if (
    typeof endpoint.port !== 'number' ||
    !Number.isInteger(endpoint.port) ||
    endpoint.port <= 0 ||
    endpoint.port > 65_535
  )
    return undefined;
  return { host: endpoint.host, port: endpoint.port };
}

function readPersistentEndpoint(controllerHome: string, udid: string, now = Date.now()): RsdEndpoint | undefined {
  const path = persistentEndpointPath(controllerHome, udid);
  if (!existsSync(path)) return undefined;
  try {
    const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const observedAt = typeof record.observedAt === 'number' ? record.observedAt : Number.NaN;
    const ageMs = now - observedAt;
    const endpoint = record.schemaVersion === 1 ? validEndpoint(record.endpoint) : undefined;
    if (!endpoint || !Number.isFinite(ageMs) || ageMs < -5_000 || ageMs > RSD_ENDPOINT_PERSISTED_TTL_MS) {
      ignoreUnlinkIfMissing(path, 'readPersistentEndpoint.expired');
      return undefined;
    }
    return endpoint;
  } catch (error) {
    if (errorCodeOf(error) !== 'ENOENT') {
      console.warn(
        '[remote-xpc-hid] readPersistentEndpoint: corrupt or unreadable cache:',
        error instanceof Error ? error.message : String(error),
      );
    }
    ignoreUnlinkIfMissing(path, 'readPersistentEndpoint.cleanup');
    return undefined;
  }
}

function rememberPersistentEndpoint(
  controllerHome: string,
  udid: string,
  endpoint: RsdEndpoint,
  observedAt = Date.now(),
): void {
  const path = persistentEndpointPath(controllerHome, udid);
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, observedAt, endpoint }), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    console.warn(
      '[remote-xpc-hid] rememberPersistentEndpoint failed:',
      error instanceof Error ? error.message : String(error),
    );
    ignoreUnlinkIfMissing(tmp, 'rememberPersistentEndpoint.rollback');
  }
}

export function remoteXpcHidPersistentEndpointCacheForTest(
  controllerHome: string,
  udid: string,
  endpoint?: RsdEndpoint,
  ageMs = 0,
): RsdEndpoint | undefined {
  if (endpoint) rememberPersistentEndpoint(controllerHome, udid, endpoint, Date.now() - Math.max(0, ageMs));
  return readPersistentEndpoint(controllerHome, udid);
}

function persistedEndpointActiveInIfconfig(host: string, output: string): boolean | undefined {
  const normalizedHost = host.toLowerCase();
  const remoteMatch = normalizedHost.match(/^([0-9a-f:]+)::1$/);
  if (!remoteMatch) return undefined;
  const expectedLocal = `${remoteMatch[1]}::2`;
  let inUtun = false;
  let sawUtun = false;
  for (const line of output.split(/\r?\n/)) {
    const interfaceMatch = line.match(/^([A-Za-z0-9._-]+):/);
    if (interfaceMatch) {
      inUtun = interfaceMatch[1].startsWith('utun');
      if (inUtun) sawUtun = true;
      continue;
    }
    if (!inUtun) continue;
    const ipv6 = line.match(/\binet6\s+([0-9a-fA-F:]+)\s+prefixlen\s+(\d+)/);
    if (!ipv6 || Number(ipv6[2]) !== 64) continue;
    if (ipv6[1].toLowerCase() === expectedLocal) return true;
  }
  return sawUtun ? false : undefined;
}

function persistedEndpointActiveInInterfaces(
  host: string,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
): boolean | undefined {
  const normalizedHost = host.toLowerCase();
  const remoteMatch = normalizedHost.match(/^([0-9a-f:]+)::1$/);
  if (!remoteMatch) return undefined;
  const expectedLocal = `${remoteMatch[1]}::2`;
  let sawUtun = false;
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!name.startsWith('utun') || !entries) continue;
    sawUtun = true;
    for (const entry of entries) {
      if (entry.family !== 'IPv6') continue;
      const isPrefix64 = entry.cidr?.endsWith('/64') || entry.netmask?.toLowerCase() === 'ffff:ffff:ffff:ffff::';
      if (!isPrefix64) continue;
      const address = entry.address.split('%')[0]?.toLowerCase();
      if (address === expectedLocal) return true;
    }
  }
  return sawUtun ? false : undefined;
}

function persistedEndpointActive(host: string): boolean | undefined {
  try {
    return persistedEndpointActiveInInterfaces(host, networkInterfaces());
  } catch {
    return undefined;
  }
}

export function remoteXpcHidPersistedEndpointActiveInInterfacesForTest(
  host: string,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
): boolean | undefined {
  return persistedEndpointActiveInInterfaces(host, interfaces);
}

function invalidatePersistentEndpoint(controllerHome: string, udid: string): void {
  ignoreUnlinkIfMissing(persistentEndpointPath(controllerHome, udid), 'invalidatePersistentEndpoint');
}

export function remoteXpcHidPersistedEndpointActiveForTest(host: string, ifconfigOutput: string): boolean | undefined {
  return persistedEndpointActiveInIfconfig(host, ifconfigOutput);
}

export function parseMacOSTrustedRsdEndpoints(output: string, udid: string): RsdEndpoint[] {
  const endpoints: RsdEndpoint[] = [];
  let host: string | undefined;
  let latestHost: string | undefined;
  for (const line of output.split(/\r?\n/)) {
    if (!line.includes(udid)) continue;
    const tunnel = line.match(/remote\s+([0-9a-fA-F:]+)\s*$/);
    if (tunnel) {
      host = tunnel[1];
      latestHost = host;
      continue;
    }
    const portMatch = line.match(/Creating RSD backend client device for server port\s+(\d+)/);
    if (portMatch && host) {
      const port = Number(portMatch[1]);
      if (Number.isInteger(port) && port > 0 && port <= 65_535) endpoints.push({ host, port });
    }
  }
  if (!latestHost) return [];
  const unique = new Map<string, RsdEndpoint>();
  for (const endpoint of endpoints) {
    if (endpoint.host === latestHost) unique.set(`${endpoint.host}:${endpoint.port}`, endpoint);
  }
  return [...unique.values()].slice(-3).reverse();
}

function cachedEndpoints(udid: string, now = Date.now()): RsdEndpoint[] | undefined {
  const cached = endpointCache.get(udid);
  if (!cached) return undefined;
  if (now - cached.observedAt > RSD_ENDPOINT_CACHE_TTL_MS) {
    endpointCache.delete(udid);
    return undefined;
  }
  return cached.endpoints.map((endpoint) => ({ ...endpoint }));
}

function rememberEndpoints(udid: string, endpoints: RsdEndpoint[], now = Date.now()): void {
  endpointCache.set(udid, { observedAt: now, endpoints: endpoints.map((endpoint) => ({ ...endpoint })) });
}

export function remoteXpcHidEndpointCacheForTest(
  udid: string,
  endpoints: RsdEndpoint[],
  ageMs = 0,
): RsdEndpoint[] | undefined {
  rememberEndpoints(udid, endpoints, Date.now() - Math.max(0, ageMs));
  return cachedEndpoints(udid);
}

function endpointIdentity(endpoint: RsdEndpoint): string {
  return `${endpoint.host}:${endpoint.port}`;
}

function novelEndpoints(previous: readonly RsdEndpoint[], refreshed: readonly RsdEndpoint[]): RsdEndpoint[] {
  const attempted = new Set(previous.map(endpointIdentity));
  return refreshed.filter((endpoint) => !attempted.has(endpointIdentity(endpoint)));
}

export function remoteXpcHidNovelEndpointsForTest(
  previous: readonly RsdEndpoint[],
  refreshed: readonly RsdEndpoint[],
): RsdEndpoint[] {
  return novelEndpoints(previous, refreshed);
}

function trustedTunnelLogArgs(udid: string, window = '12h'): string[] {
  if (!/^[A-Za-z0-9-]+$/.test(udid)) {
    throw new AssistantPluginError(
      'IOS_HID_DEVICE_ID_INVALID',
      'The physical iPhone UDID cannot be used for trusted-tunnel discovery.',
      { retryable: false },
    );
  }
  const predicate = `process == "remotepairingd" AND eventMessage CONTAINS "${udid}" AND (eventMessage CONTAINS "Tunnel established" OR eventMessage CONTAINS "Creating RSD backend client device for server port")`;
  return ['show', '--last', window, '--style', 'compact', '--predicate', predicate];
}

export function remoteXpcHidDiscoveryWindowsForTest(): ReadonlyArray<{ window: string; timeoutMs: number }> {
  return RSD_DISCOVERY_WINDOWS;
}

async function discoverEndpointsForWindow(udid: string, window: string, timeoutMs: number): Promise<RsdEndpoint[]> {
  const args = trustedTunnelLogArgs(udid, window);
  return await new Promise<RsdEndpoint[]>((resolve, reject) => {
    const child = spawn('/usr/bin/log', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {}
      finish(new Error(`macOS trusted-tunnel discovery (--last ${window}) timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(new AssistantPluginError('IOS_HID_RSD_DISCOVERY_FAILED', error.message, { retryable: true }));
        return;
      }
      resolve(parseMacOSTrustedRsdEndpoints(stdout, udid));
    };
    child.stdout.on('data', (chunk) => {
      stdout = `${stdout}${String(chunk)}`.slice(-2 * 1024 * 1024);
    });
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${String(chunk)}`.slice(-MAX_STDERR);
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (code === 0) finish();
      else finish(new Error(stderr.trim() || `macOS trusted-tunnel discovery exited with code ${code}.`));
    });
  });
}

async function discoverEndpoints(udid: string, forceRefresh = false): Promise<RsdEndpoint[]> {
  if (!forceRefresh) {
    const cached = cachedEndpoints(udid);
    if (cached?.length) return cached;
  }
  let lastError: unknown;
  for (const tier of RSD_DISCOVERY_WINDOWS) {
    try {
      const endpoints = await discoverEndpointsForWindow(udid, tier.window, tier.timeoutMs);
      if (endpoints.length > 0) {
        rememberEndpoints(udid, endpoints);
        return endpoints;
      }
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError instanceof AssistantPluginError) throw lastError;
  throw new AssistantPluginError(
    'IOS_HID_RSD_UNAVAILABLE',
    'No current macOS trusted CoreDevice RSD endpoint was found for the selected iPhone.',
    {
      retryable: true,
      details: { udid },
    },
  );
}

function stopWorker(worker: WorkerRecord): void {
  if (worker.idleTimer) clearTimeout(worker.idleTimer);
  for (const pending of worker.pending.values()) {
    clearTimeout(pending.timer);
    pending.reject(new Error('RemoteXPC HID worker stopped.'));
  }
  worker.pending.clear();
  try {
    worker.process.stdin.end();
  } catch {}
  try {
    worker.process.kill('SIGTERM');
  } catch {}
  if (workers.get(worker.key) === worker) workers.delete(worker.key);
}

function scheduleIdleStop(worker: WorkerRecord): void {
  if (worker.idleTimer) clearTimeout(worker.idleTimer);
  worker.idleTimer = setTimeout(() => stopWorker(worker), WORKER_IDLE_MS);
  worker.idleTimer.unref?.();
}

function workerGeneration(deviceIdentifier: string): number {
  return workerGenerations.get(deviceIdentifier) ?? 0;
}

function warmupFailureError(deviceIdentifier: string, failure: WarmupFailure): AssistantPluginError {
  return new AssistantPluginError(
    'IOS_HID_INPUT_NOT_SENT',
    `RemoteXPC HID warmup failed before any input was sent: ${failure.message}`,
    {
      retryable: true,
      details: {
        deviceIdentifier,
        mutationDispatched: false,
        phase: 'worker_warmup',
        warmupFailureAgeMs: Math.max(0, Date.now() - failure.recordedAt),
      },
    },
  );
}

export function remoteXpcHidWarmupFailureErrorForTest(deviceIdentifier: string, message: string): AssistantPluginError {
  return warmupFailureError(deviceIdentifier, {
    generation: workerGeneration(deviceIdentifier),
    recordedAt: Date.now(),
    message: message.slice(0, 1024),
  });
}

export function stopRemoteXpcHidForDevice(deviceIdentifier: string, controllerHome?: string): Record<string, unknown> {
  const worker = workers.get(deviceIdentifier);
  const cancelledWarmup = warmups.has(deviceIdentifier);
  workerGenerations.set(deviceIdentifier, workerGeneration(deviceIdentifier) + 1);
  warmups.delete(deviceIdentifier);
  warmupFailures.delete(deviceIdentifier);
  if (worker) stopWorker(worker);
  let daemonStopped = false;
  const resolvedHome =
    controllerHome ??
    lastControllerHomes.get(deviceIdentifier) ??
    (() => {
      try {
        return resolveControllerHome();
      } catch {
        return undefined;
      }
    })();
  if (resolvedHome) {
    const existing = readDaemonRecord(resolvedHome, deviceIdentifier);
    if (existing) {
      daemonStopped = cleanupDaemonRecord(resolvedHome, deviceIdentifier, existing);
    } else {
      cleanupDaemonRecord(resolvedHome, deviceIdentifier);
    }
  }
  lastControllerHomes.delete(deviceIdentifier);
  return {
    backend: 'remote-xpc-hid',
    state: 'stopped',
    workerStopped: Boolean(worker) || daemonStopped,
    warmupCancelled: cancelledWarmup,
    runnerOwned: false,
  };
}

function requirePythonExecutable(controllerHome: string): string {
  const python = resolvePython(controllerHome, process.env);
  if (!python) {
    throw new AssistantPluginError(
      'IOS_HID_TOOLCHAIN_MISSING',
      `The Controller-owned pymobiledevice3 ${IOS_HID_TOOLCHAIN_VERSION} toolchain is unavailable or incompatible.`,
      {
        retryable: false,
        details: {
          expected: join(controllerHome, 'toolchains', `pymobiledevice3-${IOS_HID_TOOLCHAIN_VERSION}`, 'bin', 'python'),
          reason: 'Python executable not found.',
        },
      },
    );
  }
  return python;
}

function isToolchainStartupError(message: string): boolean {
  return /pymobiledevice3 version mismatch|No module named ['"]?pymobiledevice3|ModuleNotFoundError.*pymobiledevice3|ImportError.*pymobiledevice3/i.test(
    message,
  );
}

function startWorker(
  input: Pick<RemoteXpcHidInput, 'controllerHome' | 'deviceIdentifier'>,
  endpoint: RsdEndpoint,
): WorkerRecord {
  const python = requirePythonExecutable(input.controllerHome);
  const { path: script } = materializeWorker(input.controllerHome);
  const workerPath = dirname(python);
  const child = spawn(
    python,
    [
      '-u',
      script,
      '--host',
      endpoint.host,
      '--port',
      String(endpoint.port),
      '--expected-version',
      IOS_HID_TOOLCHAIN_VERSION,
    ],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: `${workerPath}:/usr/bin:/bin:/usr/sbin:/sbin`,
        ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
        ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
        PYTHONUNBUFFERED: '1',
        PYTHONDONTWRITEBYTECODE: '1',
      },
    },
  );
  const key = input.deviceIdentifier;
  const pending = new Map<string, PendingRequest>();
  let readyResolve!: (value: Record<string, unknown>) => void;
  let readyReject!: (error: Error) => void;
  const ready = new Promise<Record<string, unknown>>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const worker: WorkerRecord = {
    key,
    endpoint,
    process: child,
    pending,
    ready,
    readyState: 'starting',
    lastUsedAt: Date.now(),
    stderrTail: '',
  };
  workers.set(key, worker);

  const startupTimer = setTimeout(() => {
    readyReject(new Error(`RemoteXPC HID worker startup timed out after ${WORKER_STARTUP_MS}ms.`));
    stopWorker(worker);
  }, WORKER_STARTUP_MS);

  const stdout = createInterface({ input: child.stdout });
  stdout.on('line', (line) => {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (payload.ready === true) {
      clearTimeout(startupTimer);
      worker.readyState = 'ready';
      readyResolve(payload);
      scheduleIdleStop(worker);
      return;
    }
    const id = typeof payload.id === 'string' ? payload.id : '';
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    if (payload.ok === true && payload.result && typeof payload.result === 'object' && !Array.isArray(payload.result)) {
      request.resolve(payload.result as Record<string, unknown>);
    } else {
      const details =
        payload.details && typeof payload.details === 'object' && !Array.isArray(payload.details)
          ? (payload.details as Record<string, unknown>)
          : {};
      request.reject(
        new WorkerRequestError(typeof payload.error === 'string' ? payload.error : 'RemoteXPC HID request failed.', {
          phase: typeof details.phase === 'string' ? details.phase : undefined,
          mutationDispatched: typeof details.mutationDispatched === 'boolean' ? details.mutationDispatched : undefined,
        }),
      );
    }
  });
  child.stderr.on('data', (chunk) => {
    worker.stderrTail = `${worker.stderrTail}${String(chunk)}`.slice(-MAX_STDERR);
  });
  child.on('exit', (code, signal) => {
    clearTimeout(startupTimer);
    worker.readyState = 'failed';
    const message = `RemoteXPC HID worker exited (${code ?? signal ?? 'unknown'}). ${worker.stderrTail}`.trim();
    readyReject(new Error(message));
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(message));
    }
    pending.clear();
    if (workers.get(key) === worker) workers.delete(key);
  });
  child.on('error', (error) => {
    clearTimeout(startupTimer);
    worker.readyState = 'failed';
    readyReject(error);
  });
  return worker;
}

function validateInput(input: RemoteXpcHidInput): void {
  if (!input.udid)
    throw new AssistantPluginError(
      'IOS_HID_UDID_MISSING',
      'RemoteXPC HID requires the physical iPhone hardware UDID.',
      { retryable: false },
    );
  const requiresDisplay = input.action === 'tap' || input.action === 'swipe';
  if (
    requiresDisplay &&
    (!Number.isFinite(input.width) || !Number.isFinite(input.height) || input.width! <= 1 || input.height! <= 1)
  ) {
    throw new AssistantPluginError(
      'IOS_HID_DISPLAY_INVALID',
      'RemoteXPC touch input requires current positive display pixel dimensions.',
      { retryable: true },
    );
  }
  const points =
    input.action === 'tap'
      ? [[input.x, input.y, 'tap'] as const]
      : input.action === 'swipe'
        ? [[input.x, input.y, 'from'] as const, [input.x2, input.y2, 'to'] as const]
        : [];
  for (const [x, y, label] of points) {
    if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        `${label} coordinates must be finite display pixels.`,
        { retryable: false },
      );
    }
    if (x < 0 || y < 0 || x > input.width! - 1 || y > input.height! - 1) {
      throw new AssistantPluginError(
        'IOS_HID_COORDINATE_OUT_OF_BOUNDS',
        `${label} coordinates are outside the current CoreDevice display.`,
        {
          retryable: false,
          details: { x, y, width: input.width, height: input.height },
        },
      );
    }
  }
  if (input.rotation !== undefined && !REMOTE_XPC_HID_ROTATIONS.includes(input.rotation)) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      `Unsupported RemoteXPC HID rotation: ${String(input.rotation)}. Expected one of ${REMOTE_XPC_HID_ROTATIONS.join(', ')}.`,
      { retryable: false },
    );
  }
  if (input.action === 'type') {
    const text = input.text ?? '';
    if (text.length > MAX_TEXT_LENGTH)
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        `RemoteXPC HID text is limited to ${MAX_TEXT_LENGTH} characters.`,
        { retryable: false },
      );
    const textMode = input.textMode ?? 'auto';
    if (!['auto', 'keys', 'pasteboard'].includes(textMode)) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        `Unsupported RemoteXPC HID text mode: ${textMode}.`,
        { retryable: false },
      );
    }
    if (textMode === 'keys' && [...text].some((character) => character.charCodeAt(0) > 0x7f)) {
      throw new AssistantPluginError(
        'IOS_HID_UNICODE_TEXT_UNSUPPORTED',
        'RemoteXPC HID keys mode accepts ASCII only; use auto or pasteboard mode for Unicode text.',
        { retryable: false },
      );
    }
  }
}

async function establishWorker(
  input: Pick<RemoteXpcHidInput, 'controllerHome' | 'deviceIdentifier' | 'udid'>,
  generation = workerGeneration(input.deviceIdentifier),
): Promise<void> {
  if (workers.has(input.deviceIdentifier)) return;
  const cached = cachedEndpoints(input.udid);
  let persisted = cached?.length ? undefined : readPersistentEndpoint(input.controllerHome, input.udid);
  if (persisted && persistedEndpointActive(persisted.host) === false) {
    invalidatePersistentEndpoint(input.controllerHome, input.udid);
    persisted = undefined;
  }
  const initialEndpoints = cached?.length
    ? cached
    : persisted
      ? [persisted]
      : await discoverEndpoints(input.udid, true);
  if (workerGeneration(input.deviceIdentifier) !== generation) return;

  let lastError: unknown;
  let attemptedEndpointCount = 0;
  const tryEndpoints = async (endpoints: readonly RsdEndpoint[]): Promise<'ready' | 'cancelled' | 'failed'> => {
    for (const endpoint of endpoints) {
      if (workerGeneration(input.deviceIdentifier) !== generation) return 'cancelled';
      attemptedEndpointCount += 1;
      const worker = startWorker(input, endpoint);
      try {
        await worker.ready;
        if (workerGeneration(input.deviceIdentifier) !== generation) {
          stopWorker(worker);
          return 'cancelled';
        }
        warmupFailures.delete(input.deviceIdentifier);
        rememberPersistentEndpoint(input.controllerHome, input.udid, endpoint);
        return 'ready';
      } catch (error) {
        lastError = error;
        stopWorker(worker);
      }
    }
    return 'failed';
  };

  const initialResult = await tryEndpoints(initialEndpoints);
  if (initialResult !== 'failed') return;

  let refreshedEndpointCount = 0;
  let novelEndpointCount = 0;
  if (cached?.length || persisted) {
    endpointCache.delete(input.udid);
    try {
      const refreshed = await discoverEndpoints(input.udid, true);
      refreshedEndpointCount = refreshed.length;
      const novel = novelEndpoints(initialEndpoints, refreshed);
      novelEndpointCount = novel.length;
      if (novel.length > 0) {
        const refreshedResult = await tryEndpoints(novel);
        if (refreshedResult !== 'failed') return;
      }
    } catch (error) {
      lastError = error;
    }
  } else {
    endpointCache.delete(input.udid);
  }

  throw new AssistantPluginError(
    'IOS_HID_INPUT_FAILED',
    lastError instanceof Error
      ? lastError.message
      : 'RemoteXPC HID input failed on all discovered trusted tunnel endpoints.',
    {
      retryable: true,
      details: {
        deviceIdentifier: input.deviceIdentifier,
        endpointCount: attemptedEndpointCount,
        initialEndpointCount: initialEndpoints.length,
        cacheRefreshAttempted: Boolean(cached?.length || persisted),
        persistentEndpointUsed: Boolean(persisted),
        refreshedEndpointCount,
        novelEndpointCount,
      },
    },
  );
}

export function prewarmRemoteXpcHid(
  input: Pick<RemoteXpcHidInput, 'controllerHome' | 'deviceIdentifier' | 'udid'>,
): Record<string, unknown> {
  if (testExecutor) return { backend: 'remote-xpc-hid', state: 'test', runnerOwned: false };
  lastControllerHomes.set(input.deviceIdentifier, input.controllerHome);
  const existingDaemon = readDaemonRecord(input.controllerHome, input.deviceIdentifier);
  if (existingDaemon && persistedEndpointActive(existingDaemon.host) !== false) {
    return { backend: 'remote-xpc-hid', state: 'ready', runnerOwned: false, reusedWorker: true };
  }
  const worker = workers.get(input.deviceIdentifier);
  if (worker?.readyState === 'ready')
    return { backend: 'remote-xpc-hid', state: 'ready', runnerOwned: false, reusedWorker: true };
  if (worker || warmups.has(input.deviceIdentifier))
    return { backend: 'remote-xpc-hid', state: 'warming', runnerOwned: false };
  if (!resolvePython(input.controllerHome, process.env)) {
    return { backend: 'remote-xpc-hid', state: 'unavailable', runnerOwned: false, reason: 'toolchain_missing' };
  }
  const generation = workerGeneration(input.deviceIdentifier);
  warmupFailures.delete(input.deviceIdentifier);
  let warmup!: Promise<void>;
  warmup = establishDaemon(input)
    .catch((error) => {
      if (workerGeneration(input.deviceIdentifier) === generation) {
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 1024);
        warmupFailures.set(input.deviceIdentifier, { generation, recordedAt: Date.now(), message });
      }
    })
    .then(() => undefined)
    .finally(() => {
      if (warmups.get(input.deviceIdentifier) === warmup) warmups.delete(input.deviceIdentifier);
    });
  warmups.set(input.deviceIdentifier, warmup);
  return { backend: 'remote-xpc-hid', state: 'warming_started', runnerOwned: false };
}

export async function awaitRemoteXpcHidPrewarm(
  input: Pick<RemoteXpcHidInput, 'controllerHome' | 'deviceIdentifier' | 'udid'>,
  budgetMs = 4_000,
): Promise<Record<string, unknown>> {
  const boundedBudgetMs = Math.max(0, Math.min(Math.round(budgetMs), 10_000));
  const initial = prewarmRemoteXpcHid(input);
  if (testExecutor) return { ...initial, waitMs: 0 };
  if (initial.state === 'ready' || initial.state === 'unavailable') return { ...initial, waitMs: 0 };
  const startedAt = performance.now();
  const current = workers.get(input.deviceIdentifier);
  const warmup = warmups.get(input.deviceIdentifier);
  const readiness = current ? current.ready.then(() => undefined).catch(() => undefined) : warmup;
  if (readiness && boundedBudgetMs > 0) {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        readiness,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, boundedBudgetMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  const waitMs = Math.round((performance.now() - startedAt) * 100) / 100;
  const daemon = readDaemonRecord(input.controllerHome, input.deviceIdentifier);
  const worker = workers.get(input.deviceIdentifier);
  if ((daemon && persistedEndpointActive(daemon.host) !== false) || worker?.readyState === 'ready') {
    return {
      backend: 'remote-xpc-hid',
      state: 'ready',
      runnerOwned: false,
      reusedWorker: initial.state === 'ready',
      waitMs,
    };
  }
  const failure = warmupFailures.get(input.deviceIdentifier);
  if (failure?.generation === workerGeneration(input.deviceIdentifier) && !warmups.has(input.deviceIdentifier)) {
    return {
      backend: 'remote-xpc-hid',
      state: 'failed',
      runnerOwned: false,
      waitMs,
      errorCode: 'IOS_HID_INPUT_NOT_SENT',
      phase: 'worker_warmup',
      reason: failure.message,
    };
  }
  return {
    backend: 'remote-xpc-hid',
    state: 'warming',
    runnerOwned: false,
    waitMs,
    readinessBudgetMs: boundedBudgetMs,
  };
}

function numberTiming(result: Record<string, unknown>, key: string): number | undefined {
  const timings = result.timings;
  if (!timings || typeof timings !== 'object' || Array.isArray(timings)) return undefined;
  const value = (timings as Record<string, unknown>)[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function buildWorkerPayload(input: RemoteXpcHidInput, id: string): Record<string, unknown> {
  const payload: Record<string, unknown> = { id, action: input.action };
  if (input.width !== undefined) payload.width = input.width;
  if (input.height !== undefined) payload.height = input.height;
  if (input.rotation !== undefined) payload.rotation = input.rotation;
  if (input.x !== undefined) payload.x = input.x;
  if (input.y !== undefined) payload.y = input.y;
  if (input.x2 !== undefined) payload.x2 = input.x2;
  if (input.y2 !== undefined) payload.y2 = input.y2;
  if (input.durationMs !== undefined) payload.durationMs = input.durationMs;
  if (input.textMode !== undefined) payload.textMode = input.textMode;
  if (input.replaceExisting !== undefined) payload.replaceExisting = input.replaceExisting;
  if (input.text !== undefined) payload.text = input.text;
  return payload;
}

function decodeDaemonResponseLine(
  line: string,
  requestWritten: boolean,
): { result?: Record<string, unknown>; error?: WorkerRequestError } {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return {
      error: new WorkerRequestError('RemoteXPC HID daemon returned invalid JSON.', {
        phase: 'daemon_response_decode',
        mutationDispatched: requestWritten ? undefined : false,
      }),
    };
  }
  if (parsed.ok === true && parsed.result && typeof parsed.result === 'object' && !Array.isArray(parsed.result)) {
    return { result: parsed.result as Record<string, unknown> };
  }
  const details =
    parsed.details && typeof parsed.details === 'object' && !Array.isArray(parsed.details)
      ? (parsed.details as Record<string, unknown>)
      : {};
  return {
    error: new WorkerRequestError(
      typeof parsed.error === 'string' ? parsed.error : 'RemoteXPC HID daemon request failed.',
      {
        phase: typeof details.phase === 'string' ? details.phase : undefined,
        mutationDispatched: typeof details.mutationDispatched === 'boolean' ? details.mutationDispatched : undefined,
      },
    ),
  };
}

function toHidFailureError(deviceIdentifier: string, error: unknown): AssistantPluginError {
  const workerError = error instanceof WorkerRequestError ? error : undefined;
  const mutationDispatched = workerError?.mutationDispatched;
  const message = error instanceof Error ? error.message : 'RemoteXPC HID input failed.';
  return new AssistantPluginError(
    mutationDispatched === false ? 'IOS_HID_INPUT_NOT_SENT' : 'IOS_HID_INPUT_FAILED',
    mutationDispatched === false ? `RemoteXPC input failed before any HID mutation was sent: ${message}` : message,
    {
      retryable: true,
      details: {
        deviceIdentifier,
        ...(workerError?.phase ? { phase: workerError.phase } : {}),
        ...(mutationDispatched === undefined ? {} : { mutationDispatched }),
      },
    },
  );
}

async function sendDaemonRequest(
  record: DaemonRecord,
  input: RemoteXpcHidInput,
): Promise<{ result: Record<string, unknown>; requestMs: number }> {
  const id = randomUUID();
  const payload = buildWorkerPayload(input, id);
  const requestStartedAt = performance.now();
  const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
    let settled = false;
    let connected = false;
    let requestWritten = false;
    let buffer = '';
    const socket = createConnection(record.socketPath);
    const finish = (error?: Error, value?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {}
      if (error) reject(error);
      else resolve(value!);
    };
    const timer = setTimeout(() => {
      finish(
        new WorkerRequestError(`RemoteXPC HID daemon request timed out after ${REQUEST_TIMEOUT_MS}ms.`, {
          phase: connected ? 'daemon_response_wait' : 'daemon_connect',
          mutationDispatched: requestWritten ? undefined : false,
        }),
      );
    }, REQUEST_TIMEOUT_MS);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      connected = true;
      socket.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (error) {
          finish(new WorkerRequestError(error.message, { phase: 'daemon_write', mutationDispatched: false }));
          return;
        }
        requestWritten = true;
      });
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      const decoded = decodeDaemonResponseLine(buffer.slice(0, newline), requestWritten);
      finish(decoded.error, decoded.result);
    });
    socket.on('error', (error) => {
      finish(
        new WorkerRequestError(error.message, {
          phase: connected ? 'daemon_transport' : 'daemon_connect',
          mutationDispatched: requestWritten ? undefined : false,
        }),
      );
    });
    socket.on('close', () => {
      if (!settled) {
        finish(
          new WorkerRequestError('RemoteXPC HID daemon closed connection before responding.', {
            phase: connected ? 'daemon_eof' : 'daemon_connect',
            mutationDispatched: requestWritten ? undefined : false,
          }),
        );
      }
    });
  });
  return {
    result,
    requestMs: Math.round((performance.now() - requestStartedAt) * 100) / 100,
  };
}

async function spawnDaemon(
  input: Pick<RemoteXpcHidInput, 'controllerHome' | 'deviceIdentifier'>,
  endpoint: RsdEndpoint,
): Promise<DaemonRecord> {
  const python = requirePythonExecutable(input.controllerHome);
  const { path: script, scriptHash } = materializeWorker(input.controllerHome);
  const socketPath = daemonSocketPath(input.controllerHome, input.deviceIdentifier);
  const readyFile = join(deviceInputRoot(input.controllerHome), `hid-ready-${randomUUID()}.json`);
  if (existsSync(socketPath)) {
    ignoreUnlinkIfMissing(socketPath, 'spawnDaemon.staleSocket');
  }
  const workerPath = dirname(python);
  const child = spawn(
    python,
    [
      '-u',
      script,
      '--host',
      endpoint.host,
      '--port',
      String(endpoint.port),
      '--expected-version',
      IOS_HID_TOOLCHAIN_VERSION,
      '--socket',
      socketPath,
      '--idle-seconds',
      String(WORKER_IDLE_SECONDS),
      '--ready-file',
      readyFile,
    ],
    {
      detached: true,
      stdio: 'ignore',
      env: {
        PATH: `${workerPath}:/usr/bin:/bin:/usr/sbin:/sbin`,
        ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
        ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
        PYTHONUNBUFFERED: '1',
        PYTHONDONTWRITEBYTECODE: '1',
      },
    },
  );
  child.unref();
  const pid = child.pid;
  if (!pid) {
    throw new Error('Failed to spawn RemoteXPC HID daemon process.');
  }

  const deadline = Date.now() + WORKER_STARTUP_MS;
  try {
    while (Date.now() < deadline) {
      if (existsSync(readyFile)) {
        const raw = JSON.parse(readFileSync(readyFile, 'utf8')) as Record<string, unknown>;
        if (raw.ready === true && existsSync(socketPath)) {
          const record: DaemonRecord = {
            schemaVersion: 1,
            pid: typeof raw.pid === 'number' && Number.isInteger(raw.pid) ? raw.pid : pid,
            scriptHash,
            host: endpoint.host,
            port: endpoint.port,
            socketPath,
            startedAt: Date.now(),
          };
          writeDaemonRecord(input.controllerHome, input.deviceIdentifier, record);
          return record;
        }
        const message = typeof raw.error === 'string' ? raw.error : 'RemoteXPC HID daemon failed during startup.';
        if (isToolchainStartupError(message)) {
          throw new AssistantPluginError(
            'IOS_HID_TOOLCHAIN_MISSING',
            `The Controller-owned pymobiledevice3 ${IOS_HID_TOOLCHAIN_VERSION} toolchain is unavailable or incompatible.`,
            {
              retryable: false,
              details: {
                expected: join(
                  input.controllerHome,
                  'toolchains',
                  `pymobiledevice3-${IOS_HID_TOOLCHAIN_VERSION}`,
                  'bin',
                  'python',
                ),
                reason: message,
              },
            },
          );
        }
        throw new Error(message);
      }
      if (!isProcessAlive(pid)) {
        if (existsSync(readyFile)) continue;
        throw new Error(`RemoteXPC HID daemon exited before reaching ready state (pid ${pid}).`);
      }
      await new Promise((resolve) => setTimeout(resolve, DAEMON_READY_POLL_MS));
    }
    ignoreSignalIfExited(pid, 'SIGTERM', 'spawnDaemon.timeout');
    throw new Error(`RemoteXPC HID daemon startup timed out after ${WORKER_STARTUP_MS}ms.`);
  } finally {
    ignoreUnlinkIfMissing(readyFile, 'spawnDaemon.readyFile');
  }
}

async function establishDaemon(
  input: Pick<RemoteXpcHidInput, 'controllerHome' | 'deviceIdentifier' | 'udid'>,
): Promise<{ record: DaemonRecord; startupMs: number }> {
  const startedAt = performance.now();
  const cached = cachedEndpoints(input.udid);
  let persisted = cached?.length ? undefined : readPersistentEndpoint(input.controllerHome, input.udid);
  if (persisted && persistedEndpointActive(persisted.host) === false) {
    invalidatePersistentEndpoint(input.controllerHome, input.udid);
    persisted = undefined;
  }
  const initialEndpoints = cached?.length
    ? cached
    : persisted
      ? [persisted]
      : await discoverEndpoints(input.udid, true);

  let lastError: unknown;
  let attemptedEndpointCount = 0;
  const tryEndpoints = async (endpoints: readonly RsdEndpoint[]): Promise<DaemonRecord | undefined> => {
    for (const endpoint of endpoints) {
      attemptedEndpointCount += 1;
      try {
        const record = await spawnDaemon(input, endpoint);
        rememberPersistentEndpoint(input.controllerHome, input.udid, endpoint);
        return record;
      } catch (error) {
        if (error instanceof AssistantPluginError && error.code === 'IOS_HID_TOOLCHAIN_MISSING') throw error;
        lastError = error;
      }
    }
    return undefined;
  };

  const initialRecord = await tryEndpoints(initialEndpoints);
  if (initialRecord) {
    return { record: initialRecord, startupMs: Math.round((performance.now() - startedAt) * 100) / 100 };
  }

  let refreshedEndpointCount = 0;
  let novelEndpointCount = 0;
  if (cached?.length || persisted) {
    endpointCache.delete(input.udid);
    invalidatePersistentEndpoint(input.controllerHome, input.udid);
    try {
      const refreshed = await discoverEndpoints(input.udid, true);
      refreshedEndpointCount = refreshed.length;
      const novel = novelEndpoints(initialEndpoints, refreshed);
      novelEndpointCount = novel.length;
      if (novel.length > 0) {
        const refreshedRecord = await tryEndpoints(novel);
        if (refreshedRecord) {
          return { record: refreshedRecord, startupMs: Math.round((performance.now() - startedAt) * 100) / 100 };
        }
      }
    } catch (error) {
      lastError = error;
    }
  } else {
    endpointCache.delete(input.udid);
  }

  throw new AssistantPluginError(
    'IOS_HID_INPUT_FAILED',
    lastError instanceof Error
      ? lastError.message
      : 'RemoteXPC HID input failed on all discovered trusted tunnel endpoints.',
    {
      retryable: true,
      details: {
        deviceIdentifier: input.deviceIdentifier,
        endpointCount: attemptedEndpointCount,
        initialEndpointCount: initialEndpoints.length,
        cacheRefreshAttempted: Boolean(cached?.length || persisted),
        persistentEndpointUsed: Boolean(persisted),
        refreshedEndpointCount,
        novelEndpointCount,
        mutationDispatched: false,
      },
    },
  );
}

async function executeDefault(input: RemoteXpcHidInput): Promise<RemoteXpcHidResult> {
  lastControllerHomes.set(input.deviceIdentifier, input.controllerHome);

  // Fast path: reuse an already-running Controller-owned UDS daemon across sidecar processes.
  const existing = readDaemonRecord(input.controllerHome, input.deviceIdentifier);
  if (existing && persistedEndpointActive(existing.host) !== false) {
    try {
      const response = await sendDaemonRequest(existing, input);
      return {
        backend: 'remote-xpc-hid',
        reusedWorker: true,
        endpoint: { host: existing.host, port: existing.port },
        result: response.result,
        timings: {
          workerStartupMs: 0,
          workerReadyMs: 0,
          requestMs: response.requestMs,
          hidMs: numberTiming(response.result, 'hidMs'),
        },
      };
    } catch (error) {
      cleanupDaemonRecord(input.controllerHome, input.deviceIdentifier, existing);
      const workerError = error instanceof WorkerRequestError ? error : undefined;
      if (workerError?.mutationDispatched !== false) throw toHidFailureError(input.deviceIdentifier, error);
      // Daemon was stale before any HID mutation was dispatched; fall through to cold start once.
    }
  } else if (existing) {
    cleanupDaemonRecord(input.controllerHome, input.deviceIdentifier, existing);
  }

  const established = await establishDaemon(input);
  try {
    const response = await sendDaemonRequest(established.record, input);
    return {
      backend: 'remote-xpc-hid',
      reusedWorker: false,
      endpoint: { host: established.record.host, port: established.record.port },
      result: response.result,
      timings: {
        workerStartupMs: established.startupMs,
        workerReadyMs: 0,
        requestMs: response.requestMs,
        hidMs: numberTiming(response.result, 'hidMs'),
      },
    };
  } catch (error) {
    cleanupDaemonRecord(input.controllerHome, input.deviceIdentifier, established.record);
    throw toHidFailureError(input.deviceIdentifier, error);
  }
}

async function sendRawDaemonPayload(
  socketPath: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ result: Record<string, unknown>; requestMs: number }> {
  const requestStartedAt = performance.now();
  const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
    let settled = false;
    let connected = false;
    let requestWritten = false;
    let buffer = '';
    const socket = createConnection(socketPath);
    const finish = (error?: Error, value?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {}
      if (error) reject(error);
      else resolve(value!);
    };
    const timer = setTimeout(() => {
      finish(
        new WorkerRequestError(`RemoteXPC daemon request timed out after ${timeoutMs}ms.`, {
          phase: connected ? 'daemon_response_wait' : 'daemon_connect',
          mutationDispatched: requestWritten ? undefined : false,
        }),
      );
    }, timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      connected = true;
      socket.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (error) {
          finish(new WorkerRequestError(error.message, { phase: 'daemon_write', mutationDispatched: false }));
          return;
        }
        requestWritten = true;
      });
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      const decoded = decodeDaemonResponseLine(buffer.slice(0, newline), requestWritten);
      finish(decoded.error, decoded.result);
    });
    socket.on('error', (error) => {
      finish(
        new WorkerRequestError(error.message, {
          phase: connected ? 'daemon_transport' : 'daemon_connect',
          mutationDispatched: requestWritten ? undefined : false,
        }),
      );
    });
    socket.on('close', () => {
      if (!settled) {
        finish(
          new WorkerRequestError('RemoteXPC daemon closed connection before responding.', {
            phase: connected ? 'daemon_eof' : 'daemon_connect',
            mutationDispatched: requestWritten ? undefined : false,
          }),
        );
      }
    });
  });
  return {
    result,
    requestMs: Math.round((performance.now() - requestStartedAt) * 100) / 100,
  };
}

/**
 * Fast-path screenshot over an already-warm UDS RemoteXPC daemon (DVT Screenshot channel).
 * Returns undefined if no live daemon is available or if DVT screenshot fails so callers
 * can fall back seamlessly to xcrun devicectl without breaking HID ownership.
 */
export async function tryRemoteXpcDaemonScreenshot(
  input: RemoteXpcScreenshotInput,
): Promise<RemoteXpcScreenshotResult | undefined> {
  if (testExecutor) return undefined;
  const existing = readDaemonRecord(input.controllerHome, input.deviceIdentifier);
  if (!existing || persistedEndpointActive(existing.host) === false) return undefined;
  try {
    const response = await sendRawDaemonPayload(
      existing.socketPath,
      { id: randomUUID(), action: 'screenshot', destination: input.destination },
      Math.min(Math.max(1_000, input.timeoutMs ?? 8_000), 20_000),
    );
    const bytes = typeof response.result.bytes === 'number' ? response.result.bytes : 0;
    if (bytes <= 0 || !existsSync(input.destination)) return undefined;
    return {
      backend: 'remote-xpc-dvt-screenshot',
      reusedWorker: true,
      endpoint: { host: existing.host, port: existing.port },
      bytes,
      requestMs: response.requestMs,
      captureMs: numberTiming(response.result, 'captureMs'),
    };
  } catch {
    return undefined;
  }
}

export async function executeRemoteXpcHidInput(input: RemoteXpcHidInput): Promise<RemoteXpcHidResult> {
  validateInput(input);
  return testExecutor ? await testExecutor(input) : await executeDefault(input);
}
