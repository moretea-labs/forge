import { createHash } from 'crypto';
import { createReadStream, createWriteStream, promises as fsPromises } from 'fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { tmpdir } from 'os';
import { listRepositories } from '../../repositories/registry';
import { AssistantPluginError } from '../errors';
import {
  type AppStoreConnectPluginConfig,
  DEFAULT_TIMEOUT_MS,
  apiRequest,
  appId,
  requiredArg,
  stringValue,
} from './config-and-auth';

type AscScreenshotResource = {
  id: string;
  attributes?: {
    locale?: string;
    platform?: string;
    appStoreState?: string;
    screenshotDisplayType?: string;
    fileName?: string;
    fileSize?: number;
    sourceFileChecksum?: string | null;
    assetDeliveryState?: { state?: string; errors?: unknown[] };
    uploadOperations?: Array<{
      method: string;
      url: string;
      offset: number;
      length: number;
      requestHeaders?: Array<{ name: string; value: string }>;
    }>;
  };
  relationships?: Record<string, { data?: { id: string } | null }>;
};
type AscScreenshotResponse = { data: AscScreenshotResource };
type AscScreenshotList = { data: AscScreenshotResource[] };
export function safeScreenshot(resource: AscScreenshotResource): Record<string, unknown> {
  return {
    id: resource.id,
    fileName: resource.attributes?.fileName,
    fileSize: resource.attributes?.fileSize,
    sourceFileChecksum: resource.attributes?.sourceFileChecksum ?? null,
    state: resource.attributes?.assetDeliveryState?.state,
    processingErrorCount: resource.attributes?.assetDeliveryState?.errors?.length ?? 0,
  };
}
export async function verifyScreenshotOwner(
  config: AppStoreConnectPluginConfig,
  args: Record<string, unknown>,
  options: { requireEditable?: boolean } = {},
): Promise<string> {
  const requireEditable = options.requireEditable !== false;
  const app = requiredArg(args, 'app_id'),
    versionId = requiredArg(args, 'version_id');
  const locId = requiredArg(args, 'localization_id'),
    locale = requiredArg(args, 'locale');
  // Use the exact App's version and that version's localization collections:
  // JSON:API relationships may contain only links, not linkage data.
  const versions = await apiRequest<AscScreenshotList>(config, {
    path: '/v1/apps/' + encodeURIComponent(app) + '/appStoreVersions',
    query: { limit: 200 },
  });
  const exactVersion = versions.data?.find((v) => v.id === versionId);
  const badState = requireEditable && exactVersion?.attributes?.appStoreState !== 'PREPARE_FOR_SUBMISSION';
  if (!exactVersion || exactVersion.attributes?.platform !== 'IOS' || badState)
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      requireEditable
        ? 'Screenshot target must be an editable iOS version of the specified App.'
        : 'Screenshot target must be an iOS version of the specified App.',
      { retryable: false },
    );
  const localizations = await apiRequest<AscScreenshotList>(config, {
    path: '/v1/appStoreVersions/' + encodeURIComponent(versionId) + '/appStoreVersionLocalizations',
    query: { 'filter[locale]': locale, limit: 200 },
  });
  if (!localizations.data?.some((loc) => loc.id === locId && loc.attributes?.locale === locale))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Screenshot version/locale ownership mismatch.', {
      retryable: false,
    });
  return locId;
}
export function screenshotType(args: Record<string, unknown>): string {
  const display = requiredArg(args, 'display_type');
  if (!/^APP_(IPHONE|IPAD|WATCH|APPLE_TV|DESKTOP|APPLE_VISION_PRO)[A-Z0-9_]*$/.test(display))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Unsupported screenshot display type.', {
      retryable: false,
    });
  return display;
}
export async function listScreenshotSets(
  config: AppStoreConnectPluginConfig,
  localizationId: string,
): Promise<AscScreenshotResource[]> {
  const response = await apiRequest<AscScreenshotList>(config, {
    path: '/v1/appStoreVersionLocalizations/' + encodeURIComponent(localizationId) + '/appScreenshotSets',
    query: { limit: 100 },
  });
  if (!Array.isArray(response.data))
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Malformed screenshot sets.', { retryable: false });
  return response.data;
}
export async function findScreenshotSet(
  config: AppStoreConnectPluginConfig,
  locId: string,
  display: string,
  create: boolean,
): Promise<string | undefined> {
  const matches = (await listScreenshotSets(config, locId)).filter(
    (s) => s.attributes?.screenshotDisplayType === display,
  );
  if (matches.length > 1)
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Duplicate device screenshot sets.', { retryable: false });
  if (matches.length) return matches[0].id;
  if (!create) return undefined;
  const created = await apiRequest<AscScreenshotResponse>(config, {
    path: '/v1/appScreenshotSets',
    method: 'POST',
    body: {
      data: {
        type: 'appScreenshotSets',
        attributes: { screenshotDisplayType: display },
        relationships: { appStoreVersionLocalization: { data: { type: 'appStoreVersionLocalizations', id: locId } } },
      },
    },
  });
  if (!created.data?.id)
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple did not return a screenshot set ID.', {
      retryable: false,
    });
  return created.data.id;
}
export async function listScreenshots(
  config: AppStoreConnectPluginConfig,
  setId: string,
): Promise<AscScreenshotResource[]> {
  const response = await apiRequest<AscScreenshotList>(config, {
    path: '/v1/appScreenshotSets/' + encodeURIComponent(setId) + '/appScreenshots',
    query: { limit: 100 },
  });
  if (!Array.isArray(response.data))
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Malformed screenshot inventory.', { retryable: false });
  return response.data;
}
export function authorizedCheckoutRoots(repoRoot: string, controllerHome?: string): string[] {
  const roots = new Set<string>();
  if (repoRoot) roots.add(repoRoot);
  if (controllerHome) {
    try {
      for (const repo of listRepositories(controllerHome, { includeRemoved: false })) {
        if (repo.enabled === false || repo.removedAt) continue;
        if (repo.canonicalRoot) roots.add(repo.canonicalRoot);
        for (const checkout of repo.checkouts ?? []) {
          if (checkout.localRoot && checkout.lifecycle !== 'removed') roots.add(checkout.localRoot);
        }
      }
    } catch {
      // Isolated test controllerHome may not have a repository registry; fall back to repoRoot.
    }
  }
  return [...roots];
}

