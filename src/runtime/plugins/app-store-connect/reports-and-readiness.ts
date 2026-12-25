import { createHash } from 'crypto';
import { gunzipSync } from 'zlib';
import { AssistantPluginError } from '../errors';
import { buildQueryString } from '../google-shared';
import {
  API_BASE_URL,
  type AppStoreConnectPluginConfig,
  apiRequest,
  createJwt,
  requiredArg,
  stringValue,
} from './config-and-auth';

const ASC_MAX_COMPRESSED = 16 * 1024 * 1024;
const ASC_MAX_UNCOMPRESSED = 64 * 1024 * 1024;

function decodeAppleReport(buffer: Buffer, requestedRows: unknown) {
  const text = gunzipSync(buffer, { maxOutputLength: ASC_MAX_UNCOMPRESSED })
    .toString('utf8')
    .replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter(Boolean);
  const columns = (lines.shift() ?? '').split('\t');
  const maxRows =
    typeof requestedRows === 'number' && Number.isInteger(requestedRows)
      ? Math.min(500, Math.max(1, requestedRows))
      : 100;
  return {
    columns,
    rows: lines.slice(0, maxRows).map((line) => line.split('\t')),
    totalRows: lines.length,
    truncated: lines.length > maxRows,
    format: 'tsv',
  };
}

function summarizeAppleAnalyticsTsv(buffer: Buffer, args: Record<string, unknown>, groupCeiling = 100) {
  const text = gunzipSync(buffer, { maxOutputLength: ASC_MAX_UNCOMPRESSED })
    .toString('utf8')
    .replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  const header = lines.shift() ?? '';
  const columns = header.split('\t');
  const groupBy = requiredArg(args, 'group_by')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (groupBy.length < 1 || groupBy.length > 2 || new Set(groupBy).size !== groupBy.length)
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'Specify one or two distinct comma-separated grouping columns.',
      { retryable: false },
    );
  const metric = stringValue(args.metric) ?? 'Counts';
  const indices = groupBy.map((v) => columns.indexOf(v));
  const metricIndex = columns.indexOf(metric);
  const filterColumn = stringValue(args.filter_column);
  const filterIndex = filterColumn ? columns.indexOf(filterColumn) : -1;
  const filterValue = stringValue(args.filter_value);
  if (metricIndex < 0 || indices.includes(-1) || (filterColumn && (filterIndex < 0 || filterValue === undefined)))
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'Grouping, metric or filter column is absent from Apple report TSV.',
      {
        retryable: false,
        details: { availableColumns: columns },
      },
    );
  const totals = new Map<string, { dimensions: Record<string, string>; total: number; sourceRows: number }>();
  let counted = 0;
  let excluded = 0;
  for (const line of lines) {
    if (!line) continue;
    const fields = line.split('\t');
    if (filterColumn && fields[filterIndex] !== filterValue) {
      excluded++;
      continue;
    }
    const value = Number(fields[metricIndex]);
    if (!Number.isFinite(value)) {
      excluded++;
      continue;
    }
    const values = indices.map((i) => fields[i] ?? '');
    const key = JSON.stringify(values);
    const previous = totals.get(key) ?? {
      dimensions: Object.fromEntries(groupBy.map((name, i) => [name, values[i]])),
      total: 0,
      sourceRows: 0,
    };
    previous.total += value;
    previous.sourceRows++;
    totals.set(key, previous);
    counted++;
  }
  const maxGroups =
    typeof args.max_groups === 'number' && Number.isInteger(args.max_groups)
      ? Math.max(1, Math.min(groupCeiling, args.max_groups))
      : 50;
  const sorted = [...totals.values()].sort((a, b) => b.total - a.total);
  return {
    groupBy,
    metric,
    filter: filterColumn ? { column: filterColumn, value: filterValue } : null,
    groups: sorted.slice(0, maxGroups),
    distinctGroups: sorted.length,
    sourceRows: counted,
    excludedRows: excluded,
    truncated: sorted.length > maxGroups,
    precision: 'sum_of_report_rows',
    notes: 'Sum only measures present in this Apple segment; not a global App Store total.',
  };
}

