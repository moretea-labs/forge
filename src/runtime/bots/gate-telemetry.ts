import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getRepository } from '../repositories/registry';
import type { BotCadencePhase, BotFocusPathRule, BotPhaseExitGate, BotSessionRun } from './types';

const PLACEHOLDER_EVIDENCE_RE = /^(none|n\/a|na|todo|tbd|pending|skip|skipped|pass|ok|done|placeholder|test)$/i;

export function resolveRepoRootForBotRun(controllerHome: string, repoId: string | undefined): string | undefined {
  if (!repoId?.trim()) return undefined;
  try {
    const repo = getRepository(repoId.trim(), controllerHome);
    const root = repo.localRoot || repo.canonicalRoot;
    return root && existsSync(root) ? root : undefined;
  } catch {
    return undefined;
  }
}

function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

export function matchPathPattern(targetPath: string, rawPattern: string): boolean {
  const target = targetPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const pattern = rawPattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!target || !pattern) return false;
  const targetLower = target.toLowerCase();
  const patternLower = pattern.toLowerCase();
  const baseName = targetLower.split('/').pop() ?? targetLower;

  if (patternLower.endsWith('/**')) {
    const prefix = patternLower.slice(0, -3);
    return targetLower === prefix || targetLower.startsWith(`${prefix}/`);
  }
  if (patternLower.endsWith('/')) {
    return targetLower.startsWith(patternLower);
  }
  if (patternLower.startsWith('**/')) {
    const sub = patternLower.slice(3);
    return sub.includes('*')
      ? wildcardToRegExp(sub).test(baseName) || wildcardToRegExp(sub).test(targetLower)
      : baseName === sub || targetLower.endsWith(`/${sub}`) || targetLower === sub;
  }
  if (patternLower.includes('*')) {
    const re = wildcardToRegExp(patternLower);
    return patternLower.includes('/') ? re.test(targetLower) : re.test(baseName) || re.test(targetLower);
  }
  return targetLower.includes(patternLower);
}

