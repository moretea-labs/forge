import type { AssistantPluginBuildContext, AssistantPluginCapability, AssistantPluginManifest } from '../types';
import { APP_STORE_CONNECT_PLUGIN_ID, loadConfig, now, permissions, pluginState, resolveAuth } from './config-and-auth';
import { additionalAscReads } from './catalog';
import { appStoreConnectActions } from './manifest-actions';

function capabilities(): AssistantPluginCapability[] {
  return [
    {
      capabilityId: 'app-store-read',
      title: 'App Store Status',
      description: 'Query apps, versions, localizations, builds, TestFlight groups/testers, and review submissions.',
      scopes: ['appstoreconnect.apps.read'],
      actions: [
        'auth_status',
        'list_apps',
        'list_app_store_versions',
        'list_app_store_version_localizations',
        'get_app_info',
        'list_app_infos',
        'list_builds',
        'list_testflight_builds',
        'get_build_detail',
        'list_beta_groups',
        'list_beta_testers',
        'list_review_submissions',
        'list_app_territory_availabilities',
      ],
    },
    {
      capabilityId: 'developer-resources-read',
      title: 'Apple Developer Resources',
      description:
        'Read Certificates, Identifiers & Profiles resources to diagnose provisioning authorization without mutating Apple Developer state.',
      scopes: ['appstoreconnect.developer_resources.read'],
      actions: ['list_bundle_ids', 'list_bundle_id_capabilities', 'list_certificates', 'list_devices', 'list_profiles'],
    },
    {
      capabilityId: 'app-store-screenshots',
      title: 'App Store Screenshots',
      description:
        'Read screenshot sets and safely upload, order, or delete localized screenshots through official Apple endpoints.',
      scopes: ['appstoreconnect.apps.read', 'appstoreconnect.screenshots.write'],
      actions: [
        'list_app_screenshot_sets',
        'list_app_screenshots',
        'upload_app_screenshot',
        'reorder_app_screenshots',
        'delete_app_screenshot',
        'sync_app_screenshots',
      ],
    },
    {
      capabilityId: 'app-store-metadata',
      title: 'App Metadata Update',
      description: 'Create, preview, and apply metadata localization updates with dry-run support.',
      scopes: ['appstoreconnect.metadata.write'],
      actions: [
        'create_app_info_localization',
        'preview_app_info_localization_update',
        'update_app_info_localization',
        'create_app_store_version_localization',
        'preview_app_store_version_metadata_update',
        'update_app_store_version_metadata',
      ],
    },
    {
      capabilityId: 'app-store-testflight',
      title: 'TestFlight Operations',
      description: 'Assign builds to beta groups and prepare beta App Review submissions with strong confirmation.',
      scopes: ['appstoreconnect.testflight.write'],
      actions: [
        'assign_build_to_beta_group',
        'submit_beta_app_review',
        'create_beta_group',
        'update_beta_group',
        'create_beta_tester',
        'assign_beta_tester_to_group',
        'remove_beta_tester_from_group',
        'remove_build_from_beta_group',
        'send_beta_tester_invitation',
        'delete_beta_group',
        'delete_beta_tester',
        ...additionalAscReads
          .filter((s) =>
            [
              'get_beta_group',
              'get_beta_tester',
              'list_beta_group_testers',
              'list_beta_group_builds',
              'list_beta_tester_groups',
              'get_build_beta_detail',
            ].includes(s.id),
          )
          .map((s) => s.id),
      ],
    },
    {
      capabilityId: 'app-store-release',
      title: 'Release Operations',
      description: 'Create App Store versions and gated review submissions with strong confirmation.',
      scopes: ['appstoreconnect.release.write'],
      actions: [
        'upload_signed_archive',
        'create_app_store_version',
        'update_app_store_version',
        'create_review_submission',
        'submit_for_review',
        'cancel_review_submission',
        'set_app_store_version_build',
        'release_app_store_version',
        'add_review_submission_item',
        'delete_review_submission_item',
        'get_app_store_version',
        'get_app_store_version_build',
        'get_review_submission',
        'list_review_submission_items',
        'get_app_store_review_detail',
        'get_app_store_review_detail_by_id',
        'list_app_store_review_attachments',
        'get_app_store_review_attachment',
        'list_app_store_review_attachment_ids',
        'get_review_submission_item',
        'list_review_submission_item_ids',
        'get_app_store_version_phased_release',
        'create_app_store_version_phased_release',
        'update_app_store_version_phased_release',
        'delete_app_store_version_phased_release',
        'update_app_store_review_detail',
        'check_release_readiness',
        'execute_production_release_workflow',
      ],
      // Additional release/version reads are advertised in the commerce and ASO groups below.
    },
    {
      capabilityId: 'app-asset-library',
      title: 'App Asset Library',
      description:
        'Read reusable assets, upload pinned images and place/order approved assets through official Apple endpoints.',
      scopes: ['appstoreconnect.apps.read', 'appstoreconnect.assets.write'],
      actions: [
        'get_app_asset_library',
        'list_app_asset_library_reference_data',
        'list_app_asset_library_images',
        'get_app_asset_library_image',
        'list_app_asset_library_image_placements',
        'get_asset_library_placement',
        'list_version_asset_library_placements',
        'upload_asset_library_image',
        'upload_asset_library_video',
        'create_asset_library_placement',
        'order_asset_library_placements',
        'delete_asset_library_placement',
        'update_asset_library_image',
        'delete_asset_library_image',
        'update_asset_library_video',
        'delete_asset_library_video',
        'list_app_asset_library_video_placements',
        'list_asset_library_video_placement_ids',
      ],
    },
    {
      capabilityId: 'team-access-read',
      title: 'Team and Access',
      description: 'Read Apple user roles, pending invitations and visible App access.',
      scopes: ['appstoreconnect.team.read'],
      actions: additionalAscReads.filter((s) => s.scope === 'appstoreconnect.team.read').map((s) => s.id),
    },
    {
      capabilityId: 'webhooks-read',
      title: 'Webhook Delivery Diagnostics',
      description: 'Read Apple webhook configuration and delivery state.',
      scopes: ['appstoreconnect.webhooks.read'],
      actions: additionalAscReads.filter((s) => s.scope === 'appstoreconnect.webhooks.read').map((s) => s.id),
    },
    {
      capabilityId: 'performance-read',
      title: 'Power and Performance Metrics',
      description: 'Read Apple App and build performance metrics.',
      scopes: ['appstoreconnect.diagnostics.read'],
      actions: additionalAscReads.filter((s) => s.scope === 'appstoreconnect.diagnostics.read').map((s) => s.id),
    },
    {
      capabilityId: 'sales-finance',
      title: 'Sales and Finance Reports',
      description: 'Download bounded official TSV reports.',
      scopes: ['appstoreconnect.reports.read', 'appstoreconnect.analytics.read'],
      actions: ['read_sales_report', 'read_finance_report', 'read_analytics_segment_data'],
    },
    {
      capabilityId: 'analytics-and-aso',
      title: 'Analytics and ASO',
      description: 'Read Apple Analytics reports, historical snapshots, keyword configuration, and store discovery.',
      scopes: ['appstoreconnect.analytics.read', 'appstoreconnect.analytics.write'],
      actions: [
        ...additionalAscReads.filter((s) => s.scope === 'appstoreconnect.analytics.read').map((s) => s.id),
        'request_analytics_report',
        'delete_analytics_report_request',
        'create_custom_product_page',
        'update_custom_product_page',
        'delete_custom_product_page',
        'create_custom_product_page_version',
        'update_custom_product_page_version',
        'create_custom_product_page_localization',
        'update_custom_product_page_localization',
        'delete_custom_product_page_localization',
        'add_custom_product_page_search_keywords',
        'remove_custom_product_page_search_keywords',
        'create_in_app_event',
        'update_in_app_event',
        'delete_in_app_event',
        'create_in_app_event_localization',
        'update_in_app_event_localization',
        'read_analytics_segment_data',
        'summarize_analytics_segment',
        'summarize_analytics_instance',
        'audit_metadata_and_aso',
        'summarize_asc_analytics',
      ],
    },
    {
      capabilityId: 'commerce',
      title: 'In-App Purchases and Subscriptions',
      description: 'Read products, subscriptions and manage IAP v2.',
      scopes: ['appstoreconnect.commerce.read', 'appstoreconnect.commerce.write'],
      actions: [
        ...additionalAscReads.filter((s) => s.scope === 'appstoreconnect.commerce.read').map((s) => s.id),
        ...[
          'create_in_app_purchase',
          'update_in_app_purchase',
          'create_in_app_purchase_version',
          'create_in_app_purchase_version_localization',
          'update_in_app_purchase_version_localization',
          'create_subscription_group',
          'create_subscription',
          'create_subscription_version',
          'create_subscription_version_localization',
          'create_subscription_group_version',
          'create_subscription_group_version_localization',
          'create_subscription_price',
          'create_subscription_introductory_offer',
          'delete_subscription_introductory_offer',
          'create_promoted_purchase',
          'update_promoted_purchase',
          'delete_promoted_purchase',
          'create_in_app_purchase_price_schedule',
        ],
      ],
    },
    {
      capabilityId: 'customer-reviews',
      title: 'Customer Reviews',
      description: 'Read ratings and response to reviews.',
      scopes: ['appstoreconnect.reviews.read', 'appstoreconnect.reviews.write'],
      actions: [
        ...additionalAscReads.filter((s) => s.scope === 'appstoreconnect.reviews.read').map((s) => s.id),
        'create_customer_review_response',
        'monitor_review_and_feedback',
      ],
    },
    {
      capabilityId: 'xcode-cloud-workflows',
      title: 'Xcode Cloud Workflows',
      description:
        'Read Xcode Cloud products/workflows and preview or update a fixed workflow configuration through the official App Store Connect API.',
      scopes: ['appstoreconnect.xcodecloud.read', 'appstoreconnect.xcodecloud.write'],
      actions: [
        'list_xcode_cloud_products',
        'list_xcode_cloud_workflows',
        'get_xcode_cloud_workflow',
        'preview_xcode_cloud_workflow_update',
        'update_xcode_cloud_workflow',
        'get_xcode_cloud_build_run',
        'list_xcode_cloud_build_actions',
        'start_xcode_cloud_build',
      ],
    },
  ];
}