export function isAllowedAppleReportDownloadUrl(url: string): boolean {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (target.protocol !== 'https:' || target.username || target.password || target.port) return false;
  const host = target.hostname.toLowerCase();
  if (!host || host.startsWith('.') || host.endsWith('.') || host.split('.').some((label) => !label)) {
    return false;
  }
  return (
    host === 'api.appstoreconnect.apple.com' ||
    (host.length > '.apple.com'.length && host.endsWith('.apple.com')) ||
    (host.length > '.amazonaws.com'.length && host.endsWith('.amazonaws.com'))
  );
}

async function fetchAppleGzip(
  url: string,
  expectedMd5?: string,
  config?: AppStoreConnectPluginConfig,
): Promise<Buffer> {
  // Signed URLs come from Apple's authenticated segment metadata; do not forward the Apple JWT to S3.
  if (!isAllowedAppleReportDownloadUrl(url))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Unexpected report download host.', {
      retryable: false,
    });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: 'error',
      headers: config
        ? { authorization: 'Bearer ' + (await createJwt(config)), accept: 'application/a-gzip' }
        : { accept: 'application/a-gzip' },
    });
    if (!response.ok)
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple report download failed.', {
        retryable: response.status >= 500 || response.status === 429,
        details: { status: response.status },
      });
    if (Number(response.headers.get('content-length')) > ASC_MAX_COMPRESSED)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Report exceeds the inline download limit.', {
        retryable: false,
      });
    if (!response.body)
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple report response did not include a body.', {
        retryable: false,
      });
    // Stop at the actual byte ceiling, even when Content-Length is absent/incorrect.
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let received = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > ASC_MAX_COMPRESSED) {
          await reader.cancel();
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            'Report exceeds the inline download limit.',
            { retryable: false },
          );
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks, received);
    if (expectedMd5 && createHash('md5').update(bytes).digest('hex').toLowerCase() !== expectedMd5.toLowerCase())
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple Analytics checksum mismatch.', {
        retryable: false,
      });
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

export async function summarizeAppleAnalyticsInstance(
  config: AppStoreConnectPluginConfig,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = requiredArg(args, 'instance_id');
  const maxSegments =
    typeof args.max_segments === 'number' && Number.isInteger(args.max_segments)
      ? Math.max(1, Math.min(12, args.max_segments))
      : 8;
  const result = await apiRequest<{
    data: Array<{ id: string; attributes?: { checksum?: string; url?: string; sizeInBytes?: number } }>;
    links?: { next?: string | null };
  }>(config, {
    path: '/v1/analyticsReportInstances/' + encodeURIComponent(id) + '/segments',
    query: { limit: maxSegments + 1 },
  });
  if (result.links?.next || (result.data ?? []).length > maxSegments)
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'Too many segments for bounded full-instance aggregation.',
      {
        retryable: false,
        details: { instanceId: id, maxSegments, additionalPage: !!result.links?.next },
      },
    );
  if (!result.data?.length)
    throw new AssistantPluginError(
      'PLUGIN_PROVIDER_ERROR',
      'Apple Analytics instance has no downloadable segments yet.',
      { retryable: true },
    );
  const all = new Map<string, { dimensions: Record<string, string>; total: number; sourceRows: number }>();
  let size = 0,
    rows = 0,
    excluded = 0;
  const ids: string[] = [];
  for (const item of result.data ?? []) {
    const { url, checksum, sizeInBytes } = item.attributes ?? {};
    if (!url || !item.id || !checksum || !/^[a-f0-9]{32}$/i.test(checksum))
      throw new AssistantPluginError(
        'PLUGIN_PROVIDER_ERROR',
        'Apple Analytics segment lacks a verifiable URL, ID or MD5 checksum.',
        { retryable: false },
      );
    if (size + (sizeInBytes ?? 0) > 64 * 1024 * 1024)
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Report instance exceeds the 64 MiB aggregate download limit.',
        { retryable: false },
      );
    const bytes = await fetchAppleGzip(url, checksum);
    size += bytes.length;
    if (size > 64 * 1024 * 1024)
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Report instance exceeds the 64 MiB aggregate download limit.',
        { retryable: false },
      );
    const summary = summarizeAppleAnalyticsTsv(bytes, { ...args, max_groups: 10_000 }, 10_000);
    if (summary.truncated)
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Too many distinct groups to aggregate exactly.',
        { retryable: false },
      );
    rows += summary.sourceRows;
    excluded += summary.excludedRows;
    for (const value of summary.groups) {
      const key = JSON.stringify(summary.groupBy.map((col) => value.dimensions[col]));
      const found = all.get(key) ?? { dimensions: value.dimensions, total: 0, sourceRows: 0 };
      if (!all.has(key) && all.size >= 10_000)
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'Too many distinct groups to aggregate exactly.',
          { retryable: false },
        );
      found.total += value.total;
      found.sourceRows += value.sourceRows;
      all.set(key, found);
    }
    ids.push(item.id);
  }
  const maxGroups =
    typeof args.max_groups === 'number' && Number.isInteger(args.max_groups)
      ? Math.min(100, Math.max(1, args.max_groups))
      : 50;
  const sorted = [...all.values()].sort((a, b) => b.total - a.total);
  return {
    instanceId: id,
    complete: true,
    segmentCount: ids.length,
    segments: ids,
    compressedBytes: size,
    checksumVerified: true,
    groupBy: requiredArg(args, 'group_by')
      .split(',')
      .map((x) => x.trim()),
    metric: stringValue(args.metric) ?? 'Counts',
    sourceRows: rows,
    excludedRows: excluded,
    groups: sorted.slice(0, maxGroups),
    distinctGroups: sorted.length,
    truncated: sorted.length > maxGroups,
    precision: 'sum_of_complete_report_instance_segments',
    notes: 'Complete for this Apple instance only; not all report instances or unique users across dates.',
  };
}

