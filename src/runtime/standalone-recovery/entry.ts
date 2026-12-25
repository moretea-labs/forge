import { spawnSync } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { existsSync, readFileSync, readSync, realpathSync } from 'fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { basename, join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { readMcpServiceOAuthPassphrase } from '../control-plane/mcp-auth-store';
import { FORGE_VERSION } from '../../version';
import type { Tool } from '@modelcontextprotocol/server';
import { RecoveryMcpServer } from './mcp-server';
import {
  activateRuntimeRelease,
  activatePinnedRuntimeRelease,
  bootAndVerifyConfiguredRuntimeReleaseSessionCandidate,
  cancelConfiguredRuntimeReleaseSession,
  cutoverConfiguredRuntimeReleaseSession,
  assertRecoveryMutationIdentity,
  attestKnownGood,
  configuredRuntimeReleaseSourceState,
  measureConfiguredRuntimePerformance,
  RECOVERY_INTERNAL_PERFORMANCE_COMMAND,
  diagnose,
  gatewayToken,
  listRecoveryHistory,
  listReleases,
  pinRuntimeRelease,
  prepareConfiguredRuntimeReleaseSession,
  promoteConfiguredRuntimeReleaseSessionKnownGood,
  rollbackConfiguredRuntimeReleaseSession,
  loadRecoveryConfig,
  loadWatchdogState,
  saveWatchdogState,
  stageConfiguredRuntimeRelease,
  resolveRuntimeReleaseSourceSelection,
  reconnectMain,
  recoverPrimaryRuntime,
  recoveryMachineIdentity,
  repairPublicTunnel,
  restartPrimaryConnector,
  restartPrimaryRuntime,
  unpinRuntimeRelease,
  rollbackPrevious,
  secureEqual,
  runtimeStatus,
  verifyStableRuntime,
  watchdogTick,
  type WatchdogState,
  type RecoveryConfig,
  type RecoveryMachineIdentity,
} from './core';
import {
  createRecoveryWatchdogHeartbeat,
  observeRecoveryWatchdogHealth,
  writeRecoveryWatchdogHeartbeat,
  type RecoveryWatchdogHeartbeat,
} from './watchdog-heartbeat';
import {
  RECOVERY_RELEASE_ROLE_CANARY_ARG,
  readCurrentRecoveryRelease,
  recoveryGatewayIsDraining,
  writeRecoveryRuntimeIdentity,
  type RecoveryRuntimeIdentity,
  type RecoveryRuntimeRole,
} from './release';
import { RECOVERY_MUTATION_IDENTITY_CONTRACT, RECOVERY_MUTATION_IDENTITY_FIELDS } from './mutation-identity-contract';
import { readReleaseSession } from '../release/release-session';
import { migrateRuntimeIncarnationProcessIdentity, readRuntimeOwner } from '../root/ownership';
import { forgeRuntimeServicePaths } from '../root/service';
import { readRuntimeReleaseAuthority } from '../root/release-store';
import { systemdUserUnitName } from '../platform/systemd-user';
import { observeRuntimeStatus } from '../root/status';
import { migrateReleaseDurableState } from '../release/release-state-migration';
import {
  advanceConfiguredRuntimeRelease,
  advanceConfiguredRuntimeReleaseStep,
  decideConfiguredRuntimeReleaseReconciliation,
  activeRuntimeReleaseSessions,
  type RuntimeReleaseProvider,
} from '../release/release-coordinator';
import { runBoundedChild } from '../shared/bounded-child-supervisor';
import { readRecoveryOperationLock, recoveryOperationLockOwnerAlive } from './operation-lock';
import { applyRuntimeOutboundProxyLaunchPolicy, runtimeAuthorityFreeEnvironment } from '../shared/process-environment';

