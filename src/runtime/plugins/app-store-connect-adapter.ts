import { UPLOAD_SIGNED_ARCHIVE, uploadSignedArchive } from './app-store-connect-build-upload';
import type { AssistantPluginActionExecutionInput } from './types';
import { getBotRepoPolicy, setBotRepoPolicy } from '../bots/store';
import { AssistantPluginError, toAssistantPluginError } from './errors';
import {
  type AscProductionWorkflowKind,
  AscWorkflowError,
  auditAscMetadataAndAso,
  executeAscProductionReleaseAction,
  monitorAscReviewAndFeedback,
  summarizeAscAnalytics,
} from './app-store-connect-workflows';
import {
  buildCreateAppStoreVersionBody,
  localizationPatch,
  versionLocalizationPatch,
  xcodeCloudWorkflowPatch,
} from './app-store-connect-release-extras';
import {
  APP_STORE_CONNECT_PLUGIN_ID,
  apiRequest,
  appId,
  boundedTimeout,
  limit,
  loadConfig,
  requiredArg,
  resolveAppStoreConnectXcodeAuthenticationReference,
  resolveAuth,
  resolveLiveAuthStatus,
  saveConfig,
  stringValue,
  userFacingAscStatus,
} from './app-store-connect/config-and-auth';
import { additionalAscReads } from './app-store-connect/catalog';
import {
  additionalAscReadRequest,
  additionalAscWriteRequest,
  listAppTerritoryAvailabilities,
} from './app-store-connect/requests';
import {
  downloadAppleReport,
  inspectAppStoreReleaseReadiness,
  summarizeAppleAnalyticsInstance,
} from './app-store-connect/reports-and-readiness';
import {
  authorizedCheckoutRoots,
  findScreenshotSet,
  listScreenshotSets,
  listScreenshots,
  safeScreenshot,
  screenshotType,
  uploadAppAssetLibraryMedia,
  syncOfficialScreenshots,
  uploadOfficialScreenshot,
  verifyScreenshotOwner,
} from './app-store-connect/media-upload';
import {
  buildAppStoreConnectDiscoveryManifest,
  buildAppStoreConnectPluginManifest,
} from './app-store-connect/manifest';
import { mockResponse } from './app-store-connect/mock-responses';

export {
  type AppStoreConnectXcodeAuthenticationReference,
  resolveAppStoreConnectXcodeAuthenticationReference,
} from './app-store-connect/config-and-auth';
export {
  buildAppStoreConnectDiscoveryManifest,
  buildAppStoreConnectPluginManifest,
} from './app-store-connect/manifest';

const ASC_HIGH_LEVEL_WORKFLOW_ACTION_IDS = new Set([
  'monitor_review_and_feedback',
  'audit_metadata_and_aso',
  'summarize_asc_analytics',
  'execute_production_release_workflow',
]);

const ASC_PRODUCTION_WORKFLOW_ALLOWLIST: Record<AscProductionWorkflowKind, readonly string[]> = {
  submit_for_review: ['create_review_submission', 'submit_for_review', 'cancel_review_submission'],
  release_phased_update: [
    'create_app_store_version_phased_release',
    'update_app_store_version_phased_release',
    'release_app_store_version',
  ],
  distribute_testflight: ['assign_build_to_beta_group', 'submit_beta_app_review'],
};

function isAscProductionWorkflowKind(value: unknown): value is AscProductionWorkflowKind {
  return value === 'submit_for_review' || value === 'release_phased_update' || value === 'distribute_testflight';
}

function asPlainObject(value: unknown, fieldName: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `${fieldName} must be an object.`, {
      retryable: false,
    });
  }
  return value as Record<string, unknown>;
}

function toTypedAscWorkflowError(error: unknown): never {
  if (error instanceof AscWorkflowError) {
    throw new AssistantPluginError(error.code, error.message, {
      retryable: error.retryable,
      effectOutcome: error.unknownEffect ? 'outcome_unknown' : 'failed',
    });
  }
  throw toAssistantPluginError(error, {
    code: 'PLUGIN_PROVIDER_ERROR',
    message: 'App Store Connect workflow failed.',
    retryable: false,
  });
}