export async function downloadAppleReport(
  config: AppStoreConnectPluginConfig,
  actionId: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (actionId === 'read_analytics_segment_data' || actionId === 'summarize_analytics_segment') {
    const id = requiredArg(args, 'segment_id');
    const segment = await apiRequest<{
      data: { attributes?: { checksum?: string; url?: string; sizeInBytes?: number } };
    }>(config, { path: '/v1/analyticsReportSegments/' + encodeURIComponent(id) });
    const { checksum, url, sizeInBytes } = segment.data.attributes ?? {};
    if (!url)
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple did not return a segment URL.', {
        retryable: false,
      });
    if (sizeInBytes && sizeInBytes > ASC_MAX_COMPRESSED)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Segment exceeds the inline download limit.', {
        retryable: false,
      });
    const bytes = await fetchAppleGzip(url, checksum);
    return {
      segmentId: id,
      checksumVerified: !!checksum,
      compressedBytes: bytes.length,
      ...(actionId === 'summarize_analytics_segment'
        ? summarizeAppleAnalyticsTsv(bytes, args)
        : decodeAppleReport(bytes, args.max_rows)),
    };
  }
  const finance = actionId === 'read_finance_report';
  const date = requiredArg(args, 'report_date');
  if (!(finance ? /^\d{4}-\d{2}$/.test(date) : /^\d{4}-\d{2}-\d{2}$/.test(date)))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Invalid report date format.', {
      retryable: false,
    });
  const vendor = requiredArg(args, 'vendor_number');
  const query = finance
    ? {
        'filter[regionCode]': requiredArg(args, 'region_code'),
        'filter[reportDate]': date,
        'filter[reportType]': stringValue(args.report_type) ?? 'FINANCIAL',
        'filter[vendorNumber]': vendor,
      }
    : {
        'filter[frequency]': stringValue(args.frequency) ?? 'DAILY',
        'filter[reportDate]': date,
        'filter[reportType]': stringValue(args.report_type) ?? 'SALES',
        'filter[reportSubType]': stringValue(args.report_sub_type) ?? 'SUMMARY',
        'filter[vendorNumber]': vendor,
        'filter[version]': stringValue(args.version) ?? '1_0',
      };
  const bytes = await fetchAppleGzip(
    API_BASE_URL + (finance ? '/v1/financeReports' : '/v1/salesReports') + buildQueryString(query),
    undefined,
    config,
  );
  return {
    reportType: finance ? 'finance' : 'sales',
    reportDate: date,
    compressedBytes: bytes.length,
    ...decodeAppleReport(bytes, args.max_rows),
  };
}

