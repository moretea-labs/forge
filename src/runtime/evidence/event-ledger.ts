import { randomUUID } from 'crypto';
import { join } from 'path';
import { closeSync, fstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'fs';
import { repositoryControllerRoot } from '../../effects/controller-home';
import { appendJsonLine, ensureParent } from '../shared/json-files';
import type { ExecutionJob, ExecutionJobEvent } from '../execution/jobs/types';

function ledgerPath(controllerHome: string, repoId: string): string {
  return join(repositoryControllerRoot(controllerHome, repoId), 'events', 'ledger.jsonl');
}

function jobEventPath(controllerHome: string, repoId: string, jobId: string): string {
  return join(repositoryControllerRoot(controllerHome, repoId), 'events', 'jobs', `${jobId}.jsonl`);
}

export interface RuntimeEntityEvent {
  schemaVersion: 1;
  eventId: string;
  eventType: string;
  repoId: string;
  entityType: 'job' | 'plugin' | 'schedule' | 'occurrence' | 'portfolio' | 'release' | 'lease' | 'schedule-decision';
  entityId: string;
  correlationId?: string;
  causationId?: string;
  requestId: string;
  revision: number;
  occurredAt: string;
  data?: Record<string, unknown>;
}

export function appendRuntimeEvent(
  controllerHome: string,
  input: Omit<RuntimeEntityEvent, 'schemaVersion' | 'eventId' | 'occurredAt'>,
): RuntimeEntityEvent {
  const event: RuntimeEntityEvent = {
    schemaVersion: 1,
    eventId: `EVT-${Date.now()}-${randomUUID().slice(0, 8)}`,
    occurredAt: new Date().toISOString(),
    ...input,
  };
  appendJsonLine(ledgerPath(controllerHome, input.repoId), event);
  return event;
}

const MAX_EVENT_READ_BYTES = 1024 * 1024;
const MAX_RUNTIME_EVENT_READ_LIMIT = 200;
const MAX_JOB_EVENT_READ_LIMIT = 1000;

export type EventLedgerReadStatus = 'ok' | 'absent' | 'truncated' | 'partial_tail' | 'corrupt' | 'io_error';

export interface EventLedgerReadResult<T> {
  events: T[];
  status: EventLedgerReadStatus;
  truncated: boolean;
  partialTail: boolean;
  corruptLineCount: number;
  errorCode?: string;
  errorMessage?: string;
}

function readBoundedJsonlTail<T>(
  path: string,
  options: {
    maxBytes?: number;
    limit: number;
    maxLimit: number;
    throwOnIoError?: boolean;
    throwOnCorrupt?: boolean;
    corruptErrorCode: string;
    predicate?: (event: T) => boolean;
  },
): EventLedgerReadResult<T> {
  let descriptor: number;
  try {
    descriptor = openSync(path, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {
        events: [],
        status: 'absent',
        truncated: false,
        partialTail: false,
        corruptLineCount: 0,
      };
    }
    if (options.throwOnIoError) throw error;
    return {
      events: [],
      status: 'io_error',
      truncated: false,
      partialTail: false,
      corruptLineCount: 0,
      errorCode: code ?? 'IO_ERROR',
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  try {
    const size = fstatSync(descriptor).size;
    const maxBytes = options.maxBytes ?? MAX_EVENT_READ_BYTES;
    const length = Math.min(size, maxBytes);
    if (length === 0) {
      return {
        events: [],
        status: 'ok',
        truncated: false,
        partialTail: false,
        corruptLineCount: 0,
      };
    }
    const buffer = Buffer.alloc(length);
    const bytesRead = readSync(descriptor, buffer, 0, length, size - length);
    const truncatedByBytes = size > bytesRead;
    let content = buffer.subarray(0, bytesRead).toString('utf8');
    if (truncatedByBytes) {
      const firstLineEnd = content.indexOf('\n');
      if (firstLineEnd < 0) {
        return {
          events: [],
          status: 'partial_tail',
          truncated: true,
          partialTail: true,
          corruptLineCount: 0,
          errorCode: `${options.corruptErrorCode}_PARTIAL_TAIL`,
          errorMessage: `Bounded tail window contains only an incomplete line in ${path}`,
        };
      }
      content = content.slice(firstLineEnd + 1);
    }

    const lines = content.split(/\r?\n/);
    const trailingSegment = lines.pop() ?? '';
    let partialTail = false;
    if (trailingSegment.trim().length > 0) {
      try {
        JSON.parse(trailingSegment);
        lines.push(trailingSegment);
      } catch {
        partialTail = true;
      }
    }

    const limit = Math.max(1, Math.min(options.maxLimit, Math.trunc(options.limit)));
    const parsedEvents: T[] = [];
    let corruptLineCount = 0;
    for (const line of lines) {
      if (!line) continue;
      let parsed: T;
      try {
        parsed = JSON.parse(line) as T;
      } catch {
        if (options.throwOnCorrupt) {
          throw new Error(`${options.corruptErrorCode}: ${path}`);
        }
        corruptLineCount += 1;
        continue;
      }
      if (!options.predicate || options.predicate(parsed)) {
        parsedEvents.push(parsed);
      }
    }

    const truncatedByLimit = parsedEvents.length > limit;
    const truncated = truncatedByBytes || truncatedByLimit;
    const events = parsedEvents.slice(-limit);
    const status: EventLedgerReadStatus =
      corruptLineCount > 0 ? 'corrupt' : partialTail ? 'partial_tail' : truncated ? 'truncated' : 'ok';

    return {
      events,
      status,
      truncated,
      partialTail,
      corruptLineCount,
      ...(status === 'corrupt'
        ? {
            errorCode: options.corruptErrorCode,
            errorMessage: `${corruptLineCount} malformed event line(s) in ${path}`,
          }
        : status === 'partial_tail'
          ? {
              errorCode: `${options.corruptErrorCode}_PARTIAL_TAIL`,
              errorMessage: `Incomplete trailing event line in ${path}`,
            }
          : {}),
    };
  } catch (error) {
    if (options.throwOnIoError || (error instanceof Error && error.message.startsWith(options.corruptErrorCode))) {
      throw error;
    }
    return {
      events: [],
      status: 'io_error',
      truncated: false,
      partialTail: false,
      corruptLineCount: 0,
      errorCode: (error as NodeJS.ErrnoException).code ?? 'IO_ERROR',
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  } finally {
    closeSync(descriptor);
  }
}

export function readRuntimeEvents(
  controllerHome: string,
  repoId: string,
  options: { entityType?: RuntimeEntityEvent['entityType']; limit?: number } = {},
): RuntimeEntityEvent[] {
  return readBoundedJsonlTail<RuntimeEntityEvent>(ledgerPath(controllerHome, repoId), {
    limit: options.limit ?? 100,
    maxLimit: MAX_RUNTIME_EVENT_READ_LIMIT,
    throwOnIoError: true,
    throwOnCorrupt: true,
    corruptErrorCode: 'RUNTIME_EVENT_LEDGER_CORRUPT',
    predicate: (event) =>
      event.schemaVersion === 1 &&
      event.repoId === repoId &&
      (!options.entityType || event.entityType === options.entityType),
  }).events;
}

export function appendJobEvent(
  controllerHome: string,
  job: ExecutionJob,
  eventType: string,
  data?: Record<string, unknown>,
): ExecutionJobEvent {
  const event: ExecutionJobEvent = {
    schemaVersion: 1,
    eventId: `EVT-${Date.now()}-${randomUUID().slice(0, 8)}`,
    eventType,
    repoId: job.repoId,
    entityType: 'job',
    entityId: job.jobId,
    correlationId: job.origin.correlationId,
    causationId: job.origin.causationId,
    requestId: job.requestId,
    revision: job.revision,
    occurredAt: new Date().toISOString(),
    data,
  };
  appendJsonLine(ledgerPath(controllerHome, job.repoId), event);
  appendJsonLine(jobEventPath(controllerHome, job.repoId, job.jobId), event);
  return event;
}

function readCanonicalJobEvents(
  controllerHome: string,
  repoId: string,
  jobId: string,
  limit: number,
): EventLedgerReadResult<ExecutionJobEvent> {
  return readBoundedJsonlTail<ExecutionJobEvent>(ledgerPath(controllerHome, repoId), {
    limit,
    maxLimit: MAX_JOB_EVENT_READ_LIMIT,
    throwOnIoError: false,
    throwOnCorrupt: false,
    corruptErrorCode: 'RUNTIME_EVENT_LEDGER_CORRUPT',
    predicate: (event) =>
      event.schemaVersion === 1 && event.repoId === repoId && event.entityType === 'job' && event.entityId === jobId,
  });
}

function mergeJobEventLists(
  primaryEvents: ExecutionJobEvent[],
  canonicalEvents: ExecutionJobEvent[],
  limit: number,
): { events: ExecutionJobEvent[]; truncatedByMerge: boolean } {
  const seen = new Set(primaryEvents.map((event) => event.eventId));
  const merged = [...primaryEvents];
  for (const event of canonicalEvents) {
    if (!seen.has(event.eventId)) {
      seen.add(event.eventId);
      merged.push(event);
    }
  }
  const normalizedLimit = Math.max(1, Math.min(MAX_JOB_EVENT_READ_LIMIT, Math.trunc(limit)));
  return {
    events: merged.slice(-normalizedLimit),
    truncatedByMerge: merged.length > normalizedLimit,
  };
}

export function rebuildJobEventProjection(
  controllerHome: string,
  repoId: string,
  jobId: string,
): { rebuilt: boolean; eventCount: number; sourceStatus: EventLedgerReadStatus } {
  const canonical = readCanonicalJobEvents(controllerHome, repoId, jobId, MAX_JOB_EVENT_READ_LIMIT);
  if (canonical.status === 'absent' || canonical.status === 'io_error' || canonical.events.length === 0) {
    return {
      rebuilt: false,
      eventCount: 0,
      sourceStatus: canonical.status,
    };
  }
  const seen = new Set<string>();
  const deduped: ExecutionJobEvent[] = [];
  for (const event of canonical.events) {
    if (!seen.has(event.eventId)) {
      seen.add(event.eventId);
      deduped.push(event);
    }
  }
  const targetPath = jobEventPath(controllerHome, repoId, jobId);
  ensureParent(targetPath);
  const temporary = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const serialized = `${deduped.map((event) => JSON.stringify(event)).join('\n')}\n`;
    writeFileSync(temporary, serialized, 'utf8');
    renameSync(temporary, targetPath);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return {
    rebuilt: true,
    eventCount: deduped.length,
    sourceStatus: canonical.status,
  };
}

export function readJobEventsWithStatus(
  controllerHome: string,
  repoId: string,
  jobId: string,
  limit = 200,
): EventLedgerReadResult<ExecutionJobEvent> {
  const primary = readBoundedJsonlTail<ExecutionJobEvent>(jobEventPath(controllerHome, repoId, jobId), {
    limit,
    maxLimit: MAX_JOB_EVENT_READ_LIMIT,
    throwOnIoError: false,
    throwOnCorrupt: false,
    corruptErrorCode: 'JOB_EVENT_LEDGER_CORRUPT',
    predicate: (event) => event.schemaVersion === 1 && event.repoId === repoId && event.entityId === jobId,
  });
  if (primary.status === 'io_error' || primary.truncated) {
    return primary;
  }
  const canonical = readCanonicalJobEvents(controllerHome, repoId, jobId, limit);
  if (canonical.events.length === 0) {
    return primary;
  }
  if (primary.status === 'absent') {
    return canonical;
  }
  const merged = mergeJobEventLists(primary.events, canonical.events, limit);
  return {
    ...primary,
    events: merged.events,
    truncated: primary.truncated || canonical.truncated || merged.truncatedByMerge,
  };
}

export function readJobEvents(controllerHome: string, repoId: string, jobId: string, limit = 200): ExecutionJobEvent[] {
  return readJobEventsWithStatus(controllerHome, repoId, jobId, limit).events;
}
