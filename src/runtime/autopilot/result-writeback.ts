import {
  currentRequirementSemanticRevision,
  currentRequirementSpecRevision,
  readRequirement,
  reviseRequirementSemantic,
  type Requirement,
} from '../control-plane/persistence/requirement-store';
import { writeControllerResult, type ControllerResultRecord } from '../evidence/result-store';
import type { AutopilotRun } from './types';

export interface AutopilotRunWritebackInput {
  controllerHome: string;
  repoId: string;
  requirementId: string;
  run: Pick<
    AutopilotRun,
    | 'runId'
    | 'status'
    | 'requirementRevision'
    | 'requirementSpecRevision'
    | 'stopReason'
    | 'lastSummary'
    | 'evidenceRefs'
    | 'usage'
    | 'updatedAt'
  >;
  sessionId: string;
  principalId: string;
  now?: () => string;
}

export type AutopilotRunWritebackOutcome =
  | {
      recorded: true;
      result: ControllerResultRecord;
      requirement: Requirement;
      runMarker: string;
    }
  | {
      recorded: false;
      reason: 'already_recorded' | 'run_still_running' | 'requirement_terminal' | 'spec_revision_stale';
      runMarker: string;
    };

/**
 * Explicitly records a durable AutopilotRun outcome into the canonical Result
 * store and appends its evidence refs onto the Requirement WITHOUT mutating
 * lifecycle state (`done`/`cancelled`), goals, acceptanceCriteria, or
 * `specRevision`.
 */
export function recordAutopilotRunResultToRequirement(
  input: AutopilotRunWritebackInput,
): AutopilotRunWritebackOutcome {
  const runMarker = `autopilot-run:${input.run.runId}`;
  if (input.run.status === 'running') {
    return { recorded: false, reason: 'run_still_running', runMarker };
  }

  const requirementRecord = readRequirement({ controllerHome: input.controllerHome }, input.requirementId);
  if (!requirementRecord) {
    throw new Error(`AUTOPILOT_WRITEBACK_REQUIREMENT_NOT_FOUND:${input.requirementId}`);
  }
  const current = requirementRecord.value;
  if (current.state === 'done' || current.state === 'cancelled') {
    return { recorded: false, reason: 'requirement_terminal', runMarker };
  }

  const existingEvidence = current.acceptedEvidenceRefs ?? [];
  if (existingEvidence.includes(runMarker)) {
    return { recorded: false, reason: 'already_recorded', runMarker };
  }

  // Never silently attach evidence from a run executed against an older spec.
  if (
    input.run.requirementSpecRevision !== undefined &&
    input.run.requirementSpecRevision !== currentRequirementSpecRevision(current)
  ) {
    return { recorded: false, reason: 'spec_revision_stale', runMarker };
  }

  const result = writeControllerResult({
    controllerHome: input.controllerHome,
    repoId: input.repoId,
    sessionId: input.sessionId,
    principalId: input.principalId,
    kind: input.run.status === 'completed' ? 'finalization' : 'validation',
    value: {
      schemaVersion: 1,
      source: 'autopilot_run',
      runId: input.run.runId,
      requirementId: input.requirementId,
      repoId: input.repoId,
      status: input.run.status,
      requirementRevision: input.run.requirementRevision,
      ...(input.run.requirementSpecRevision !== undefined
        ? { requirementSpecRevision: input.run.requirementSpecRevision }
        : {}),
      ...(input.run.stopReason ? { stopReason: input.run.stopReason } : {}),
      ...(input.run.lastSummary ? { lastSummary: input.run.lastSummary.slice(0, 2_000) } : {}),
      evidenceRefs: input.run.evidenceRefs.slice(-50),
      usage: input.run.usage,
      updatedAt: input.run.updatedAt,
    },
  });

  const mergedEvidence = [
    ...new Set([...existingEvidence, runMarker, result.resultRef, ...input.run.evidenceRefs]),
  ].slice(-100);

  const requirement = reviseRequirementSemantic(
    { controllerHome: input.controllerHome, ...(input.now ? { now: input.now } : {}) },
    input.requirementId,
    {
      expectedRevision: currentRequirementSemanticRevision(current),
      acceptedEvidenceRefs: mergedEvidence,
      ...(input.run.lastSummary ? { progressSummary: input.run.lastSummary.slice(0, 2_000) } : {}),
    },
  );

  return { recorded: true, result, requirement, runMarker };
}