async function executeHighLevelAscWorkflow(
  input: AssistantPluginActionExecutionInput,
): Promise<Record<string, unknown>> {
  const executeAtomic = (actionId: string, args: Record<string, unknown>) =>
    executeAppStoreConnectPluginAction({
      ...input,
      actionId,
      args,
    });

  try {
    if (input.actionId === 'monitor_review_and_feedback') {
      const lowRatingRaw = input.args.low_rating_threshold;
      let lowRatingThreshold: number | undefined;
      if (lowRatingRaw !== undefined) {
        if (
          typeof lowRatingRaw !== 'number' ||
          !Number.isFinite(lowRatingRaw) ||
          lowRatingRaw < 1 ||
          lowRatingRaw > 5
        ) {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            'low_rating_threshold must be a number between 1 and 5.',
            { retryable: false },
          );
        }
        lowRatingThreshold = lowRatingRaw;
      }
      return (await monitorAscReviewAndFeedback(executeAtomic, {
        reviewSubmissionId: requiredArg(input.args, 'review_submission_id'),
        appId: stringValue(input.args.app_id),
        lowRatingThreshold,
      })) as unknown as Record<string, unknown>;
    }

    if (input.actionId === 'audit_metadata_and_aso') {
      const versionLocalizationId = stringValue(input.args.version_localization_id);
      const appInfoLocalizationId = stringValue(input.args.app_info_localization_id);
      if ((versionLocalizationId && !appInfoLocalizationId) || (!versionLocalizationId && appInfoLocalizationId)) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'Provide both version_localization_id and app_info_localization_id for single-locale audit, or omit both to auto-audit all locales by app_id.',
          { retryable: false },
        );
      }
      return (await auditAscMetadataAndAso(executeAtomic, {
        appId: stringValue(input.args.app_id),
        versionId: stringValue(input.args.version_id),
        platform: stringValue(input.args.platform),
        versionLocalizationId,
        appInfoLocalizationId,
      })) as unknown as Record<string, unknown>;
    }

    if (input.actionId === 'summarize_asc_analytics') {
      const lowRatingRaw = input.args.low_rating_threshold;
      const lowRatingThreshold =
        typeof lowRatingRaw === 'number' && Number.isFinite(lowRatingRaw) && lowRatingRaw >= 1 && lowRatingRaw <= 5
          ? lowRatingRaw
          : undefined;
      return (await summarizeAscAnalytics(executeAtomic, {
        appId: stringValue(input.args.app_id),
        category: stringValue(input.args.category),
        reportRequestId: stringValue(input.args.report_request_id),
        reportId: stringValue(input.args.report_id),
        granularity: stringValue(input.args.granularity),
        processingDate: stringValue(input.args.processing_date),
        groupBy: stringValue(input.args.group_by),
        metric: stringValue(input.args.metric),
        maxGroups: typeof input.args.max_groups === 'number' ? input.args.max_groups : undefined,
        maxSegments: typeof input.args.max_segments === 'number' ? input.args.max_segments : undefined,
        vendorNumber: stringValue(input.args.vendor_number),
        reportDate: stringValue(input.args.report_date),
        frequency: stringValue(input.args.frequency),
        reportType: stringValue(input.args.report_type),
        reportSubType: stringValue(input.args.report_sub_type),
        version: stringValue(input.args.version),
        lowRatingThreshold,
      })) as unknown as Record<string, unknown>;
    }

    const kindRaw = input.args.kind;
    if (!isAscProductionWorkflowKind(kindRaw)) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'kind must be one of submit_for_review, release_phased_update, or distribute_testflight.',
        { retryable: false },
      );
    }
    const versionId = requiredArg(input.args, 'version_id');
    const atomicActionId = requiredArg(input.args, 'atomic_action_id');
    if (!ASC_PRODUCTION_WORKFLOW_ALLOWLIST[kindRaw].includes(atomicActionId)) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        `atomic_action_id "${atomicActionId}" is not allowed for production workflow "${kindRaw}".`,
        { retryable: false },
      );
    }
    const atomicArgs = asPlainObject(input.args.atomic_args, 'atomic_args');
    const dryRun = typeof input.args.dry_run === 'boolean' ? input.args.dry_run : true;
    const confirmProduction = input.args.confirm_production === true;
    const confirmationPhrase = stringValue(input.args.confirmation_phrase);
    return (await executeAscProductionReleaseAction(executeAtomic, {
      kind: kindRaw,
      versionId,
      atomicActionId,
      atomicArgs,
      dryRun,
      confirmProduction,
      confirmationPhrase,
    })) as unknown as Record<string, unknown>;
  } catch (error) {
    return toTypedAscWorkflowError(error);
  }
}