function runGitTelemetrySync(repoRoot: string, args: string[], timeout: number): string {
  return execFileSync('git', args, {
    cwd: repoRoot,
    timeout,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

export function sampleGitDirtyMtimes(
  repoRoot: string | undefined,
  allowedPaths?: string[],
): Record<string, number> | null {
  if (!repoRoot || !existsSync(repoRoot)) return null;
  try {
    const output = runGitTelemetrySync(repoRoot, ['--no-optional-locks', 'status', '--porcelain', '-z', '-uall'], 2000);
    const hasScope = Array.isArray(allowedPaths) && allowedPaths.length > 0;
    const mtimes: Record<string, number> = {};
    let count = 0;
    const entries = output.split('\0');
    for (let i = 0; i < entries.length; i += 1) {
      const rawEntry = entries[i];
      if (!rawEntry || rawEntry.length < 4) continue;
      const statusX = rawEntry[0];
      const statusY = rawEntry[1];
      const relPath = rawEntry.slice(3);
      if (statusX === 'R' || statusX === 'C' || statusY === 'R' || statusY === 'C') {
        i += 1;
      }
      if (!relPath) continue;
      if (hasScope && !allowedPaths!.some((pattern) => matchPathPattern(relPath, pattern))) {
        continue;
      }
      try {
        mtimes[relPath] = Math.trunc(statSync(join(repoRoot, relPath)).mtimeMs);
      } catch {
        mtimes[relPath] = -1;
      }
      count += 1;
      if (count >= 400) break;
    }
    return mtimes;
  } catch {
    return null;
  }
}

export function computeGitTurnDelta(
  prevMtimes: Record<string, number> | undefined,
  currMtimes: Record<string, number> | null,
): string[] {
  if (!currMtimes) return [];
  const prev = prevMtimes ?? {};
  const changed: string[] = [];
  for (const [path, mtime] of Object.entries(currMtimes)) {
    if (!Object.hasOwn(prev, path) || prev[path] !== mtime) {
      changed.push(path);
    }
  }
  return changed.sort().slice(0, 64);
}

export function inferFocusTagFromPaths(paths: string[], rules: BotFocusPathRule[] | undefined): string | null {
  if (paths.length === 0 || !rules || rules.length === 0) return null;
  for (const rule of rules) {
    if (!rule.focusTag?.trim() || !Array.isArray(rule.pathPatterns) || rule.pathPatterns.length === 0) continue;
    const allMatch = paths.every((p) => rule.pathPatterns.some((pattern) => matchPathPattern(p, pattern)));
    if (allMatch) return rule.focusTag.trim().toLowerCase();
  }
  return null;
}

function isValidStructuredRefValue(val: string): boolean {
  const clean = val.trim();
  if (clean.length < 4) return false;
  if (PLACEHOLDER_EVIDENCE_RE.test(clean)) return false;
  return true;
}

function isFailedEvidenceValue(val: string): boolean {
  const lower = val.trim().toLowerCase();
  return lower === 'failed' || lower === 'fail' || lower.includes(':failed') || lower.endsWith(':fail');
}

export function verifyEvidenceRefs(
  evidenceRefs: string[],
  repoRoot: string | undefined,
): { verifiedRefs: string[]; unverifiedRefs: string[] } {
  const verifiedRefs: string[] = [];
  const unverifiedRefs: string[] = [];
  for (const raw of evidenceRefs) {
    const ref = raw.trim();
    if (!ref) continue;
    if (ref.startsWith('commit:')) {
      const sha = ref.slice('commit:'.length).trim();
      if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
        unverifiedRefs.push(ref);
        continue;
      }
      if (!repoRoot) {
        verifiedRefs.push(ref);
        continue;
      }
      try {
        runGitTelemetrySync(repoRoot, ['rev-parse', '--verify', `${sha}^{commit}`], 1500);
        verifiedRefs.push(ref);
      } catch {
        unverifiedRefs.push(ref);
      }
      continue;
    }
    if (ref.startsWith('process:')) {
      const val = ref.slice('process:'.length).trim();
      if (isValidStructuredRefValue(val) && !isFailedEvidenceValue(val)) verifiedRefs.push(ref);
      else unverifiedRefs.push(ref);
      continue;
    }
    if (ref.startsWith('check:')) {
      const val = ref.slice('check:'.length).trim();
      if (isValidStructuredRefValue(val) && !isFailedEvidenceValue(val)) verifiedRefs.push(ref);
      else unverifiedRefs.push(ref);
      continue;
    }
    if (ref.startsWith('requirement:')) {
      const val = ref.slice('requirement:'.length).trim();
      if (isValidStructuredRefValue(val)) verifiedRefs.push(ref);
      else unverifiedRefs.push(ref);
      continue;
    }
    unverifiedRefs.push(ref);
  }
  return { verifiedRefs, unverifiedRefs };
}

export interface PhaseExitGateEvaluation {
  passed: boolean;
  reasons: string[];
  warnings: string[];
  missingArtifactKeys: string[];
  violatedPaths: string[];
}

export function evaluatePhaseExitGate(input: {
  phase: BotCadencePhase;
  run: BotSessionRun;
  mergedArtifacts: Record<string, string>;
  effectiveTargets: string[];
  newlyModifiedGitTargets: string[];
  recordedMutationPaths?: string[];
  hasPeerActiveRuns?: boolean;
  phaseEvidenceRefs: string[];
  verifiedEvidenceRefs: string[];
}): PhaseExitGateEvaluation {
  const gate: BotPhaseExitGate | undefined = input.phase.exitGate;
  const reasons: string[] = [];
  const warnings: string[] = [];
  const missingArtifactKeys: string[] = [];
  const violatedPaths: string[] = [];

  // Hard-block readonly phase mutations ONLY on objective per-run mutation receipts.
  // Ambient git mtime drift (e.g. build outputs like dist/** or non-bot concurrent sessions)
  // is downgraded to a soft warning so unrelated workspace activity never deadlocks phase shifts.
  const recordedReadonlyMutations =
    input.recordedMutationPaths && input.recordedMutationPaths.length > 0 ? input.recordedMutationPaths : [];
  if (input.phase.writePolicy === 'readonly' && recordedReadonlyMutations.length > 0) {
    for (const p of recordedReadonlyMutations) violatedPaths.push(p);
    reasons.push(`READONLY_PHASE_MUTATION: ${recordedReadonlyMutations.slice(0, 5).join(', ')}`);
  } else if (
    input.phase.writePolicy === 'readonly' &&
    !input.hasPeerActiveRuns &&
    input.newlyModifiedGitTargets.length > 0
  ) {
    const IGNORED_DERIVED_PREFIXES = ['dist/', 'build/', '.build/', 'DerivedData/', 'node_modules/'];
    const ambientChanges = input.newlyModifiedGitTargets.filter(
      (target) =>
        !IGNORED_DERIVED_PREFIXES.some((prefix) => target.startsWith(prefix) || target.includes(`/${prefix}`)),
    );
    if (ambientChanges.length > 0) {
      warnings.push(`READONLY_PHASE_GIT_ADVISORY: ${ambientChanges.slice(0, 5).join(', ')}`);
    }
  }

  // Soft scope advisory for allowedPaths (never hard-blocks Agent Loop).
  if (
    input.phase.writePolicy === 'scoped' &&
    Array.isArray(input.run.allowedPaths) &&
    input.run.allowedPaths.length > 0 &&
    input.effectiveTargets.length > 0
  ) {
    const outOfBounds = input.effectiveTargets.filter(
      (target) => !input.run.allowedPaths!.some((allowed) => matchPathPattern(target, allowed)),
    );
    if (outOfBounds.length > 0) {
      warnings.push(`SCOPED_SCOPE_ADVISORY: ${outOfBounds.slice(0, 5).join(', ')}`);
    }
  }

  if (gate) {
    if (gate.requireSelectedRequirement && !input.run.activeRequirementId) {
      reasons.push('MISSING_SELECTED_REQUIREMENT');
    }
    if (Array.isArray(gate.requiredArtifactKeys) && gate.requiredArtifactKeys.length > 0) {
      for (const key of gate.requiredArtifactKeys) {
        if (!input.mergedArtifacts[key]?.trim()) {
          missingArtifactKeys.push(key);
        }
      }
      if (missingArtifactKeys.length > 0) {
        reasons.push(`MISSING_REQUIRED_ARTIFACTS: ${missingArtifactKeys.join(', ')}`);
      }
    }
    if (gate.requireEvidenceRefs && input.phaseEvidenceRefs.length === 0) {
      reasons.push('MISSING_EVIDENCE_REFS');
    }
    if (gate.requireVerifiedEvidence && input.verifiedEvidenceRefs.length === 0) {
      reasons.push('MISSING_VERIFIED_EVIDENCE (accepted prefixes: process:<id>, check:<id>, requirement:<id>)');
    }
    if (Array.isArray(gate.denyPathPatterns) && gate.denyPathPatterns.length > 0) {
      const denied = input.effectiveTargets.filter((target) =>
        gate.denyPathPatterns!.some((pattern) => matchPathPattern(target, pattern)),
      );
      if (denied.length > 0) {
        for (const p of denied) violatedPaths.push(p);
        reasons.push(`DENIED_PATH_MUTATION: ${denied.slice(0, 5).join(', ')}`);
      }
    }
  }

  return {
    passed: reasons.length === 0,
    reasons,
    warnings,
    missingArtifactKeys,
    violatedPaths: Array.from(new Set(violatedPaths)),
  };
}

export function collectPhaseEvidence(
  turns: BotSessionRun['turns'],
  phaseKey: string,
  phaseStartedAt: string,
  activeRequirementId: string | null | undefined,
): { phaseEvidenceRefs: string[]; verifiedEvidenceRefs: string[] } {
  const scopedReqId = activeRequirementId?.trim() || null;
  const phaseStartMs = Date.parse(phaseStartedAt);
  const hasValidPhaseStart = Number.isFinite(phaseStartMs);
  const matchingTurns = turns.filter((t) => {
    if (t.phaseId !== phaseKey) return false;
    if ((t.selectedRequirementId?.trim() || null) !== scopedReqId) return false;
    const recordedMs = Date.parse(t.recordedAt);
    return hasValidPhaseStart && Number.isFinite(recordedMs) && recordedMs >= phaseStartMs;
  });
  return {
    phaseEvidenceRefs: Array.from(new Set(matchingTurns.flatMap((t) => t.evidenceRefs ?? []))),
    verifiedEvidenceRefs: Array.from(new Set(matchingTurns.flatMap((t) => t.verifiedEvidenceRefs ?? []))),
  };
}