function strictlyInsideRoot(root: string, target: string): string | undefined {
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return undefined;
  return rel;
}

async function resolveAuthorizedCheckoutFile(
  repoRoot: string,
  inputPath: string,
  controllerHome: string | undefined,
  outsideErrorMessage: string,
): Promise<{ path: string; relativePath: string }> {
  const resolvedRoots: string[] = [];
  for (const candidate of authorizedCheckoutRoots(repoRoot, controllerHome)) {
    try {
      resolvedRoots.push(await fsPromises.realpath(candidate));
    } catch {
      // Skip unreadable or non-existent roots
    }
  }
  if (isAbsolute(inputPath)) {
    let target: string;
    try {
      target = await fsPromises.realpath(inputPath);
    } catch {
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', outsideErrorMessage, { retryable: false });
    }
    for (const root of resolvedRoots) {
      const rel = strictlyInsideRoot(root, target);
      if (rel) return { path: target, relativePath: rel };
    }
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', outsideErrorMessage, { retryable: false });
  }
  const primaryRoot = resolvedRoots[0];
  if (primaryRoot) {
    const target = await fsPromises.realpath(resolve(primaryRoot, inputPath));
    const rel = strictlyInsideRoot(primaryRoot, target);
    if (rel) return { path: target, relativePath: rel };
  }
  throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', outsideErrorMessage, { retryable: false });
}

async function screenshotFile(repoRoot: string, inputPath: string, controllerHome?: string) {
  const { path, relativePath: rel } = await resolveAuthorizedCheckoutFile(
    repoRoot,
    inputPath,
    controllerHome,
    'Screenshot file must be inside the authorized checkout.',
  );
  const stat = await fsPromises.stat(path);
  if (!stat.isFile() || stat.size === 0 || stat.size > 25 * 1024 * 1024)
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'Screenshot must be a nonempty image under 25 MiB.',
      { retryable: false },
    );
  const bytes = await fsPromises.readFile(path),
    name = basename(path),
    ext = extname(name).toLowerCase();
  const jpeg = (ext === '.jpg' || ext === '.jpeg') && bytes[0] === 0xff && bytes[1] === 0xd8;
  const png = ext === '.png' && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (!jpeg && !png)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Screenshot image extension/signature mismatch.', {
      retryable: false,
    });
  return {
    bytes,
    name,
    relativePath: rel,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    md5: createHash('md5').update(bytes).digest('hex'),
  };
}