/**
 * Read-only evidence, not an alternative Apple acceptance gate. Apple remains
 * authoritative for completeness and the outcome of Submit for App Review.
 */
export async function inspectAppStoreReleaseReadiness(
  config: AppStoreConnectPluginConfig,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const versionId = requiredArg(args, 'version_id');
  const basePath = '/v1/appStoreVersions/' + encodeURIComponent(versionId);
  const versionResponse = await apiRequest<{
    data: {
      id: string;
      attributes?: { versionString?: string; appStoreState?: string; platform?: string };
      relationships?: {
        app?: { data?: { id?: string } | null };
        build?: { data?: { id?: string } | null };
        appStoreReviewDetail?: { data?: { id?: string } | null };
      };
    };
  }>(config, { path: basePath, query: { include: 'app,build,appStoreReviewDetail' } });
  const version = versionResponse.data;
  if (!version || version.id !== versionId)
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple returned a different App Store version.', {
      retryable: false,
    });
  const appleAppId = version.relationships?.app?.data?.id;
  const expectedAppId = stringValue(args.app_id) ?? config.defaultAppId;
  if (expectedAppId && appleAppId !== expectedAppId)
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'App Store version does not belong to the selected app.',
      { retryable: false },
    );
  const blockers: string[] = [];
  const evidence: Record<string, unknown> = {
    versionId,
    appId: appleAppId,
    versionString: version.attributes?.versionString,
    state: version.attributes?.appStoreState,
    platform: version.attributes?.platform,
  };
  const buildId = version.relationships?.build?.data?.id;
  if (!buildId) blockers.push('No App Store build assigned to this version.');
  else {
    const buildResponse = await apiRequest<{
      data: { id: string; attributes?: { processingState?: string; expired?: boolean; version?: string } };
    }>(config, { path: basePath + '/build' });
    const attrs = buildResponse.data.attributes;
    evidence.build = { id: buildId, processingState: attrs?.processingState, expired: attrs?.expired === true };
    if (buildResponse.data.id !== buildId || attrs?.expired || attrs?.processingState !== 'VALID')
      blockers.push('App Store build is not confirmed valid and unexpired.');
  }
  const localizationResponse = await apiRequest<{
    data: Array<{ id: string; attributes?: { locale?: string; description?: string; supportUrl?: string } }>;
  }>(config, { path: basePath + '/appStoreVersionLocalizations', query: { limit: 100 } });
  const localizations = localizationResponse.data ?? [];
  evidence.localizations = localizations.map((item) => ({
    locale: item.attributes?.locale,
    descriptionPresent: !!item.attributes?.description?.trim(),
    supportUrlPresent: !!item.attributes?.supportUrl?.trim(),
  }));
  if (!localizations.length) blockers.push('No App Store version localizations found.');
  for (const loc of localizations) {
    if (!loc.attributes?.description?.trim() || !loc.attributes?.supportUrl?.trim())
      blockers.push(
        'Required description/support URL appears incomplete for ' + (loc.attributes?.locale ?? loc.id) + '.',
      );
  }
  const reviewId = version.relationships?.appStoreReviewDetail?.data?.id;
  if (!reviewId) blockers.push('No App Review details linked to this version.');
  else {
    const detailResponse = await apiRequest<{
      data: {
        id: string;
        attributes?: {
          contactEmail?: string;
          contactPhone?: string;
          contactFirstName?: string;
          contactLastName?: string;
        };
      };
    }>(config, { path: basePath + '/appStoreReviewDetail' });
    const attrs = detailResponse.data?.attributes;
    const contactComplete =
      !!attrs?.contactEmail && !!attrs?.contactPhone && !!attrs?.contactFirstName && !!attrs?.contactLastName;
    evidence.reviewDetail = { id: reviewId, contactComplete };
    if (!contactComplete) blockers.push('App Review contact details appear incomplete.');
  }
  return {
    preflightOnly: true,
    appleSubmissionAcceptanceVerified: false,
    result: blockers.length ? 'incomplete' : 'candidate_unverified',
    blockers,
    evidence,
    notVerified: [
      'Screenshot device coverage and asset processing state',
      'App Privacy, age rating, trade/export compliance and availability',
      'All required fields and eligibility accepted by the Apple submission endpoint',
    ],
  };
}