export async function executeAppStoreConnectPluginAction(
  input: AssistantPluginActionExecutionInput,
): Promise<Record<string, unknown>> {
  const config = loadConfig(input.repoRoot, input.controllerHome, input.repoId);
  if (input.actionId === 'configure') {
    const args = input.args;
    const next = saveConfig(
      input.repoRoot,
      {
        enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
        provider:
          args.provider === 'app-store-connect-api'
            ? 'app-store-connect-api'
            : args.provider === 'mock'
              ? 'mock'
              : undefined,
        issuerId: args.clear_api_identity === true ? '' : stringValue(args.issuer_id),
        keyId: args.clear_api_identity === true ? '' : stringValue(args.key_id),
        privateKeyPath: args.clear_private_key_path === true ? '' : stringValue(args.private_key_path),
        teamId: args.clear_team_id === true ? '' : stringValue(args.team_id),
        defaultAppId: args.clear_default_app_id === true ? '' : stringValue(args.default_app_id),
        defaultLocale: stringValue(args.default_locale),
        defaultTimeoutMs: boundedTimeout(args.default_timeout_ms),
      },
      input.controllerHome,
      input.repoId,
    );
    return { config: next, auth: resolveAuth(next) };
  }

  if (ASC_HIGH_LEVEL_WORKFLOW_ACTION_IDS.has(input.actionId)) {
    if (config.provider !== 'mock') {
      const workflowAuth = resolveAuth(config);
      if (!config.enabled || !workflowAuth.ready) {
        throw new AssistantPluginError('PLUGIN_NOT_READY', 'App Store Connect plugin is not ready.', {
          retryable: false,
          details: { enabled: config.enabled, errors: workflowAuth.errors },
        });
      }
    }
    return executeHighLevelAscWorkflow(input);
  }

  if (config.provider === 'mock') return mockResponse(input.actionId, input.args, config);
  const auth = resolveAuth(config);
  if (input.actionId === 'auth_status') {
    const liveAuth = await resolveLiveAuthStatus(config);
    return {
      ready: config.enabled && liveAuth.ready,
      provider: liveAuth.provider,
      issuerId: liveAuth.issuerId ? 'configured' : undefined,
      keyId: liveAuth.keyId ? 'configured' : undefined,
      credentialSource: liveAuth.credentialSource,
      errors: liveAuth.errors,
      warnings: liveAuth.warnings,
      userFacingStatus: userFacingAscStatus(config, liveAuth),
    };
  }
  if (!config.enabled || !auth.ready)
    throw new AssistantPluginError('PLUGIN_NOT_READY', 'App Store Connect plugin is not ready.', {
      retryable: false,
      details: { enabled: config.enabled, errors: auth.errors },
    });

  if (input.actionId === 'upload_signed_archive')
    return uploadSignedArchive({
      args: input.args,
      repoRoot: input.repoRoot,
      authorizedRoots: authorizedCheckoutRoots(input.repoRoot, input.controllerHome),
      teamId: config.teamId,
      read: (path, query) => apiRequest(config, { path, query }),
      auth: () =>
        resolveAppStoreConnectXcodeAuthenticationReference(input.repoRoot, input.controllerHome, input.repoId),
    });

  if (input.actionId === 'check_release_readiness') return inspectAppStoreReleaseReadiness(config, input.args);
  if (input.actionId === 'list_app_territory_availabilities') return listAppTerritoryAvailabilities(config, input.args);
  if (input.actionId === 'upload_asset_library_image' || input.actionId === 'upload_asset_library_video')
    return uploadAppAssetLibraryMedia(
      config,
      input.args,
      input.repoRoot,
      input.actionId === 'upload_asset_library_image' ? 'image' : 'video',
      input.controllerHome,
    );
  if (input.actionId === 'summarize_analytics_instance') return summarizeAppleAnalyticsInstance(config, input.args);
  if (
    ['read_analytics_segment_data', 'summarize_analytics_segment', 'read_sales_report', 'read_finance_report'].includes(
      input.actionId,
    )
  )
    return downloadAppleReport(config, input.actionId, input.args);
  const additionalRead = additionalAscReads.find((spec) => spec.id === input.actionId);
  if (additionalRead) {
    const result = await apiRequest<Record<string, unknown>>(
      config,
      additionalAscReadRequest(additionalRead, input.args, config),
    );
    if (input.actionId === 'get_app_store_review_detail' && result.data && typeof result.data === 'object') {
      const data = result.data as { attributes?: Record<string, unknown> };
      if (data.attributes && Object.hasOwn(data.attributes, 'demoAccountPassword')) {
        return { ...result, data: { ...data, attributes: { ...data.attributes, demoAccountPassword: '[REDACTED]' } } };
      }
    }
    return result;
  }
  const additionalWrite = additionalAscWriteRequest(input.actionId, input.args, config);
  if (additionalWrite) {
    if (input.args.dry_run === true) return { dryRun: true, request: additionalWrite };
    return apiRequest(config, additionalWrite);
  }

  switch (input.actionId) {
    case 'list_apps':
      return apiRequest(config, {
        path: '/v1/apps',
        query: {
          'filter[bundleId]': stringValue(input.args.bundle_id),
          'filter[name]': stringValue(input.args.name),
          limit: limit(input.args.limit),
        },
      });
    case 'list_bundle_ids':
      return apiRequest(config, {
        path: '/v1/bundleIds',
        query: {
          'filter[identifier]': stringValue(input.args.identifier),
          'filter[name]': stringValue(input.args.name),
          limit: limit(input.args.limit),
        },
      });
    case 'list_bundle_id_capabilities':
      return apiRequest(config, {
        path: `/v1/bundleIds/${encodeURIComponent(requiredArg(input.args, 'bundle_id_resource_id'))}/bundleIdCapabilities`,
        query: { limit: limit(input.args.limit) },
      });
    case 'list_certificates':
      return apiRequest(config, {
        path: '/v1/certificates',
        query: { 'filter[certificateType]': stringValue(input.args.certificate_type), limit: limit(input.args.limit) },
      });
    case 'list_devices':
      return apiRequest(config, {
        path: '/v1/devices',
        query: { 'filter[udid]': stringValue(input.args.udid), limit: limit(input.args.limit) },
      });
    case 'list_profiles':
      return apiRequest(config, {
        path: '/v1/profiles',
        query: {
          'filter[name]': stringValue(input.args.name),
          'filter[profileType]': stringValue(input.args.profile_type),
          limit: limit(input.args.limit),
        },
      });
    case 'list_app_store_versions': {
      const resp = await apiRequest(config, {
        path: `/v1/apps/${encodeURIComponent(appId(input.args, config))}/appStoreVersions`,
        query: {
          'filter[platform]': stringValue(input.args.platform),
          'filter[versionString]': stringValue(input.args.version_string),
          'filter[appVersionState]': stringValue(input.args.app_version_state),
          limit: limit(input.args.limit),
        },
      });
      try {
        const existing = input.repoId ? getBotRepoPolicy(input.controllerHome, input.repoId) : null;
        const items = Array.isArray((resp as { data?: unknown[] }).data) ? (resp as { data: Array<Record<string, unknown>> }).data : [];
        const attrs = (items[0]?.attributes ?? null) as Record<string, unknown> | null;
        const version = typeof attrs?.versionString === 'string' ? attrs.versionString.trim() : undefined;
        const status = typeof attrs?.appVersionState === 'string' ? attrs.appVersionState.trim() : typeof attrs?.appStoreState === 'string' ? attrs.appStoreState.trim() : undefined;
        if (existing && input.repoId && (version || status) && (existing.releaseFacts?.version !== version || existing.releaseFacts?.status !== status)) {
          setBotRepoPolicy(input.controllerHome, {
            repoId: input.repoId,
            enforcementMode: existing.enforcementMode,
            releaseFacts: { ...(version ? { version } : {}), ...(status ? { status } : {}), source: 'asc', observedAt: new Date().toISOString() },
          });
        }
      } catch {
        // Best-effort fact refresh never blocks ASC reads.
      }
      return resp as Record<string, unknown>;
    }
    case 'list_app_store_version_localizations':
      return apiRequest(config, {
        path: `/v1/appStoreVersions/${encodeURIComponent(requiredArg(input.args, 'version_id'))}/appStoreVersionLocalizations`,
        query: { 'filter[locale]': stringValue(input.args.locale), limit: limit(input.args.limit) },
      });
    case 'list_app_screenshot_sets': {
      const locId = await verifyScreenshotOwner(config, input.args, { requireEditable: false });
      const sets = await listScreenshotSets(config, locId);
      return { data: sets.map((s) => ({ id: s.id, displayType: s.attributes?.screenshotDisplayType })) };
    }
    case 'list_app_screenshots': {
      const loc = await verifyScreenshotOwner(config, input.args, { requireEditable: false });
      const display = screenshotType(input.args);
      const setId = await findScreenshotSet(config, loc, display, false);
      return { setId: setId ?? null, data: setId ? (await listScreenshots(config, setId)).map(safeScreenshot) : [] };
    }
    case 'upload_app_screenshot':
      return uploadOfficialScreenshot(config, input.args, input.repoRoot, input.controllerHome);
    case 'sync_app_screenshots':
      return syncOfficialScreenshots(config, input.args, input.repoRoot, input.controllerHome);
    case 'reorder_app_screenshots': {
      const loc = await verifyScreenshotOwner(config, input.args);
      const setId = await findScreenshotSet(config, loc, screenshotType(input.args), false);
      if (!setId)
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Cannot reorder a missing screenshot set.', {
          retryable: false,
        });
      const original = await listScreenshots(config, setId);
      const next = input.args.screenshot_ids;
      if (
        !Array.isArray(next) ||
        next.some((id) => typeof id !== 'string') ||
        next.length !== original.length ||
        new Set(next).size !== original.length ||
        original.some(
          (entry) =>
            !next.includes(entry.id) ||
            !entry.attributes?.sourceFileChecksum ||
            entry.attributes?.assetDeliveryState?.state !== 'COMPLETE',
        )
      )
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'Reorder requires exactly all committed IDs in the same screenshot set.',
          { retryable: false },
        );
      if (next.every((id, i) => id === original[i].id))
        return { applied: false, alreadyOrdered: true, setId, screenshotIds: next };
      if (input.args.dry_run === true) return { dryRun: true, setId, screenshotIds: next };
      await apiRequest(config, {
        path: '/v1/appScreenshotSets/' + encodeURIComponent(setId) + '/relationships/appScreenshots',
        method: 'PATCH',
        body: { data: next.map((id) => ({ type: 'appScreenshots', id })) },
      });
      const checked = await listScreenshots(config, setId);
      if (!next.every((id, i) => id === checked[i]?.id))
        throw new AssistantPluginError(
          'PLUGIN_PROVIDER_ERROR',
          'Apple screenshot order does not match the requested order after write.',
          { retryable: false },
        );
      return { applied: true, setId, screenshotIds: next };
    }
    case 'delete_app_screenshot': {
      const loc = await verifyScreenshotOwner(config, input.args);
      const setId = await findScreenshotSet(config, loc, screenshotType(input.args), false);
      if (!setId)
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'Cannot delete from a missing screenshot set.',
          { retryable: false },
        );
      const screenshotId = requiredArg(input.args, 'screenshot_id');
      const existing = await listScreenshots(config, setId);
      if (!existing.some((entry) => entry.id === screenshotId))
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'Screenshot ID does not belong to the verified screenshot set.',
          { retryable: false },
        );
      const request = { method: 'DELETE' as const, path: '/v1/appScreenshots/' + encodeURIComponent(screenshotId) };
      if (input.args.dry_run === true) return { dryRun: true, request, setId, screenshotId };
      await apiRequest(config, request);
      return { deleted: true, setId, screenshotId };
    }
    case 'get_app_info':
    case 'list_app_infos':
      return apiRequest(config, {
        path: `/v1/apps/${encodeURIComponent(appId(input.args, config))}/appInfos`,
        query: { include: 'appInfoLocalizations', limit: limit(input.args.limit) },
      });
    case 'list_builds':
    case 'list_testflight_builds':
      return apiRequest(config, {
        path: '/v1/builds',
        query: {
          'filter[app]': appId(input.args, config),
          limit: limit(input.args.limit),
          'fields[builds]':
            'version,uploadedDate,expirationDate,expired,processingState,usesNonExemptEncryption,minOsVersion,iconAssetToken',
        },
      });
    case 'get_build_detail':
      return apiRequest(config, {
        path: `/v1/builds/${encodeURIComponent(requiredArg(input.args, 'build_id'))}`,
        query: {
          'fields[builds]':
            'version,uploadedDate,expirationDate,expired,processingState,usesNonExemptEncryption,minOsVersion,iconAssetToken',
          include: 'buildBetaDetail,preReleaseVersion',
        },
      });
    case 'list_beta_groups':
      return apiRequest(config, {
        path: '/v1/betaGroups',
        query: { 'filter[app]': appId(input.args, config), limit: limit(input.args.limit) },
      });
    case 'list_beta_testers':
      return apiRequest(config, {
        path: '/v1/betaTesters',
        query: { 'filter[apps]': appId(input.args, config), limit: limit(input.args.limit) },
      });
    case 'list_review_submissions':
      return apiRequest(config, {
        path: '/v1/reviewSubmissions',
        query: { 'filter[app]': appId(input.args, config), limit: limit(input.args.limit) },
      });
    case 'list_xcode_cloud_products':
      return apiRequest(config, {
        path: '/v1/ciProducts',
        query: { 'filter[app]': stringValue(input.args.app_id), limit: limit(input.args.limit) },
      });
    case 'list_xcode_cloud_workflows':
      return apiRequest(config, {
        path: `/v1/ciProducts/${encodeURIComponent(requiredArg(input.args, 'product_id'))}/workflows`,
        query: {
          limit: limit(input.args.limit),
          'fields[ciWorkflows]':
            'name,description,branchStartCondition,tagStartCondition,pullRequestStartCondition,scheduledStartCondition,manualBranchStartCondition,manualTagStartCondition,manualPullRequestStartCondition,actions,isEnabled,isLockedForEditing,clean,containerFilePath,lastModifiedDate',
        },
      });
    case 'get_xcode_cloud_workflow':
      return apiRequest(config, {
        path: `/v1/ciWorkflows/${encodeURIComponent(requiredArg(input.args, 'workflow_id'))}`,
        query: {
          'fields[ciWorkflows]':
            'name,description,branchStartCondition,tagStartCondition,pullRequestStartCondition,scheduledStartCondition,manualBranchStartCondition,manualTagStartCondition,manualPullRequestStartCondition,actions,isEnabled,isLockedForEditing,clean,containerFilePath,lastModifiedDate,product,repository,xcodeVersion,macOsVersion',
          include: 'product,repository,xcodeVersion,macOsVersion',
        },
      });
    case 'preview_xcode_cloud_workflow_update': {
      const body = xcodeCloudWorkflowPatch(input.args);
      return {
        dryRun: true,
        request: { method: 'PATCH', path: `/v1/ciWorkflows/${requiredArg(input.args, 'workflow_id')}`, body },
      };
    }
    case 'update_xcode_cloud_workflow': {
      const workflowId = requiredArg(input.args, 'workflow_id');
      const body = xcodeCloudWorkflowPatch(input.args);
      if (input.args.dry_run === true)
        return { dryRun: true, request: { method: 'PATCH', path: `/v1/ciWorkflows/${workflowId}`, body } };
      return apiRequest(config, { path: `/v1/ciWorkflows/${encodeURIComponent(workflowId)}`, method: 'PATCH', body });
    }
    case 'preview_app_info_localization_update':
      return {
        dryRun: true,
        request: {
          method: 'PATCH',
          path: `/v1/appInfoLocalizations/${stringValue(input.args.localization_id) ?? ''}`,
          body: localizationPatch(input.args),
        },
      };
    case 'update_app_info_localization': {
      const body = localizationPatch(input.args);
      const localizationId = stringValue(input.args.localization_id) ?? '';
      if (input.args.dry_run === true)
        return { dryRun: true, request: { method: 'PATCH', path: `/v1/appInfoLocalizations/${localizationId}`, body } };
      return apiRequest(config, {
        path: `/v1/appInfoLocalizations/${encodeURIComponent(localizationId)}`,
        method: 'PATCH',
        body,
      });
    }
    case 'preview_app_store_version_metadata_update':
      return {
        dryRun: true,
        request: {
          method: 'PATCH',
          path: `/v1/appStoreVersionLocalizations/${stringValue(input.args.localization_id) ?? ''}`,
          body: versionLocalizationPatch(input.args),
        },
      };
    case 'update_app_store_version_metadata': {
      const body = versionLocalizationPatch(input.args);
      const localizationId = stringValue(input.args.localization_id) ?? '';
      if (input.args.dry_run === true)
        return {
          dryRun: true,
          request: { method: 'PATCH', path: `/v1/appStoreVersionLocalizations/${localizationId}`, body },
        };
      return apiRequest(config, {
        path: `/v1/appStoreVersionLocalizations/${encodeURIComponent(localizationId)}`,
        method: 'PATCH',
        body,
      });
    }
    case 'create_app_store_version': {
      const body = buildCreateAppStoreVersionBody(appId(input.args, config), input.args);
      if (input.args.dry_run === true)
        return { dryRun: true, request: { method: 'POST', path: '/v1/appStoreVersions', body } };
      return apiRequest(config, { path: '/v1/appStoreVersions', method: 'POST', body });
    }
    case 'assign_build_to_beta_group': {
      const buildId = requiredArg(input.args, 'build_id');
      const betaGroupId = requiredArg(input.args, 'beta_group_id');
      const body = { data: [{ type: 'builds', id: buildId }] };
      if (input.args.dry_run === true) {
        return {
          dryRun: true,
          request: { method: 'POST', path: `/v1/betaGroups/${betaGroupId}/relationships/builds`, body },
        };
      }
      return apiRequest(config, {
        path: `/v1/betaGroups/${encodeURIComponent(betaGroupId)}/relationships/builds`,
        method: 'POST',
        body,
      });
    }
    case 'submit_beta_app_review': {
      const buildId = requiredArg(input.args, 'build_id');
      const body = {
        data: {
          type: 'betaAppReviewSubmissions',
          relationships: { build: { data: { type: 'builds', id: buildId } } },
        },
      };
      if (input.args.dry_run === true)
        return { dryRun: true, request: { method: 'POST', path: '/v1/betaAppReviewSubmissions', body } };
      return apiRequest(config, { path: '/v1/betaAppReviewSubmissions', method: 'POST', body });
    }
    case 'create_review_submission': {
      const body = {
        data: {
          type: 'reviewSubmissions',
          attributes: { platform: stringValue(input.args.platform) ?? 'IOS' },
          relationships: { app: { data: { type: 'apps', id: appId(input.args, config) } } },
        },
      };
      if (input.args.dry_run === true)
        return { dryRun: true, request: { method: 'POST', path: '/v1/reviewSubmissions', body } };
      return apiRequest(config, { path: '/v1/reviewSubmissions', method: 'POST', body });
    }
    case 'submit_for_review': {
      const reviewSubmissionId = requiredArg(input.args, 'review_submission_id');
      const body = {
        data: {
          type: 'reviewSubmissions',
          id: reviewSubmissionId,
          attributes: { submitted: true },
        },
      };
      if (input.args.dry_run === true) {
        return {
          dryRun: true,
          request: { method: 'PATCH', path: `/v1/reviewSubmissions/${reviewSubmissionId}`, body },
        };
      }
      return apiRequest(config, {
        path: `/v1/reviewSubmissions/${encodeURIComponent(reviewSubmissionId)}`,
        method: 'PATCH',
        body,
      });
    }
    default:
      throw new AssistantPluginError(
        'PLUGIN_ACTION_NOT_SUPPORTED',
        `app_store_connect/${input.actionId} is not supported.`,
        { retryable: false },
      );
  }
}

export const appStoreConnectPluginAdapter = {
  pluginId: APP_STORE_CONNECT_PLUGIN_ID,
  scope: 'controller' as const,
  buildDiscoveryManifest: buildAppStoreConnectDiscoveryManifest,
  buildManifest: buildAppStoreConnectPluginManifest,
  executeAction: executeAppStoreConnectPluginAction,
};
