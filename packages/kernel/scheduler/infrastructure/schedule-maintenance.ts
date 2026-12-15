import { createHash } from 'crypto';
import { existsSync, readdirSync, rmSync, statSync } from 'fs';
import { join } from 'path';
import type { RepositorySchedule, ScheduleDecision, ScheduleOccurrence } from '../domain/schedule';
import { readScheduleJsonFile, schedulerSystemRoot, withScheduleGlobalLock } from './storage-primitives';

export interface ScheduleHistoryCleanupResult {
  removedOccurrencePaths: string[];
  removedDecisionPaths: string[];
  reclaimedBytes: number;
  unknownReclaimedByteCount: number;
  inspected: number;
  eligible: number;
  attempted: number;
  retained: number;
  budgetExhausted: boolean;
  skippedByReason: Record<string, number>;
  errors: string[];
}

export interface ScheduleOccurrenceIndexSnapshot {
  active: Array<{ occurrenceId: string }>;
  recent: Array<{ occurrenceId: string }>;
}

export interface ScheduleHistoryCleanupDeps {
  readOccurrenceIndex: (controllerHome: string, repoId: string) => ScheduleOccurrenceIndexSnapshot;
  getOccurrence: (controllerHome: string, repoId: string, occurrenceId: string) => ScheduleOccurrence | undefined;
}

function schedulesRoot(controllerHome: string): string {
  return join(schedulerSystemRoot(controllerHome), 'schedules');
}

function retainedOccurrenceIds(index: ScheduleOccurrenceIndexSnapshot): Set<string> {
  return new Set([...index.active, ...index.recent].map((entry) => entry.occurrenceId));
}

function activeOccurrenceStatus(status: ScheduleOccurrence['status']): boolean {
  return status === 'created' || status === 'queued' || status === 'running';
}

