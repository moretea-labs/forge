import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { loadRecoveryConfig, verifyStableRuntime, type RecoveryConfig } from './core';
import {
  containedPath,
  defaultUserControllerHomeForMigration,
  operationPaths,
  readRequest,
  runLinuxControllerHomeMigrationRequest,
  scheduleLinuxControllerHomeMigration,
  type LinuxControllerHomeMigrationReceipt,
  type LinuxControllerHomeMigrationRequest,
  type StoppedControllerHomeAuthorityRelocation,
} from './controller-home-migration';

export interface RecoveryControllerHomeMigrationScheduleInput {
  requestId: string;
  canonicalSourceRoot: string;
  expectedSourceRevision: string;
}

export interface RecoveryControllerHomeMigrationScheduleResult {
  status: 'scheduled' | 'already_migrated';
  requestId: string;
  sourceHome: string;
  destinationHome: string;
  unitName?: string;
  canonicalSourceRoot: string;
  expectedSourceRevision: string;
}

export interface RecoveryControllerHomeMigrationWorkerResult {
  ok: boolean;
  requestId: string;
  sourceHome: string;
  destinationHome: string;
  canonicalSourceRoot: string;
  expectedSourceRevision: string;
  relocation?: StoppedControllerHomeAuthorityRelocation;
  verification?: Awaited<ReturnType<typeof verifyStableRuntime>>;
  rollback?: { attempted: boolean; succeeded: boolean; errors: string[] };
  transaction?: LinuxControllerHomeMigrationReceipt;
}

function boundedCompatibilityRequestId(value: string): string {
  const requestId = value.trim();
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(requestId)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
  return requestId;
}

function compatibilityGitOutput(root: string, args: string[]): string {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 30_000, maxBuffer: 512 * 1024 });
  if (result.status !== 0)
    throw new Error(
      `RECOVERY_CONTROLLER_HOME_MIGRATION_SOURCE_GIT_FAILED: ${(result.stderr || result.stdout || '').trim()}`,
    );
  return result.stdout.trim();
}

export function validateRecoveryControllerHomeMigrationSource(
  canonicalSourceRootInput: string,
  expectedSourceRevisionInput: string,
): { canonicalSourceRoot: string; sourceRevision: string } {
  const canonicalSourceRoot = resolve(canonicalSourceRootInput);
  const expectedSourceRevision = expectedSourceRevisionInput.trim();
  if (!expectedSourceRevision) throw new Error('RECOVERY_CONTROLLER_HOME_MIGRATION_SOURCE_REVISION_REQUIRED');
  const managedRoot = resolve(homedir(), '.forge', 'managed-worktrees');
  if (containedPath(canonicalSourceRoot, managedRoot) && canonicalSourceRoot !== managedRoot) {
    throw new Error('RECOVERY_CONTROLLER_HOME_MIGRATION_MANAGED_WORKTREE_SOURCE_FORBIDDEN');
  }
  const topLevel = resolve(compatibilityGitOutput(canonicalSourceRoot, ['rev-parse', '--show-toplevel']));
  if (topLevel !== canonicalSourceRoot) throw new Error('RECOVERY_CONTROLLER_HOME_MIGRATION_CANONICAL_SOURCE_REQUIRED');
  const sourceRevision = compatibilityGitOutput(canonicalSourceRoot, ['rev-parse', 'HEAD']);
  if (sourceRevision !== expectedSourceRevision) {
    throw new Error(
      `RECOVERY_CONTROLLER_HOME_MIGRATION_SOURCE_REVISION_MISMATCH: expected=${expectedSourceRevision} actual=${sourceRevision}`,
    );
  }
  if (compatibilityGitOutput(canonicalSourceRoot, ['status', '--porcelain=v1'])) {
    throw new Error('RECOVERY_CONTROLLER_HOME_MIGRATION_SOURCE_DIRTY');
  }
  const packagePath = join(canonicalSourceRoot, 'package.json');
  if (!existsSync(packagePath)) throw new Error('RECOVERY_CONTROLLER_HOME_MIGRATION_FORGE_SOURCE_REQUIRED');
  const packageJson = JSON.parse(readFileSync(packagePath, 'utf8')) as { name?: unknown };
  if (packageJson.name !== '@moretea-labs/forge')
    throw new Error('RECOVERY_CONTROLLER_HOME_MIGRATION_FORGE_SOURCE_REQUIRED');
  return { canonicalSourceRoot, sourceRevision };
}

function compatibilityMigrationToken(requestId: string): string {
  return createHash('sha256').update(requestId).digest('hex').slice(0, 16);
}

function compatibilityOperationId(requestId: string): string {
  return `controller-home-${compatibilityMigrationToken(requestId)}`;
}

function compatibilityTransactionPaths(destinationHome: string, requestId: string) {
  return operationPaths(destinationHome, compatibilityOperationId(requestId));
}

function assertCompatibilityTransactionSource(
  request: LinuxControllerHomeMigrationRequest,
  source: { canonicalSourceRoot: string; sourceRevision: string },
): void {
  const repositoryRoot = request.runtimeConfig.repositoryRoot?.trim();
  if (!repositoryRoot || resolve(repositoryRoot) !== source.canonicalSourceRoot) {
    throw new Error('RECOVERY_CONTROLLER_HOME_MIGRATION_SOURCE_AUTHORITY_MISMATCH');
  }
}

