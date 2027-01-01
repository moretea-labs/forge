import type { WorkflowJsonValue } from '../../../packages/workflow-runtime/api/index';
import { readWorkflowRun } from '../../../src/runtime/control-plane/persistence/workflow-run-store';
import {
  publicationOutcomeFollowupDueAt,
  schedulePublicationOutcomeCollection,
} from '../../../src/runtime/root/assistant-learning-loop';
import { X_EFFECT_WORKFLOW_IDS } from '../../../src/runtime/workflows/first-party/release-growth';
import type { WorkflowFeatureRunResult } from '../../../src/runtime/workflows/feature-runtime';

/**
 * Enforce that `x.reply-to-comment` run IDs bind tightly to the exact account and
 * comment status ID (`x-reply-<account>-<commentId>`) so replays cannot target another comment.
 */
export function assertXReplyCommentRunIdBinding(
  workflowId: string,
  runId: string,
  workflowInputs: Record<string, WorkflowJsonValue>,
): void {
  if (workflowId !== X_EFFECT_WORKFLOW_IDS.replyToComment) return;
  const account = typeof workflowInputs.account === 'string' ? workflowInputs.account.trim() : '';
  const commentUrlValue = typeof workflowInputs.comment_url === 'string' ? workflowInputs.comment_url.trim() : '';
  let commentUrl: URL;
  try {
    commentUrl = new URL(commentUrlValue);
  } catch {
    throw new Error('X_REPLY_COMMENT_IDENTITY_REQUIRED');
  }
  const commentMatch = commentUrl.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status\/([0-9]+)$/);
  if (
    !/^[A-Za-z0-9_]{1,15}$/.test(account) ||
    commentUrl.protocol !== 'https:' ||
    commentUrl.hostname !== 'x.com' ||
    commentUrl.port ||
    commentUrl.username ||
    commentUrl.password ||
    commentUrl.search ||
    commentUrl.hash ||
    !commentMatch
  ) {
    throw new Error('X_REPLY_COMMENT_IDENTITY_REQUIRED');
  }
  const expectedRunId = `x-reply-${account.toLowerCase()}-${commentMatch[2]}`;
  if (runId !== expectedRunId) throw new Error('X_REPLY_WORKFLOW_RUN_ID_MUST_BIND_COMMENT');
}

/**
 * Attach persisted workflow evidence ref and schedule the 12-hour publication outcome
 * follow-up collection whenever a publication workflow succeeds with a verified receipt.
 */
export function buildWorkflowPublicationFollowupMetadata(input: {
  controllerHome: string;
  repoId: string;
  scopeId: string;
  runId: string;
  workflow: WorkflowFeatureRunResult;
  workflowInputs: Record<string, WorkflowJsonValue>;
}): Record<string, unknown> {
  const persisted = readWorkflowRun(input.controllerHome, input.scopeId, input.runId)?.value;
  let outcomeCollectionSchedule: ReturnType<typeof schedulePublicationOutcomeCollection> | undefined;
  let outcomeFollowupDueAt: string | undefined;
  let outcomeCollectionError: string | undefined;
  if (
    input.workflow.status === 'succeeded' &&
    'publicationReceipt' in input.workflow &&
    input.workflow.publicationReceipt
  ) {
    try {
      outcomeFollowupDueAt = publicationOutcomeFollowupDueAt(input.workflow.publicationReceipt);
      if (!outcomeFollowupDueAt) {
        outcomeCollectionSchedule = schedulePublicationOutcomeCollection({
          controllerHome: input.controllerHome,
          repoId: input.repoId,
          runId: input.runId,
          publication: input.workflow.publicationReceipt,
          workflowInputs: input.workflowInputs,
        });
      }
    } catch (error) {
      outcomeCollectionError = error instanceof Error ? error.message : 'OUTCOME_COLLECTION_SCHEDULE_FAILED';
    }
  }
  return {
    ...(persisted?.evidenceRef ? { workflowEvidenceRef: persisted.evidenceRef } : {}),
    ...(outcomeFollowupDueAt ? { outcomeFollowupDueAt } : {}),
    ...(outcomeCollectionSchedule ? { outcomeCollectionSchedule } : {}),
    ...(outcomeCollectionError ? { outcomeCollectionError } : {}),
  };
}
