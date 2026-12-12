/**
 * ReleaseSession Candidate B service installation, retirement, orphan cleanup, and canary receipts.
 *
 * Extracted from standalone-recovery/core.ts so Candidate B OS service lifecycle
 * and canary receipt assertions live in one focused unit.
 */
import { existsSync, readdirSync, rmSync } from 'fs';
import { dirname, resolve } from 'path';
import { systemdUserUnitName, systemdUserUnitPath } from '../platform/systemd-user';
import { readReleaseSession, type ReleaseSession } from '../release/release-session';
import { systemdRuntimeInstallCommands, writePackageRuntimeSystemdUserService } from '../root/package-runtime-service';
import { publishRuntimeRelease } from '../root/release-store';
import { removeRetiredCandidateExecutionLane, type readStableExecutionLane } from '../root/runtime-lane';
import {
  forgeRuntimeServicePaths,
  installForgeRuntimeService,
  readForgeRuntimeServiceConfig,
  syncForgeRuntimeActiveEntrypoint,
  uninstallForgeRuntimeService,
} from '../root/service';
import { observeRuntimeStatus } from '../root/status';
import { runtimeAuthorityFreeEnvironment } from '../shared/process-environment';
import { currentUid } from './launchd-port-control';
import { audit, command, type CommandRunner, type RecoveryConfig, type VerifyResult } from './recovery-shared';

export async function installReleaseSessionCandidateService(
  session: ReleaseSession,
  runCommand: CommandRunner = command,
): Promise<void> {
  const candidateRelease = session.candidateRelease;
  if (!candidateRelease) throw new Error('RELEASE_SESSION_CANDIDATE_RELEASE_REQUIRED');
  const home = session.candidate.controllerHome;
  const serviceConfig = readForgeRuntimeServiceConfig(forgeRuntimeServicePaths(home).configPath);
  if (
    resolve(serviceConfig.controllerHome) !== resolve(home) ||
    serviceConfig.port !== session.candidate.port ||
    resolve(serviceConfig.authTokenFile) !== resolve(session.candidate.authTokenFile)
  )
    throw new Error('RELEASE_SESSION_CANDIDATE_SERVICE_CONTRACT_MISMATCH');

  const operationId = `release-session-candidate-${session.sessionId}`;
  const authority = publishRuntimeRelease(home, candidateRelease.manifestPath, operationId);
  if (
    authority.active.releaseId !== candidateRelease.releaseId ||
    authority.active.artifactIdentity !== candidateRelease.artifactIdentity ||
    authority.active.manifestSha256 !== candidateRelease.manifestSha256
  )
    throw new Error('RELEASE_SESSION_CANDIDATE_AUTHORITY_MISMATCH');
  syncForgeRuntimeActiveEntrypoint(home);

  if (process.platform === 'darwin') {
    await installForgeRuntimeService({
      config: serviceConfig,
      // Ignored in release mode; a non-empty bounded path keeps bootstrap fallback explicit.
      runnerPath: candidateRelease.manifestPath,
    });
    return;
  }
  if (process.platform === 'linux') {
    const env = runtimeAuthorityFreeEnvironment(process.env);
    writePackageRuntimeSystemdUserService(home, env);
    for (const args of systemdRuntimeInstallCommands(forgeRuntimeServicePaths(home).label)) {
      const result = await runCommand('systemctl', args, 20_000);
      if (!result.ok)
        throw new Error(
          `RELEASE_SESSION_CANDIDATE_SYSTEMD_INSTALL_FAILED: ${result.stderr || result.stdout || 'systemctl'}`,
        );
    }
    return;
  }
  throw new Error(`RELEASE_SESSION_CANDIDATE_SERVICE_PLATFORM_UNSUPPORTED: ${process.platform}`);
}

export interface ReleaseSessionCandidateRetirement {
  ok: boolean;
  detail: string;
}

