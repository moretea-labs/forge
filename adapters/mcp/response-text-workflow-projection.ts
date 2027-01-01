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
  // workflow.control(list|search) wraps each catalog item as { schemaVersion, workflow, packageStatus, package? }
  const wf = asRecord(rec.workflow) ?? rec;
  const descriptor = asRecord(wf.descriptor) ?? asRecord(rec.descriptor);
  const workflowId =
    (typeof descriptor?.workflowId === 'string' && descriptor.workflowId) ||
    (typeof wf.workflowId === 'string' && wf.workflowId) ||
    (typeof rec.workflowId === 'string' && rec.workflowId) ||
    undefined;
  if (!workflowId) return undefined;
  const out: Record<string, unknown> = { workflowId };
  const version = descriptor?.version ?? wf.version ?? rec.version;
  if (typeof version === 'string' && version) out.version = version;
  const title = descriptor?.title ?? wf.title ?? rec.title;
  if (typeof title === 'string' && title) out.title = sliceUtf8(title, 100);
  const status = wf.status ?? rec.status;
  if (typeof status === 'string' && status) out.status = status;
  const engine = wf.engine ?? rec.engine;
  if (typeof engine === 'string' && engine) out.engine = engine;
  const revision = wf.revision ?? rec.revision;
  if (typeof revision === 'number') out.revision = revision;
  const packageStatus = rec.packageStatus ?? wf.packageStatus;
  if (typeof packageStatus === 'string' && packageStatus) out.packageStatus = packageStatus;
  const bindings = wf.bindings ?? rec.bindings;
  if (Array.isArray(bindings)) out.bindingCount = bindings.length;
  const pkg = asRecord(rec.package);
  if (pkg) {
    const publisher = asRecord(pkg.publisher);
    if (typeof publisher?.id === 'string' && publisher.id) out.publisher = publisher.id;
    if (Array.isArray(pkg.tags) && pkg.tags.length > 0) {
      out.tags = pkg.tags.filter((t): t is string => typeof t === 'string').slice(0, 6);
    }
  }
  if (typeof rec.packageError === 'string' && rec.packageError) {
    out.packageError = sliceUtf8(rec.packageError, 120);
  }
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
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    if (receipts.length > 0) {
      out.receipts = receipts;
      out.receiptCount = rec.receipts.length;
    }
  }
  if (Array.isArray(rec.nodes) && rec.nodes.length > 0) {
    out.nodeCount = rec.nodes.length;
    out.nodes = rec.nodes.slice(0, 12).flatMap((node) => {
      const n = asRecord(node);
      if (!n || typeof n.nodeId !== 'string') return [];
      return [
        {
          nodeId: n.nodeId,
          ...(typeof n.status === 'string' ? { status: n.status } : {}),
          ...(typeof n.attempts === 'number' ? { attempts: n.attempts } : {}),
        },
      ];
    });
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Compact projection for `workflow.control` payloads (`list`, `search`, `get`, `execute`,
 * `reconcile`, `sync_first_party`, `preflight`, `install`, `update`, `uninstall`, `export`)
 * so >16 KiB responses preserve actionable workflow summaries and receipts instead of
 * collapsing to an empty truncation banner.
 */
export function compactWorkflowControlProjection(
  structuredContent: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const projection: Record<string, unknown> = {};
  if (typeof structuredContent.action === 'string' && structuredContent.action) {
    projection.action = structuredContent.action;
  }
  if (Array.isArray(structuredContent.entries)) {
    const entries = structuredContent.entries
      .map(compactWorkflowCatalogEntry)
      .filter((entry): entry is Record<string, unknown> => Boolean(entry))
      .slice(0, 40);
    if (entries.length > 0 || structuredContent.entries.length === 0) {
      projection.entries = entries;
      projection.entryCount = structuredContent.entries.length;
    }
  }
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
  if (Array.isArray(structuredContent.runs)) {
    const runs = structuredContent.runs
      .map(compactWorkflowRunOrEntry)
      .filter((entry): entry is Record<string, unknown> => Boolean(entry))
      .slice(0, 20);
    if (runs.length > 0) {
      projection.runs = runs;
      projection.runCount = structuredContent.runs.length;
    }
  }
  const workflow = compactWorkflowRunOrEntry(structuredContent.workflow);
  if (workflow) projection.workflow = workflow;
  for (const opKey of ['preflight', 'install', 'update', 'uninstall'] as const) {
    const op = asRecord(structuredContent[opKey]);
    if (!op) continue;
    const summary: Record<string, unknown> = {};
    for (const k of ['ok', 'allowed', 'workflowId', 'version', 'status', 'packageStatus', 'revision', 'reason']) {
      if (op[k] !== undefined) summary[k] = op[k];
    }
    if (Array.isArray(op.warnings) && op.warnings.length > 0) summary.warnings = op.warnings.slice(0, 8);
    if (Array.isArray(op.errors) && op.errors.length > 0) summary.errors = op.errors.slice(0, 8);
    if (Object.keys(summary).length > 0) projection[opKey] = summary;
  }
  const bundle = asRecord(structuredContent.bundle);
  if (bundle) {
    const meta = asRecord(bundle.metadata);
    const wfDesc = asRecord(asRecord(bundle.workflow)?.descriptor);
    projection.bundle = {
      ...(typeof bundle.schemaVersion === 'number' ? { schemaVersion: bundle.schemaVersion } : {}),
      ...(typeof wfDesc?.workflowId === 'string' ? { workflowId: wfDesc.workflowId } : {}),
      ...(typeof wfDesc?.version === 'string' ? { version: wfDesc.version } : {}),
      ...(typeof meta?.title === 'string' ? { title: sliceUtf8(meta.title, 100) } : {}),
    };
  }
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
  // If only `action` was copied with no substantive payload, return undefined so other projections can run.
  const keys = Object.keys(projection);
  if (keys.length === 0 || (keys.length === 1 && keys[0] === 'action')) return undefined;
  return projection;
}
