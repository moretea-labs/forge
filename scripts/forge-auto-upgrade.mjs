#!/usr/bin/env node
/**
 * Forge Autonomous Self-Upgrade Driver
 *
 * Compares the active immutable Runtime commit against a target Git commit (default: HEAD on main)
 * and, when authorized by the repo's full_delegation envelope, drives the canonical
 * ReleaseSession pipeline (prepare -> verify Candidate B -> cutover -> soak -> promote known-good)
 * with zero interactive approval prompts and automatic rollback on failure.
 *
 * Usage:
 *   node scripts/forge-auto-upgrade.mjs --status
 *   node scripts/forge-auto-upgrade.mjs --dry-run [--commit <sha>] [--min-lag <n>]
 *   node scripts/forge-auto-upgrade.mjs --apply   [--commit <sha>] [--min-lag <n>]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const FORGE_REPO_ID = 'repo_123b7cf58b6b17b5cbe46a56';
const DEFAULT_CONTROLLER_HOME = join(homedir(), '.forge', 'controller');
const DEFAULT_REPO_ROOT = resolve(process.cwd());

function parseArgs(argv) {
  const args = {
    mode: 'status',
    commit: '',
    minLag: 1,
    controllerHome: DEFAULT_CONTROLLER_HOME,
    repoRoot: DEFAULT_REPO_ROOT,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--status') args.mode = 'status';
    else if (a === '--dry-run') args.mode = 'dry-run';
    else if (a === '--apply') args.mode = 'apply';
    else if (a === '--commit' && argv[i + 1]) args.commit = argv[++i].trim();
    else if (a === '--min-lag' && argv[i + 1]) args.minLag = Math.max(1, Number.parseInt(argv[++i], 10) || 1);
    else if (a === '--controller-home' && argv[i + 1]) args.controllerHome = resolve(argv[++i]);
    else if (a === '--repo-root' && argv[i + 1]) args.repoRoot = resolve(argv[++i]);
  }
  return args;
}

function findBunBinary() {
  const candidates = [
    process.env.BUN_BIN,
    join(homedir(), '.bun', 'bin', 'bun'),
    '/opt/homebrew/bin/bun',
    '/usr/local/bin/bun',
    'bun',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'bun' || existsSync(c)) return c;
  }
  return 'bun';
}

function callLocalRecoveryHelper(repoRoot, actionId, input = {}) {
  const bun = findBunBinary();
  const helper = join(repoRoot, 'scripts', 'forge-local-recovery-helper.mjs');
  const requestId = `auto-upgrade-${actionId}-${Date.now()}`;
  const reqLine = JSON.stringify({
    schemaVersion: 1,
    type: 'execute',
    requestId,
    actionId,
    input,
  });
  const proc = spawnSync(bun, [helper], {
    cwd: repoRoot,
    input: reqLine + '\n',
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (proc.error) {
    throw new Error(`LOCAL_RECOVERY_HELPER_SPAWN_FAILED: ${proc.error.message}`);
  }
  const lines = String(proc.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && parsed.type === 'result') {
        if (!parsed.ok) {
          const code = parsed.error?.code || 'LOCAL_RECOVERY_ERROR';
          const msg = parsed.error?.message || 'Local recovery action failed';
          throw new Error(`${code}: ${msg}`);
        }
        return parsed.result;
      }
    } catch (e) {
      if (String(e.message || '').includes(':')) throw e;
    }
  }
  throw new Error(`LOCAL_RECOVERY_NO_RESULT (exit=${proc.status}): ${String(proc.stderr || '').slice(0, 400)}`);
}

function readDelegationPolicy(controllerHome) {
  const p = join(controllerHome, 'config', 'bots', 'profiles.json');
  if (!existsSync(p)) return { authorized: false, reason: 'profiles.json missing' };
  const data = JSON.parse(readFileSync(p, 'utf8'));
  const env = data?.repoPolicies?.[FORGE_REPO_ID]?.delegationEnvelope;
  if (!env) return { authorized: false, reason: 'missing delegationEnvelope on forge repoPolicy' };
  const authorized = env.mode === 'full_delegation' && env.maxEffectClass === 'remote_write';
  return {
    authorized,
    mode: env.mode,
    maxEffectClass: env.maxEffectClass,
    reason: authorized ? 'ok' : 'delegationEnvelope not full_delegation/remote_write',
  };
}

function git(repoRoot, args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
}

function appendAudit(controllerHome, event) {
  const auditPath = join(controllerHome, 'audit', 'auto-upgrade-history.jsonl');
  mkdirSync(dirname(auditPath), { recursive: true });
  appendFileSync(auditPath, JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n', 'utf8');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const targetCommit = args.commit
    ? git(args.repoRoot, ['rev-parse', args.commit])
    : git(args.repoRoot, ['rev-parse', 'HEAD']);
  const branch = git(args.repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const delegation = readDelegationPolicy(args.controllerHome);

  let runtimeStatus = null;
  let recoveryError = null;
  try {
    runtimeStatus = callLocalRecoveryHelper(args.repoRoot, 'runtime_status', {});
  } catch (err) {
    recoveryError = err.message;
  }

  const rawReleaseId =
    runtimeStatus?.identity?.targetRuntime?.activeReleaseId || runtimeStatus?.snapshot?.releaseId || '';
  const releaseIdCommit = /^\d+-([0-9a-f]{7,40})$/i.exec(rawReleaseId)?.[1] || null;
  const activeCommit =
    runtimeStatus?.activeRelease?.sourceCommit ||
    runtimeStatus?.runtimeGeneration?.sourceCommit ||
    runtimeStatus?.release?.sourceCommit ||
    releaseIdCommit ||
    null;

  let commitsAhead = null;
  if (activeCommit) {
    try {
      commitsAhead = Number.parseInt(
        git(args.repoRoot, ['rev-list', '--count', `${activeCommit}..${targetCommit}`]),
        10,
      );
    } catch {
      commitsAhead = null;
    }
  }

  const summary = {
    mode: args.mode,
    repoId: FORGE_REPO_ID,
    branch,
    targetCommit,
    activeCommit,
    commitsAhead,
    minLag: args.minLag,
    delegation,
    recoveryReady: runtimeStatus !== null,
    recoveryError,
    shouldUpgrade:
      delegation.authorized &&
      runtimeStatus !== null &&
      activeCommit !== null &&
      activeCommit !== targetCommit &&
      commitsAhead !== null &&
      commitsAhead >= args.minLag,
  };

  if (args.mode === 'status' || args.mode === 'dry-run') {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (!delegation.authorized) {
    appendAudit(args.controllerHome, { ...summary, outcome: 'blocked', reason: delegation.reason });
    console.error(JSON.stringify({ ...summary, outcome: 'blocked', reason: delegation.reason }, null, 2));
    process.exitCode = 2;
    return;
  }
  if (!summary.recoveryReady) {
    appendAudit(args.controllerHome, { ...summary, outcome: 'blocked', reason: recoveryError });
    console.error(JSON.stringify({ ...summary, outcome: 'blocked', reason: recoveryError }, null, 2));
    process.exitCode = 2;
    return;
  }
  if (!summary.shouldUpgrade) {
    appendAudit(args.controllerHome, { ...summary, outcome: 'noop' });
    console.log(JSON.stringify({ ...summary, outcome: 'noop' }, null, 2));
    return;
  }

  const lockPath = join(args.controllerHome, 'locks', 'auto-upgrade.lock');
  mkdirSync(dirname(lockPath), { recursive: true });
  if (existsSync(lockPath)) {
    const msg = 'AUTO_UPGRADE_LOCKED: another upgrade run appears active';
    appendAudit(args.controllerHome, { ...summary, outcome: 'skipped', reason: msg });
    console.log(JSON.stringify({ ...summary, outcome: 'skipped', reason: msg }, null, 2));
    return;
  }
  writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), targetCommit }),
    'utf8',
  );
  try {
    const prep = callLocalRecoveryHelper(args.repoRoot, 'prepare_runtime_release_session', {
      source_repository_id: FORGE_REPO_ID,
      expected_source_revision: targetCommit,
    });
    const adv = callLocalRecoveryHelper(args.repoRoot, 'advance_runtime_release_session', {});
    const result = { ...summary, outcome: 'advanced', prepare: prep, advance: adv };
    appendAudit(args.controllerHome, result);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    rmSync(lockPath, { force: true });
  }
}

main();