function buildAppStoreConnectManifestInternal(
  previousRevision = 0,
  previousUpdatedAt?: string,
  repoRoot?: string,
  context?: AssistantPluginBuildContext,
  discoveryOnly = false,
): AssistantPluginManifest {
  const effectiveRepoRoot = repoRoot ?? context?.repoRoot ?? process.cwd();
  const config = loadConfig(effectiveRepoRoot, context?.controllerHome, context?.repoId);
  const checkedAt = now();
  const base = {
    schemaVersion: 1 as const,
    manifestVersion: 1 as const,
    revision: Math.max(1, previousRevision || 1),
    pluginId: APP_STORE_CONNECT_PLUGIN_ID,
    provider: 'apple',
    displayName: 'App Store Connect API Plugin',
    pluginVersion: '1.16.0',
    authority: {
      strategy: 'derived' as const,
      duplicateStateAllowed: false as const,
      sourceOfTruth: [
        'controller-global:system/plugins/config/app-store-connect.json',
        'legacy-import-only:system/plugins/profiles|repositories/<repoId>/plugins/config|.forge/plugins|.repo-harness/plugins',
        'env:FORGE_ASC_*',
      ],
    },
    enabled: config.enabled,
    capabilities: capabilities(),
    actions: appStoreConnectActions(),
    updatedAt: previousUpdatedAt ?? checkedAt,
  };
  if (discoveryOnly) {
    const enabled = config.enabled;
    const warning = enabled
      ? 'Discovery-only App Store Connect manifest; live Apple API credential readiness is verified on demand.'
      : 'App Store Connect plugin is disabled.';
    return {
      ...base,
      lifecycle: { state: enabled ? 'enabled' : 'disabled', reason: warning },
      health: {
        state: enabled ? 'degraded' : 'disabled',
        checkedAt,
        ready: false,
        probed: false,
        errors: [],
        warnings: [warning],
        details: {
          provider: config.provider,
          discoveryOnly: true,
          readinessDeferred: true,
          userFacingStatus: enabled ? 'unprobed' : 'disabled',
        },
      },
      permissions: permissions(false),
    };
  }
  const auth = resolveAuth(config);
  const state = pluginState(config, auth);
  return {
    ...base,
    lifecycle: {
      state: state.lifecycleState,
      reason: !config.enabled
        ? 'App Store Connect plugin is disabled.'
        : auth.ready
          ? 'App Store Connect API credentials are ready.'
          : (auth.errors[0] ?? auth.warnings[0]),
    },
    health: state.health,
    permissions: permissions(config.enabled && auth.ready),
  };
}

export function buildAppStoreConnectDiscoveryManifest(
  previousRevision = 0,
  previousUpdatedAt?: string,
  repoRoot?: string,
  context?: AssistantPluginBuildContext,
): AssistantPluginManifest {
  return buildAppStoreConnectManifestInternal(previousRevision, previousUpdatedAt, repoRoot, context, true);
}

export function buildAppStoreConnectPluginManifest(
  previousRevision = 0,
  previousUpdatedAt?: string,
  repoRoot?: string,
  context?: AssistantPluginBuildContext,
): AssistantPluginManifest {
  return buildAppStoreConnectManifestInternal(previousRevision, previousUpdatedAt, repoRoot, context, false);
}