export function scheduleRecoveryControllerHomeMigration(
  config: RecoveryConfig,
  input: RecoveryControllerHomeMigrationScheduleInput,
  dependencies: { platform?: NodeJS.Platform; recoveryExecutable?: string } = {},
): RecoveryControllerHomeMigrationScheduleResult {
  const platform = dependencies.platform ?? process.platform;
  if (platform !== 'linux') throw new Error('RECOVERY_CONTROLLER_HOME_MIGRATION_LINUX_ONLY');
  const requestId = boundedCompatibilityRequestId(input.requestId);
  const sourceHome = resolve(config.controllerHome);
  const destinationHome = defaultUserControllerHomeForMigration();
  const source = validateRecoveryControllerHomeMigrationSource(input.canonicalSourceRoot, input.expectedSourceRevision);
  if (sourceHome === destinationHome) {
    return {
      status: 'already_migrated',
      requestId,
      sourceHome,
      destinationHome,
      canonicalSourceRoot: source.canonicalSourceRoot,
      expectedSourceRevision: source.sourceRevision,
    };
  }
  const existingPath = compatibilityTransactionPaths(destinationHome, requestId).requestPath;
  if (existsSync(existingPath)) {
    const existing = readRequest(existingPath);
    assertCompatibilityTransactionSource(existing, source);
    return {
      status: 'scheduled',
      requestId,
      sourceHome,
      destinationHome,
      unitName: existing.workerUnit,
      canonicalSourceRoot: source.canonicalSourceRoot,
      expectedSourceRevision: source.sourceRevision,
    };
  }
  const token = compatibilityMigrationToken(requestId);
  const scheduled = scheduleLinuxControllerHomeMigration(
    { sourceHome, destinationHome, archiveSuffix: `recovery-${token}` },
    { platform, uuid: () => token },
  );
  assertCompatibilityTransactionSource(scheduled.request, source);
  return {
    status: 'scheduled',
    requestId,
    sourceHome,
    destinationHome,
    unitName: scheduled.request.workerUnit,
    canonicalSourceRoot: source.canonicalSourceRoot,
    expectedSourceRevision: source.sourceRevision,
  };
}

export async function runRecoveryControllerHomeMigrationWorker(
  config: RecoveryConfig,
  input: RecoveryControllerHomeMigrationScheduleInput,
  dependencies: { platform?: NodeJS.Platform; startupDelayMs?: number } = {},
): Promise<RecoveryControllerHomeMigrationWorkerResult> {
  const platform = dependencies.platform ?? process.platform;
  if (platform !== 'linux') throw new Error('RECOVERY_CONTROLLER_HOME_MIGRATION_LINUX_ONLY');
  const requestId = boundedCompatibilityRequestId(input.requestId);
  const sourceHome = resolve(config.controllerHome);
  const destinationHome = defaultUserControllerHomeForMigration();
  const source = validateRecoveryControllerHomeMigrationSource(input.canonicalSourceRoot, input.expectedSourceRevision);
  if (sourceHome === destinationHome) {
    const verification = await verifyStableRuntime(config);
    return {
      ok: verification.ok,
      requestId,
      sourceHome,
      destinationHome,
      canonicalSourceRoot: source.canonicalSourceRoot,
      expectedSourceRevision: source.sourceRevision,
      verification,
    };
  }
  const paths = compatibilityTransactionPaths(destinationHome, requestId);
  if (!existsSync(paths.requestPath)) {
    const token = compatibilityMigrationToken(requestId);
    const prepared = scheduleLinuxControllerHomeMigration(
      { sourceHome, destinationHome, archiveSuffix: `recovery-${token}` },
      { platform, uuid: () => token, spawnWorker: () => undefined },
    );
    assertCompatibilityTransactionSource(prepared.request, source);
  } else {
    assertCompatibilityTransactionSource(readRequest(paths.requestPath), source);
  }
  await new Promise((resolveDelay) => setTimeout(resolveDelay, dependencies.startupDelayMs ?? 1_500));
  const transaction = await runLinuxControllerHomeMigrationRequest(paths.requestPath, { platform });
  const ok = transaction.status === 'committed';
  const verificationHome = ok ? destinationHome : transaction.status === 'rolled_back' ? sourceHome : undefined;
  const verification = verificationHome ? await verifyStableRuntime(loadRecoveryConfig(verificationHome)) : undefined;
  return {
    ok,
    requestId,
    sourceHome,
    destinationHome,
    canonicalSourceRoot: source.canonicalSourceRoot,
    expectedSourceRevision: source.sourceRevision,
    ...(transaction.relocation ? { relocation: transaction.relocation } : {}),
    ...(verification ? { verification } : {}),
    rollback: {
      attempted: transaction.status === 'rolled_back' || Boolean(transaction.rollbackError),
      succeeded: transaction.status === 'rolled_back',
      errors: transaction.rollbackError ? [transaction.rollbackError] : [],
    },
    transaction,
  };
}
