/**
 * High-level App Store Connect workflows composed strictly over delivered #643 atomic actions (#744 item 09).
 * Preserves dry-run preview, production strong confirmation, and exact receipt / unknown-effect semantics.
 */

export type AscAtomicActionExecutor = (
  actionId: string,
  args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export interface AscReleaseReadinessInput {
  versionId: string;
}

export interface AscReleaseReadinessReport {
  ok: true;
  versionId: string;
  versionString?: string;
  appStoreState?: string;
  buildId?: string;
  buildProcessingState?: string;
  reviewDetailComplete: boolean;
  phasedReleaseState?: string;
  readyForSubmission: boolean;
  blockers: string[];
  atomicActionsInvoked: string[];
}

export interface AscReviewAndFeedbackInput {
  reviewSubmissionId: string;
  appId?: string;
  lowRatingThreshold?: number;
}

export interface AscReviewAndFeedbackReport {
  ok: true;
  reviewSubmissionId: string;
  submissionState?: string;
  itemStates: Array<{ id: string; state: string }>;
  rejectedItemCount: number;
  reviewCount: number;
  averageRating: number | null;
  lowRatingCount: number;
  atomicActionsInvoked: string[];
}

export interface AscMetadataAndAsoInput {
  versionLocalizationId: string;
  appInfoLocalizationId: string;
}

export interface AscMetadataAndAsoReport {
  ok: true;
  versionLocalizationId: string;
  appInfoLocalizationId: string;
  compliant: boolean;
  issues: string[];
  keywordCount: number;
  atomicActionsInvoked: string[];
}

export type AscProductionWorkflowKind = 'submit_for_review' | 'release_phased_update' | 'distribute_testflight';

export interface AscProductionActionInput {
  kind: AscProductionWorkflowKind;
  versionId: string;
  atomicActionId: string;
  atomicArgs: Record<string, unknown>;
  dryRun?: boolean;
  confirmProduction?: boolean;
  confirmationPhrase?: string;
}

export interface AscProductionActionReceipt {
  ok: true;
  kind: AscProductionWorkflowKind;
  versionId: string;
  dryRun: boolean;
  atomicActionId: string;
  plannedArgs?: Record<string, unknown>;
  receipt?: Record<string, unknown>;
}

export type AscWorkflowErrorCode = 'ASC_PRODUCTION_CONFIRMATION_REQUIRED' | 'ASC_PRODUCTION_UNKNOWN_EFFECT';

export class AscWorkflowError extends Error {
  readonly code: AscWorkflowErrorCode;
  readonly retryable: boolean;
  readonly unknownEffect: boolean;

  constructor(code: AscWorkflowErrorCode, message: string, options?: { retryable?: boolean; unknownEffect?: boolean }) {
    super(message);
    this.name = 'AscWorkflowError';
    this.code = code;
    this.retryable = options?.retryable ?? false;
    this.unknownEffect = options?.unknownEffect ?? false;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export async function inspectAscReleaseReadiness(
  executeAtomic: AscAtomicActionExecutor,
  input: AscReleaseReadinessInput,
): Promise<AscReleaseReadinessReport> {
  const actions: string[] = [];

  actions.push('get_app_store_version');
  const versionResp = await executeAtomic('get_app_store_version', { version_id: input.versionId });
  const versionData = asRecord(versionResp.data);
  const versionAttrs = asRecord(versionData.attributes);
  const versionString = asString(versionAttrs.versionString);
  const appStoreState = asString(versionAttrs.appStoreState);

  actions.push('get_app_store_version_build');
  const buildResp = await executeAtomic('get_app_store_version_build', {
    version_id: input.versionId,
  });
  const buildData = asRecord(buildResp.data);
  const buildAttrs = asRecord(buildData.attributes);
  const buildId = asString(buildData.id);
  const buildProcessingState = asString(buildAttrs.processingState);

  actions.push('get_app_store_review_detail');
  const reviewDetailResp = await executeAtomic('get_app_store_review_detail', {
    version_id: input.versionId,
  });
  const reviewAttrs = asRecord(asRecord(reviewDetailResp.data).attributes);
  const reviewDetailComplete = Boolean(
    asString(reviewAttrs.contactEmail) &&
      (asString(reviewAttrs.contactFirstName) || asString(reviewAttrs.contactLastName)),
  );

  actions.push('get_app_store_version_phased_release');
  const phasedResp = await executeAtomic('get_app_store_version_phased_release', {
    version_id: input.versionId,
  });
  const phasedReleaseState = asString(asRecord(asRecord(phasedResp.data).attributes).phasedReleaseState);

  const blockers: string[] = [];
  if (!buildId) {
    blockers.push('No build attached to App Store version.');
  } else if (buildProcessingState && buildProcessingState !== 'VALID') {
    blockers.push(`Attached build processingState is ${buildProcessingState} (expected VALID).`);
  }
  if (!reviewDetailComplete) {
    blockers.push('App Store Review contact details are incomplete.');
  }
  if (appStoreState && ['REJECTED', 'METADATA_REJECTED', 'DEVELOPER_REJECTED'].includes(appStoreState)) {
    blockers.push(`App Store version is in ${appStoreState} state.`);
  }

  return {
    ok: true,
    versionId: input.versionId,
    ...(versionString ? { versionString } : {}),
    ...(appStoreState ? { appStoreState } : {}),
    ...(buildId ? { buildId } : {}),
    ...(buildProcessingState ? { buildProcessingState } : {}),
    reviewDetailComplete,
    ...(phasedReleaseState ? { phasedReleaseState } : {}),
    readyForSubmission: blockers.length === 0,
    blockers,
    atomicActionsInvoked: actions,
  };
}

export async function monitorAscReviewAndFeedback(
  executeAtomic: AscAtomicActionExecutor,
  input: AscReviewAndFeedbackInput,
): Promise<AscReviewAndFeedbackReport> {
  const actions: string[] = [];
  const lowThreshold = input.lowRatingThreshold ?? 2;

  actions.push('get_review_submission');
  const submissionResp = await executeAtomic('get_review_submission', {
    review_submission_id: input.reviewSubmissionId,
  });
  const submissionState = asString(asRecord(asRecord(submissionResp.data).attributes).state);

  actions.push('list_review_submission_items');
  const itemsResp = await executeAtomic('list_review_submission_items', {
    review_submission_id: input.reviewSubmissionId,
  });
  const rawItems = Array.isArray(itemsResp.data) ? itemsResp.data : [];
  const itemStates = rawItems.map((entry) => {
    const rec = asRecord(entry);
    const attrs = asRecord(rec.attributes);
    return {
      id: asString(rec.id) ?? 'unknown',
      state: asString(attrs.state) ?? 'UNKNOWN',
    };
  });
  const rejectedItemCount = itemStates.filter((i) => i.state === 'REJECTED').length;

  actions.push('list_customer_reviews');
  const reviewsResp = await executeAtomic('list_customer_reviews', input.appId ? { app_id: input.appId } : {});
  const rawReviews = Array.isArray(reviewsResp.data) ? reviewsResp.data : [];
  const ratings: number[] = [];
  for (const entry of rawReviews) {
    const rating = asRecord(asRecord(entry).attributes).rating;
    if (typeof rating === 'number' && Number.isFinite(rating)) {
      ratings.push(rating);
    }
  }
  const averageRating =
    ratings.length > 0 ? Number((ratings.reduce((sum, n) => sum + n, 0) / ratings.length).toFixed(2)) : null;
  const lowRatingCount = ratings.filter((r) => r <= lowThreshold).length;

  return {
    ok: true,
    reviewSubmissionId: input.reviewSubmissionId,
    ...(submissionState ? { submissionState } : {}),
    itemStates,
    rejectedItemCount,
    reviewCount: ratings.length,
    averageRating,
    lowRatingCount,
    atomicActionsInvoked: actions,
  };
}

export async function auditAscMetadataAndAso(
  executeAtomic: AscAtomicActionExecutor,
  input: AscMetadataAndAsoInput,
): Promise<AscMetadataAndAsoReport> {
  const actions: string[] = [];
  const issues: string[] = [];

  actions.push('get_app_store_version_localization');
  const verLocResp = await executeAtomic('get_app_store_version_localization', {
    localization_id: input.versionLocalizationId,
  });
  const verAttrs = asRecord(asRecord(verLocResp.data).attributes);
  const description = asString(verAttrs.description);
  const keywords = asString(verAttrs.keywords);

  if (!description) issues.push('Missing localized version description.');
  if (keywords && keywords.length > 100) {
    issues.push(`Keywords exceed 100-character App Store limit (${keywords.length}).`);
  }

  actions.push('get_app_info_localization');
  const infoLocResp = await executeAtomic('get_app_info_localization', {
    localization_id: input.appInfoLocalizationId,
  });
  const infoAttrs = asRecord(asRecord(infoLocResp.data).attributes);
  const name = asString(infoAttrs.name);
  const subtitle = asString(infoAttrs.subtitle);

  if (!name) issues.push('Missing localized app name.');
  else if (name.length > 30) issues.push(`App name exceeds 30-character limit (${name.length}).`);
  if (subtitle && subtitle.length > 30) {
    issues.push(`Subtitle exceeds 30-character limit (${subtitle.length}).`);
  }

  actions.push('list_version_localization_search_keywords');
  const kwResp = await executeAtomic('list_version_localization_search_keywords', {
    localization_id: input.versionLocalizationId,
  });
  const keywordList = Array.isArray(kwResp.data) ? kwResp.data : [];

  return {
    ok: true,
    versionLocalizationId: input.versionLocalizationId,
    appInfoLocalizationId: input.appInfoLocalizationId,
    compliant: issues.length === 0,
    issues,
    keywordCount: keywordList.length,
    atomicActionsInvoked: actions,
  };
}

export interface AscAnalyticsSummaryInput {
  appId?: string;
  category?: string;
  reportRequestId?: string;
  reportId?: string;
  granularity?: string;
  processingDate?: string;
  groupBy?: string;
  metric?: string;
  maxGroups?: number;
  maxSegments?: number;
  vendorNumber?: string;
  reportDate?: string;
  frequency?: string;
  reportType?: string;
  reportSubType?: string;
  version?: string;
  lowRatingThreshold?: number;
}

export interface AscAnalyticsSummaryReport {
  ok: true;
  appId?: string;
  versions: Array<{ id: string; versionString?: string; platform?: string; appStoreState?: string }>;
  analytics: {
    requestCount: number;
    selectedRequestId?: string;
    reportCount: number;
    reports: Array<{ id: string; name?: string; category?: string }>;
    selectedReportId?: string;
    instanceCount: number;
    latestInstances: Array<{ id: string; granularity?: string; processingDate?: string }>;
    aggregatedInstance?: Record<string, unknown>;
  };
  reviews: {
    reviewCount: number;
    averageRating: number | null;
    lowRatingCount: number;
    ratingDistribution: Record<'1' | '2' | '3' | '4' | '5', number>;
  };
  sales?: {
    reportDate: string;
    vendorNumber: string;
    totalRows: number;
    truncated: boolean;
    totalUnits: number;
    totalDeveloperProceeds: number;
    byProductType: Record<string, { rows: number; units: number }>;
    byCountry: Record<string, { rows: number; units: number }>;
    columns: string[];
  };
  warnings: string[];
  atomicActionsInvoked: string[];
}

export async function summarizeAscAnalytics(
  executeAtomic: AscAtomicActionExecutor,
  input: AscAnalyticsSummaryInput,
): Promise<AscAnalyticsSummaryReport> {
  const actions: string[] = [];
  const warnings: string[] = [];
  const appScope = input.appId ? { app_id: input.appId } : {};

  actions.push('list_app_store_versions');
  const versionsResp = await executeAtomic('list_app_store_versions', { ...appScope, limit: 10 });
  const rawVersions = Array.isArray(versionsResp.data) ? versionsResp.data : [];
  const versions = rawVersions.map((entry) => {
    const rec = asRecord(entry);
    const attrs = asRecord(rec.attributes);
    return {
      id: asString(rec.id) ?? 'unknown',
      ...(asString(attrs.versionString) ? { versionString: asString(attrs.versionString) } : {}),
      ...(asString(attrs.platform) ? { platform: asString(attrs.platform) } : {}),
      ...(asString(attrs.appStoreState) ? { appStoreState: asString(attrs.appStoreState) } : {}),
    };
  });

  let rawRequests: unknown[] = [];
  let selectedRequestId = input.reportRequestId;
  let reports: Array<{ id: string; name?: string; category?: string }> = [];
  let selectedReportId = input.reportId;
  let latestInstances: Array<{ id: string; granularity?: string; processingDate?: string }> = [];
  let aggregatedInstance: Record<string, unknown> | undefined;

  try {
    actions.push('list_analytics_report_requests');
    const reqResp = await executeAtomic('list_analytics_report_requests', { ...appScope, limit: 20 });
    rawRequests = Array.isArray(reqResp.data) ? reqResp.data : [];
    const preferredReq =
      rawRequests.find((entry) => asString(asRecord(asRecord(entry).attributes).accessType) === 'ONGOING') ??
      rawRequests[0];
    selectedRequestId = input.reportRequestId ?? asString(asRecord(preferredReq).id);

    if (selectedRequestId) {
      actions.push('list_analytics_reports');
      const reportsResp = await executeAtomic('list_analytics_reports', {
        report_request_id: selectedRequestId,
        ...(input.category ? { category: input.category } : {}),
        limit: 50,
      });
      const rawReports = Array.isArray(reportsResp.data) ? reportsResp.data : [];
      reports = rawReports.map((entry) => {
        const rec = asRecord(entry);
        const attrs = asRecord(rec.attributes);
        return {
          id: asString(rec.id) ?? 'unknown',
          ...(asString(attrs.name) ? { name: asString(attrs.name) } : {}),
          ...(asString(attrs.category) ? { category: asString(attrs.category) } : {}),
        };
      });
      selectedReportId = selectedReportId ?? reports[0]?.id;
    } else {
      warnings.push('No Analytics report requests found; call request_analytics_report to enable Apple Analytics exports.');
    }

    if (selectedReportId) {
      actions.push('list_analytics_report_instances');
      const instResp = await executeAtomic('list_analytics_report_instances', {
        report_id: selectedReportId,
        ...(input.granularity ? { granularity: input.granularity } : {}),
        ...(input.processingDate ? { processing_date: input.processingDate } : {}),
        limit: 10,
      });
      const rawInstances = Array.isArray(instResp.data) ? instResp.data : [];
      latestInstances = rawInstances.map((entry) => {
        const rec = asRecord(entry);
        const attrs = asRecord(rec.attributes);
        return {
          id: asString(rec.id) ?? 'unknown',
          ...(asString(attrs.granularity) ? { granularity: asString(attrs.granularity) } : {}),
          ...(asString(attrs.processingDate) ? { processingDate: asString(attrs.processingDate) } : {}),
        };
      });
      const latestInstanceId = latestInstances[0]?.id;
      if (input.groupBy && latestInstanceId) {
        actions.push('summarize_analytics_instance');
        aggregatedInstance = await executeAtomic('summarize_analytics_instance', {
          instance_id: latestInstanceId,
          group_by: input.groupBy,
          ...(input.metric ? { metric: input.metric } : {}),
          ...(input.maxGroups !== undefined ? { max_groups: input.maxGroups } : {}),
          ...(input.maxSegments !== undefined ? { max_segments: input.maxSegments } : {}),
        });
      } else if (input.groupBy && !latestInstanceId) {
        warnings.push(`Report ${selectedReportId} has no processed instances yet to aggregate by "${input.groupBy}".`);
      }
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    warnings.push(`Analytics reports unavailable: ${msg} (verify API key has Analytics/Reports role in App Store Connect).`);
  }

  const lowThreshold = input.lowRatingThreshold ?? 2;
  actions.push('list_customer_reviews');
  const reviewsResp = await executeAtomic('list_customer_reviews', { ...appScope, limit: 50 });
  const rawReviews = Array.isArray(reviewsResp.data) ? reviewsResp.data : [];
  const ratingDistribution: Record<'1' | '2' | '3' | '4' | '5', number> = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
  const ratings: number[] = [];
  for (const entry of rawReviews) {
    const rating = asRecord(asRecord(entry).attributes).rating;
    if (typeof rating === 'number' && Number.isFinite(rating)) {
      ratings.push(rating);
      const bucket = String(Math.min(5, Math.max(1, Math.round(rating)))) as '1' | '2' | '3' | '4' | '5';
      ratingDistribution[bucket] += 1;
    }
  }
  const averageRating =
    ratings.length > 0 ? Number((ratings.reduce((sum, n) => sum + n, 0) / ratings.length).toFixed(2)) : null;
  const lowRatingCount = ratings.filter((r) => r <= lowThreshold).length;

  let sales: AscAnalyticsSummaryReport['sales'];
  if (input.vendorNumber && input.reportDate) {
    try {
      actions.push('read_sales_report');
      const salesResp = await executeAtomic('read_sales_report', {
        vendor_number: input.vendorNumber,
        report_date: input.reportDate,
        ...(input.frequency ? { frequency: input.frequency } : {}),
        ...(input.reportType ? { report_type: input.reportType } : {}),
        ...(input.reportSubType ? { report_sub_type: input.reportSubType } : {}),
        ...(input.version ? { version: input.version } : {}),
      });
      const columns = Array.isArray(salesResp.columns) ? salesResp.columns.map(String) : [];
      const rows = Array.isArray(salesResp.rows) ? (salesResp.rows as unknown[][]) : [];
      const unitsIdx = columns.findIndex((c) => c.toLowerCase() === 'units');
      const proceedsIdx = columns.findIndex((c) => c.toLowerCase() === 'developer proceeds');
      const productTypeIdx = columns.findIndex((c) => c.toLowerCase() === 'product type identifier');
      const countryIdx = columns.findIndex((c) => c.toLowerCase() === 'country code');

      let totalUnits = 0;
      let totalDeveloperProceeds = 0;
      const byProductType: Record<string, { rows: number; units: number }> = {};
      const byCountry: Record<string, { rows: number; units: number }> = {};
      for (const row of rows) {
        const units = unitsIdx >= 0 ? Number(row[unitsIdx] ?? 0) : 0;
        const safeUnits = Number.isFinite(units) ? units : 0;
        totalUnits += safeUnits;
        const proceeds = proceedsIdx >= 0 ? Number(row[proceedsIdx] ?? 0) : 0;
        if (Number.isFinite(proceeds)) totalDeveloperProceeds += proceeds;
        if (productTypeIdx >= 0) {
          const key = String(row[productTypeIdx] ?? 'UNKNOWN');
          const bucket = byProductType[key] ?? { rows: 0, units: 0 };
          bucket.rows += 1;
          bucket.units += safeUnits;
          byProductType[key] = bucket;
        }
        if (countryIdx >= 0) {
          const key = String(row[countryIdx] ?? 'UNKNOWN');
          const bucket = byCountry[key] ?? { rows: 0, units: 0 };
          bucket.rows += 1;
          bucket.units += safeUnits;
          byCountry[key] = bucket;
        }
      }
      sales = {
        reportDate: input.reportDate,
        vendorNumber: input.vendorNumber,
        totalRows: typeof salesResp.totalRows === 'number' ? salesResp.totalRows : rows.length,
        truncated: salesResp.truncated === true,
        totalUnits,
        totalDeveloperProceeds: Number(totalDeveloperProceeds.toFixed(2)),
        byProductType,
        byCountry,
        columns,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      warnings.push(`Sales report unavailable: ${msg}`);
    }
  } else if (input.vendorNumber || input.reportDate) {
    warnings.push('Both vendor_number and report_date are required to include Sales Report aggregation.');
  }

  return {
    ok: true,
    ...(input.appId ? { appId: input.appId } : {}),
    versions,
    analytics: {
      requestCount: rawRequests.length,
      ...(selectedRequestId ? { selectedRequestId } : {}),
      reportCount: reports.length,
      reports,
      ...(selectedReportId ? { selectedReportId } : {}),
      instanceCount: latestInstances.length,
      latestInstances,
      ...(aggregatedInstance ? { aggregatedInstance } : {}),
    },
    reviews: {
      reviewCount: ratings.length,
      averageRating,
      lowRatingCount,
      ratingDistribution,
    },
    ...(sales ? { sales } : {}),
    warnings,
    atomicActionsInvoked: actions,
  };
}

export function requiredAscProductionConfirmationPhrase(versionId: string): string {
  return `CONFIRM PRODUCTION ${versionId}`;
}

export async function executeAscProductionReleaseAction(
  executeAtomic: AscAtomicActionExecutor,
  input: AscProductionActionInput,
): Promise<AscProductionActionReceipt> {
  const dryRun = input.dryRun ?? true;
  if (dryRun) {
    return {
      ok: true,
      kind: input.kind,
      versionId: input.versionId,
      dryRun: true,
      atomicActionId: input.atomicActionId,
      plannedArgs: input.atomicArgs,
    };
  }

  const expectedPhrase = requiredAscProductionConfirmationPhrase(input.versionId);
  if (!input.confirmProduction || input.confirmationPhrase?.trim() !== expectedPhrase) {
    throw new AscWorkflowError(
      'ASC_PRODUCTION_CONFIRMATION_REQUIRED',
      `Production workflow "${input.kind}" requires confirmProduction=true and confirmationPhrase="${expectedPhrase}".`,
      { retryable: false, unknownEffect: false },
    );
  }

  try {
    const receipt = await executeAtomic(input.atomicActionId, input.atomicArgs);
    return {
      ok: true,
      kind: input.kind,
      versionId: input.versionId,
      dryRun: false,
      atomicActionId: input.atomicActionId,
      receipt,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new AscWorkflowError(
      'ASC_PRODUCTION_UNKNOWN_EFFECT',
      `Production action "${input.atomicActionId}" terminated with unknown external effect; reconcile ASC state before retrying (${msg}).`,
      { retryable: false, unknownEffect: true },
    );
  }
}
