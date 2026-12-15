import { randomUUID } from 'crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import * as os from 'os';
import { dirname, join, resolve } from 'path';
import type { SetupPlatformSnapshot, SetupProfile } from './setup-profile';

export type SetupSessionStatus = 'open' | 'blocked' | 'ready' | 'closed';

export interface SetupSessionActionSummary {
  id: string;
  reason: string;
  risk: string;
}

export interface SetupSessionBootstrapActionSummary {
  id: string;
  owner: string;
}

export interface SetupSessionSnapshot {
  schemaVersion: 1;
  sessionId: string;
  status: SetupSessionStatus;
  nextAction?: SetupSessionActionSummary;
  bootstrap?: {
    actions: SetupSessionBootstrapActionSummary[];
  };
}

export interface OpenSetupSessionPortOptions {
  setupRoot?: string;
  env?: NodeJS.ProcessEnv;
  controllerHome?: string;
  profile?: SetupProfile;
  platform?: SetupPlatformSnapshot;
}

export type SetupSessionOpener = (options: OpenSetupSessionPortOptions) => SetupSessionSnapshot;

let registeredSetupSessionOpener: SetupSessionOpener | undefined;

export function registerSetupSessionOpener(opener: SetupSessionOpener): void {
  registeredSetupSessionOpener = opener;
}

function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME || env.USERPROFILE || os.homedir();
}

export function setupSessionSnapshotPath(options: Pick<OpenSetupSessionPortOptions, 'setupRoot' | 'env'> = {}): string {
  const root = options.setupRoot
    ? resolve(options.setupRoot)
    : resolve(options.env?.FORGE_SETUP_HOME ?? join(homeDir(options.env), '.forge'));
  return join(root, 'setup', 'session.json');
}

export function readSetupSessionSnapshot(
  options: Pick<OpenSetupSessionPortOptions, 'setupRoot' | 'env'> = {},
): SetupSessionSnapshot | undefined {
  const path = setupSessionSnapshotPath(options);
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as SetupSessionSnapshot;
    return value.schemaVersion === 1 && typeof value.sessionId === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

export function openSetupSessionViaPort(options: OpenSetupSessionPortOptions = {}): SetupSessionSnapshot {
  if (registeredSetupSessionOpener) {
    return registeredSetupSessionOpener(options);
  }
  const path = setupSessionSnapshotPath(options);
  const previous = readSetupSessionSnapshot(options);
  const now = new Date().toISOString();
  const reuse = previous && previous.status !== 'closed';
  const snapshot = {
    schemaVersion: 1 as const,
    sessionId: reuse ? previous.sessionId : randomUUID(),
    status: 'open' as const,
    target: 'none',
    checkUpdates: false,
    ...(options.profile ? { profile: options.profile } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    createdAt: now,
    updatedAt: now,
    lastReport: {
      version: 1,
      status: 'ok',
      target: 'none',
      checkUpdates: false,
      summary: { ok: 1, warn: 0, fail: 0, na: 0, needs_agent: 0 },
      checks: [],
      agent_actions: [],
    },
  };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, path);
  return snapshot;
}