async function assetVideoFile(repoRoot: string, inputPath: string, controllerHome?: string) {
  const { path, relativePath: rel } = await resolveAuthorizedCheckoutFile(
    repoRoot,
    inputPath,
    controllerHome,
    'Video must be inside the authorized checkout.',
  );
  const stat = await fsPromises.stat(path);
  if (!stat.isFile() || stat.size === 0 || stat.size > 524_288_000)
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'Video must be a nonempty file up to 500 MiB (524288000 bytes).',
      { retryable: false },
    );
  const name = basename(path);
  if (!['.mp4', '.m4v', '.mov'].includes(extname(name).toLowerCase()))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Video file must be .mp4, .m4v, or .mov.', {
      retryable: false,
    });
  const handle = await fsPromises.open(path, 'r');
  const prefix = Buffer.alloc(12);
  try {
    await handle.read(prefix, 0, 12, 0);
  } finally {
    await handle.close();
  }
  if (prefix.toString('ascii', 4, 8) !== 'ftyp')
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'Video file signature does not match MP4/QuickTime.',
      { retryable: false },
    );
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(chunk as Buffer);
  const after = await fsPromises.stat(path);
  if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs)
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'Video file changed during SHA-256 verification.',
      { retryable: false },
    );
  return { path, relativePath: rel, name, size: stat.size, sha256: hash.digest('hex') };
}

export function isAllowedAppleUploadUrl(url: string): boolean {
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
  return host === 'apple.com' || (host.length > '.apple.com'.length && host.endsWith('.apple.com'));
}