export function cleanupScheduleOccurrenceHistoryImpl(
  controllerHome: string,
  repoId: string,
  input: { maxEntries?: number; maxRemovals?: number },
  deps: ScheduleHistoryCleanupDeps,
): ScheduleHistoryCleanupResult {
  const maxEntries = Math.max(1, Math.trunc(input.maxEntries ?? 2_000));
  const maxRemovals = Math.max(0, Math.trunc(input.maxRemovals ?? 50));
  const result: ScheduleHistoryCleanupResult = {
    removedOccurrencePaths: [],
    removedDecisionPaths: [],
    reclaimedBytes: 0,
    unknownReclaimedByteCount: 0,
    inspected: 0,
    eligible: 0,
    attempted: 0,
    retained: 0,
    budgetExhausted: false,
    skippedByReason: {},
    errors: [],
  };
  const skip = (reason: string) => {
    result.retained += 1;
    result.skippedByReason[reason] = (result.skippedByReason[reason] ?? 0) + 1;
  };
  const recordRemoval = (path: string, kind: 'occurrence' | 'decision') => {
    try {
      result.reclaimedBytes += statSync(path).size;
    } catch {
      result.unknownReclaimedByteCount += 1;
    }
    rmSync(path, { force: true });
    const relativePath =
      kind === 'occurrence' ? `occurrences/${path.split('/').pop()}` : `decisions/${path.split('/').pop()}`;
    if (kind === 'occurrence') result.removedOccurrencePaths.push(relativePath);
    else result.removedDecisionPaths.push(relativePath);
  };
  const canInspect = () => {
    if (result.inspected >= maxEntries) {
      result.budgetExhausted = true;
      return false;
    }
    result.inspected += 1;
    return true;
  };
  const canRemove = () => {
    if (result.attempted >= maxRemovals) {
      result.budgetExhausted = true;
      return false;
    }
    result.attempted += 1;
    return true;
  };

  const occurrenceRoot = join(schedulesRoot(controllerHome), 'occurrences');
  let occurrenceNames: string[] = [];
  try {
    occurrenceNames = readdirSync(occurrenceRoot)
      .filter((name) => name.endsWith('.json'))
      .sort();
  } catch {
    occurrenceNames = [];
  }
  for (const name of occurrenceNames) {
    if (!canInspect()) break;
    const occurrenceId = name.slice(0, -'.json'.length);
    if (retainedOccurrenceIds(deps.readOccurrenceIndex(controllerHome, repoId)).has(occurrenceId)) {
      skip('indexed_occurrence');
      continue;
    }
    const path = join(occurrenceRoot, name);
    let occurrence: ScheduleOccurrence;
    try {
      occurrence = readScheduleJsonFile<ScheduleOccurrence>(path);
    } catch (error) {
      result.errors.push(`occurrence_unreadable:${name}:${error instanceof Error ? error.message : String(error)}`);
      skip('occurrence_unreadable');
      continue;
    }
    if (activeOccurrenceStatus(occurrence.status)) {
      skip('active_occurrence_unindexed');
      continue;
    }
    if (!canRemove()) break;
    try {
      withScheduleGlobalLock(
        controllerHome,
        `schedule:${occurrence.scheduleId}`,
        `cleanup-schedule-occurrence:${occurrence.occurrenceId}`,
        () => {
          if (retainedOccurrenceIds(deps.readOccurrenceIndex(controllerHome, repoId)).has(occurrence.occurrenceId)) {
            skip('indexed_occurrence_recheck');
            return;
          }
          const current = deps.getOccurrence(controllerHome, repoId, occurrence.occurrenceId);
          if (!current) return;
          if (activeOccurrenceStatus(current.status)) {
            skip('active_occurrence_recheck');
            return;
          }
          result.eligible += 1;
          recordRemoval(path, 'occurrence');
        },
        10_000,
      );
    } catch (error) {
      result.errors.push(
        `occurrence_cleanup_blocked:${name}:${error instanceof Error ? error.message : String(error)}`,
      );
      skip('schedule_lock_or_cleanup_error');
    }
  }

  const decisionRoot = join(schedulesRoot(controllerHome), 'decisions');
  let decisionNames: string[] = [];
  try {
    decisionNames = readdirSync(decisionRoot)
      .filter((name) => name.endsWith('.json'))
      .sort();
  } catch {
    decisionNames = [];
  }
  for (const name of decisionNames) {
    if (!canInspect()) break;
    const path = join(decisionRoot, name);
    let decision: ScheduleDecision;
    try {
      decision = readScheduleJsonFile<ScheduleDecision>(path);
    } catch (error) {
      result.errors.push(`decision_unreadable:${name}:${error instanceof Error ? error.message : String(error)}`);
      skip('decision_unreadable');
      continue;
    }
    if (retainedOccurrenceIds(deps.readOccurrenceIndex(controllerHome, repoId)).has(decision.occurrenceId)) {
      skip('indexed_decision_occurrence');
      continue;
    }
    if (deps.getOccurrence(controllerHome, repoId, decision.occurrenceId)) {
      skip('decision_occurrence_still_present');
      continue;
    }
    if (!canRemove()) break;
    try {
      withScheduleGlobalLock(
        controllerHome,
        `schedule:${decision.scheduleId}`,
        `cleanup-schedule-decision:${decision.decisionId}`,
        () => {
          if (retainedOccurrenceIds(deps.readOccurrenceIndex(controllerHome, repoId)).has(decision.occurrenceId)) {
            skip('indexed_decision_recheck');
            return;
          }
          if (deps.getOccurrence(controllerHome, repoId, decision.occurrenceId)) {
            skip('decision_occurrence_reappeared');
            return;
          }
          if (!existsSync(path)) return;
          result.eligible += 1;
          recordRemoval(path, 'decision');
        },
        10_000,
      );
    } catch (error) {
      result.errors.push(`decision_cleanup_blocked:${name}:${error instanceof Error ? error.message : String(error)}`);
      skip('schedule_lock_or_cleanup_error');
    }
  }
  result.removedOccurrencePaths.sort();
  result.removedDecisionPaths.sort();
  return result;
}

export interface ScheduleDuplicateMember {
  scheduleId: string;
  name: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  keep: boolean;
  reason: string;
}

export interface ScheduleDuplicateGroup {
  semanticKey: string;
  scheduleIds: string[];
  names: string[];
  enabledCount: number;
  keepScheduleId: string;
  members: ScheduleDuplicateMember[];
  recommendation: string;
}

export interface ScheduleDedupeReport {
  repoId: string;
  generatedAt: string;
  totalSchedules: number;
  duplicateGroups: ScheduleDuplicateGroup[];
  proposedDisableCount: number;
}

export interface ScheduleDedupeApplyResult {
  repoId: string;
  appliedAt: string;
  dryRun: boolean;
  report: ScheduleDedupeReport;
  disabled: Array<{ scheduleId: string; previousEnabled: boolean; pausedReason?: string }>;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, canonicalValue(item)]),
    );
  }
  return value;
}

function scheduleDedupeKey(schedule: RepositorySchedule): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        canonicalValue({
          repoId: schedule.repoId,
          name: schedule.name.trim().toLowerCase(),
          trigger: schedule.trigger,
          policy: schedule.policy,
          action: schedule.action,
          stopConditions: schedule.stopConditions,
        }),
      ),
    )
    .digest('hex');
}

