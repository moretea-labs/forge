import { AssistantPluginError } from '../errors';
import { stableMockId } from '../google-shared';
import {
  buildCreateAppStoreVersionBody,
  localizationPatch,
  versionLocalizationPatch,
  xcodeCloudWorkflowPatch,
} from '../app-store-connect-release-extras';
import { type AppStoreConnectPluginConfig, now, requiredArg, stringValue } from './config-and-auth';
import { additionalAscReads } from './catalog';
import { additionalAscReadRequest, additionalAscWriteRequest } from './requests';

function mockBuild(id: string) {
  return {
    type: 'builds',
    id: stableMockId('build', { id }),
    attributes: {
      version: '42',
      uploadedDate: now(),
      processingState: 'VALID',
      expired: false,
      usesNonExemptEncryption: false,
      minOsVersion: '17.0',
    },
  };
}

export function mockResponse(
  actionId: string,
  args: Record<string, unknown>,
  config: AppStoreConnectPluginConfig,
): Record<string, unknown> {
  if (actionId === 'list_app_territory_availabilities')
    return { data: [], meta: { provider: 'mock', appId: requiredArg(args, 'app_id') } };
  const id = stringValue(args.app_id) ?? config.defaultAppId ?? stableMockId('app', args);
  const additionalRead = additionalAscReads.find((spec) => spec.id === actionId);
  if (actionId === 'upload_asset_library_image' || actionId === 'upload_asset_library_video')
    throw new AssistantPluginError(
      'PLUGIN_ACTION_NOT_SUPPORTED',
      'Mock provider cannot upload or commit media bytes; use live provider dry_run for preflight.',
      { retryable: false },
    );
  if (actionId === 'summarize_analytics_instance')
    return {
      instanceId: requiredArg(args, 'instance_id'),
      complete: true,
      segmentCount: 0,
      groups: [],
      provider: 'mock',
    };
  if (actionId === 'check_release_readiness')
    return {
      preflightOnly: true,
      appleSubmissionAcceptanceVerified: false,
      result: 'candidate_unverified',
      blockers: [],
      evidence: { versionId: requiredArg(args, 'version_id') },
      notVerified: ['Mock provider has no real Apple submission evidence'],
      provider: 'mock',
    };
  if (
    ['read_analytics_segment_data', 'summarize_analytics_segment', 'read_sales_report', 'read_finance_report'].includes(
      actionId,
    )
  )
    return {
      columns: ['Date', 'Units'],
      rows: [['2026-11-01', '2']],
      totalRows: 1,
      truncated: false,
      format: 'tsv',
      provider: 'mock',
    };
  if (additionalRead)
    return {
      data: [],
      meta: { provider: 'mock', resource: additionalAscReadRequest(additionalRead, args, config).path },
    };
  const additionalWrite = additionalAscWriteRequest(actionId, args, config);
  if (additionalWrite)
    return {
      dryRun: args.dry_run === true,
      request: additionalWrite,
      provider: 'mock',
      applied: args.dry_run !== true,
    };
  if (actionId === 'auth_status') {
    return {
      ready: true,
      provider: 'mock',
      warnings: ['Mock provider enabled.'],
      userFacingStatus: 'ready',
      readinessMode: 'mock_provider_ready',
    };
  }
  if (actionId === 'list_app_screenshot_sets')
    return {
      data: [
        { id: stableMockId('screenshot_set', args), displayType: stringValue(args.display_type) ?? 'APP_IPHONE_61' },
      ],
      provider: 'mock',
    };
  if (actionId === 'list_app_screenshots')
    return { setId: stableMockId('screenshot_set', args), data: [], provider: 'mock' };
  if (actionId === 'upload_app_screenshot' || actionId === 'reorder_app_screenshots' || actionId === 'sync_app_screenshots')
    throw new AssistantPluginError(
      'PLUGIN_ACTION_NOT_SUPPORTED',
      'Mock mode cannot perform screenshot uploads or reordering.',
      { retryable: false },
    );
  if (actionId === 'delete_app_screenshot')
    throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', 'Mock mode cannot perform screenshot deletion.', {
      retryable: false,
    });
  if (actionId === 'list_apps')
    return {
      data: [
        {
          type: 'apps',
          id,
          attributes: { name: 'Mock App', bundleId: stringValue(args.bundle_id) ?? 'com.example.app', sku: 'MOCK' },
        },
      ],
      meta: { provider: 'mock' },
    };
  if (actionId === 'list_app_store_versions')
    return {
      data: [
        {
          type: 'appStoreVersions',
          id: stableMockId('version', { id }),
          attributes: { versionString: '1.0.0', appStoreState: 'PREPARE_FOR_SUBMISSION', platform: 'IOS' },
        },
      ],
    };
  if (actionId === 'list_app_store_version_localizations') {
    return {
      data: [
        {
          type: 'appStoreVersionLocalizations',
          id: stableMockId('vloc', { version: args.version_id }),
          attributes: {
            locale: config.defaultLocale,
            description: 'Mock description',
            keywords: 'mock,app',
            whatsNew: 'Bug fixes',
          },
        },
      ],
    };
  }
  if (actionId === 'get_app_info' || actionId === 'list_app_infos') {
    return {
      data: [{ type: 'appInfos', id: stableMockId('info', { id }) }],
      included: [
        {
          type: 'appInfoLocalizations',
          id: stableMockId('loc', { id }),
          attributes: { locale: config.defaultLocale, name: 'Mock App' },
        },
      ],
    };
  }
  if (actionId === 'list_builds' || actionId === 'list_testflight_builds') {
    return {
      data: [mockBuild(id)],
      meta: {
        provider: 'mock',
        testFlightFields: ['processingState', 'usesNonExemptEncryption', 'expired', 'uploadedDate'],
      },
    };
  }
  if (actionId === 'get_build_detail') {
    const buildId = stringValue(args.build_id) ?? stableMockId('build', args);
    return { data: { ...mockBuild(id), id: buildId } };
  }
  if (actionId === 'list_beta_groups')
    return {
      data: [
        {
          type: 'betaGroups',
          id: stableMockId('beta', { id }),
          attributes: { name: 'Internal Testers', isInternalGroup: true },
        },
      ],
    };
  if (actionId === 'list_beta_testers') {
    return {
      data: [
        {
          type: 'betaTesters',
          id: stableMockId('tester', { id }),
          attributes: { firstName: 'Mock', lastName: 'Tester', email: 'tester@example.com', state: 'ACCEPTED' },
        },
      ],
    };
  }
  if (actionId === 'list_bundle_ids')
    return {
      data: [
        {
          type: 'bundleIds',
          id: stableMockId('bundle_id', args),
          attributes: {
            identifier: stringValue(args.identifier) ?? 'com.example.app',
            name: stringValue(args.name) ?? 'Mock Bundle ID',
            platform: 'IOS',
          },
        },
      ],
    };
  if (actionId === 'list_bundle_id_capabilities')
    return {
      data: [
        {
          type: 'bundleIdCapabilities',
          id: stableMockId('bundle_capability', args),
          attributes: { capabilityType: 'ICLOUD', settings: [] },
        },
      ],
    };
  if (actionId === 'list_certificates')
    return {
      data: [
        {
          type: 'certificates',
          id: stableMockId('certificate', args),
          attributes: {
            certificateType: stringValue(args.certificate_type) ?? 'DEVELOPMENT',
            displayName: 'Mock Certificate',
          },
        },
      ],
    };
  if (actionId === 'list_devices')
    return {
      data: [
        {
          type: 'devices',
          id: stableMockId('device', args),
          attributes: {
            udid: stringValue(args.udid) ?? 'MOCK-UDID',
            name: 'Mock iPhone',
            platform: 'IOS',
            status: 'ENABLED',
          },
        },
      ],
    };
  if (actionId === 'list_profiles')
    return {
      data: [
        {
          type: 'profiles',
          id: stableMockId('profile', args),
          attributes: {
            name: stringValue(args.name) ?? 'Mock Profile',
            profileType: stringValue(args.profile_type) ?? 'IOS_APP_DEVELOPMENT',
            profileState: 'ACTIVE',
          },
        },
      ],
    };
  if (actionId === 'list_xcode_cloud_products')
    return {
      data: [
        {
          type: 'ciProducts',
          id: stableMockId('ci_product', { id }),
          attributes: { name: 'Mock Xcode Cloud Product', productType: 'APP' },
        },
      ],
    };
  if (actionId === 'list_xcode_cloud_workflows')
    return {
      data: [
        {
          type: 'ciWorkflows',
          id: stableMockId('ci_workflow', { product: args.product_id }),
          attributes: { name: 'CI', isEnabled: true, clean: false },
        },
      ],
    };
  if (actionId === 'get_xcode_cloud_workflow')
    return {
      data: {
        type: 'ciWorkflows',
        id: requiredArg(args, 'workflow_id'),
        attributes: { name: 'CI', isEnabled: true, branchStartCondition: {} },
      },
    };
  if (
    actionId === 'preview_xcode_cloud_workflow_update' ||
    (actionId === 'update_xcode_cloud_workflow' && args.dry_run === true)
  ) {
    const body = xcodeCloudWorkflowPatch(args);
    return {
      dryRun: true,
      request: { method: 'PATCH', path: `/v1/ciWorkflows/${requiredArg(args, 'workflow_id')}`, body },
      provider: 'mock',
    };
  }
  if (actionId === 'update_xcode_cloud_workflow')
    return { dryRun: false, provider: 'mock', data: xcodeCloudWorkflowPatch(args).data, applied: true };
  if (actionId === 'list_review_submissions') {
    return {
      data: [
        {
          type: 'reviewSubmissions',
          id: stableMockId('review', { id }),
          attributes: { state: 'READY_FOR_REVIEW', platform: 'IOS', submittedDate: null },
        },
      ],
    };
  }
  if (
    actionId === 'preview_app_info_localization_update' ||
    (actionId === 'update_app_info_localization' && args.dry_run === true)
  ) {
    return {
      dryRun: true,
      request: {
        method: 'PATCH',
        path: `/v1/appInfoLocalizations/${stringValue(args.localization_id) ?? ''}`,
        body: localizationPatch(args),
      },
      provider: 'mock',
    };
  }
  if (actionId === 'update_app_info_localization') {
    return { dryRun: false, provider: 'mock', data: localizationPatch(args).data, applied: true };
  }
  if (
    actionId === 'preview_app_store_version_metadata_update' ||
    (actionId === 'update_app_store_version_metadata' && args.dry_run === true)
  ) {
    return {
      dryRun: true,
      request: {
        method: 'PATCH',
        path: `/v1/appStoreVersionLocalizations/${stringValue(args.localization_id) ?? ''}`,
        body: versionLocalizationPatch(args),
      },
      provider: 'mock',
    };
  }
  if (actionId === 'update_app_store_version_metadata') {
    return { dryRun: false, provider: 'mock', data: versionLocalizationPatch(args).data, applied: true };
  }
  if (actionId === 'create_app_store_version') {
    const body = buildCreateAppStoreVersionBody(id, args);
    if (args.dry_run === true)
      return { dryRun: true, request: { method: 'POST', path: '/v1/appStoreVersions', body }, provider: 'mock' };
    return {
      dryRun: false,
      provider: 'mock',
      data: { ...body.data, id: stableMockId('version', body) },
      applied: true,
    };
  }
  if (actionId === 'assign_build_to_beta_group') {
    const buildId = requiredArg(args, 'build_id');
    const betaGroupId = requiredArg(args, 'beta_group_id');
    const body = { data: [{ type: 'builds', id: buildId }] };
    if (args.dry_run === true) {
      return {
        dryRun: true,
        request: { method: 'POST', path: `/v1/betaGroups/${betaGroupId}/relationships/builds`, body },
        provider: 'mock',
      };
    }
    return { dryRun: false, provider: 'mock', assigned: true, buildId, betaGroupId };
  }
  if (actionId === 'submit_beta_app_review') {
    const buildId = requiredArg(args, 'build_id');
    const body = {
      data: { type: 'betaAppReviewSubmissions', relationships: { build: { data: { type: 'builds', id: buildId } } } },
    };
    if (args.dry_run === true)
      return {
        dryRun: true,
        request: { method: 'POST', path: '/v1/betaAppReviewSubmissions', body },
        provider: 'mock',
      };
    return {
      dryRun: false,
      provider: 'mock',
      data: {
        type: 'betaAppReviewSubmissions',
        id: stableMockId('beta_review', { buildId }),
        attributes: { betaReviewState: 'WAITING_FOR_REVIEW' },
      },
      applied: true,
    };
  }
  if (actionId === 'create_review_submission') {
    const body = {
      data: {
        type: 'reviewSubmissions',
        attributes: { platform: stringValue(args.platform) ?? 'IOS' },
        relationships: { app: { data: { type: 'apps', id } } },
      },
    };
    if (args.dry_run === true)
      return { dryRun: true, request: { method: 'POST', path: '/v1/reviewSubmissions', body }, provider: 'mock' };
    return { dryRun: false, provider: 'mock', data: { ...body.data, id: stableMockId('review', body) }, applied: true };
  }
  if (actionId === 'submit_for_review') {
    const reviewSubmissionId = requiredArg(args, 'review_submission_id');
    const body = {
      data: {
        type: 'reviewSubmissionItems',
        relationships: { reviewSubmission: { data: { type: 'reviewSubmissions', id: reviewSubmissionId } } },
      },
    };
    if (args.dry_run === true) {
      return {
        dryRun: true,
        request: {
          method: 'PATCH',
          path: `/v1/reviewSubmissions/${reviewSubmissionId}`,
          body: { data: { type: 'reviewSubmissions', id: reviewSubmissionId, attributes: { submitted: true } } },
        },
        provider: 'mock',
        note: 'Production submit is gated; dry_run never calls Apple.',
      };
    }
    return {
      dryRun: false,
      provider: 'mock',
      data: {
        type: 'reviewSubmissions',
        id: reviewSubmissionId,
        attributes: { state: 'WAITING_FOR_REVIEW', submittedDate: now() },
      },
      applied: true,
      related: body,
    };
  }
  throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', `app_store_connect/${actionId} is not supported.`, {
    retryable: false,
  });
}