async function uploadAppleSignedParts(
  parts: NonNullable<NonNullable<AscScreenshotResource['attributes']>['uploadOperations']>,
  source: Buffer | { path: string; size: number },
): Promise<void> {
  const size = Buffer.isBuffer(source) ? source.length : source.size;
  const ordered = [...parts].sort((a, b) => a.offset - b.offset);
  let cursor = 0;
  for (const part of ordered) {
    if (
      !Number.isSafeInteger(part.offset) ||
      !Number.isSafeInteger(part.length) ||
      part.length <= 0 ||
      part.offset !== cursor ||
      part.length + cursor > size ||
      part.method !== 'PUT'
    )
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Invalid or non-contiguous Apple upload range.', {
        retryable: false,
      });
    if (!isAllowedAppleUploadUrl(part.url))
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Unexpected Apple upload host.', { retryable: false });
    for (const h of part.requestHeaders ?? [])
      if (
        !/^(content-type|content-length|content-md5|x-amz-[a-z0-9-]+|x-apple-[a-z0-9-]+)$/i.test(h.name) ||
        (h.name.toLowerCase() === 'content-length' && h.value !== String(part.length))
      )
        throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Unexpected Apple upload header.', {
          retryable: false,
        });
    cursor += part.length;
  }
  if (!ordered.length || cursor !== size)
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple upload operations do not cover the file.', {
      retryable: false,
    });
  for (const part of ordered) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Buffer.isBuffer(source) ? DEFAULT_TIMEOUT_MS : 180_000);
    const stream = Buffer.isBuffer(source)
      ? undefined
      : createReadStream(source.path, {
          start: part.offset,
          end: part.offset + part.length - 1,
          highWaterMark: 1024 * 1024,
        });
    try {
      const headers = new Headers();
      for (const h of part.requestHeaders ?? []) headers.set(h.name, h.value);
      // Node's Fetch requires duplex=half for a streaming body. The exact Content-Length
      // prevents implicit chunked transfer to Apple's signed PUT endpoint.
      if (stream) headers.set('content-length', String(part.length));
      const body = Buffer.isBuffer(source)
        ? new Uint8Array(source.subarray(part.offset, part.offset + part.length))
        : (Readable.toWeb(stream!) as unknown as BodyInit);
      const request: RequestInit & { duplex?: 'half' } = {
        method: 'PUT',
        headers,
        body,
        redirect: 'manual',
        signal: controller.signal,
        ...(stream ? { duplex: 'half' as const } : {}),
      };
      const response = await fetch(part.url, request);
      if (!response.ok) throw new Error('UPLOAD_HTTP_ERROR');
    } catch {
      throw new AssistantPluginError(
        'PLUGIN_PROVIDER_ERROR',
        'Screenshot part outcome is unknown. Reconcile reservation before retry.',
        {
          retryable: false,
          details: { offset: part.offset, length: part.length },
        },
      );
    } finally {
      clearTimeout(timer);
      stream?.destroy();
    }
  }
}
async function waitForScreenshotProcessing(
  config: AppStoreConnectPluginConfig,
  screenshotId: string,
  md5: string,
): Promise<{ resource: AscScreenshotResource; complete: boolean }> {
  // Apple commits asynchronously: UPLOAD_COMPLETE means accepted, not processed.
  // Bounded polling never repeats a reservation or an uncertain upload/commit.
  const deadline = Date.now() + 45_000;
  for (;;) {
    const response = await apiRequest<AscScreenshotResponse>(config, {
      path: '/v1/appScreenshots/' + encodeURIComponent(screenshotId),
      timeoutMs: 15_000,
    });
    const resource = response.data;
    if (!resource || resource.id !== screenshotId)
      throw new AssistantPluginError(
        'PLUGIN_PROVIDER_ERROR',
        'Apple screenshot identity readback failed; inspect before retry.',
        {
          retryable: false,
          details: { screenshotId },
        },
      );
    const checksum = resource.attributes?.sourceFileChecksum?.toLowerCase();
    if (checksum && checksum !== md5)
      throw new AssistantPluginError(
        'PLUGIN_PROVIDER_ERROR',
        'Apple screenshot checksum mismatch; inspect before retry.',
        {
          retryable: false,
          details: { screenshotId },
        },
      );
    const state = resource.attributes?.assetDeliveryState?.state;
    if (state === 'FAILED')
      throw new AssistantPluginError(
        'PLUGIN_PROVIDER_ERROR',
        'Apple screenshot processing failed; inspect before retry.',
        {
          retryable: false,
          details: { screenshotId, processingErrorCount: resource.attributes?.assetDeliveryState?.errors?.length ?? 0 },
        },
      );
    if (state === 'COMPLETE') {
      if (checksum === md5) return { resource, complete: true };
      // Apple can briefly report COMPLETE before populating sourceFileChecksum.
      if (Date.now() >= deadline)
        throw new AssistantPluginError(
          'PLUGIN_PROVIDER_ERROR',
          'Apple screenshot completed without a confirmed checksum; inspect before retry.',
          {
            retryable: false,
            details: { screenshotId },
          },
        );
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(2_500, Math.max(0, deadline - Date.now()))));
      continue;
    }
    if (Date.now() >= deadline) {
      if (state !== 'UPLOAD_COMPLETE')
        throw new AssistantPluginError(
          'PLUGIN_PROVIDER_ERROR',
          'Apple screenshot commit state is unresolved; inspect before retry.',
          {
            retryable: false,
            details: { screenshotId, state: state ?? null },
          },
        );
      return { resource, complete: false };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(2_500, Math.max(0, deadline - Date.now()))));
  }
}
export async function uploadOfficialScreenshot(
  config: AppStoreConnectPluginConfig,
  args: Record<string, unknown>,
  repoRoot: string,
  controllerHome?: string,
): Promise<Record<string, unknown>> {
  const file = await screenshotFile(repoRoot, requiredArg(args, 'file_path'), controllerHome);
  if (args.expected_sha256 && stringValue(args.expected_sha256)?.toLowerCase() !== file.sha256)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Screenshot SHA-256 differs from expected.', {
      retryable: false,
    });
  const display = screenshotType(args),
    loc = await verifyScreenshotOwner(config, args);
  const existingSet = await findScreenshotSet(config, loc, display, false);
  const existing = existingSet ? await listScreenshots(config, existingSet) : [];
  const sameName = existing.filter((r) => r.attributes?.fileName === file.name);
  if (sameName.length > 1)
    throw new AssistantPluginError(
      'PLUGIN_PROVIDER_ERROR',
      'Multiple screenshots share the source filename; inspect before retry.',
      {
        retryable: false,
        details: { screenshotIds: sameName.map((r) => r.id) },
      },
    );
  const complete = sameName.find(
    (r) =>
      r.attributes?.sourceFileChecksum?.toLowerCase() === file.md5 &&
      r.attributes?.assetDeliveryState?.state === 'COMPLETE',
  );
  if (complete)
    return {
      applied: false,
      alreadyPresent: true,
      processingComplete: true,
      setId: existingSet,
      screenshot: safeScreenshot(complete),
    };
  const committed = sameName.find(
    (r) =>
      r.attributes?.sourceFileChecksum?.toLowerCase() === file.md5 &&
      r.attributes?.assetDeliveryState?.state === 'UPLOAD_COMPLETE',
  );
  if (committed) {
    const processed = await waitForScreenshotProcessing(config, committed.id, file.md5);
    return {
      applied: false,
      alreadyPresent: true,
      processingComplete: processed.complete,
      setId: existingSet,
      screenshot: safeScreenshot(processed.resource),
    };
  }
  if (sameName.length)
    throw new AssistantPluginError(
      'PLUGIN_PROVIDER_ERROR',
      'Same filename has different, failed or uncommitted contents; inspect before retry.',
      {
        retryable: false,
        details: {
          screenshotIds: sameName.map((r) => r.id),
          states: sameName.map((r) => r.attributes?.assetDeliveryState?.state),
        },
      },
    );
  if (existing.length >= 10)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Device set has ten screenshots already.', {
      retryable: false,
    });
  if (args.dry_run === true)
    return {
      dryRun: true,
      appId: args.app_id,
      versionId: args.version_id,
      locale: args.locale,
      displayType: display,
      setId: existingSet ?? null,
      wouldCreateSet: !existingSet,
      file: { relativePath: file.relativePath, name: file.name, size: file.bytes.length, sha256: file.sha256 },
    };
  const setId = existingSet ?? (await findScreenshotSet(config, loc, display, true));
  if (!setId)
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Could not resolve screenshot set.', { retryable: false });
  const reservation = await apiRequest<AscScreenshotResponse>(config, {
    path: '/v1/appScreenshots',
    method: 'POST',
    body: {
      data: {
        type: 'appScreenshots',
        attributes: { fileName: file.name, fileSize: file.bytes.length },
        relationships: { appScreenshotSet: { data: { type: 'appScreenshotSets', id: setId } } },
      },
    },
  });
  const r = reservation.data;
  if (!r?.id || !r.attributes?.uploadOperations)
    throw new AssistantPluginError(
      'PLUGIN_PROVIDER_ERROR',
      'Apple reservation is incomplete; reconcile before retry.',
      { retryable: false },
    );
  await uploadAppleSignedParts(r.attributes.uploadOperations, file.bytes);
  await apiRequest<AscScreenshotResponse>(config, {
    path: '/v1/appScreenshots/' + encodeURIComponent(r.id),
    method: 'PATCH',
    body: { data: { type: 'appScreenshots', id: r.id, attributes: { uploaded: true, sourceFileChecksum: file.md5 } } },
  });
  const processed = await waitForScreenshotProcessing(config, r.id, file.md5);
  return {
    applied: true,
    setId,
    sha256: file.sha256,
    processingComplete: processed.complete,
    screenshot: safeScreenshot(processed.resource),
    ...(processed.complete
      ? {}
      : {
          note: 'Apple accepted the upload but processing remains pending. Read the exact screenshot set before further action.',
        }),
  };
}

