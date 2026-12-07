import { createHash, randomUUID } from 'crypto';
import {
  readControlPlaneRecord,
  writeControlPlaneRecord,
  type ControlPlaneRecord,
} from '../control-plane/persistence/sqlite-store';

const PAIRING_NAMESPACE = 'mobile_device_pairing';
const COMMAND_NAMESPACE = 'mobile_command_receipt';

export type MobileTransportKind = 'lan_paired' | 'private_network' | 'public_cloud';
export type MobilePermissionScope = 'read_projections' | 'delegate_bot' | 'approve_execution' | 'control_run';

export interface MobileDevicePairing {
  schemaVersion: 1;
  deviceId: string;
  deviceName: string;
  transport: 'lan_paired' | 'private_network';
  scopes: MobilePermissionScope[];
  tokenHash: string;
  phoneStoresHostSecrets: false;
  revokedAt?: string;
  revokeReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MobileCommandReceipt {
  schemaVersion: 1;
  commandId: string;
  deviceId: string;
  action: 'delegate_bot' | 'approve' | 'pause' | 'resume' | 'cancel';
  targetKind: 'project' | 'requirement' | 'plan' | 'task';
  targetId: string;
  expectedRevision: number;
  payloadDigest: string;
  status: 'accepted' | 'rejected';
  recordedAt: string;
}

export interface MobileReconnectSnapshot {
  schemaVersion: 1;
  macHostReachable: boolean;
  hostStatus: 'online' | 'unreachable_offline';
  authorizedWorkContinuesOnMac: true;
  cursor: string;
  observedAt: string;
  stale: boolean;
  activeRunCount: number;
  inboxCount: number;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function pairMobileDevice(input: {
  controllerHome: string;
  deviceId?: string;
  deviceName: string;
  transport: MobileTransportKind;
  scopes: MobilePermissionScope[];
  pairingSecret: string;
}): ControlPlaneRecord<MobileDevicePairing> {
  if (input.transport === 'public_cloud') {
    throw new Error('MOBILE_PUBLIC_CLOUD_TRANSPORT_DISALLOWED');
  }
  if (!input.pairingSecret?.trim()) {
    throw new Error('MOBILE_PAIRING_SECRET_REQUIRED');
  }
  const deviceId = input.deviceId?.trim() || `ios_${randomUUID().replaceAll('-', '')}`;
  const existing = readControlPlaneRecord<MobileDevicePairing>(
    input.controllerHome,
    PAIRING_NAMESPACE,
    'devices',
    deviceId,
  );
  if (existing && !existing.value.revokedAt) {
    throw new Error(`MOBILE_DEVICE_ALREADY_PAIRED: ${deviceId}`);
  }
  const now = new Date().toISOString();
  const value: MobileDevicePairing = {
    schemaVersion: 1,
    deviceId,
    deviceName: input.deviceName.trim(),
    transport: input.transport,
    scopes: [...new Set(input.scopes)],
    tokenHash: sha256(input.pairingSecret),
    phoneStoresHostSecrets: false,
    createdAt: now,
    updatedAt: now,
  };
  return writeControlPlaneRecord(input.controllerHome, {
    namespace: PAIRING_NAMESPACE,
    scope: 'devices',
    key: deviceId,
    schemaVersion: 1,
    value,
    action: 'mobile_device_paired',
    expectedRevision: existing?.revision ?? null,
  });
}

export function revokeMobileDevice(
  controllerHome: string,
  deviceId: string,
  reason = 'revoked_by_user',
): ControlPlaneRecord<MobileDevicePairing> {
  const existing = readControlPlaneRecord<MobileDevicePairing>(
    controllerHome,
    PAIRING_NAMESPACE,
    'devices',
    deviceId,
  );
  if (!existing) throw new Error(`MOBILE_DEVICE_NOT_FOUND: ${deviceId}`);
  const now = new Date().toISOString();
  return writeControlPlaneRecord(controllerHome, {
    namespace: PAIRING_NAMESPACE,
    scope: 'devices',
    key: deviceId,
    schemaVersion: 1,
    value: {
      ...existing.value,
      revokedAt: now,
      revokeReason: reason,
      updatedAt: now,
    },
    action: 'mobile_device_revoked',
    expectedRevision: existing.revision,
  });
}

export function verifyMobileDeviceAccess(input: {
  controllerHome: string;
  deviceId: string;
  pairingSecret: string;
  requiredScope: MobilePermissionScope;
}): MobileDevicePairing {
  const existing = readControlPlaneRecord<MobileDevicePairing>(
    input.controllerHome,
    PAIRING_NAMESPACE,
    'devices',
    input.deviceId,
  );
  if (!existing) throw new Error(`MOBILE_DEVICE_NOT_FOUND: ${input.deviceId}`);
  const pairing = existing.value;
  if (pairing.revokedAt) throw new Error(`MOBILE_DEVICE_REVOKED: ${input.deviceId}`);
  if (pairing.tokenHash !== sha256(input.pairingSecret)) {
    throw new Error('MOBILE_DEVICE_AUTH_FAILED');
  }
  if (!pairing.scopes.includes(input.requiredScope)) {
    throw new Error(`MOBILE_DEVICE_SCOPE_DENIED: ${input.requiredScope}`);
  }
  return pairing;
}

export function submitMobileCommand(input: {
  controllerHome: string;
  deviceId: string;
  pairingSecret: string;
  commandId: string;
  action: MobileCommandReceipt['action'];
  targetKind: MobileCommandReceipt['targetKind'];
  targetId: string;
  expectedRevision: number;
  currentRevision: number;
}): { receipt: MobileCommandReceipt; deduplicated: boolean } {
  const requiredScope: MobilePermissionScope =
    input.action === 'delegate_bot'
      ? 'delegate_bot'
      : input.action === 'approve'
        ? 'approve_execution'
        : 'control_run';
  verifyMobileDeviceAccess({
    controllerHome: input.controllerHome,
    deviceId: input.deviceId,
    pairingSecret: input.pairingSecret,
    requiredScope,
  });

  const payloadDigest = sha256(
    JSON.stringify({
      deviceId: input.deviceId,
      action: input.action,
      targetKind: input.targetKind,
      targetId: input.targetId,
      expectedRevision: input.expectedRevision,
    }),
  );
  const existing = readControlPlaneRecord<MobileCommandReceipt>(
    input.controllerHome,
    COMMAND_NAMESPACE,
    input.deviceId,
    input.commandId,
  );
  if (existing) {
    if (existing.value.payloadDigest !== payloadDigest) {
      throw new Error(`MOBILE_COMMAND_IDEMPOTENCY_CONFLICT: ${input.commandId}`);
    }
    return { receipt: existing.value, deduplicated: true };
  }

  if (input.expectedRevision !== input.currentRevision) {
    throw new Error(`MOBILE_STALE_REVISION: expected=${input.expectedRevision},current=${input.currentRevision}`);
  }

  const receipt: MobileCommandReceipt = {
    schemaVersion: 1,
    commandId: input.commandId,
    deviceId: input.deviceId,
    action: input.action,
    targetKind: input.targetKind,
    targetId: input.targetId,
    expectedRevision: input.expectedRevision,
    payloadDigest,
    status: 'accepted',
    recordedAt: new Date().toISOString(),
  };

  writeControlPlaneRecord(input.controllerHome, {
    namespace: COMMAND_NAMESPACE,
    scope: input.deviceId,
    key: input.commandId,
    schemaVersion: 1,
    value: receipt,
    action: 'mobile_command_accepted',
    expectedRevision: null,
  });

  return { receipt, deduplicated: false };
}

export function buildMobileReconnectSnapshot(input: {
  macHostReachable: boolean;
  cursor: string;
  observedAt: string;
  nowMs?: number;
  staleAfterMs?: number;
  activeRunCount: number;
  inboxCount: number;
}): MobileReconnectSnapshot {
  const nowMs = input.nowMs ?? Date.now();
  const observedMs = Date.parse(input.observedAt);
  const staleAfterMs = input.staleAfterMs ?? 60_000;
  const stale = !input.macHostReachable || !Number.isFinite(observedMs) || nowMs - observedMs > staleAfterMs;
  return {
    schemaVersion: 1,
    macHostReachable: input.macHostReachable,
    hostStatus: input.macHostReachable ? 'online' : 'unreachable_offline',
    authorizedWorkContinuesOnMac: true,
    cursor: input.cursor,
    observedAt: input.observedAt,
    stale,
    activeRunCount: input.activeRunCount,
    inboxCount: input.inboxCount,
  };
}