function chooseScheduleToKeep(entries: RepositorySchedule[]): RepositorySchedule {
  const enabled = entries.filter((entry) => entry.enabled);
  const pool = enabled.length > 0 ? enabled : entries;
  return [...pool].sort((left, right) => {
    const triggered = String(right.lastTriggeredAt ?? '').localeCompare(String(left.lastTriggeredAt ?? ''));
    if (triggered !== 0) return triggered;
    return right.updatedAt.localeCompare(left.updatedAt) || right.createdAt.localeCompare(left.createdAt);
  })[0]!;
}

function duplicateGroup(semanticKey: string, entries: RepositorySchedule[]): ScheduleDuplicateGroup {
  const keep = chooseScheduleToKeep(entries);
  const members = [...entries]
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .map((entry) => ({
      scheduleId: entry.scheduleId,
      name: entry.name,
      enabled: entry.enabled,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      keep: entry.scheduleId === keep.scheduleId,
      reason:
        entry.scheduleId === keep.scheduleId
          ? 'newest enabled duplicate selected as canonical schedule'
          : entry.enabled
            ? 'enabled duplicate should be paused to prevent repeated execution'
            : 'already disabled duplicate',
    }));
  return {
    semanticKey,
    scheduleIds: entries.map((entry) => entry.scheduleId),
    names: [...new Set(entries.map((entry) => entry.name))],
    enabledCount: entries.filter((entry) => entry.enabled).length,
    keepScheduleId: keep.scheduleId,
    members,
    recommendation: 'Keep one canonical schedule enabled and pause older enabled duplicates with a dedupe reason.',
  };
}

export function buildScheduleDedupeReportImpl(
  controllerHome: string,
  repoId: string,
  listSchedules: (controllerHome: string, repoId: string) => RepositorySchedule[],
): ScheduleDedupeReport {
  const schedules = listSchedules(controllerHome, repoId);
  const groups = new Map<string, RepositorySchedule[]>();
  for (const schedule of schedules) {
    const key = scheduleDedupeKey(schedule);
    groups.set(key, [...(groups.get(key) ?? []), schedule]);
  }
  const duplicateGroups = [...groups.entries()]
    .filter(([, entries]) => entries.length > 1)
    .map(([semanticKey, entries]) => duplicateGroup(semanticKey, entries))
    .sort((left, right) => right.scheduleIds.length - left.scheduleIds.length);
  const proposedDisableCount = duplicateGroups.reduce(
    (sum, group) => sum + group.members.filter((member) => member.enabled && !member.keep).length,
    0,
  );
  return {
    repoId,
    generatedAt: new Date().toISOString(),
    totalSchedules: schedules.length,
    duplicateGroups,
    proposedDisableCount,
  };
}

export function applyScheduleDedupeImpl(
  controllerHome: string,
  repoId: string,
  input: { dryRun?: unknown; confirmAuthorization?: unknown },
  deps: {
    listSchedules: (controllerHome: string, repoId: string) => RepositorySchedule[];
    getSchedule: (controllerHome: string, repoId: string, scheduleId: string) => RepositorySchedule;
    saveSchedule: (controllerHome: string, schedule: RepositorySchedule) => RepositorySchedule;
  },
): ScheduleDedupeApplyResult {
  const dryRun = input.dryRun === true;
  if (!dryRun && input.confirmAuthorization !== true)
    throw new Error(
      'SCHEDULE_DEDUPE_AUTHORIZATION_REQUIRED: confirm_authorization must be true to pause duplicate schedules',
    );
  return withScheduleGlobalLock(
    controllerHome,
    `schedule-dedupe:${repoId}`,
    `schedule-dedupe:${repoId}`,
    () => {
      const report = buildScheduleDedupeReportImpl(controllerHome, repoId, deps.listSchedules);
      const disabled: ScheduleDedupeApplyResult['disabled'] = [];
      if (!dryRun) {
        for (const group of report.duplicateGroups) {
          for (const member of group.members) {
            if (member.keep || !member.enabled) continue;
            const current = deps.getSchedule(controllerHome, repoId, member.scheduleId);
            const previousEnabled = current.enabled;
            const pausedReason = `duplicate schedule paused by schedule_dedupe_apply; kept ${group.keepScheduleId}`;
            deps.saveSchedule(controllerHome, { ...current, enabled: false, pausedReason });
            disabled.push({ scheduleId: current.scheduleId, previousEnabled, pausedReason });
          }
        }
      }
      return { repoId, appliedAt: new Date().toISOString(), dryRun, report, disabled };
    },
    10_000,
  );
}