type SyncScreenshotLocaleInput = {
  localization_id: string;
  locale: string;
  file_paths: string[];
};

export async function syncOfficialScreenshots(
  config: AppStoreConnectPluginConfig,
  args: Record<string, unknown>,
  repoRoot: string,
  controllerHome?: string,
): Promise<Record<string, unknown>> {
  const app = requiredArg(args, 'app_id');
  const versionId = requiredArg(args, 'version_id');
  const display = screenshotType(args);
  const deleteExisting = args.delete_existing === true;
  const dryRun = args.dry_run === true;
  const rawLocales = args.locales;
  if (!Array.isArray(rawLocales) || rawLocales.length === 0 || rawLocales.length > 20) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'sync_app_screenshots requires 1 to 20 locale entries.',
      { retryable: false },
    );
  }
  const localeInputs: SyncScreenshotLocaleInput[] = rawLocales.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        `Invalid locale entry at index ${idx}.`,
        { retryable: false },
      );
    }
    const record = entry as Record<string, unknown>;
    const localization_id = requiredArg(record, 'localization_id');
    const locale = requiredArg(record, 'locale');
    const file_paths = record.file_paths;
    if (
      !Array.isArray(file_paths) ||
      file_paths.length === 0 ||
      file_paths.length > 10 ||
      file_paths.some((fp) => typeof fp !== 'string' || !fp.trim())
    ) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        `Locale ${locale} requires 1 to 10 non-empty file_paths.`,
        { retryable: false },
      );
    }
    return { localization_id, locale, file_paths: file_paths as string[] };
  });

  const results: Array<Record<string, unknown>> = [];
  let deletedCount = 0;
  let uploadedCount = 0;
  let skippedCount = 0;
  let reorderedLocales = 0;
  let failedLocales = 0;

  for (const item of localeInputs) {
    let localeDeleted = 0;
    let localeUploaded = 0;
    let localeSkipped = 0;
    let localeReordered = false;
    try {
      const files = [];
      const seenNames = new Set<string>();
      for (const filePath of item.file_paths) {
        const resolved = await screenshotFile(repoRoot, filePath, controllerHome);
        if (seenNames.has(resolved.name)) {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            `Duplicate screenshot filename ${resolved.name} in locale ${item.locale}.`,
            { retryable: false },
          );
        }
        seenNames.add(resolved.name);
        files.push({ filePath, ...resolved });
      }
      const desiredByName = new Map(files.map((f) => [f.name, f]));
      const locId = await verifyScreenshotOwner(config, {
        app_id: app,
        version_id: versionId,
        localization_id: item.localization_id,
        locale: item.locale,
      });
      const existingSet = await findScreenshotSet(config, locId, display, false);
      const existing = existingSet ? await listScreenshots(config, existingSet) : [];

      const keptByName = new Map<string, AscScreenshotResource>();
      const stale: AscScreenshotResource[] = [];
      for (const entry of existing) {
        const fileName = entry.attributes?.fileName;
        const desired = fileName ? desiredByName.get(fileName) : undefined;
        const checksum = entry.attributes?.sourceFileChecksum?.toLowerCase();
        const state = entry.attributes?.assetDeliveryState?.state;
        const matchesUsable =
          Boolean(desired) &&
          checksum === desired!.md5 &&
          (state === 'COMPLETE' || state === 'UPLOAD_COMPLETE') &&
          !keptByName.has(fileName!);
        if (matchesUsable) {
          keptByName.set(fileName!, entry);
        } else {
          stale.push(entry);
        }
      }

      const filesToUpload = files.filter((f) => !keptByName.has(f.name));
      const plannedSkipped = files.length - filesToUpload.length;
      if (dryRun) {
        deletedCount += deleteExisting ? stale.length : 0;
        uploadedCount += filesToUpload.length;
        skippedCount += plannedSkipped;
        results.push({
          locale: item.locale,
          localizationId: locId,
          ok: true,
          dryRun: true,
          setId: existingSet ?? null,
          wouldCreateSet: !existingSet,
          wouldDeleteIds: deleteExisting ? stale.map((s) => s.id) : [],
          wouldUpload: filesToUpload.map((f) => ({
            name: f.name,
            size: f.bytes.length,
            sha256: f.sha256,
          })),
          wouldSkipCount: plannedSkipped,
        });
        continue;
      }

      if (deleteExisting && stale.length > 0) {
        for (const staleEntry of stale) {
          await apiRequest(config, {
            method: 'DELETE',
            path: '/v1/appScreenshots/' + encodeURIComponent(staleEntry.id),
          });
          localeDeleted += 1;
          deletedCount += 1;
        }
      }

      let activeSetId = existingSet;
      for (const f of files) {
        const uploadRes = await uploadOfficialScreenshot(
          config,
          {
            app_id: app,
            version_id: versionId,
            localization_id: item.localization_id,
            locale: item.locale,
            display_type: display,
            file_path: f.filePath,
          },
          repoRoot,
          controllerHome,
        );
        if (typeof uploadRes.setId === 'string') activeSetId = uploadRes.setId;
        if (uploadRes.applied === true) {
          localeUploaded += 1;
          uploadedCount += 1;
        } else if (uploadRes.alreadyPresent === true) {
          localeSkipped += 1;
          skippedCount += 1;
        }
      }

      let finalScreenshots: AscScreenshotResource[] = activeSetId ? await listScreenshots(config, activeSetId) : [];
      if (activeSetId && finalScreenshots.length > 1) {
        const allComplete = finalScreenshots.every(
          (entry) => entry.attributes?.sourceFileChecksum && entry.attributes?.assetDeliveryState?.state === 'COMPLETE',
        );
        if (allComplete) {
          const orderedIds: string[] = [];
          const used = new Set<string>();
          for (const f of files) {
            const match = finalScreenshots.find(
              (entry) =>
                !used.has(entry.id) &&
                entry.attributes?.fileName === f.name &&
                entry.attributes?.sourceFileChecksum?.toLowerCase() === f.md5,
            );
            if (match) {
              orderedIds.push(match.id);
              used.add(match.id);
            }
          }
          for (const entry of finalScreenshots) {
            if (!used.has(entry.id)) {
              orderedIds.push(entry.id);
              used.add(entry.id);
            }
          }
          const alreadyOrdered =
            orderedIds.length === finalScreenshots.length &&
            orderedIds.every((id, idx) => id === finalScreenshots[idx].id);
          if (!alreadyOrdered && orderedIds.length === finalScreenshots.length) {
            await apiRequest(config, {
              path: '/v1/appScreenshotSets/' + encodeURIComponent(activeSetId) + '/relationships/appScreenshots',
              method: 'PATCH',
              body: { data: orderedIds.map((id) => ({ type: 'appScreenshots', id })) },
            });
            finalScreenshots = await listScreenshots(config, activeSetId);
            localeReordered = true;
            reorderedLocales += 1;
          }
        }
      }

      results.push({
        locale: item.locale,
        localizationId: locId,
        ok: true,
        setId: activeSetId ?? null,
        deletedCount: localeDeleted,
        uploadedCount: localeUploaded,
        skippedCount: localeSkipped,
        reordered: localeReordered,
        finalCount: finalScreenshots.length,
        screenshots: finalScreenshots.map(safeScreenshot),
      });
    } catch (error) {
      failedLocales += 1;
      const message = error instanceof Error ? error.message : String(error);
      results.push({
        locale: item.locale,
        localizationId: item.localization_id,
        ok: false,
        deletedCount: localeDeleted,
        uploadedCount: localeUploaded,
        skippedCount: localeSkipped,
        reordered: localeReordered,
        error: message,
      });
    }
  }

  return {
    dryRun,
    completed: failedLocales === 0,
    appId: app,
    versionId,
    displayType: display,
    deleteExisting,
    totals: {
      localesProcessed: localeInputs.length,
      deletedCount,
      uploadedCount,
      skippedCount,
      reorderedLocales,
      failedLocales,
    },
    results,
  };
}

