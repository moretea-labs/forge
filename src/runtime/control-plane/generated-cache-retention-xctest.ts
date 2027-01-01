import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface XCTestDeviceCleanupReport {
  attempted: boolean;
  removedDevices: number;
  skippedReason?: string;
  error?: string;
}

/**
 * XCTest's private device set is separate from the user's normal CoreSimulator
 * devices. When Forge is idle, delete only that dedicated set through simctl so
 * XCTest clones cannot accumulate indefinitely. Never rm the device set.
 */
export function cleanupIdleXCTestDevices(
  controllerHome: string,
  collectProcessCommands: () => string[] | undefined,
): XCTestDeviceCleanupReport {
  if (process.platform !== 'darwin') return { attempted: false, removedDevices: 0, skippedReason: 'not_darwin' };
  const normalizedControllerHome = resolve(controllerHome).replace(/\\/g, '/');
  if (!normalizedControllerHome.includes('/.forge/controller')) {
    return { attempted: false, removedDevices: 0, skippedReason: 'nonstandard_controller_home' };
  }
  const deviceSet = join(homedir(), 'Library', 'Developer', 'XCTestDevices');
  if (!existsSync(deviceSet)) return { attempted: false, removedDevices: 0, skippedReason: 'device_set_missing' };
  let deviceDirectories = 0;
  try {
    deviceDirectories = readdirSync(deviceSet, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
  } catch (error) {
    return { attempted: false, removedDevices: 0, error: error instanceof Error ? error.message : String(error) };
  }
  if (deviceDirectories <= 4) return { attempted: false, removedDevices: 0, skippedReason: 'below_cleanup_threshold' };

  const commands = collectProcessCommands();
  if (commands === undefined)
    return { attempted: false, removedDevices: 0, skippedReason: 'process_inventory_unavailable' };
  if (commands.some((command) => /(?:^|\/)(?:xcodebuild|xctest|swiftc)(?:\s|$)/.test(command))) {
    return { attempted: false, removedDevices: 0, skippedReason: 'active_xcode_process' };
  }
  try {
    const listed = execFileSync('xcrun', ['simctl', '--set', deviceSet, 'list', 'devices', '--json'], {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const parsed = JSON.parse(listed) as { devices?: Record<string, Array<{ state?: string }>> };
    const devices = Object.values(parsed.devices ?? {}).flat();
    if (devices.some((device) => device.state === 'Booted')) {
      return { attempted: false, removedDevices: 0, skippedReason: 'booted_xctest_device' };
    }
    execFileSync('xcrun', ['simctl', '--set', deviceSet, 'shutdown', 'all'], { timeout: 15_000, stdio: 'ignore' });
    execFileSync('xcrun', ['simctl', '--set', deviceSet, 'delete', 'all'], { timeout: 30_000, stdio: 'ignore' });
    return { attempted: true, removedDevices: devices.length };
  } catch (error) {
    return { attempted: true, removedDevices: 0, error: error instanceof Error ? error.message : String(error) };
  }
}
