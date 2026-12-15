import { randomUUID } from 'crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';

const CONTROLLER_SCOPE_REPO_ID = '__controller__';

export function sanitizeScheduleFileComponent(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
}

export function schedulerSystemRoot(controllerHome: string): string {
  return join(resolve(controllerHome), 'system');
}

export function schedulerRepositoryRoot(controllerHome: string, repoId: string): string {
  return repoId === CONTROLLER_SCOPE_REPO_ID
    ? schedulerSystemRoot(controllerHome)
    : join(resolve(controllerHome), 'repositories', repoId);
}

export function readScheduleJsonFile<T>(path: string, fallback?: T): T {
  const hasFallback = arguments.length >= 2;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (error) {
    if (hasFallback) return fallback as T;
    throw error;
  }
}

export function writeScheduleJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function appendScheduleJsonLine(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, 'a');
    writeFileSync(descriptor, `${JSON.stringify(value)}\n`, 'utf8');
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

interface ScheduleGlobalLockRecord {
  scope: 'global';
  resource: string;
  lockId: string;
  owner: string;
  pid: number;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt?: string;
  path: string;
}

function scheduleGlobalLockPath(controllerHome: string, resource: string): string {
  return join(resolve(controllerHome), 'locks', 'global', `${sanitizeScheduleFileComponent(resource)}.lock.json`);
}

function lockRecordExpired(record: ScheduleGlobalLockRecord): boolean {
  return Boolean(record.expiresAt && Date.parse(record.expiresAt) <= Date.now());
}

function lockPidAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readRawLockRecord(path: string): ScheduleGlobalLockRecord | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as ScheduleGlobalLockRecord;
  } catch {
    return undefined;
  }
}

function reapStaleScheduleLock(path: string, observed: ScheduleGlobalLockRecord): void {
  const guardPath = `${path}.reap-${sanitizeScheduleFileComponent(observed.lockId)}.guard`;
  let guardFd: number | undefined;
  try {
    guardFd = openSync(guardPath, 'wx');
  } catch {
    return;
  }
  try {
    const current = readRawLockRecord(path);
    if (!current || current.lockId !== observed.lockId) return;
    if (!lockRecordExpired(current) && lockPidAlive(current.pid)) return;
    rmSync(path, { force: true });
  } finally {
    if (guardFd !== undefined) closeSync(guardFd);
    rmSync(guardPath, { force: true });
  }
}

function readActiveScheduleLock(path: string): ScheduleGlobalLockRecord | undefined {
  const record = readRawLockRecord(path);
  if (!record) return undefined;
  if (lockRecordExpired(record) || !lockPidAlive(record.pid)) {
    reapStaleScheduleLock(path, record);
    return undefined;
  }
  return record;
}

export function withScheduleGlobalLock<T>(
  controllerHome: string,
  resource: string,
  owner: string,
  operation: () => T,
  ttlMs = 10_000,
): T {
  const path = scheduleGlobalLockPath(controllerHome, resource);
  mkdirSync(dirname(path), { recursive: true });
  const existing = readActiveScheduleLock(path);
  if (existing) {
    throw new Error(`LOCK_HELD: ${existing.lockId} by ${existing.owner} pid=${existing.pid}; requestedBy=${owner}`);
  }
  const acquiredAt = new Date().toISOString();
  const record: ScheduleGlobalLockRecord = {
    scope: 'global',
    resource,
    lockId: `global:${resource}:${Date.now()}:${process.pid}`,
    owner,
    pid: process.pid,
    acquiredAt,
    heartbeatAt: acquiredAt,
    expiresAt: ttlMs ? new Date(Date.now() + ttlMs).toISOString() : undefined,
    path,
  };
  let fd: number | undefined;
  try {
    fd = openSync(path, 'wx');
    writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  } catch {
    const current = readActiveScheduleLock(path);
    const detail = current ? `${current.lockId} by ${current.owner} pid=${current.pid}` : path;
    throw new Error(`LOCK_HELD: ${detail}; requestedBy=${owner}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  try {
    return operation();
  } finally {
    const current = readActiveScheduleLock(path);
    if (current && current.lockId === record.lockId) {
      rmSync(path, { force: true });
    }
  }
}

export interface ScheduleRuntimeEventInput {
  eventType: string;
  repoId: string;
  entityType: 'schedule' | 'occurrence' | 'schedule-decision';
  entityId: string;
  correlationId?: string;
  causationId?: string;
  requestId: string;
  revision: number;
  data?: Record<string, unknown>;
}

export type ScheduleRuntimeEventSink = (controllerHome: string, input: ScheduleRuntimeEventInput) => void;

let customEventSink: ScheduleRuntimeEventSink | undefined;

export function setScheduleRuntimeEventSink(sink: ScheduleRuntimeEventSink | undefined): void {
  customEventSink = sink;
}

export function appendScheduleRuntimeEvent(controllerHome: string, input: ScheduleRuntimeEventInput): void {
  if (customEventSink) {
    customEventSink(controllerHome, input);
    return;
  }
  const event = {
    schemaVersion: 1 as const,
    eventId: `EVT-${Date.now()}-${randomUUID().slice(0, 8)}`,
    occurredAt: new Date().toISOString(),
    ...input,
  };
  const ledgerPath = join(schedulerRepositoryRoot(controllerHome, input.repoId), 'events', 'ledger.jsonl');
  appendScheduleJsonLine(ledgerPath, event);
}