type AscAssetLibraryMediaResource = {
  type?: string;
  id: string;
  attributes?: {
    state?: string;
    stateDetails?: unknown;
    referenceName?: string;
    fileName?: string;
    fileSize?: number;
    specId?: string | null;
    uploadOperations?: NonNullable<AscScreenshotResource['attributes']>['uploadOperations'];
  };
};
export async function uploadAppAssetLibraryMedia(
  config: AppStoreConnectPluginConfig,
  args: Record<string, unknown>,
  repoRoot: string,
  mediaKind: 'image' | 'video',
  controllerHome?: string,
): Promise<Record<string, unknown>> {
  const file =
    mediaKind === 'image'
      ? await screenshotFile(repoRoot, requiredArg(args, 'file_path'), controllerHome)
      : await assetVideoFile(repoRoot, requiredArg(args, 'file_path'), controllerHome);
  const fileSize = 'bytes' in file ? file.bytes.length : file.size;
  const resourceType = mediaKind === 'image' ? 'appAssetLibraryImages' : 'appAssetLibraryVideos';
  const libraryCollection = mediaKind === 'image' ? 'images' : 'videos';
  const expectedHash = requiredArg(args, 'expected_sha256').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedHash) || expectedHash !== file.sha256)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Asset SHA-256 differs from the approved value.', {
      retryable: false,
    });
  const category = requiredArg(args, 'category');
  if (!['APP_SCREENSHOTS_AND_PREVIEWS', 'CREATIVE_ASSETS'].includes(category))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Invalid Apple Asset Library category.', {
      retryable: false,
    });
  const referenceName = requiredArg(args, 'reference_name');
  const id = appId(args, config);
  const library = await apiRequest<{ data: { id?: string; type?: string } }>(config, {
    path: '/v1/apps/' + encodeURIComponent(id) + '/assetLibrary',
  });
  const libraryId = library.data?.id;
  if (!libraryId || library.data.type !== 'appAssetLibraries')
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple did not confirm the selected app asset library.', {
      retryable: false,
    });
  // Apple's referenceName filter avoids silently reserving duplicate media on a repeated request.
  const existing = await apiRequest<{ data: AscAssetLibraryMediaResource[]; links?: { next?: string | null } }>(
    config,
    {
      path: '/v1/appAssetLibraries/' + encodeURIComponent(libraryId) + '/' + libraryCollection,
      query: { 'filter[referenceName]': referenceName, limit: 200 },
    },
  );
  if (!Array.isArray(existing.data) || existing.links?.next)
    throw new AssistantPluginError(
      'PLUGIN_PROVIDER_ERROR',
      'Asset library inventory is incomplete; inspect before reserving.',
      { retryable: false },
    );
  const duplicates = existing.data.filter((item) => item.attributes?.referenceName === referenceName);
  if (duplicates.length)
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'Reference name already belongs to an Apple asset; inspect its state before retry.',
      {
        retryable: false,
        details: { existingAssetIds: duplicates.map((v) => v.id), states: duplicates.map((v) => v.attributes?.state) },
      },
    );
  const attributes: Record<string, unknown> = { fileName: file.name, fileSize, category, referenceName };
  if (mediaKind === 'video' && args.preview_frame_time_code !== undefined) {
    const timecode = requiredArg(args, 'preview_frame_time_code');
    if (!/^(?:[0-1]?[0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]:[0-9]{2}$/.test(timecode))
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Invalid video preview frame timecode (HH:MM:SS:FF).',
        { retryable: false },
      );
    attributes.previewFrameTimeCode = timecode;
  }
  const body = {
    data: {
      type: resourceType,
      attributes,
      relationships: { assetLibrary: { data: { type: 'appAssetLibraries', id: libraryId } } },
    },
  };
  if (args.dry_run === true)
    return {
      dryRun: true,
      appId: id,
      libraryId,
      referenceName,
      file: { relativePath: file.relativePath, name: file.name, size: fileSize, sha256: file.sha256 },
      request: { method: 'POST', path: '/v1/' + resourceType, body },
      note: 'No reservation, upload, commit or placement was executed.',
    };
  let snapshotRoot: string | undefined;
  try {
    let content: Buffer | { path: string; size: number };
    if ('bytes' in file) {
      content = file.bytes;
    } else {
      snapshotRoot = await fsPromises.mkdtemp(join(tmpdir(), 'forge-asc-video-'));
      const snapshotPath = join(snapshotRoot, 'video');
      // Bound copying even if the source grows, then verify the exact bytes we will send.
      await pipeline(
        createReadStream(file.path, { end: file.size }),
        createWriteStream(snapshotPath, { flags: 'wx', mode: 0o600 }),
      );
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(snapshotPath)) hash.update(chunk as Buffer);
      if ((await fsPromises.stat(snapshotPath)).size !== file.size || hash.digest('hex') !== expectedHash) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Video file changed before upload.', {
          retryable: false,
        });
      }
      content = { path: snapshotPath, size: file.size };
    }
    const reservation = await apiRequest<{ data: AscAssetLibraryMediaResource }>(config, {
      path: '/v1/' + resourceType,
      method: 'POST',
      body,
    });
    const assetId = reservation.data?.id;
    const parts = reservation.data?.attributes?.uploadOperations;
    if (!assetId || reservation.data.type !== resourceType || !Array.isArray(parts))
      throw new AssistantPluginError(
        'PLUGIN_PROVIDER_ERROR',
        'Apple asset reservation is incomplete; inspect before retry.',
        {
          retryable: false,
          details: { assetId: assetId ?? null },
        },
      );
    try {
      await uploadAppleSignedParts(parts, content);
      // New Asset Library media commits only uploaded=true, never legacy sourceFileChecksum.
      await apiRequest(config, {
        path: '/v1/' + resourceType + '/' + encodeURIComponent(assetId),
        method: 'PATCH',
        body: { data: { type: resourceType, id: assetId, attributes: { uploaded: true } } },
      });
    } catch {
      throw new AssistantPluginError(
        'PLUGIN_PROVIDER_ERROR',
        'Asset upload or commit outcome is uncertain; inspect this asset before retry.',
        {
          retryable: false,
          details: { assetId },
        },
      );
    }
    const readback = await apiRequest<{ data: AscAssetLibraryMediaResource }>(config, {
      path: '/v1/' + resourceType + '/' + encodeURIComponent(assetId),
    });
    if (readback.data?.id !== assetId)
      throw new AssistantPluginError(
        'PLUGIN_PROVIDER_ERROR',
        'Apple asset identity readback failed; inspect before retry.',
        {
          retryable: false,
          details: { assetId },
        },
      );
    const state = readback.data.attributes?.state ?? null;
    if (state === 'FAILED')
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple asset processing failed; inspect stateDetails.', {
        retryable: false,
        details: { assetId, state },
      });
    return {
      applied: true,
      mediaKind,
      assetId,
      libraryId,
      sha256: file.sha256,
      referenceName,
      state,
      specId: readback.data.attributes?.specId ?? null,
      readyToPlace: state === 'PREPARE_FOR_SUBMISSION' || state === 'APPROVED',
      note: 'This creates a reusable library asset only. Placements and App Review remain separate actions.',
    };
  } finally {
    // Cleanup failure must not replace a remote write receipt.
    if (snapshotRoot) await fsPromises.rm(snapshotRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}