export function cleanupRetiredCandidateLane(
  config: RecoveryConfig,
  session: ReleaseSession,
): ReleaseSessionCandidateRetirement {
  try {
    const removed = removeRetiredCandidateExecutionLane(session.stable, session.candidate);
    if (removed) {
      audit(config, 'release_session_candidate_lane_cleaned', {
        sessionId: session.sessionId,
        candidateControllerHome: session.candidate.controllerHome,
        phase: session.phase,
      });
    }
    return {
      ok: true,
      detail: removed
        ? 'Candidate B Controller Home was removed after terminal ReleaseSession cleanup'
        : 'Candidate B Controller Home was already absent after terminal ReleaseSession cleanup',
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    audit(config, 'release_session_candidate_lane_cleanup_failed', {
      sessionId: session.sessionId,
      candidateControllerHome: session.candidate.controllerHome,
      phase: session.phase,
      detail,
    });
    return { ok: false, detail };
  }
}

export async function stopCandidateServiceAtHome(
  home: string,
  runCommand: CommandRunner = command,
): Promise<ReleaseSessionCandidateRetirement> {
  try {
    if (process.platform === 'darwin') {
      try {
        await uninstallForgeRuntimeService(home);
      } catch (error) {
        const uid = await currentUid();
        if (uid === undefined) {
          return { ok: false, detail: error instanceof Error ? error.message : String(error) };
        }
        const paths = forgeRuntimeServicePaths(home);
        const loaded = await runCommand('launchctl', ['print', `gui/${uid}/${paths.label}`], 5_000);
        if (loaded.ok) {
          return { ok: false, detail: error instanceof Error ? error.message : String(error) };
        }
        // An already-absent launchd job is an idempotent retirement. Remove only
        // its stale installed declaration, then verify the Runtime itself below.
        rmSync(paths.installedPlistPath, { force: true });
      }
    } else if (process.platform === 'linux') {
      const label = forgeRuntimeServicePaths(home).label;
      const unitName = systemdUserUnitName(label);
      const stopped = await runCommand('systemctl', ['--user', 'disable', '--now', unitName], 20_000);
      const stoppedDetail = `${stopped.stderr}\n${stopped.stdout}`;
      const unitPath = systemdUserUnitPath(unitName);
      const busUnavailable = /failed to connect to bus|no medium found/i.test(stoppedDetail);
      const candidateAlreadyAbsent = busUnavailable && !existsSync(unitPath) && !observeRuntimeStatus(home).running;
      if (
        !stopped.ok &&
        !candidateAlreadyAbsent &&
        !/not loaded|not found|does not exist|no such file/i.test(stoppedDetail)
      ) {
        return {
          ok: false,
          detail: `RELEASE_SESSION_CANDIDATE_SYSTEMD_STOP_FAILED: ${stoppedDetail.trim() || stopped.status}`,
        };
      }
      rmSync(unitPath, { force: true });
      if (!candidateAlreadyAbsent) {
        const reloaded = await runCommand('systemctl', ['--user', 'daemon-reload'], 20_000);
        if (!reloaded.ok) {
          return {
            ok: false,
            detail: `RELEASE_SESSION_CANDIDATE_SYSTEMD_RELOAD_FAILED: ${reloaded.stderr || reloaded.stdout || reloaded.status}`,
          };
        }
      }
    } else {
      return { ok: false, detail: `RELEASE_SESSION_CANDIDATE_SERVICE_PLATFORM_UNSUPPORTED: ${process.platform}` };
    }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }

  const observation = observeRuntimeStatus(home);
  if (observation.running) {
    return { ok: false, detail: 'RELEASE_SESSION_CANDIDATE_STILL_RUNNING_AFTER_RETIREMENT' };
  }
  return { ok: true, detail: 'Candidate B persistent service is absent and its Runtime process is not running' };
}

export async function stopReleaseSessionCandidateService(
  session: ReleaseSession,
  runCommand: CommandRunner = command,
): Promise<ReleaseSessionCandidateRetirement> {
  return stopCandidateServiceAtHome(session.candidate.controllerHome, runCommand);
}

export async function reconcileOrphanCandidateLanes(
  config: RecoveryConfig,
  stable: ReturnType<typeof readStableExecutionLane>,
  sessions: ReleaseSession[],
): Promise<void> {
  const candidateRoot = resolve(dirname(resolve(config.controllerHome)), 'candidate-runtime-lanes');
  if (!existsSync(candidateRoot)) return;
  const knownHomes = new Set(sessions.map((session) => resolve(session.candidate.controllerHome)));
  const entries = readdirSync(candidateRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name));
  if (entries.length > 512) throw new Error(`RELEASE_SESSION_CANDIDATE_LANE_INVENTORY_INCOMPLETE: ${entries.length}`);

  for (const entry of entries) {
    const candidateHome = resolve(candidateRoot, entry.name);
    if (knownHomes.has(candidateHome)) continue;
    try {
      // Reuse ReleaseSession's own id parser as the identity fence. A directory
      // whose name is not a valid session id is visible debt, not delete authority.
      if (readReleaseSession(config.controllerHome, entry.name)) continue;
    } catch (error) {
      audit(config, 'release_session_orphan_candidate_identity_invalid', {
        candidateControllerHome: candidateHome,
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    let candidateConfig;
    try {
      candidateConfig = readForgeRuntimeServiceConfig(forgeRuntimeServicePaths(candidateHome).configPath, {
        missingRepositoryRoot: 'omit',
      });
    } catch (error) {
      audit(config, 'release_session_orphan_candidate_service_contract_unproven', {
        sessionId: entry.name,
        candidateControllerHome: candidateHome,
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (resolve(candidateConfig.controllerHome) !== candidateHome || candidateConfig.port === stable.port) {
      audit(config, 'release_session_orphan_candidate_service_contract_mismatch', {
        sessionId: entry.name,
        candidateControllerHome: candidateHome,
        configuredControllerHome: candidateConfig.controllerHome,
        configuredPort: candidateConfig.port,
        stablePort: stable.port,
      });
      continue;
    }

    let running = true;
    try {
      running = observeRuntimeStatus(candidateHome).running;
    } catch (error) {
      audit(config, 'release_session_orphan_candidate_owner_unknown', {
        sessionId: entry.name,
        candidateControllerHome: candidateHome,
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (running) {
      audit(config, 'release_session_orphan_candidate_active_owner', {
        sessionId: entry.name,
        candidateControllerHome: candidateHome,
      });
      continue;
    }

    const retirement = await stopCandidateServiceAtHome(candidateHome);
    if (!retirement.ok) {
      audit(config, 'release_session_orphan_candidate_service_retirement_failed', {
        sessionId: entry.name,
        candidateControllerHome: candidateHome,
        detail: retirement.detail,
      });
      continue;
    }
    try {
      const removed = removeRetiredCandidateExecutionLane(stable, {
        controllerHome: candidateHome,
        sessionId: entry.name,
      });
      if (removed) {
        audit(config, 'release_session_orphan_candidate_lane_cleaned', {
          sessionId: entry.name,
          candidateControllerHome: candidateHome,
        });
      }
    } catch (error) {
      audit(config, 'release_session_orphan_candidate_lane_cleanup_failed', {
        sessionId: entry.name,
        candidateControllerHome: candidateHome,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export function candidateCanaryReceipts(
  session: ReleaseSession,
  verified: VerifyResult,
  observeCandidateRuntime: typeof observeRuntimeStatus = observeRuntimeStatus,
): Array<{ id: string; kind: 'candidate_canary'; summary: string }> {
  const observation = observeCandidateRuntime(session.candidate.controllerHome);
  if (
    !verified.runtime.ok ||
    !verified.runtime.running ||
    !verified.runtime.ready ||
    verified.runtime.stale ||
    !observation.running ||
    !observation.ready ||
    observation.stale
  ) {
    throw new Error('RELEASE_SESSION_CANDIDATE_RUNTIME_NOT_READY_AFTER_RESTART');
  }
  const diagnostics = observation.snapshot?.readiness.diagnostics;
  const mcpProbeNames = [
    'mcp_initialize',
    'mcp_initialized_notification',
    'mcp_tools_list',
    'mcp_read_only_call',
    'mcp_session_close',
  ];
  const failedMcp = mcpProbeNames.filter((name) => verified.probes[name]?.ok !== true);
  if (failedMcp.length > 0) throw new Error(`RELEASE_SESSION_CANDIDATE_MCP_CANARY_FAILED: ${failedMcp.join(',')}`);
  if (diagnostics?.scheduler.outcome !== 'pass') throw new Error('RELEASE_SESSION_CANDIDATE_SCHEDULER_CANARY_FAILED');
  if (
    diagnostics?.database.outcome !== 'pass' ||
    diagnostics?.releaseCoherence.outcome !== 'pass' ||
    diagnostics?.mcpEndToEnd.outcome !== 'pass'
  ) {
    throw new Error('RELEASE_SESSION_CANDIDATE_RUNTIME_DIAGNOSTICS_FAILED');
  }
  return [
    {
      id: 'recovery',
      kind: 'candidate_canary',
      summary:
        'Candidate B stopped and restarted through Recovery service lifecycle and returned whole-Runtime healthy',
    },
    {
      id: 'mcp',
      kind: 'candidate_canary',
      summary:
        'Candidate B MCP initialize/tools-list/read-only-call/session-close passed using the Candidate credential',
    },
    {
      id: 'scheduler',
      kind: 'candidate_canary',
      summary: 'Candidate B scheduler readiness diagnostic passed after recovery restart',
    },
    {
      id: 'controller',
      kind: 'candidate_canary',
      summary: 'Candidate B controller read-only facade completed through MCP after restart',
    },
  ];
}
