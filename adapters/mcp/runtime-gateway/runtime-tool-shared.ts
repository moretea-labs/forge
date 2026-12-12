import { boundedPluginArtifactImageContent, jsonPreview, result, resultWithPluginArtifactImages } from './result-adapter';
import { expectedRevision, repositoryRootForRepoId, selected, stringList } from './shared-adapter';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import type { ExecutionJob } from '../../../src/runtime/execution/jobs/types';
import { readJobEventsWithStatus, type EventLedgerReadStatus } from '../../../src/runtime/evidence/event-ledger';
import {
  summarizeExecutionJobForMcp,
  summarizeJobResultForLowInterception,
  summarizePluginForLowInterception,
} from '../../../src/runtime/safe-tooling';

export interface SummarizedJobEventsResult {
  events: Array<Record<string, unknown>>;
  eventLedgerStatus: EventLedgerReadStatus;
  eventLedgerTruncated: boolean;
  eventLedgerPartialTail: boolean;
  eventLedgerCorruptLineCount: number;
  eventLedgerError?: string;
}

export function summarizeJobEventsWithStatus(
  ctx: MultiRepositoryMcpToolContext,
  repoId: string,
  jobId: string,
): SummarizedJobEventsResult {
  const repoRoot = repositoryRootForRepoId(ctx, repoId);
  const ledger = readJobEventsWithStatus(ctx.controllerHome, repoId, jobId, 20);
  const events = ledger.events.map((event) => {
    const dataPreview = event.data && Object.keys(event.data).length > 0 ? jsonPreview(event.data, 240, repoRoot ? [repoRoot] : []) : undefined;
    return {
      eventId: event.eventId,
      eventType: event.eventType,
      occurredAt: event.occurredAt,
      revision: event.revision,
      ...(dataPreview ? { dataPreview: dataPreview.preview, dataTruncated: dataPreview.truncated } : {}),
    };
  });
  return {
    events,
    eventLedgerStatus: ledger.status,
    eventLedgerTruncated: ledger.truncated,
    eventLedgerPartialTail: ledger.partialTail,
    eventLedgerCorruptLineCount: ledger.corruptLineCount,
    ...(ledger.errorMessage ? { eventLedgerError: ledger.errorMessage } : {}),
  };
}

export function summarizeJobEvents(ctx: MultiRepositoryMcpToolContext, repoId: string, jobId: string): Array<Record<string, unknown>> {
  return summarizeJobEventsWithStatus(ctx, repoId, jobId).events;
}

export function summarizeExecutionJob(job: ExecutionJob, repoRoot?: string): Record<string, unknown> {
  return summarizeExecutionJobForMcp(job, repoRoot);
}
