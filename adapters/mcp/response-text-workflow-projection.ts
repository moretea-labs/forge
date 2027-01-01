function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function sliceUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low);
}

function compactWorkflowCatalogEntry(entry: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(entry);
  if (!rec) return undefined;
  const descriptor = asRecord(rec.descriptor);
  const workflowId =
    (typeof descriptor?.workflowId === 'string' && descriptor.workflowId) ||
    (typeof rec.workflowId === 'string' && rec.workflowId) ||
    undefined;
  if (!workflowId) return undefined;
  const out: Record<string, unknown> = { workflowId };
  const version = descriptor?.version ?? rec.version;
  if (typeof version === 'string' && version) out.version = version;
  const title = descriptor?.title ?? rec.title;
  if (typeof title === 'string' && title) out.title = sliceUtf8(title, 100);
  if (typeof rec.status === 'string' && rec.status) out.status = rec.status;
  if (typeof rec.engine === 'string' && rec.engine) out.engine = rec.engine;
  if (typeof rec.revision === 'number') out.revision = rec.revision;
  if (typeof rec.packageStatus === 'string' && rec.packageStatus) out.packageStatus = rec.packageStatus;
  if (Array.isArray(rec.bindings)) out.bindingCount = rec.bindings.length;
  return out;
}

function compactWorkflowStepReceipt(entry: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(entry);
  if (!rec || typeof rec.stepId !== 'string') return undefined;
  const err = asRecord(rec.error);
  return {
    stepId: rec.stepId,
    ...(typeof rec.outcome === 'string' ? { outcome: rec.outcome } : {}),
    ...(typeof rec.receiptRef === 'string' ? { receiptRef: rec.receiptRef } : {}),
    ...(err && typeof err.code === 'string'
      ? {
          error: {
            code: err.code,
            ...(typeof err.message === 'string' ? { message: sliceUtf8(err.message, 200) } : {}),
          },
        }
      : {}),
  };
}

function compactWorkflowRunOrEntry(value: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(value);
  if (!rec) return undefined;
  const catalog = compactWorkflowCatalogEntry(rec);
  const binding = asRecord(rec.binding);
  const runId =
    (typeof rec.runId === 'string' && rec.runId) || (typeof binding?.runId === 'string' && binding.runId) || undefined;
  const out: Record<string, unknown> = { ...(catalog ?? {}) };
  if (runId) out.runId = runId;
  if (typeof rec.schemaVersion === 'number') out.schemaVersion = rec.schemaVersion;
  if (typeof rec.nextStepIndex === 'number') out.nextStepIndex = rec.nextStepIndex;
  if (typeof rec.reconcileStepId === 'string' && rec.reconcileStepId) out.reconcileStepId = rec.reconcileStepId;
  if (typeof rec.reconcileWithCapabilityId === 'string' && rec.reconcileWithCapabilityId) {
    out.reconcileWithCapabilityId = rec.reconcileWithCapabilityId;
  }
  if (typeof rec.inFlightStepId === 'string' && rec.inFlightStepId) out.inFlightStepId = rec.inFlightStepId;
  if (typeof rec.evidenceRef === 'string' && rec.evidenceRef) out.evidenceRef = rec.evidenceRef;
  const pub = asRecord(rec.publicationReceipt);
  if (pub) {
    out.publicationReceipt = {
      ...(typeof pub.platform === 'string' ? { platform: pub.platform } : {}),
      ...(typeof pub.account === 'string' ? { account: pub.account } : {}),
      ...(typeof pub.postId === 'string' ? { postId: pub.postId } : {}),
      ...(typeof pub.postUrl === 'string' ? { postUrl: pub.postUrl } : {}),
      ...(typeof pub.publishedAt === 'string' ? { publishedAt: pub.publishedAt } : {}),
    };
  }
  if (Array.isArray(rec.receipts) && rec.receipts.length > 0) {
    const receipts = rec.receipts
      .slice(-8)
      .map(compactWorkflowStepReceipt)
      .filter((item): item is Record<string, unknown> => Boolean(item));
    if (receipts.length > 0) {
      out.receipts = receipts;
      out.receiptCount = rec.receipts.length;
    }
  }
  if (Array.isArray(rec.nodes) && rec.nodes.length > 0) {
    out.nodeCount = rec.nodes.length;
    out.nodes = rec.nodes
      .slice(0, 12)
      .map((node) => {
        const n = asRecord(node);
        if (!n || typeof n.nodeId !== 'string') return undefined;
        return {
          nodeId: n.nodeId,
          ...(typeof n.status === 'string' ? { status: n.status } : {}),
          ...(typeof n.attempts === 'number' ? { attempts: n.attempts } : {}),
        };
      })
      .filter((item): item is Record<string, unknown> => Boolean(item));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Compact projection for `workflow.control` payloads (`list`, `get`, `execute`, `reconcile`,
 * `sync_first_party`) so >16 KiB responses preserve actionable workflow summaries and receipts
 * instead of collapsing to an empty truncation banner.
 */
export function compactWorkflowControlProjection(
  structuredContent: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const projection: Record<string, unknown> = {};
  if (Array.isArray(structuredContent.workflows)) {
    const workflows = structuredContent.workflows
      .map(compactWorkflowCatalogEntry)
      .filter((entry): entry is Record<string, unknown> => Boolean(entry))
      .slice(0, 40);
    if (workflows.length > 0 || structuredContent.workflows.length === 0) {
      projection.workflows = workflows;
      projection.workflowCount = structuredContent.workflows.length;
    }
  }
  const workflow = compactWorkflowRunOrEntry(structuredContent.workflow);
  if (workflow) projection.workflow = workflow;
  if (typeof structuredContent.reconciled === 'boolean') projection.reconciled = structuredContent.reconciled;
  if (typeof structuredContent.workflowEvidenceRef === 'string') {
    projection.workflowEvidenceRef = structuredContent.workflowEvidenceRef;
  }
  if (typeof structuredContent.outcomeFollowupDueAt === 'string') {
    projection.outcomeFollowupDueAt = structuredContent.outcomeFollowupDueAt;
  }
  if (asRecord(structuredContent.outcomeCollectionSchedule)) {
    projection.outcomeCollectionSchedule = structuredContent.outcomeCollectionSchedule;
  }
  if (typeof structuredContent.outcomeCollectionError === 'string') {
    projection.outcomeCollectionError = sliceUtf8(structuredContent.outcomeCollectionError, 200);
  }
  if (Array.isArray(structuredContent.installed)) {
    projection.installed = structuredContent.installed.slice(0, 20);
  }
  if (Array.isArray(structuredContent.skippedUninstalled)) {
    projection.skippedUninstalled = structuredContent.skippedUninstalled.slice(0, 20);
  }
  return Object.keys(projection).length > 0 ? projection : undefined;
}