function verifyLegacyRuntimeProcessOwnership(
  config: RecoveryConfig,
  input: { pid: number; observedCommand: string },
): boolean {
  if (process.platform !== 'linux' || config.primaryRuntimeService?.platform === 'launchd') return false;
  const unitName = systemdUserUnitName(forgeRuntimeServicePaths(config.controllerHome).label);
  const shown = spawnSync(
    'systemctl',
    ['--user', 'show', unitName, '--property=ActiveState', '--property=MainPID', '--property=ControlGroup'],
    {
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 8_192,
      env: runtimeAuthorityFreeEnvironment(process.env),
    },
  );
  if (shown.status !== 0 || shown.error) return false;
  const properties = Object.fromEntries(
    shown.stdout
      .split(/\r?\n/)
      .map((line) => {
        const separator = line.indexOf('=');
        return separator > 0 ? [line.slice(0, separator), line.slice(separator + 1)] : undefined;
      })
      .filter((entry): entry is [string, string] => Boolean(entry)),
  );
  const mainPid = Number(properties.MainPID);
  const controlGroup = properties.ControlGroup;
  if (
    properties.ActiveState !== 'active' ||
    !Number.isInteger(mainPid) ||
    mainPid <= 0 ||
    !controlGroup?.startsWith('/')
  )
    return false;

  const activeReleaseId = readRuntimeReleaseAuthority(config.controllerHome)?.active.releaseId;
  if (!activeReleaseId) return false;
  const activeReleaseRoot = join(config.controllerHome, 'runtime', 'releases', activeReleaseId) + '/';
  if (
    !input.observedCommand.includes(activeReleaseRoot) ||
    !input.observedCommand.includes(`--controller-home ${config.controllerHome}`)
  )
    return false;

  const processInServiceCgroup = (pid: number): boolean => {
    try {
      const unified = readFileSync(`/proc/${pid}/cgroup`, 'utf8')
        .split(/\r?\n/)
        .find((line) => line.startsWith('0::'))
        ?.slice(3);
      return unified === controlGroup;
    } catch {
      return false;
    }
  };
  if (!processInServiceCgroup(input.pid) || !processInServiceCgroup(mainPid)) return false;

  try {
    const mainCommand = readFileSync(`/proc/${mainPid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
    if (!mainCommand.includes(activeReleaseRoot)) return false;
    let currentPid = input.pid;
    const visited = new Set<number>();
    for (let depth = 0; depth < 32 && currentPid > 1 && !visited.has(currentPid); depth += 1) {
      if (currentPid === mainPid) return true;
      visited.add(currentPid);
      const stat = readFileSync(`/proc/${currentPid}/stat`, 'utf8');
      const commandEnd = stat.lastIndexOf(')');
      if (commandEnd < 0) return false;
      const fields = stat
        .slice(commandEnd + 1)
        .trim()
        .split(/\s+/);
      const parentPid = Number(fields[1]); // field 4 (ppid), after state (field 3)
      if (!Number.isInteger(parentPid) || parentPid <= 1) return false;
      currentPid = parentPid;
    }
  } catch {
    return false;
  }
  return false;
}

async function prepareRuntimeReleaseSession(
  config: RecoveryConfig,
  sourceRepositoryId?: string,
  expectedSourceRevision?: string,
  requestId?: string,
) {
  const selectedSourceRepositoryId = sourceRepositoryId?.trim();
  if (!selectedSourceRepositoryId) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: 'RELEASE_SESSION_SOURCE_REPOSITORY_ID_REQUIRED',
    };
  }
  try {
    const selected = configuredRuntimeReleaseSourceState(config, selectedSourceRepositoryId, expectedSourceRevision);
    if (!selected.configured) {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: 'RELEASE_SESSION_SOURCE_IDENTITY_REQUIRED',
      };
    }
  } catch (error) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const migration = migrateRuntimeIncarnationProcessIdentity(config.controllerHome, {
    verifyLegacyProcessOwnership: ({ owner, incarnation, observedCommand }) =>
      owner.runtimeInstanceId === incarnation.runtimeInstanceId &&
      verifyLegacyRuntimeProcessOwnership(config, { pid: incarnation.pid, observedCommand }),
  });
  if (!migration.ok) return { ok: false, attempted: false, noOp: true, detail: migration.detail };
  return prepareConfiguredRuntimeReleaseSession(
    config,
    {},
    requestId,
    selectedSourceRepositoryId,
    expectedSourceRevision,
  );
}

const RECOVERY_RUNTIME_RELEASE_PROVIDER: RuntimeReleaseProvider<RecoveryConfig> = {
  prepare: (config, sourceRepositoryId, expectedSourceRevision, requestId) =>
    prepareRuntimeReleaseSession(config, sourceRepositoryId, expectedSourceRevision, requestId),
  verifyCandidate: (config, sessionId, requestId) =>
    bootAndVerifyConfiguredRuntimeReleaseSessionCandidate(config, sessionId, requestId),
  cutover: (config, sessionId, requestId) => cutoverConfiguredRuntimeReleaseSession(config, sessionId, requestId),
  promoteKnownGood: (config, sessionId, requestId) =>
    promoteConfiguredRuntimeReleaseSessionKnownGood(config, sessionId, {}, requestId),
};

export async function readBoundedRecoveryToolStdin(maxBytes = 64 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const scratch = Buffer.allocUnsafe(8192);
  while (true) {
    let bytesRead = 0;
    try {
      bytesRead = readSync(0, scratch, 0, scratch.length, null);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EAGAIN') {
        await new Promise((resolve) => setTimeout(resolve, 1));
        continue;
      }
      if (code === 'EOF') break;
      throw error;
    }
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) throw new Error('RECOVERY_REQUEST_TOO_LARGE');
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

const RECOVERY_INTERNAL_TOOL_COMMAND = '__execute-recovery-tool';
const RECOVERY_INTERNAL_RELEASE_RECONCILE_COMMAND = '__reconcile-runtime-release-step';
const RECOVERY_AUTOMATIC_RELEASE_INTERVAL_MS = 15_000;
/**
 * Upper bound for retrying one non-converging release step. A stuck release must
 * still be retried, but never at a cadence that can starve the daemon that owns it.
 */
const RECOVERY_AUTOMATIC_RELEASE_FAILURE_BACKOFF_MAX_MS = 15 * 60_000;
const RECOVERY_AUTOMATIC_RELEASE_STEP_TIMEOUT_MS = 15 * 60_000;

/**
 * A CLI launched from the primary Runtime's Process Runtime cannot own its
 * cutover: stopping Stable A cancels that very CLI before the release
 * transaction can settle. The persistent Recovery daemon/MCP is independent.
 * Compare the serving Runtime's existing process owner with the actual OS
 * parent chain, not a caller-supplied scope or model-provided permission flag.
 */
function assertIndependentReleaseCliOwner(controllerHome: string): void {
  const runtime = observeRuntimeStatus(controllerHome);
  const owner = runtime.running ? readRuntimeOwner(controllerHome) : undefined;
  if (!owner) return;
  if (process.platform === 'win32') throw new Error('RECOVERY_CUTOVER_PROCESS_ANCESTRY_UNVERIFIED');
  let pid = process.ppid;
  const visited = new Set<number>();
  for (let depth = 0; depth < 32 && pid > 1; depth += 1) {
    if (pid === owner.pid) {
      throw new Error(
        'RECOVERY_CUTOVER_REQUIRES_INDEPENDENT_OWNER: invoke the Recovery daemon/MCP, not a command owned by the primary Runtime',
      );
    }
    if (visited.has(pid)) throw new Error('RECOVERY_CUTOVER_PROCESS_ANCESTRY_UNVERIFIED');
    visited.add(pid);
    const inspected = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2_000,
      maxBuffer: 4 * 1024,
    });
    if (inspected.status !== 0) throw new Error('RECOVERY_CUTOVER_PROCESS_ANCESTRY_UNVERIFIED');
    const parent = Number.parseInt(inspected.stdout.trim(), 10);
    if (!Number.isInteger(parent) || parent < 1) throw new Error('RECOVERY_CUTOVER_PROCESS_ANCESTRY_UNVERIFIED');
    pid = parent;
  }
  if (pid > 1) throw new Error('RECOVERY_CUTOVER_PROCESS_ANCESTRY_UNVERIFIED');
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function controllerHome(): string {
  const home = option('--controller-home') ?? process.env.FORGE_CONTROLLER_HOME;
  if (!home) throw new Error('RECOVERY_CONTROLLER_HOME_REQUIRED');
  return resolve(home);
}

function output(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

import {} from './controller-home-migration';
import {
  runRecoveryControllerHomeMigrationWorker,
  scheduleRecoveryControllerHomeMigration,
} from './controller-home-migration-worker';

export const RECOVERY_CLI_COMMANDS = [
  'status',
  'daemon',
  'verify',
  'verify-external',
  'list-releases',
  'attest-known-good',
  'rollback-previous',
  'restart-primary-runtime',
  'restart-primary-connector',
  'recover-primary-runtime',
  'activate-runtime-release',
  'release-session-status',
  'release-session-advance',
  'release-session-prepare',
  'release-session-candidate-verify',
  'release-session-cutover',
  'release-session-cancel',
  'release-session-rollback',
  'release-session-known-good',
  'migrate-controller-home-worker',
  'restart-public-tunnel',
  'diagnose',
  'reconnect-main',
] as const;

function usage(): never {
  throw new Error(`RECOVERY_USAGE: ${RECOVERY_CLI_COMMANDS.join(' | ')}`);
}

export function recoveryRuntimeRoleFromExecutable(executable = process.execPath): RecoveryRuntimeRole | undefined {
  const name = basename(executable);
  if (name === 'forge-recovery-gateway') return 'gateway';
  if (name === 'forge-recovery-watchdog') return 'watchdog';
  return undefined;
}

async function cli(): Promise<void> {
  applyRuntimeOutboundProxyLaunchPolicy(process.env, process.platform);
  const command =
    process.argv.find(
      (value, index) => index >= 2 && !value.startsWith('-') && process.argv[index - 1] !== '--controller-home',
    ) ?? 'status';
  const config = loadRecoveryConfig(controllerHome(), option('--config'));
  // Internal durable state has one current schema. Every Recovery entrypoint,
  // including gateway/watchdog startup, crosses the same migration boundary as
  // Canonical Runtime before reading or mutating release semantics.
  migrateReleaseDurableState(config.controllerHome);
  const executableRole = recoveryRuntimeRoleFromExecutable();
  if (executableRole) {
    if (command !== executableRole) {
      throw new Error(executableRole === 'gateway' ? 'RECOVERY_GATEWAY_ROLE_ONLY' : 'RECOVERY_WATCHDOG_ROLE_ONLY');
    }
    if (process.argv.includes(RECOVERY_RELEASE_ROLE_CANARY_ARG)) {
      output({ status: 'ok', role: executableRole, executable: basename(process.execPath) });
      return;
    }
    if (executableRole === 'gateway') await startGateway(config);
    else await startWatchdog(config);
    return;
  }
  if (command === RECOVERY_INTERNAL_TOOL_COMMAND) {
    try {
      const input = await readBoundedRecoveryToolStdin();
      const request = JSON.parse(input);
      if (
        !request ||
        !RECOVERY_TOOLS.some((tool) => tool.name === request.name) ||
        !request.args ||
        typeof request.args !== 'object' ||
        Array.isArray(request.args)
      ) {
        throw new Error('RECOVERY_TOOL_REQUEST_INVALID');
      }
      output({ schemaVersion: 1, ok: true, value: await dispatchRecoveryTool(config, request.name, request.args) });
    } catch (error) {
      output({ schemaVersion: 1, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (command === RECOVERY_INTERNAL_PERFORMANCE_COMMAND) {
    try {
      output({ schemaVersion: 1, ok: true, evidence: await measureConfiguredRuntimePerformance(config) });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      output({
        schemaVersion: 1,
        ok: false,
        error: /^RECOVERY_PERFORMANCE_(?:UNKNOWN|REJECTED):/.test(detail)
          ? detail
          : 'RECOVERY_PERFORMANCE_UNKNOWN: isolated sampler failed',
      });
    }
    return;
  }
  if (command === RECOVERY_INTERNAL_RELEASE_RECONCILE_COMMAND) {
    try {
      const decision = decideConfiguredRuntimeReleaseReconciliation(config.controllerHome, () =>
        configuredRuntimeReleaseSourceState(config),
      );
      if (!decision.required) {
        output({ schemaVersion: 1, ok: true, attempted: false, noOp: true, decision });
        return;
      }
      const result = await advanceConfiguredRuntimeReleaseStep(
        config,
        RECOVERY_RUNTIME_RELEASE_PROVIDER,
        `recovery-auto-release:${process.pid}:${Date.now()}`,
      );
      output({ schemaVersion: 1, ok: result.ok, attempted: result.attempted, decision, result });
    } catch (error) {
      output({
        schemaVersion: 1,
        ok: false,
        attempted: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }
  switch (command) {
    case 'status':
      output(await runtimeStatus(config));
      return;
    case 'daemon': {
      if (process.argv.includes(RECOVERY_RELEASE_ROLE_CANARY_ARG)) {
        output({ status: 'ok', role: 'daemon', executable: basename(process.execPath) });
        return;
      }
      await startRecoveryDaemon(config);
      return;
    }
    case 'verify':
      output(await verifyStableRuntime(config));
      return;
    case 'verify-external': {
      const verified = await verifyStableRuntime(config);
      output({
        ok: verified.probes.external_mcp_http?.ok === true,
        external: verified.probes.external_mcp_http,
        mcp: verified.probes.mcp_initialize,
      });
      return;
    }
    case 'list-releases':
      output(await listReleases(config));
      return;
    case 'attest-known-good':
      output(await attestKnownGood(config));
      return;
    case 'rollback-previous':
      assertIndependentReleaseCliOwner(config.controllerHome);
      output(await rollbackPrevious(config));
      return;
    case 'restart-primary-runtime':
      assertIndependentReleaseCliOwner(config.controllerHome);
      output(await restartPrimaryRuntime(config, { requestId: `recovery-cli:${process.pid}:${Date.now()}` }));
      return;
    case 'restart-primary-connector':
      output(
        await restartPrimaryConnector(config, {
          forceHealthyRestart: true,
          requestId: `recovery-cli:${process.pid}:${Date.now()}`,
        }),
      );
      return;
    case 'recover-primary-runtime':
      assertIndependentReleaseCliOwner(config.controllerHome);
      output(await recoverPrimaryRuntime(config));
      return;
    case 'activate-runtime-release': {
      assertIndependentReleaseCliOwner(config.controllerHome);
      const releasePath = option('--release-manifest') ?? option('--release-path');
      const expectedActiveReleaseId = option('--expected-active-release');
      const expectedAuthorityRevisionRaw = option('--expected-authority-revision');
      const expectedAuthorityRevision = Number(expectedAuthorityRevisionRaw);
      if (!releasePath) throw new Error('RECOVERY_RELEASE_MANIFEST_REQUIRED: pass --release-manifest <absolute-path>');
      if (!expectedActiveReleaseId?.trim())
        throw new Error(
          'RECOVERY_EXPECTED_ACTIVE_RELEASE_REQUIRED: run list-releases and pass --expected-active-release <release-id>',
        );
      if (!Number.isInteger(expectedAuthorityRevision) || expectedAuthorityRevision < 1)
        throw new Error(
          'RECOVERY_EXPECTED_AUTHORITY_REVISION_REQUIRED: run list-releases and pass --expected-authority-revision <revision>',
        );
      output(
        await activateRuntimeRelease(
          config,
          releasePath,
          {},
          {
            requestId: `recovery-cli:${process.pid}:${Date.now()}`,
            expectedActiveReleaseId: expectedActiveReleaseId.trim(),
            expectedAuthorityRevision,
          },
        ),
      );
      return;
    }
    case 'release-session-status': {
      const sessionId = option('--session-id');
      if (!sessionId) throw new Error('RECOVERY_RELEASE_SESSION_ID_REQUIRED');
      output(readReleaseSession(config.controllerHome, sessionId) ?? null);
      return;
    }
    case 'release-session-advance': {
      assertIndependentReleaseCliOwner(config.controllerHome);
      output(
        await advanceConfiguredRuntimeRelease(
          config,
          RECOVERY_RUNTIME_RELEASE_PROVIDER,
          `recovery-cli:${process.pid}:${Date.now()}`,
        ),
      );
      return;
    }
    case 'release-session-prepare': {
      const sourceRepositoryId = option('--source-repository-id');
      const expectedSourceRevision = option('--expected-source-revision');
      if (!sourceRepositoryId || !expectedSourceRevision) throw new Error('RELEASE_SESSION_SOURCE_IDENTITY_REQUIRED');
      output(
        await prepareRuntimeReleaseSession(
          config,
          sourceRepositoryId,
          expectedSourceRevision,
          'recovery-cli:' + process.pid + ':' + Date.now(),
        ),
      );
      return;
    }
    case 'release-session-candidate-verify': {
      const sessionId = option('--session-id');
      if (!sessionId) throw new Error('RECOVERY_RELEASE_SESSION_ID_REQUIRED');
      output(
        await bootAndVerifyConfiguredRuntimeReleaseSessionCandidate(
          config,
          sessionId,
          `recovery-cli:${process.pid}:${Date.now()}`,
        ),
      );
      return;
    }
    case 'release-session-cutover': {
      assertIndependentReleaseCliOwner(config.controllerHome);
      const sessionId = option('--session-id');
      if (!sessionId) throw new Error('RECOVERY_RELEASE_SESSION_ID_REQUIRED');
      output(
        await cutoverConfiguredRuntimeReleaseSession(config, sessionId, `recovery-cli:${process.pid}:${Date.now()}`),
      );
      return;
    }
    case 'release-session-cancel': {
      const sessionId = option('--session-id');
      if (!sessionId) throw new Error('RECOVERY_RELEASE_SESSION_ID_REQUIRED');
      output(
        await cancelConfiguredRuntimeReleaseSession(config, sessionId, `recovery-cli:${process.pid}:${Date.now()}`),
      );
      return;
    }
    case 'release-session-rollback': {
      assertIndependentReleaseCliOwner(config.controllerHome);
      const sessionId = option('--session-id');
      if (!sessionId) throw new Error('RECOVERY_RELEASE_SESSION_ID_REQUIRED');
      output(
        await rollbackConfiguredRuntimeReleaseSession(
          config,
          sessionId,
          {},
          `recovery-cli:${process.pid}:${Date.now()}`,
        ),
      );
      return;
    }
    case 'release-session-known-good': {
      const sessionId = option('--session-id');
      if (!sessionId) throw new Error('RECOVERY_RELEASE_SESSION_ID_REQUIRED');
      output(
        await promoteConfiguredRuntimeReleaseSessionKnownGood(
          config,
          sessionId,
          {},
          `recovery-cli:${process.pid}:${Date.now()}`,
        ),
      );
      return;
    }
    case 'migrate-controller-home-worker': {
      const canonicalSourceRoot = option('--canonical-source-root');
      const expectedSourceRevision = option('--expected-source-revision');
      const migrationRequestId = option('--request-id');
      if (!canonicalSourceRoot) throw new Error('RECOVERY_CONTROLLER_HOME_MIGRATION_SOURCE_REQUIRED');
      if (!expectedSourceRevision) throw new Error('RECOVERY_CONTROLLER_HOME_MIGRATION_SOURCE_REVISION_REQUIRED');
      if (!migrationRequestId) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      output(
        await runRecoveryControllerHomeMigrationWorker(config, {
          requestId: migrationRequestId,
          canonicalSourceRoot,
          expectedSourceRevision,
        }),
      );
      return;
    }
    case 'restart-public-tunnel':
      output(await repairPublicTunnel(config));
      return;
    case 'diagnose':
      output(await diagnose(config));
      return;
    case 'reconnect-main':
      output(await reconnectMain(config));
      return;
    default:
      usage();
  }
}

export function resetWatchdogStateForRecoveryRelease(state: WatchdogState, releaseRevision: string): WatchdogState {
  if (state.recoveryReleaseRevision === releaseRevision) return state;
  return {
    ...state,
    // Recovery binary handoff must never mint a new primary Runtime restart
    // budget. Those counters are bound to the Runtime release and survive both
    // watchdog process exits and immutable Recovery release activation.
    recoveryGatewayRestartUsed: false,
    primaryConnectorFailures: 0,
    primaryConnectorFirstFailureAt: undefined,
    primaryConnectorRestartAttempts: 0,
    primaryConnectorRestartFailures: 0,
    primaryConnectorRestartLastAttemptAt: undefined,
    recoveryReleaseRevision: releaseRevision,
  };
}

async function startWatchdog(config: RecoveryConfig, daemonIdentity?: RecoveryRuntimeIdentity): Promise<void> {
  const runtimeIdentity = daemonIdentity ?? writeRecoveryRuntimeIdentity(config.controllerHome, 'watchdog');
  let heartbeat: RecoveryWatchdogHeartbeat = createRecoveryWatchdogHeartbeat(runtimeIdentity);
  const persistHeartbeat = (patch: Partial<RecoveryWatchdogHeartbeat> = {}) => {
    heartbeat = writeRecoveryWatchdogHeartbeat(config.controllerHome, { ...heartbeat, ...patch });
  };
  persistHeartbeat();
  const pulse = setInterval(() => persistHeartbeat({ lastPulseAt: new Date().toISOString() }), 5_000);
  pulse.unref?.();
  process.stdout.write(JSON.stringify({ status: 'ready', role: 'watchdog', runtimeIdentity }) + '\n');
  const loadedState = loadWatchdogState(config);
  let state = runtimeIdentity?.releaseRevision
    ? resetWatchdogStateForRecoveryRelease(loadedState, runtimeIdentity.releaseRevision)
    : loadedState;
  if (state !== loadedState) state = saveWatchdogState(config, state);
  for (;;) {
    const tickStartedAt = new Date().toISOString();
    persistHeartbeat({ lastPulseAt: tickStartedAt, lastTickStartedAt: tickStartedAt, lastError: undefined });
    try {
      const result = await watchdogTick(config, state);
      state = saveWatchdogState(config, result.state);
      const tickCompletedAt = new Date().toISOString();
      persistHeartbeat({ lastPulseAt: tickCompletedAt, lastTickCompletedAt: tickCompletedAt, lastError: undefined });
      process.stdout.write(
        JSON.stringify({
          at: new Date().toISOString(),
          action: result.decision.action,
          reason: result.decision.reason,
          failures: state.failures,
          publicTunnelFailures: state.publicTunnelFailures ?? 0,
          runtimeRestartAttempts: state.runtimeRestartAttempts ?? 0,
          runtimeRestartFailures: state.runtimeRestartFailures ?? 0,
          runtimeRestartBudgetIdentity: state.runtimeRestartBudgetIdentity,
          runtimeHealthySince: state.runtimeHealthySince,
          runtimeRestartBudgetExhaustedAt: state.runtimeRestartBudgetExhaustedAt,
          primaryRuntimeRestartDetail: result.primaryRuntimeRestart?.detail,
          primaryRuntimeRecoveryDetail: result.primaryRuntimeRecovery?.detail,
          rollbackDetail: result.rollback?.detail,
          publicTunnelDetail: result.publicTunnelRepair?.detail,
          primaryConnectorRestartDetail: result.primaryConnectorRestart?.detail,
        }) + '\n',
      );
    } catch (error) {
      state = saveWatchdogState(config, {
        ...state,
        failures: state.failures + 1,
        firstFailureAt: state.firstFailureAt ?? Date.now(),
      });
      const detail = error instanceof Error ? error.message : String(error);
      const failedAt = new Date().toISOString();
      persistHeartbeat({ lastPulseAt: failedAt, lastTickFailedAt: failedAt, lastError: detail.slice(0, 500) });
      process.stderr.write(`watchdog probe failed: ${detail}\n`);
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 5_000));
  }
}

function json(response: ServerResponse, status: number, payload: unknown): void {
  response.statusCode = status;
  setCorsHeaders(response);
  response.setHeader('content-type', 'application/json');
  response.setHeader('cache-control', 'no-store');
  response.end(JSON.stringify(payload));
}

function html(response: ServerResponse, status: number, payload: string): void {
  response.statusCode = status;
  setCorsHeaders(response);
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.end(payload);
}

function setCorsHeaders(response: ServerResponse): void {
  response.setHeader('access-control-allow-origin', '*');
  response.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
  response.setHeader(
    'access-control-allow-headers',
    'authorization, content-type, mcp-session-id, mcp-protocol-version',
  );
  response.setHeader('access-control-expose-headers', 'www-authenticate, mcp-session-id');
}

function rpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function auditGateway(event: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n');
}

function matchesPath(url: string | undefined, path: string): boolean {
  return url === path || Boolean(url?.startsWith(`${path}?`));
}

function matchesAnyPath(url: string | undefined, paths: string[]): boolean {
  return paths.some((path) => matchesPath(url, path));
}

function mutationInputSchema(
  extraProperties: Record<string, unknown> = {},
  extraRequired: string[] = [],
): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      request_id: { type: 'string', minLength: 8, maxLength: 120 },
      ...RECOVERY_MUTATION_IDENTITY_CONTRACT,
      ...extraProperties,
    },
    required: ['request_id', ...RECOVERY_MUTATION_IDENTITY_FIELDS, ...extraRequired],
    additionalProperties: false,
  };
}

export const RECOVERY_TOOLS = [
  {
    name: 'runtime_status',
    description:
      'Read canonical Runtime ownership, readiness, endpoint, release observation, and exact Recovery machine identity.',
    inputSchema: { type: 'object', additionalProperties: false },
  },
  {
    name: 'list_recovery_history',
    description: 'Read a bounded sanitized tail of canonical standalone Recovery audit events.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } },
      additionalProperties: false,
    },
  },
  {
    name: 'list_releases',
    description: 'Read active, previous, and known-good whole-Runtime release evidence.',
    inputSchema: { type: 'object', additionalProperties: false },
  },
  {
    name: 'verify_stable_runtime',
    description: 'Run independent stable runtime verification.',
    inputSchema: { type: 'object', additionalProperties: false },
  },
  {
    name: 'verify_external_runtime',
    description: 'Verify the external primary MCP endpoint.',
    inputSchema: { type: 'object', additionalProperties: false },
  },
  {
    name: 'attest_known_good',
    description: 'Record the active release as known-good only after full independent verification succeeds.',
    inputSchema: mutationInputSchema(),
  },
  {
    name: 'rollback_previous',
    description:
      'While Canonical Runtime is stopped, atomically restore its attested previous whole-Runtime release and SQLite backup.',
    inputSchema: mutationInputSchema(),
  },
  {
    name: 'restart_primary_runtime',
    description:
      'Recover the canonical Runtime against the caller-observed active release and authority revision. Healthy Runtime is a no-op unless force_healthy_restart is explicitly true; restart actions are attributed and verified.',
    inputSchema: mutationInputSchema(
      {
        expected_active_release_id: { type: 'string', minLength: 1, maxLength: 256 },
        expected_authority_revision: { type: 'integer', minimum: 1 },
        force_healthy_restart: { type: 'boolean' },
        expected_runtime_instance_id: { type: 'string', minLength: 8, maxLength: 128 },
      },
      ['expected_active_release_id', 'expected_authority_revision'],
    ),
  },
  {
    name: 'restart_primary_connector',
    description:
      'Explicitly restart the configured primary OAuth/Connector service, including when endpoint probes pass, only after exact Recovery machine identity and local Canonical Runtime verification succeed; verify the listener and public endpoint again afterward.',
    inputSchema: mutationInputSchema(),
  },
  {
    name: 'recover_primary_runtime',
    description:
      'Stop the canonical Runtime, restore the attested previous whole-Runtime release and SQLite backup, restart it, and require verification.',
    inputSchema: mutationInputSchema(),
  },
  {
    name: 'stage_and_activate_runtime_release',
    description:
      "Compatibility entry for connectors that predate split stage/activate tools. It derives and freezes the exact clean HEAD from Recovery's configured durable source authority, stages that exact repository/commit, and activates only against the caller-observed Runtime authority captured before staging.",
    inputSchema: mutationInputSchema(),
  },
  {
    name: 'stage_runtime_release',
    description:
      'Materialize one exact source repository/commit pair selected by the caller into canonical immutable Runtime release storage without changing Runtime authority, SQLite, or services.',
    inputSchema: mutationInputSchema(
      {
        source_repository_id: { type: 'string', pattern: '^repo_[A-Za-z0-9_-]+$' },
        expected_source_revision: { type: 'string', pattern: '^[a-fA-F0-9]{40}$' },
      },
      ['source_repository_id', 'expected_source_revision'],
    ),
  },
  {
    name: 'activate_runtime_release',
    description:
      'Activate one canonical staged immutable Runtime release only if its exact source repository/commit pair and caller-observed active release/authority revision are still exact. Reverse activation of current.previous is rejected; use rollback_previous/recover_primary_runtime instead.',
    inputSchema: mutationInputSchema(
      {
        release_path: {
          type: 'string',
          minLength: 8,
          maxLength: 1024,
          description: 'Absolute path to the staged immutable Runtime release directory.',
        },
        expected_source_repository_id: { type: 'string', pattern: '^repo_[A-Za-z0-9_-]+$' },
        expected_source_revision: { type: 'string', pattern: '^[a-fA-F0-9]{40}$' },
        expected_active_release_id: { type: 'string', minLength: 1, maxLength: 256 },
        expected_authority_revision: { type: 'integer', minimum: 1 },
      },
      [
        'release_path',
        'expected_source_repository_id',
        'expected_source_revision',
        'expected_active_release_id',
        'expected_authority_revision',
      ],
    ),
  },
  {
    name: 'pin_runtime_release',
    description:
      'Pin one extant legacy/home-bound immutable Runtime release so retention preserves it for explicit Runtime-only recovery activation. Portable source candidates are rejected and must use ReleaseSession.',
    inputSchema: mutationInputSchema(
      {
        release_path: {
          type: 'string',
          minLength: 8,
          maxLength: 1024,
          description: 'Absolute path to the immutable Runtime release directory or manifest.',
        },
      },
      ['release_path'],
    ),
  },
  {
    name: 'unpin_runtime_release',
    description: 'Remove the explicit stable Runtime retention pin without deleting or activating any release.',
    inputSchema: mutationInputSchema(),
  },
  {
    name: 'activate_pinned_runtime_release',
    description:
      'Activate the explicitly pinned legacy/home-bound Runtime release without restoring an older SQLite backup; portable source candidates are rejected and must use ReleaseSession.',
    inputSchema: mutationInputSchema(
      {
        expected_active_release_id: { type: 'string', minLength: 1, maxLength: 256 },
        expected_authority_revision: { type: 'integer', minimum: 1 },
      },
      ['expected_active_release_id', 'expected_authority_revision'],
    ),
  },
  {
    name: 'release_session_status',
    description: 'Read one durable ReleaseSession and its exact Stable A/Candidate B phase and evidence.',
    inputSchema: {
      type: 'object',
      properties: { session_id: { type: 'string', minLength: 8, maxLength: 120 } },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'advance_runtime_release_session',
    description:
      'Run the single active normal Runtime ReleaseSession autonomously through all immediately executable phases until known-good or a genuine provider/safety boundary. ReleaseSession remains the sole durable progression authority and no Work is created per phase.',
    inputSchema: mutationInputSchema(),
  },
  {
    name: 'prepare_runtime_release_session',
    description:
      'Prepare Candidate B only from the exact caller-selected registered source repository and commit. Never falls back to RecoveryConfig or origin/main; returns a no-op when that exact source identity is already active.',
    inputSchema: mutationInputSchema(
      {
        source_repository_id: { type: 'string', pattern: '^repo_[A-Za-z0-9_-]+$' },
        expected_source_revision: { type: 'string', pattern: '^[a-fA-F0-9]{40}$' },
      },
      ['source_repository_id', 'expected_source_revision'],
    ),
  },
  {
    name: 'verify_runtime_release_session_candidate',
    description:
      'Boot Candidate B in its isolated ControllerHome/service/port, run whole-Runtime and Recovery restart canaries, and mark the session cutover-eligible while Stable A stays active.',
    inputSchema: mutationInputSchema({ session_id: { type: 'string', minLength: 8, maxLength: 120 } }, ['session_id']),
  },
  {
    name: 'cutover_runtime_release_session',
    description:
      'Perform the single fenced cutover attempt for a cutover-eligible ReleaseSession using the byte-identical verified Candidate B artifact. Failed cutover restores exact Stable A and terminalizes without retry.',
    inputSchema: mutationInputSchema(
      {
        session_id: { type: 'string', minLength: 8, maxLength: 120 },
      },
      ['session_id'],
    ),
  },
  {
    name: 'cancel_runtime_release_session',
    description:
      'Retire a superseded or rejected Candidate B before cutover, terminalizing the ReleaseSession with the existing failed state and leaving Stable A unchanged.',
    inputSchema: mutationInputSchema({ session_id: { type: 'string', minLength: 8, maxLength: 120 } }, ['session_id']),
  },
  {
    name: 'rollback_runtime_release_session',
    description:
      'Abort the exact in-flight ReleaseSession activation transaction and restore its frozen Stable A whole-Runtime release plus SQLite backup.',
    inputSchema: mutationInputSchema({ session_id: { type: 'string', minLength: 8, maxLength: 120 } }, ['session_id']),
  },
  {
    name: 'promote_runtime_release_session_known_good',
    description:
      'After committed cutover soak, require strict whole-Runtime verification, exact rollback transaction evidence, and a recoverable release+SQLite+service bundle before terminalizing the ReleaseSession known-good.',
    inputSchema: mutationInputSchema({ session_id: { type: 'string', minLength: 8, maxLength: 120 } }, ['session_id']),
  },
  {
    name: 'migrate_controller_home',
    description:
      'Schedule a Linux-only standalone Recovery transaction that relocates this Forge installation to the stable user-level Controller Home, reinstalls immutable Runtime/Connector/Recovery owners, verifies them, and rolls back on failure.',
    inputSchema: mutationInputSchema(
      {
        canonical_source_root: { type: 'string', minLength: 1, maxLength: 1024 },
        expected_source_revision: { type: 'string', minLength: 7, maxLength: 80 },
      },
      ['canonical_source_root', 'expected_source_revision'],
    ),
  },
  {
    name: 'restart_public_tunnel',
    description:
      'Restart the explicitly configured public tunnel only after exact Recovery machine identity and local runtime verification succeeds and the external endpoint is unavailable.',
    inputSchema: mutationInputSchema(),
  },
  {
    name: 'reconnect_primary_connector',
    description: 'Check canonical Runtime Gateway and primary MCP reconnection readiness without publishing a release.',
    inputSchema: { type: 'object', additionalProperties: false },
  },
] as const;

const RECOVERY_OAUTH_SCOPE = 'forge';
export const RECOVERY_VERIFIER_OAUTH_CLIENT_ID = 'forge-recovery-verifier-v1';
export const RECOVERY_VERIFIER_OAUTH_CLIENT_NAME = 'Forge Recovery Verification';
export const RECOVERY_VERIFIER_OAUTH_REDIRECT_URI = 'http://127.0.0.1/forge-recovery-oauth-callback';
const RECOVERY_OAUTH_CODE_TTL_MS = 10 * 60_000;
const RECOVERY_MAX_PENDING_OAUTH_CODES = 512;
const RECOVERY_MAX_PENDING_OAUTH_CODES_PER_CLIENT = 32;
const RECOVERY_ACCESS_TOKEN_EXPIRES_IN_SECONDS = 10 * 365 * 24 * 60 * 60;
const TOOL_SECURITY_SCHEMES = [{ type: 'oauth2', scopes: [RECOVERY_OAUTH_SCOPE] }] as const;
const SUPPORTED_TOKEN_AUTH_METHODS = ['client_secret_basic', 'client_secret_post', 'none'] as const;
type TokenAuthMethod = (typeof SUPPORTED_TOKEN_AUTH_METHODS)[number];

type PendingOAuthCode = {
  clientId: string;
  redirectUri: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  resource?: string;
  scope?: string;
  createdAt: number;
};

type OAuthClient = {
  clientId: string;
  clientSecret?: string;
  tokenEndpointAuthMethod: TokenAuthMethod;
  owner: 'recovery_verifier' | 'external';
  createdAt: number;
};

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

export function recoveryOAuthClientRegistrationIdentity(
  body: Record<string, unknown>,
  generatedClientId: string = randomUUID(),
): { clientId: string; owner: 'recovery_verifier' | 'external' } {
  const requestedClientId = typeof body.client_id === 'string' && body.client_id.trim() ? body.client_id.trim() : '';
  if (requestedClientId === RECOVERY_VERIFIER_OAUTH_CLIENT_ID) {
    const validVerifierMetadata =
      body.client_name === RECOVERY_VERIFIER_OAUTH_CLIENT_NAME &&
      stringArray(body.redirect_uris).includes(RECOVERY_VERIFIER_OAUTH_REDIRECT_URI) &&
      body.token_endpoint_auth_method === 'none' &&
      stringArray(body.grant_types).includes('authorization_code') &&
      stringArray(body.response_types).includes('code');
    if (!validVerifierMetadata) throw new Error('RECOVERY_OAUTH_VERIFIER_CLIENT_METADATA_INVALID');
    return { clientId: RECOVERY_VERIFIER_OAUTH_CLIENT_ID, owner: 'recovery_verifier' };
  }
  return { clientId: requestedClientId || generatedClientId, owner: 'external' };
}

function reserveRecoveryOAuthCodeCapacity(
  codes: Map<string, PendingOAuthCode>,
  clientId: string,
  now = Date.now(),
): void {
  for (const [code, pending] of codes) {
    if (now - pending.createdAt > RECOVERY_OAUTH_CODE_TTL_MS) codes.delete(code);
  }
  const evictOldest = (predicate: (pending: PendingOAuthCode) => boolean): boolean => {
    let oldest: { code: string; createdAt: number } | undefined;
    for (const [code, pending] of codes) {
      if (!predicate(pending)) continue;
      if (!oldest || pending.createdAt < oldest.createdAt) oldest = { code, createdAt: pending.createdAt };
    }
    return oldest ? codes.delete(oldest.code) : false;
  };
  while (
    [...codes.values()].filter((pending) => pending.clientId === clientId).length >=
    RECOVERY_MAX_PENDING_OAUTH_CODES_PER_CLIENT
  ) {
    if (!evictOldest((pending) => pending.clientId === clientId)) break;
  }
  while (codes.size >= RECOVERY_MAX_PENDING_OAUTH_CODES) {
    if (!evictOldest(() => true)) break;
  }
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
      if (Buffer.byteLength(body) > 64 * 1024) {
        request.destroy();
        reject(new Error('RECOVERY_REQUEST_TOO_LARGE'));
      }
    });
    request.on('end', () => resolveBody(body));
    request.on('error', reject);
  });
}

function hasValidRecoveryHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return Boolean(host) && !host.startsWith('.') && !host.endsWith('.') && !host.includes('..');
}

function isLoopbackRecoveryHostname(hostname: string): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname.toLowerCase());
}

export function resolveRecoveryRequestProto(rawForwardedProto: string, host: string): 'http' | 'https' {
  const forwardedProto = rawForwardedProto.split(',')[0].trim().toLowerCase();
  if (forwardedProto === 'http' || forwardedProto === 'https') return forwardedProto;
  return /^(?:localhost|127\.0\.0\.1|\[?::1\]?)(?::\d+)?$/i.test(host) ? 'http' : 'https';
}

export function parseRecoveryPublicOrigin(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    if (parsed.username || parsed.password || !hasValidRecoveryHostname(parsed.hostname)) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function isSafeRecoveryOAuthRedirectUri(redirectUri: string): boolean {
  try {
    const parsed = new URL(redirectUri);
    if (parsed.username || parsed.password) return false;
    if (!hasValidRecoveryHostname(parsed.hostname)) return false;
    if (parsed.protocol === 'http:') return isLoopbackRecoveryHostname(parsed.hostname);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function requestUrl(request: IncomingMessage): URL {
  const host =
    String(request.headers['x-forwarded-host'] ?? request.headers.host ?? '')
      .split(',')[0]
      .trim() || '127.0.0.1';
  const proto = resolveRecoveryRequestProto(String(request.headers['x-forwarded-proto'] ?? ''), host);
  return new URL(request.url ?? '/', `${proto}://${host}`);
}

function publicOrigin(request: IncomingMessage, config?: Pick<RecoveryConfig, 'recoveryPublicUrl'>): string {
  if (config?.recoveryPublicUrl) {
    const origin = parseRecoveryPublicOrigin(config.recoveryPublicUrl);
    if (origin) return origin;
  }
  const url = requestUrl(request);
  return `${url.protocol}//${url.host}`;
}

function recoveryAuthorizationServer(
  request: IncomingMessage,
  config: Pick<RecoveryConfig, 'recoveryPublicUrl'>,
): string {
  return `${publicOrigin(request, config)}/recovery`;
}

function resourcePathFromRequest(_request: IncomingMessage): '/recovery/mcp' {
  // Tailscale Serve path-prefix handlers strip the public prefix before
  // proxying to this process. The externally configured Recovery Connector is
  // always advertised at /recovery/mcp even when the local request path is /mcp.
  return '/recovery/mcp';
}

function recoveryResource(request: IncomingMessage, config: Pick<RecoveryConfig, 'recoveryPublicUrl'>): string {
  return `${publicOrigin(request, config)}${resourcePathFromRequest(request)}`;
}

function recoveryAuthorizationServerMetadata(
  request: IncomingMessage,
  config: Pick<RecoveryConfig, 'recoveryPublicUrl'>,
): Record<string, unknown> {
  const origin = publicOrigin(request, config);
  const authorizationServer = recoveryAuthorizationServer(request, config);
  return {
    issuer: authorizationServer,
    authorization_endpoint: `${origin}/recovery/oauth/authorize`,
    token_endpoint: `${origin}/recovery/oauth/token`,
    registration_endpoint: `${origin}/recovery/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: SUPPORTED_TOKEN_AUTH_METHODS,
    scopes_supported: [RECOVERY_OAUTH_SCOPE],
  };
}

function recoveryProtectedResourceMetadata(
  request: IncomingMessage,
  config: Pick<RecoveryConfig, 'recoveryPublicUrl'>,
): Record<string, unknown> {
  const origin = publicOrigin(request, config);
  return {
    resource: recoveryResource(request, config),
    authorization_servers: [recoveryAuthorizationServer(request, config)],
    scopes_supported: [RECOVERY_OAUTH_SCOPE],
    bearer_methods_supported: ['header'],
    resource_documentation: `${origin}/recovery/health`,
  };
}

export function recoveryWwwAuthenticate(
  request: IncomingMessage,
  config: Pick<RecoveryConfig, 'recoveryPublicUrl'>,
): string {
  const metadata = `${publicOrigin(request, config)}/.well-known/oauth-protected-resource${resourcePathFromRequest(request)}`;
  return `Bearer error="invalid_token", error_description="Missing Authorization header", resource_metadata="${metadata}"`;
}

export function recoveryUnauthorizedBody(): { error: string; message: string } {
  return { error: 'invalid_token', message: 'Missing Authorization header' };
}

export type RecoveryMcpRequestClassification = 'not_mcp' | 'auth_required' | 'method_not_supported' | 'mcp';

export function classifyRecoveryMcpRequest(
  request: Pick<IncomingMessage, 'method' | 'url' | 'headers'>,
  expectedToken: string | undefined,
): RecoveryMcpRequestClassification {
  if (!matchesAnyPath(request.url, ['/mcp', '/recovery/mcp'])) return 'not_mcp';
  const supplied = request.headers.authorization?.replace(/^Bearer\s+/i, '').trim();
  if (!expectedToken || !supplied || !secureEqual(supplied, expectedToken)) return 'auth_required';
  if (request.method !== 'POST' && request.method !== 'GET' && request.method !== 'DELETE')
    return 'method_not_supported';
  return 'mcp';
}

function parseUrlEncoded(input: string): URLSearchParams {
  return new URLSearchParams(input);
}

async function parseRequestParameters(request: IncomingMessage): Promise<URLSearchParams> {
  const raw = await readBody(request);
  if (!raw.trim()) return new URLSearchParams();
  if (/^application\/json(?:\s*;|$)/i.test(String(request.headers['content-type'] ?? ''))) {
    const jsonBody = JSON.parse(raw) as Record<string, unknown>;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(jsonBody)) {
      if (typeof value === 'string') params.set(key, value);
      else if (typeof value === 'number' || typeof value === 'boolean') params.set(key, String(value));
    }
    return params;
  }
  return parseUrlEncoded(raw);
}

function parseBasicClientCredentials(request: IncomingMessage): { clientId: string; clientSecret: string } | undefined {
  const authorization = String(request.headers.authorization ?? '');
  const match = authorization.match(/^Basic\s+(.+)$/i);
  if (!match) return undefined;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator < 0) return undefined;
  return {
    clientId: decodeURIComponent(decoded.slice(0, separator)),
    clientSecret: decodeURIComponent(decoded.slice(separator + 1)),
  };
}

function tokenAuthMethod(value: unknown): TokenAuthMethod {
  return SUPPORTED_TOKEN_AUTH_METHODS.includes(value as TokenAuthMethod)
    ? (value as TokenAuthMethod)
    : 'client_secret_basic';
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderAuthorizeForm(params: URLSearchParams, error?: string): string {
  const hidden = Array.from(params.entries())
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join('\n');
  return `<!doctype html>
<meta charset="utf-8">
<title>Authorize Forge Recovery</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 3rem auto; max-width: 38rem; line-height: 1.45; color: #111827; }
  label, input, button { display: block; width: 100%; box-sizing: border-box; }
  input { margin: .4rem 0 1rem; padding: .7rem; font: inherit; }
  button { padding: .75rem 1rem; font: inherit; border: 0; border-radius: .5rem; background: #111827; color: white; cursor: pointer; }
  .error { color: #b91c1c; }
  .hint { color: #4b5563; }
</style>
<h1>Authorize Forge Recovery</h1>
<p class="hint">Enter the local MCP passphrase to let ChatGPT use the recovery-only MCP connector.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
<form method="post">
${hidden}
  <label>Passphrase
    <input name="passphrase" type="password" autocomplete="current-password" autofocus required>
  </label>
  <button type="submit">Authorize</button>
</form>`;
}

function codeChallengeMatches(verifier: string, challenge: string | undefined, method: string | undefined): boolean {
  if (!challenge) return true;
  if ((method ?? 'plain') === 'plain') return verifier === challenge;
  if (method !== 'S256') return false;
  return createHash('sha256').update(verifier).digest('base64url') === challenge;
}

function isOAuthMetadataPath(request: IncomingMessage): boolean {
  const path = requestUrl(request).pathname;
  return (
    path === '/.well-known/oauth-authorization-server' ||
    path === '/.well-known/openid-configuration' ||
    path === '/oauth-authorization-server' ||
    path === '/openid-configuration' ||
    path === '/.well-known/oauth-authorization-server/recovery' ||
    path === '/.well-known/openid-configuration/recovery' ||
    path === '/recovery/.well-known/oauth-authorization-server' ||
    path === '/recovery/.well-known/openid-configuration'
  );
}

function isProtectedResourceMetadataPath(request: IncomingMessage): boolean {
  const path = requestUrl(request).pathname;
  return (
    path === '/.well-known/oauth-protected-resource' ||
    path === '/.well-known/oauth-protected-resource/mcp' ||
    path === '/.well-known/oauth-protected-resource/recovery/mcp' ||
    path === '/oauth-protected-resource' ||
    path === '/oauth-protected-resource/mcp' ||
    path === '/oauth-protected-resource/recovery/mcp' ||
    path === '/recovery/.well-known/oauth-protected-resource'
  );
}

function isAuthorizePath(request: IncomingMessage): boolean {
  return (
    requestUrl(request).pathname === '/oauth/authorize' || requestUrl(request).pathname === '/recovery/oauth/authorize'
  );
}

function isTokenPath(request: IncomingMessage): boolean {
  return requestUrl(request).pathname === '/oauth/token' || requestUrl(request).pathname === '/recovery/oauth/token';
}

function isRegisterPath(request: IncomingMessage): boolean {
  return (
    requestUrl(request).pathname === '/oauth/register' || requestUrl(request).pathname === '/recovery/oauth/register'
  );
}

function requestId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{8,120}$/.test(value) ? value : undefined;
}

function mutationResponse(config: RecoveryConfig, payload: unknown): Record<string, unknown> {
  const result =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : { result: payload };
  return { ...result, identity: recoveryMachineIdentity(config) };
}

function assertRecoveryGatewayMutationIdentity(
  config: RecoveryConfig,
  args: Record<string, unknown>,
): RecoveryMachineIdentity {
  const suppliedFields = RECOVERY_MUTATION_IDENTITY_FIELDS.filter(
    (field) => typeof args[field] === 'string' && String(args[field]).trim(),
  );
  if (suppliedFields.length === 0) return recoveryMachineIdentity(config);
  return assertRecoveryMutationIdentity(config, args);
}

export async function dispatchRecoveryTool(
  config: RecoveryConfig,
  name: string,
  args: Record<string, unknown>,
  dependencies: { recoverPrimaryRuntime?: typeof recoverPrimaryRuntime } = {},
): Promise<unknown> {
  switch (name) {
    case 'runtime_status':
      return runtimeStatus(config);
    case 'list_recovery_history':
      return listRecoveryHistory(config, typeof args.limit === 'number' ? args.limit : 20);
    case 'list_releases':
      return listReleases(config);
    case 'verify_stable_runtime':
      return verifyStableRuntime(config);
    case 'verify_external_runtime': {
      const verified = await verifyStableRuntime(config);
      const externalConfigured = Boolean(config.publicMcpUrl);
      return {
        ok: externalConfigured ? verified.probes.external_mcp_http?.ok === true : verified.ok,
        externalConfigured,
        external: verified.probes.external_mcp_http,
        mcp: verified.probes.mcp_initialize,
      };
    }
    case 'attest_known_good': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      return mutationResponse(config, await attestKnownGood(config));
    }
    case 'rollback_previous': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      return mutationResponse(config, await rollbackPrevious(config, `recovery-gateway:${args.request_id}`));
    }
    case 'restart_primary_runtime': {
      const restartRequestId = requestId(args.request_id);
      if (!restartRequestId) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      if (
        typeof args.expected_active_release_id !== 'string' ||
        !args.expected_active_release_id.trim() ||
        !Number.isSafeInteger(args.expected_authority_revision) ||
        (args.expected_authority_revision as number) < 1
      ) {
        throw new Error('RECOVERY_RUNTIME_RESTART_AUTHORITY_FENCE_REQUIRED');
      }
      if (args.force_healthy_restart !== undefined && typeof args.force_healthy_restart !== 'boolean')
        throw new Error('RECOVERY_RUNTIME_RESTART_FORCE_INVALID');
      if (
        args.force_healthy_restart === true &&
        (typeof args.expected_runtime_instance_id !== 'string' ||
          args.expected_runtime_instance_id.length < 8 ||
          args.expected_runtime_instance_id.length > 128)
      ) {
        throw new Error('RECOVERY_RUNTIME_RESTART_INSTANCE_FENCE_REQUIRED');
      }
      return mutationResponse(
        config,
        await restartPrimaryRuntime(config, {
          requestId: `recovery-gateway:${restartRequestId}`,
          expectedRuntimeInstanceId:
            args.force_healthy_restart === true ? (args.expected_runtime_instance_id as string) : undefined,
          forceHealthyRestart: args.force_healthy_restart === true,
          expectedActiveReleaseId: args.expected_active_release_id.trim(),
          expectedAuthorityRevision: args.expected_authority_revision as number,
        }),
      );
    }
    case 'restart_primary_connector': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      return mutationResponse(
        config,
        await restartPrimaryConnector(config, {
          requestId: `recovery-gateway:${args.request_id}`,
          forceHealthyRestart: true,
        }),
      );
    }
    case 'recover_primary_runtime': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      const recover = dependencies.recoverPrimaryRuntime ?? recoverPrimaryRuntime;
      return mutationResponse(config, await recover(config, `recovery-gateway:${args.request_id}`));
    }
    case 'stage_and_activate_runtime_release': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      const sourceRepositoryId = config.primaryRuntimeSourceRepositoryId?.trim();
      const configuredRoot = config.primaryRuntimeSourceRoot?.trim();
      if (!sourceRepositoryId || !/^repo_[A-Za-z0-9_-]+$/.test(sourceRepositoryId)) {
        throw new Error('RECOVERY_PRIMARY_RUNTIME_SOURCE_REPOSITORY_ID_REQUIRED');
      }
      if (!configuredRoot || !existsSync(configuredRoot)) {
        throw new Error('RECOVERY_PRIMARY_RUNTIME_SOURCE_ROOT_REQUIRED');
      }
      const gitEnv = runtimeAuthorityFreeEnvironment(process.env);
      const headResult = spawnSync('git', ['-C', configuredRoot, 'rev-parse', '--verify', 'HEAD'], {
        encoding: 'utf8',
        timeout: 10_000,
        env: gitEnv,
      });
      const sourceRevision = (headResult.stdout ?? '').trim().toLowerCase();
      if (headResult.status !== 0 || !/^[a-f0-9]{40}$/.test(sourceRevision)) {
        throw new Error('RECOVERY_PRIMARY_RUNTIME_SOURCE_REVISION_UNAVAILABLE');
      }
      const dirtyResult = spawnSync(
        'git',
        ['-C', configuredRoot, 'status', '--porcelain=v1', '--untracked-files=all'],
        { encoding: 'utf8', timeout: 10_000, env: gitEnv },
      );
      if (dirtyResult.status !== 0) throw new Error('RECOVERY_PRIMARY_RUNTIME_SOURCE_STATUS_UNAVAILABLE');
      if ((dirtyResult.stdout ?? '').trim()) throw new Error('RECOVERY_PRIMARY_RUNTIME_SOURCE_DIRTY');

      const selection = resolveRuntimeReleaseSourceSelection(config.controllerHome, sourceRepositoryId, sourceRevision);
      if (realpathSync(configuredRoot) !== realpathSync(selection.sourceRoot)) {
        throw new Error('RECOVERY_PRIMARY_RUNTIME_SOURCE_REGISTRY_MISMATCH');
      }
      const authority = readRuntimeReleaseAuthority(config.controllerHome);
      if (!authority) throw new Error('RECOVERY_RUNTIME_RELEASE_AUTHORITY_REQUIRED');

      const staged = stageConfiguredRuntimeRelease(
        config,
        sourceRepositoryId,
        sourceRevision,
        {},
        'recovery-gateway:' + args.request_id,
      );
      if (!staged.ok || !staged.release) return mutationResponse(config, staged);

      return mutationResponse(
        config,
        await activateRuntimeRelease(
          config,
          staged.release.manifestPath,
          {},
          {
            requestId: 'recovery-gateway:' + args.request_id,
            expectedSourceRepositoryId: sourceRepositoryId,
            expectedSourceRevision: sourceRevision,
            expectedActiveReleaseId: authority.active.releaseId,
            expectedAuthorityRevision: authority.revision,
          },
        ),
      );
    }
    case 'stage_runtime_release': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      if (
        typeof args.source_repository_id !== 'string' ||
        !/^repo_[A-Za-z0-9_-]+$/.test(args.source_repository_id.trim())
      )
        throw new Error('RECOVERY_SOURCE_REPOSITORY_ID_REQUIRED');
      if (
        typeof args.expected_source_revision !== 'string' ||
        !/^[a-f0-9]{40}$/i.test(args.expected_source_revision.trim())
      )
        throw new Error('RECOVERY_EXPECTED_SOURCE_REVISION_REQUIRED');
      return mutationResponse(
        config,
        stageConfiguredRuntimeRelease(
          config,
          args.source_repository_id.trim(),
          args.expected_source_revision.trim(),
          {},
          'recovery-gateway:' + args.request_id,
        ),
      );
    }
    case 'activate_runtime_release': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      if (typeof args.release_path !== 'string' || !args.release_path.trim())
        throw new Error('RECOVERY_RELEASE_PATH_REQUIRED');
      if (
        typeof args.expected_source_repository_id !== 'string' ||
        !/^repo_[A-Za-z0-9_-]+$/.test(args.expected_source_repository_id.trim())
      )
        throw new Error('RECOVERY_SOURCE_REPOSITORY_ID_REQUIRED');
      if (
        typeof args.expected_source_revision !== 'string' ||
        !/^[a-f0-9]{40}$/i.test(args.expected_source_revision.trim())
      )
        throw new Error('RECOVERY_EXPECTED_SOURCE_REVISION_REQUIRED');
      if (typeof args.expected_active_release_id !== 'string' || !args.expected_active_release_id.trim())
        throw new Error('RECOVERY_EXPECTED_ACTIVE_RELEASE_REQUIRED');
      if (!Number.isInteger(args.expected_authority_revision) || Number(args.expected_authority_revision) < 1)
        throw new Error('RECOVERY_EXPECTED_AUTHORITY_REVISION_REQUIRED');
      const releasePath = args.release_path.trim();
      const manifestPath = basename(releasePath) === 'manifest.json' ? releasePath : join(releasePath, 'manifest.json');
      return mutationResponse(
        config,
        await activateRuntimeRelease(
          config,
          manifestPath,
          {},
          {
            requestId: 'recovery-gateway:' + args.request_id,
            expectedSourceRepositoryId: args.expected_source_repository_id.trim(),
            expectedSourceRevision: args.expected_source_revision.trim(),
            expectedActiveReleaseId: args.expected_active_release_id.trim(),
            expectedAuthorityRevision: Number(args.expected_authority_revision),
          },
        ),
      );
    }
    case 'pin_runtime_release': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      if (typeof args.release_path !== 'string' || !args.release_path.trim())
        throw new Error('RECOVERY_RELEASE_PATH_REQUIRED');
      const releasePath = args.release_path.trim();
      const manifestPath = basename(releasePath) === 'manifest.json' ? releasePath : join(releasePath, 'manifest.json');
      return mutationResponse(
        config,
        await pinRuntimeRelease(config, manifestPath, `recovery-gateway:${args.request_id}`),
      );
    }
    case 'unpin_runtime_release': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      return mutationResponse(config, await unpinRuntimeRelease(config, `recovery-gateway:${args.request_id}`));
    }
    case 'activate_pinned_runtime_release': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      if (typeof args.expected_active_release_id !== 'string' || !args.expected_active_release_id.trim())
        throw new Error('RECOVERY_EXPECTED_ACTIVE_RELEASE_REQUIRED');
      if (!Number.isInteger(args.expected_authority_revision) || Number(args.expected_authority_revision) < 1)
        throw new Error('RECOVERY_EXPECTED_AUTHORITY_REVISION_REQUIRED');
      return mutationResponse(
        config,
        await activatePinnedRuntimeRelease(
          config,
          {},
          {
            requestId: `recovery-gateway:${args.request_id}`,
            expectedActiveReleaseId: args.expected_active_release_id.trim(),
            expectedAuthorityRevision: Number(args.expected_authority_revision),
          },
        ),
      );
    }
    case 'release_session_status': {
      if (typeof args.session_id !== 'string' || !args.session_id.trim())
        throw new Error('RECOVERY_RELEASE_SESSION_ID_REQUIRED');
      return readReleaseSession(config.controllerHome, args.session_id.trim()) ?? null;
    }
    case 'advance_runtime_release_session': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      return mutationResponse(
        config,
        await advanceConfiguredRuntimeRelease(
          config,
          RECOVERY_RUNTIME_RELEASE_PROVIDER,
          `recovery-gateway:${args.request_id}`,
        ),
      );
    }
    case 'prepare_runtime_release_session': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      if (
        typeof args.source_repository_id !== 'string' ||
        !/^repo_[A-Za-z0-9_-]+$/.test(args.source_repository_id.trim())
      ) {
        throw new Error('RELEASE_SESSION_SOURCE_REPOSITORY_ID_REQUIRED');
      }
      if (
        typeof args.expected_source_revision !== 'string' ||
        !/^[a-f0-9]{40}$/i.test(args.expected_source_revision.trim())
      ) {
        throw new Error('RELEASE_SESSION_SOURCE_REVISION_REQUIRED');
      }
      return mutationResponse(
        config,
        await prepareRuntimeReleaseSession(
          config,
          args.source_repository_id.trim(),
          args.expected_source_revision.trim(),
          'recovery-gateway:' + args.request_id,
        ),
      );
    }
    case 'verify_runtime_release_session_candidate': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      if (typeof args.session_id !== 'string' || !args.session_id.trim())
        throw new Error('RECOVERY_RELEASE_SESSION_ID_REQUIRED');
      return mutationResponse(
        config,
        await bootAndVerifyConfiguredRuntimeReleaseSessionCandidate(
          config,
          args.session_id.trim(),
          `recovery-gateway:${args.request_id}`,
        ),
      );
    }
    case 'cutover_runtime_release_session': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      if (typeof args.session_id !== 'string' || !args.session_id.trim())
        throw new Error('RECOVERY_RELEASE_SESSION_ID_REQUIRED');
      return mutationResponse(
        config,
        await cutoverConfiguredRuntimeReleaseSession(
          config,
          args.session_id.trim(),
          `recovery-gateway:${args.request_id}`,
        ),
      );
    }
    case 'cancel_runtime_release_session': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      if (typeof args.session_id !== 'string' || !args.session_id.trim())
        throw new Error('RECOVERY_RELEASE_SESSION_ID_REQUIRED');
      return mutationResponse(
        config,
        await cancelConfiguredRuntimeReleaseSession(
          config,
          args.session_id.trim(),
          `recovery-gateway:${args.request_id}`,
        ),
      );
    }
    case 'rollback_runtime_release_session': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      if (typeof args.session_id !== 'string' || !args.session_id.trim())
        throw new Error('RECOVERY_RELEASE_SESSION_ID_REQUIRED');
      return mutationResponse(
        config,
        await rollbackConfiguredRuntimeReleaseSession(
          config,
          args.session_id.trim(),
          {},
          `recovery-gateway:${args.request_id}`,
        ),
      );
    }
    case 'promote_runtime_release_session_known_good': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      if (typeof args.session_id !== 'string' || !args.session_id.trim())
        throw new Error('RECOVERY_RELEASE_SESSION_ID_REQUIRED');
      return mutationResponse(
        config,
        await promoteConfiguredRuntimeReleaseSessionKnownGood(
          config,
          args.session_id.trim(),
          {},
          `recovery-gateway:${args.request_id}`,
        ),
      );
    }
    case 'migrate_controller_home': {
      const migrationRequestId = requestId(args.request_id);
      if (!migrationRequestId) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      if (typeof args.canonical_source_root !== 'string' || !args.canonical_source_root.trim())
        throw new Error('RECOVERY_CONTROLLER_HOME_MIGRATION_SOURCE_REQUIRED');
      if (typeof args.expected_source_revision !== 'string' || !args.expected_source_revision.trim())
        throw new Error('RECOVERY_CONTROLLER_HOME_MIGRATION_SOURCE_REVISION_REQUIRED');
      return scheduleRecoveryControllerHomeMigration(config, {
        requestId: migrationRequestId,
        canonicalSourceRoot: args.canonical_source_root.trim(),
        expectedSourceRevision: args.expected_source_revision.trim(),
      });
    }
    case 'restart_public_tunnel': {
      if (!requestId(args.request_id)) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      assertRecoveryGatewayMutationIdentity(config, args);
      return mutationResponse(config, await repairPublicTunnel(config));
    }
    case 'reconnect_primary_connector':
      return reconnectMain(config);
    default:
      throw new Error('RECOVERY_TOOL_NOT_FOUND');
  }
}

/**
 * Stable identity of the release step the daemon is currently driving. A step
 * that keeps failing without progressing (same session, phase, and revision)
 * must not fork a full Recovery executable every interval forever.
 */
function releaseReconciliationFingerprint(decision: {
  action?: unknown;
  session?: { sessionId?: unknown; phase?: unknown; revision?: unknown };
}): string {
  return [
    typeof decision.action === 'string' ? decision.action : 'none',
    typeof decision.session?.sessionId === 'string' ? decision.session.sessionId : 'none',
    typeof decision.session?.phase === 'string' ? decision.session.phase : 'none',
    typeof decision.session?.revision === 'number' ? String(decision.session.revision) : 'none',
  ].join(':');
}

/**
 * Retry schedule for the automatic release driver. A step that fails without
 * progressing (same fingerprint) backs off exponentially up to a bounded cap so a
 * non-converging release degrades into a slow retry instead of a
 * full-executable fork storm that starves this daemon, the Recovery gateway it
 * serves, and every tunnel behind it. Progress, or a new session/step, resets the
 * schedule; a successful step restores the base interval.
 */
export function nextReleaseReconcileBackoff(
  prior: { fingerprint?: string; consecutiveFailures: number },
  failed: boolean,
  fingerprint: string | undefined,
): { fingerprint?: string; consecutiveFailures: number; delayMs: number } {
  if (!failed) {
    return { fingerprint: undefined, consecutiveFailures: 0, delayMs: RECOVERY_AUTOMATIC_RELEASE_INTERVAL_MS };
  }
  const nextFingerprint = fingerprint ?? 'unknown';
  const consecutiveFailures = nextFingerprint === prior.fingerprint ? Math.max(1, prior.consecutiveFailures) + 1 : 1;
  return {
    fingerprint: nextFingerprint,
    consecutiveFailures,
    delayMs: Math.min(
      RECOVERY_AUTOMATIC_RELEASE_INTERVAL_MS * 2 ** (consecutiveFailures - 1),
      RECOVERY_AUTOMATIC_RELEASE_FAILURE_BACKOFF_MAX_MS,
    ),
  };
}

async function runAutomaticReleaseReconciliationStep(
  config: RecoveryConfig,
  observed: { fingerprint?: string } = {},
  selectedDecision?: ReturnType<typeof decideConfiguredRuntimeReleaseReconciliation>,
): Promise<void> {
  // Most daemon ticks are no-ops. Decide that in the resident process first so
  // a healthy/current source does not fork a complete Recovery executable every
  // fifteen seconds merely to rediscover the same result. The short-lived child
  // remains the mutation boundary whenever a durable release action is needed.
  const decision =
    selectedDecision ??
    decideConfiguredRuntimeReleaseReconciliation(config.controllerHome, () =>
      configuredRuntimeReleaseSourceState(config),
    );
  observed.fingerprint = decision.required ? releaseReconciliationFingerprint(decision) : undefined;
  if (!decision.required) return;

  const release = readCurrentRecoveryRelease(config.controllerHome);
  if (!release) throw new Error('RECOVERY_AUTOMATIC_RELEASE_CURRENT_RECOVERY_UNKNOWN');
  const executable = join(release.releasePath, 'forge-recovery');
  if (!existsSync(executable)) throw new Error('RECOVERY_AUTOMATIC_RELEASE_EXECUTABLE_UNAVAILABLE');
  const result = await runBoundedChild(
    executable,
    [RECOVERY_INTERNAL_RELEASE_RECONCILE_COMMAND, '--controller-home', config.controllerHome],
    {
      timeoutMs: RECOVERY_AUTOMATIC_RELEASE_STEP_TIMEOUT_MS,
      maxOutputBytes: 64 * 1024,
      forwardSignals: false,
      env: runtimeAuthorityFreeEnvironment(process.env),
    },
  );
  if (result.status !== 0 || result.failureCode || result.timedOut) {
    const detail = result.failureCode ?? result.error ?? (result.stderr.trim() || `exit=${result.status}`);
    throw new Error(`RECOVERY_AUTOMATIC_RELEASE_STEP_FAILED: ${detail.slice(0, 500)}`);
  }
  let envelope: unknown;
  try {
    envelope = JSON.parse(result.stdout);
  } catch {
    throw new Error('RECOVERY_AUTOMATIC_RELEASE_PROTOCOL_INVALID');
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope))
    throw new Error('RECOVERY_AUTOMATIC_RELEASE_PROTOCOL_INVALID');
  const parsed = envelope as {
    ok?: unknown;
    attempted?: unknown;
    error?: unknown;
    decision?: { reason?: unknown; action?: unknown };
    result?: { detail?: unknown };
  };
  if (parsed.ok !== true) {
    const detail =
      typeof parsed.error === 'string'
        ? parsed.error
        : typeof parsed.result?.detail === 'string'
          ? parsed.result.detail
          : 'automatic release reconciliation failed';
    throw new Error(`RECOVERY_AUTOMATIC_RELEASE_STEP_FAILED: ${detail.slice(0, 500)}`);
  }
  if (parsed.decision?.action) {
    process.stdout.write(
      JSON.stringify({
        at: new Date().toISOString(),
        action: 'automatic_release_reconcile',
        reason: parsed.decision?.reason,
        releaseAction: parsed.decision?.action,
      }) + '\n',
    );
  }
}

/** New soaking candidates cannot inherit the generic 15-minute error backoff. */
export function boundReleaseReconcileDelayForAcceptance(delayMs: number, deadlinePending: boolean): number {
  return deadlinePending ? Math.min(delayMs, RECOVERY_AUTOMATIC_RELEASE_INTERVAL_MS) : delayMs;
}

async function startAutomaticReleaseReconciliation(config: RecoveryConfig): Promise<never> {
  let lastFailedFingerprint: string | undefined;
  let consecutiveFailures = 0;
  for (;;) {
    const observed: { fingerprint?: string } = {};
    let acceptanceDeadlinePending = false;
    let failure: string | undefined;
    try {
      // All active opted-in soaking predecessors keep a 15s reconciliation
      // cap even when a legal successor is the current coordinator target.
      // Incomplete inventories must also avoid the generic long backoff.
      try {
        acceptanceDeadlinePending = activeRuntimeReleaseSessions(config.controllerHome).some(
          (item) =>
            item.phase === 'soaking' && item.receipts.some((receipt) => receipt.id === 'acceptance_timeout_policy_v1'),
        );
      } catch {
        acceptanceDeadlinePending = true;
      }
      const decision = decideConfiguredRuntimeReleaseReconciliation(config.controllerHome, () =>
        configuredRuntimeReleaseSourceState(config),
      );
      observed.fingerprint = decision.required ? releaseReconciliationFingerprint(decision) : undefined;
      acceptanceDeadlinePending ||=
        decision.session?.phase === 'soaking' &&
        decision.session.receipts.some((r) => r.id === 'acceptance_timeout_policy_v1');
      // ReleaseSession cutover owns the one Connector drain/quietness fence.
      // A read-only busy pre-gate here would prevent that drain from ever
      // starting under sustained MCP traffic, starving the verified candidate.
      if (decision.required) await runAutomaticReleaseReconciliationStep(config, observed, decision);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      process.stderr.write(`automatic release reconciliation failed: ${failure}\n`);
    }
    const backoff = nextReleaseReconcileBackoff(
      { fingerprint: lastFailedFingerprint, consecutiveFailures },
      Boolean(failure),
      observed.fingerprint,
    );
    lastFailedFingerprint = backoff.fingerprint;
    consecutiveFailures = backoff.consecutiveFailures;
    if (failure && backoff.delayMs > RECOVERY_AUTOMATIC_RELEASE_INTERVAL_MS) {
      process.stderr.write(
        `automatic release reconciliation backing off ${Math.round(backoff.delayMs / 1000)}s after ${backoff.consecutiveFailures} consecutive failures of ${backoff.fingerprint}\n`,
      );
    }
    // Safety deadline has priority over generic exponential failure backoff.
    // Bound every reconciliation attempt to at most 15 seconds while an opted-in
    // Candidate B is soaking, even when the same provider error repeats.
    await new Promise((resolveSleep) =>
      setTimeout(resolveSleep, boundReleaseReconcileDelayForAcceptance(backoff.delayMs, acceptanceDeadlinePending)),
    );
  }
}

async function startRecoveryDaemon(config: RecoveryConfig): Promise<void> {
  const runtimeIdentity = writeRecoveryRuntimeIdentity(config.controllerHome, 'daemon');

  // The Recovery gateway is the control plane used to repair every other
  // Recovery subsystem. Bind it before starting background work. A reconcile
  // or watchdog tick may perform expensive synchronous setup before its first
  // await, so invoking those loops first can leave a live daemon process with
  // no listening gateway.
  const backgroundTimer = setTimeout(() => {
    void startAutomaticReleaseReconciliation(config).catch((error) => {
      process.stderr.write(
        `Recovery release driver failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exit(1);
    });
    if (config.installProfile !== 'manual') {
      void startWatchdog(config, runtimeIdentity).catch((error) => {
        process.stderr.write(`Recovery monitor failed: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(1);
      });
    }
  }, 0);
  backgroundTimer.unref?.();

  await startGateway(config, runtimeIdentity);
}

/** Bounded children extend the existing Recovery execution boundary, never its mutation authority. */
export function createRecoveryToolExecutor(
  config: RecoveryConfig,
  options: {
    releasePath?: string;
    runChild?: typeof runBoundedChild;
    /** Observation budget only; it never shortens the activation child execution budget. */
    activationObservationMs?: number;
  } = {},
): (name: string, args: Record<string, unknown>) => Promise<unknown> {
  // Resolve/verify the immutable executable once at Gateway startup, not by
  // synchronously hashing the Recovery binary on every HTTP tool request.
  const releasePath = options.releasePath ?? readCurrentRecoveryRelease(config.controllerHome)?.releasePath;
  if (!releasePath) throw new Error('RECOVERY_TOOL_EXECUTABLE_UNAVAILABLE');
  const runChild = options.runChild ?? runBoundedChild;
  const activationObservationMs = Math.max(1, options.activationObservationMs ?? 750);
  let activeStatus = 0;
  let activeActivation = 0;
  let activeCandidateCapacity = 0;
  const usesCandidateCapacity = (name: string): boolean =>
    name === 'stage_runtime_release' ||
    name === 'prepare_runtime_release_session' ||
    name === 'verify_runtime_release_session_candidate' ||
    name === 'advance_runtime_release_session';
  type ActivationTask = {
    fingerprint: string;
    startedAt: string;
    state: 'running' | 'succeeded' | 'failed';
    value?: unknown;
    error?: Error;
  };
  const activationTasks = new Map<string, ActivationTask>();

  const activationRunning = (rawRequestId: string, startedAt: string) => ({
    status: 'running' as const,
    tool: 'activate_runtime_release',
    requestId: rawRequestId,
    recoveryRequestId: `recovery-gateway:${rawRequestId}`,
    startedAt,
    identity: recoveryMachineIdentity(config),
    detail:
      'Runtime activation continues under the existing Recovery mutation authority; observation detached before terminal completion.',
    reconcile: {
      mode: 'repeat_same_request' as const,
      tool: 'activate_runtime_release',
      requestId: rawRequestId,
    },
  });

  const executeChild = async (name: string, input: string, status: boolean): Promise<unknown> => {
    const result = await runChild(
      join(releasePath, 'forge-recovery'),
      [RECOVERY_INTERNAL_TOOL_COMMAND, '--controller-home', config.controllerHome],
      {
        input,
        timeoutMs: status ? 10_000 : 15 * 60_000,
        maxOutputBytes: 1024 * 1024,
        forwardSignals: false,
        env: runtimeAuthorityFreeEnvironment(process.env),
      },
    );
    if (result.status !== 0 || result.failureCode || result.timedOut) {
      // The child may have crossed a mutation boundary. Never automatically
      // retry/re-key a failed observation; the existing lock/journal decides.
      throw new Error(
        `RECOVERY_TOOL_OUTCOME_UNKNOWN: ${result.failureCode ?? 'worker failed'}; inspect the existing request before retrying a mutation.`,
      );
    }
    let envelope;
    try {
      envelope = JSON.parse(result.stdout);
    } catch {
      throw new Error(
        'RECOVERY_TOOL_OUTCOME_UNKNOWN: invalid worker response; inspect the existing request before retrying a mutation.',
      );
    }
    if (
      envelope?.schemaVersion !== 1 ||
      typeof envelope.ok !== 'boolean' ||
      (envelope.ok && !Object.hasOwn(envelope, 'value'))
    ) {
      throw new Error(
        'RECOVERY_TOOL_OUTCOME_UNKNOWN: invalid worker response; inspect the existing request before retrying a mutation.',
      );
    }
    if (!envelope.ok) throw new Error(typeof envelope.error === 'string' ? envelope.error : 'RECOVERY_TOOL_FAILED');
    return envelope.value;
  };

  return async (name, args) => {
    if (!RECOVERY_TOOLS.some((tool) => tool.name === name)) throw new Error('RECOVERY_TOOL_REQUEST_INVALID');
    const status = name === 'runtime_status' || name === 'list_recovery_history';
    const input = JSON.stringify({ name, args });
    if (Buffer.byteLength(input) > 64 * 1024) throw new Error('RECOVERY_REQUEST_TOO_LARGE');

    if (name === 'activate_runtime_release') {
      const rawRequestId = requestId(args.request_id);
      if (!rawRequestId) throw new Error('RECOVERY_REQUEST_ID_REQUIRED');
      const fingerprint = createHash('sha256').update(input).digest('hex');
      const existing = activationTasks.get(rawRequestId);
      if (existing) {
        if (existing.fingerprint !== fingerprint)
          throw new Error(
            'RECOVERY_REQUEST_ID_CONFLICT: activate_runtime_release arguments changed for the same request_id',
          );
        if (existing.state === 'succeeded') return existing.value;
        if (existing.state === 'failed') throw existing.error ?? new Error('RECOVERY_TOOL_FAILED');
        return activationRunning(rawRequestId, existing.startedAt);
      }

      const lock = readRecoveryOperationLock(config.controllerHome);
      if (lock && recoveryOperationLockOwnerAlive(lock)) {
        if (lock.action === 'activate_runtime_release' && lock.requestId === `recovery-gateway:${rawRequestId}`) {
          return activationRunning(rawRequestId, lock.acquiredAt);
        }
        throw new Error('RECOVERY_BUSY: execution capacity reached; no operation was started.');
      }
      if (activeActivation >= 1)
        throw new Error('RECOVERY_BUSY: execution capacity reached; no operation was started.');

      activeActivation += 1;
      const task: ActivationTask = {
        fingerprint,
        startedAt: new Date().toISOString(),
        state: 'running',
      };
      activationTasks.set(rawRequestId, task);
      while (activationTasks.size > 8) {
        const removable = Array.from(activationTasks.entries()).find(([, candidate]) => candidate.state !== 'running');
        if (!removable) break;
        activationTasks.delete(removable[0]);
      }

      const execution = executeChild(name, input, false);
      void execution
        .then(
          (value) => {
            task.state = 'succeeded';
            task.value = value;
          },
          (error) => {
            task.state = 'failed';
            task.error = error instanceof Error ? error : new Error(String(error));
          },
        )
        .finally(() => {
          activeActivation = Math.max(0, activeActivation - 1);
        });

      const observed = await Promise.race([
        execution.then(
          (value) => ({ terminal: true as const, value }),
          (error) => ({ terminal: true as const, error: error instanceof Error ? error : new Error(String(error)) }),
        ),
        new Promise<{ terminal: false }>((resolveObservation) => {
          const timer = setTimeout(() => resolveObservation({ terminal: false }), activationObservationMs);
          timer.unref?.();
        }),
      ]);
      if (observed.terminal) {
        if ('error' in observed) throw observed.error;
        return observed.value;
      }
      return activationRunning(rawRequestId, task.startedAt);
    }

    const usesCandidateSlot = usesCandidateCapacity(name);
    if (status ? activeStatus >= 2 : usesCandidateSlot && activeCandidateCapacity >= 1) {
      throw new Error('RECOVERY_BUSY: execution capacity reached; no operation was started.');
    }
    if (status) activeStatus += 1;
    else if (usesCandidateSlot) activeCandidateCapacity += 1;
    try {
      return await executeChild(name, input, status);
    } finally {
      if (status) activeStatus -= 1;
      else if (usesCandidateSlot) activeCandidateCapacity = Math.max(0, activeCandidateCapacity - 1);
    }
  };
}

async function startGateway(config: RecoveryConfig, daemonIdentity?: RecoveryRuntimeIdentity): Promise<void> {
  const gateway = config.gateway;
  if (
    !gateway ||
    gateway.host !== '127.0.0.1' ||
    !Number.isInteger(gateway.port) ||
    gateway.port < 1024 ||
    gateway.port > 65535
  ) {
    throw new Error('RECOVERY_GATEWAY_CONFIG_INVALID');
  }
  let runtimeIdentity: RecoveryRuntimeIdentity | undefined = daemonIdentity;
  const executeTool = createRecoveryToolExecutor(config, { releasePath: runtimeIdentity?.releasePath });
  let activeMcpRequests = 0;
  let latestMcpActivityAt: number | undefined;
  const recentMutations = new Map<string, Array<{ at: number; requestKey: string }>>();
  const oauthCodes = new Map<string, PendingOAuthCode>();
  const oauthClients = new Map<string, OAuthClient>();
  const recoveryTools = RECOVERY_TOOLS.map((tool) => ({
    ...tool,
    securitySchemes: TOOL_SECURITY_SCHEMES,
    _meta: { securitySchemes: TOOL_SECURITY_SCHEMES },
  })) as unknown as Tool[];
  const recoveryMcp = new RecoveryMcpServer({
    tools: recoveryTools,
    dispatchTool: async (name, args, context) => {
      if (
        name === 'attest_known_good' ||
        name === 'rollback_previous' ||
        name === 'restart_primary_runtime' ||
        name === 'restart_primary_connector' ||
        name === 'recover_primary_runtime' ||
        name === 'stage_runtime_release' ||
        name === 'activate_runtime_release' ||
        name === 'pin_runtime_release' ||
        name === 'unpin_runtime_release' ||
        name === 'activate_pinned_runtime_release' ||
        name === 'prepare_runtime_release_session' ||
        name === 'verify_runtime_release_session_candidate' ||
        name === 'cutover_runtime_release_session' ||
        name === 'promote_runtime_release_session_known_good' ||
        name === 'migrate_controller_home' ||
        name === 'restart_public_tunnel'
      ) {
        const now = Date.now();
        const window = (recentMutations.get(context.remoteAddress) ?? []).filter((entry) => now - entry.at < 60_000);
        const mutationRequestId = requestId(args.request_id);
        const requestKey = mutationRequestId ? `${name}:${mutationRequestId}` : `${name}:unkeyed:${now}`;
        if (!window.some((entry) => entry.requestKey === requestKey)) {
          if (window.length >= 3) throw new Error('Recovery mutation rate limit exceeded.');
          window.push({ at: now, requestKey });
        }
        recentMutations.set(context.remoteAddress, window);
      }
      return await executeTool(name, args);
    },
  });
  const server = createServer(async (request, response) => {
    if (request.method === 'OPTIONS') {
      response.statusCode = 204;
      setCorsHeaders(response);
      response.end();
      return;
    }
    if (request.method === 'GET' && matchesAnyPath(request.url, ['/health', '/recovery/health'])) {
      const watchdog = observeRecoveryWatchdogHealth(config.controllerHome, config.installProfile !== 'manual');
      json(response, 200, {
        status: watchdog.ok ? 'ok' : 'degraded',
        service: 'forge-standalone-recovery',
        watchdog: {
          ok: watchdog.ok,
          detail: watchdog.detail,
          pulseAgeMs: 'pulseAgeMs' in watchdog ? watchdog.pulseAgeMs : undefined,
          tickAgeMs: 'tickAgeMs' in watchdog ? watchdog.tickAgeMs : undefined,
          releaseRevision:
            'runtimeIdentity' in watchdog
              ? watchdog.runtimeIdentity?.releaseRevision
              : runtimeIdentity?.releaseRevision,
          pid: 'runtimeIdentity' in watchdog ? watchdog.runtimeIdentity?.pid : runtimeIdentity?.pid,
        },
        version: FORGE_VERSION,
        ...(runtimeIdentity
          ? {
              releasePath: runtimeIdentity.releasePath,
              releaseRevision: runtimeIdentity.releaseRevision,
              sourceCommit: runtimeIdentity.sourceCommit,
              manifestSha256: runtimeIdentity.manifestSha256,
            }
          : {}),
        requests: {
          draining: recoveryGatewayIsDraining(config.controllerHome),
          activeMcpRequests,
          ...(latestMcpActivityAt !== undefined
            ? { latestMcpActivityAgeMs: Math.max(0, Date.now() - latestMcpActivityAt) }
            : {}),
        },
      });
      return;
    }
    if (request.method === 'GET' && isProtectedResourceMetadataPath(request)) {
      json(response, 200, recoveryProtectedResourceMetadata(request, config));
      return;
    }
    if (request.method === 'GET' && isOAuthMetadataPath(request)) {
      json(response, 200, recoveryAuthorizationServerMetadata(request, config));
      return;
    }
    if ((request.method === 'GET' || request.method === 'POST') && isAuthorizePath(request)) {
      const params =
        request.method === 'GET' ? requestUrl(request).searchParams : parseUrlEncoded(await readBody(request));
      const redirectUri = params.get('redirect_uri');
      const clientId = params.get('client_id');
      const responseType = params.get('response_type');
      if (!redirectUri || !clientId || responseType !== 'code' || !isSafeRecoveryOAuthRedirectUri(redirectUri)) {
        json(response, 400, { error: 'invalid_request' });
        return;
      }
      if (request.method === 'GET') {
        html(response, 200, renderAuthorizeForm(params));
        return;
      }
      const expectedPassphrase = readMcpServiceOAuthPassphrase(config.controllerHome);
      const suppliedPassphrase = params.get('passphrase') ?? '';
      if (!expectedPassphrase || !secureEqual(suppliedPassphrase, expectedPassphrase)) {
        html(response, 401, renderAuthorizeForm(params, 'Invalid passphrase.'));
        return;
      }
      reserveRecoveryOAuthCodeCapacity(oauthCodes, clientId);
      const code = randomUUID();
      oauthCodes.set(code, {
        clientId,
        redirectUri,
        codeChallenge: params.get('code_challenge') ?? undefined,
        codeChallengeMethod: params.get('code_challenge_method') ?? undefined,
        resource: params.get('resource') ?? undefined,
        scope: params.get('scope') ?? undefined,
        createdAt: Date.now(),
      });
      const callback = new URL(redirectUri);
      callback.searchParams.set('code', code);
      const state = params.get('state');
      if (state) callback.searchParams.set('state', state);
      response.statusCode = 302;
      response.setHeader('location', callback.toString());
      response.end();
      return;
    }
    if (request.method === 'POST' && isRegisterPath(request)) {
      let body: Record<string, unknown> = {};
      try {
        const raw = await readBody(request);
        body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        /* tolerate minimal DCR clients */
      }
      let registrationIdentity: ReturnType<typeof recoveryOAuthClientRegistrationIdentity>;
      try {
        registrationIdentity = recoveryOAuthClientRegistrationIdentity(body);
      } catch (error) {
        auditGateway({ oauth: 'register', outcome: 'invalid_client_metadata' });
        json(response, 400, {
          error: 'invalid_client_metadata',
          error_description: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      const { clientId, owner } = registrationIdentity;
      const reused = oauthClients.has(clientId);
      const clientSecret = randomUUID();
      const authMethod = tokenAuthMethod(body.token_endpoint_auth_method);
      oauthClients.set(clientId, {
        clientId,
        clientSecret: authMethod === 'none' ? undefined : clientSecret,
        tokenEndpointAuthMethod: authMethod,
        owner,
        createdAt: Date.now(),
      });
      auditGateway({
        oauth: 'register',
        outcome: reused ? 'reused' : 'created',
        client_owner: owner,
        token_endpoint_auth_method: authMethod,
      });
      json(response, 201, {
        ...body,
        client_id: clientId,
        ...(authMethod === 'none' ? {} : { client_secret: clientSecret }),
        client_secret_expires_at: 0,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        token_endpoint_auth_method: authMethod,
        grant_types: ['authorization_code'],
        response_types: ['code'],
        ...(owner === 'recovery_verifier' ? { forge_client_owner: owner, forge_client_reused: reused } : {}),
      });
      return;
    }
    if (request.method === 'POST' && isTokenPath(request)) {
      let params: URLSearchParams;
      try {
        params = await parseRequestParameters(request);
      } catch {
        auditGateway({ oauth: 'token', outcome: 'invalid_request' });
        json(response, 400, { error: 'invalid_request' });
        return;
      }
      if (params.get('grant_type') !== 'authorization_code') {
        auditGateway({ oauth: 'token', outcome: 'unsupported_grant_type' });
        json(response, 400, { error: 'unsupported_grant_type' });
        return;
      }
      const basicCredentials = parseBasicClientCredentials(request);
      const code = params.get('code');
      const clientId = basicCredentials?.clientId ?? params.get('client_id') ?? '';
      const clientSecret = basicCredentials?.clientSecret ?? params.get('client_secret') ?? '';
      const redirectUri = params.get('redirect_uri') ?? '';
      const verifier = params.get('code_verifier') ?? '';
      const pending = code ? oauthCodes.get(code) : undefined;
      if (
        !code ||
        !pending ||
        pending.clientId !== clientId ||
        pending.redirectUri !== redirectUri ||
        Date.now() - pending.createdAt > RECOVERY_OAUTH_CODE_TTL_MS
      ) {
        auditGateway({ oauth: 'token', outcome: 'invalid_grant' });
        json(response, 400, { error: 'invalid_grant' });
        return;
      }
      const registeredClient = oauthClients.get(clientId);
      if (registeredClient?.clientSecret && !secureEqual(clientSecret, registeredClient.clientSecret)) {
        auditGateway({
          oauth: 'token',
          outcome: 'invalid_client',
          token_endpoint_auth_method: registeredClient.tokenEndpointAuthMethod,
        });
        response.setHeader('www-authenticate', 'Basic realm="forge-recovery-oauth"');
        json(response, 401, { error: 'invalid_client' });
        return;
      }
      if (!codeChallengeMatches(verifier, pending.codeChallenge, pending.codeChallengeMethod)) {
        auditGateway({ oauth: 'token', outcome: 'invalid_grant_pkce' });
        json(response, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
        return;
      }
      oauthCodes.delete(code);
      const token = gatewayToken(config);
      if (!token) {
        auditGateway({ oauth: 'token', outcome: 'server_error' });
        json(response, 503, { error: 'server_error', error_description: 'Recovery token is not configured' });
        return;
      }
      auditGateway({ oauth: 'token', outcome: 'issued' });
      json(response, 200, {
        access_token: token,
        token_type: 'Bearer',
        expires_in: RECOVERY_ACCESS_TOKEN_EXPIRES_IN_SECONDS,
        scope: pending.scope || RECOVERY_OAUTH_SCOPE,
      });
      return;
    }
    const mcpRequest = classifyRecoveryMcpRequest(request, gatewayToken(config));
    if (mcpRequest === 'not_mcp' || mcpRequest === 'method_not_supported') {
      json(response, 404, { error: 'NOT_FOUND' });
      return;
    }
    if (mcpRequest === 'auth_required') {
      response.setHeader('www-authenticate', recoveryWwwAuthenticate(request, config));
      json(response, 401, recoveryUnauthorizedBody());
      return;
    }
    if (recoveryGatewayIsDraining(config.controllerHome)) {
      response.setHeader('retry-after', '1');
      json(response, 503, { error: 'RECOVERY_DRAINING' });
      return;
    }
    let body: unknown;
    if (request.method === 'POST') {
      if (!/^application\/json(?:\s*;|$)/i.test(String(request.headers['content-type'] ?? ''))) {
        json(response, 415, { error: 'RECOVERY_CONTENT_TYPE_REQUIRED' });
        return;
      }
      try {
        body = JSON.parse(await readBody(request));
      } catch {
        json(response, 400, rpcError(null, -32700, 'Invalid JSON.'));
        return;
      }
    }
    activeMcpRequests += 1;
    latestMcpActivityAt = Date.now();
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      activeMcpRequests = Math.max(0, activeMcpRequests - 1);
      latestMcpActivityAt = Date.now();
    };
    response.once('finish', settle);
    response.once('close', settle);
    try {
      await recoveryMcp.handle(request, response, body);
    } finally {
      if (response.writableEnded || response.destroyed) settle();
    }
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(gateway.port, gateway.host, () => resolveListen());
  });
  runtimeIdentity ??= writeRecoveryRuntimeIdentity(config.controllerHome, 'gateway');
  process.stdout.write(
    JSON.stringify({ status: 'ready', host: gateway.host, port: gateway.port, runtimeIdentity }) + '\n',
  );
}

const isDirectExecution =
  import.meta.main === true || Boolean(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);

if (isDirectExecution) {
  void cli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
