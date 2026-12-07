import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildMobileReconnectSnapshot,
  pairMobileDevice,
  revokeMobileDevice,
  submitMobileCommand,
  verifyMobileDeviceAccess,
} from '../../src/runtime/projections/mobile-client-protocol';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-651-mobile-'));
  dirs.push(dir);
  return dir;
}

describe('Forge iOS Client M0 Protocol & Recovery (#651)', () => {
  test('enforces LAN/private-network pairing, least privilege, no host secrets, and instant revocation', () => {
    const home = tempHome();

    expect(() =>
      pairMobileDevice({
        controllerHome: home,
        deviceName: 'iPhone 16',
        transport: 'public_cloud',
        scopes: ['read_projections'],
        pairingSecret: 'sec_123',
      }),
    ).toThrow(/MOBILE_PUBLIC_CLOUD_TRANSPORT_DISALLOWED/);

    const paired = pairMobileDevice({
      controllerHome: home,
      deviceId: 'ios_dev_1',
      deviceName: 'iPhone 16',
      transport: 'lan_paired',
      scopes: ['read_projections', 'delegate_bot'],
      pairingSecret: 'sec_123',
    });
    expect(paired.value.phoneStoresHostSecrets).toBe(false);

    expect(() =>
      verifyMobileDeviceAccess({
        controllerHome: home,
        deviceId: 'ios_dev_1',
        pairingSecret: 'sec_123',
        requiredScope: 'approve_execution',
      }),
    ).toThrow(/MOBILE_DEVICE_SCOPE_DENIED/);

    revokeMobileDevice(home, 'ios_dev_1', 'lost_device');
    expect(() =>
      verifyMobileDeviceAccess({
        controllerHome: home,
        deviceId: 'ios_dev_1',
        pairingSecret: 'sec_123',
        requiredScope: 'read_projections',
      }),
    ).toThrow(/MOBILE_DEVICE_REVOKED/);
  });

  test('reconciles idempotent commands, rejects stale revisions, and models unreachable Mac reconnect snapshots', () => {
    const home = tempHome();
    pairMobileDevice({
      controllerHome: home,
      deviceId: 'ios_dev_2',
      deviceName: 'iPhone Pro',
      transport: 'private_network',
      scopes: ['read_projections', 'approve_execution', 'control_run'],
      pairingSecret: 'sec_456',
    });

    const first = submitMobileCommand({
      controllerHome: home,
      deviceId: 'ios_dev_2',
      pairingSecret: 'sec_456',
      commandId: 'cmd_approve_1',
      action: 'approve',
      targetKind: 'requirement',
      targetId: 'req_1',
      expectedRevision: 3,
      currentRevision: 3,
    });
    expect(first.deduplicated).toBe(false);
    expect(first.receipt.status).toBe('accepted');

    const replay = submitMobileCommand({
      controllerHome: home,
      deviceId: 'ios_dev_2',
      pairingSecret: 'sec_456',
      commandId: 'cmd_approve_1',
      action: 'approve',
      targetKind: 'requirement',
      targetId: 'req_1',
      expectedRevision: 3,
      currentRevision: 3,
    });
    expect(replay.deduplicated).toBe(true);

    expect(() =>
      submitMobileCommand({
        controllerHome: home,
        deviceId: 'ios_dev_2',
        pairingSecret: 'sec_456',
        commandId: 'cmd_approve_1',
        action: 'cancel',
        targetKind: 'requirement',
        targetId: 'req_1',
        expectedRevision: 3,
        currentRevision: 3,
      }),
    ).toThrow(/MOBILE_COMMAND_IDEMPOTENCY_CONFLICT/);

    expect(() =>
      submitMobileCommand({
        controllerHome: home,
        deviceId: 'ios_dev_2',
        pairingSecret: 'sec_456',
        commandId: 'cmd_pause_2',
        action: 'pause',
        targetKind: 'requirement',
        targetId: 'req_1',
        expectedRevision: 2,
        currentRevision: 3,
      }),
    ).toThrow(/MOBILE_STALE_REVISION/);

    const offline = buildMobileReconnectSnapshot({
      macHostReachable: false,
      cursor: 'cur_99',
      observedAt: '2026-12-07T08:00:00.000Z',
      nowMs: Date.parse('2026-12-07T08:00:05.000Z'),
      activeRunCount: 2,
      inboxCount: 1,
    });
    expect(offline.hostStatus).toBe('unreachable_offline');
    expect(offline.stale).toBe(true);
    expect(offline.authorizedWorkContinuesOnMac).toBe(true);
  });
});
