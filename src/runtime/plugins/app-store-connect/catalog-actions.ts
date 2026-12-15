import type { AssistantPluginActionDescriptor } from '../types';
import { ASC_EXTRA_WRITE_SPECS, ASC_RELEASE_TYPES } from '../app-store-connect-release-extras';
import { additionalAscReads } from './catalog';

export function additionalAscActions(): AssistantPluginActionDescriptor[] {
  const reads = additionalAscReads.map((spec): AssistantPluginActionDescriptor => {
    const properties: Record<string, { type: 'string' | 'number' }> = {};
    for (const key of new Set([
      ...spec.required,
      ...Array.from(spec.path.matchAll(/:([a-z_]+)/g), (m) => m[1]!),
      ...Object.keys(spec.filters ?? {}),
    ])) {
      if (key !== 'app_id') properties[key] = { type: 'string' };
    }
    if (spec.path.includes(':app_id')) properties.app_id = { type: 'string' };
    properties.limit = { type: 'number' };
    if (!spec.id.startsWith('get_')) properties.cursor = { type: 'string' };
    return {
      actionId: spec.id,
      title: spec.title,
      description: spec.title + ' through the official App Store Connect API.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 45_000,
      cancellable: true,
      idempotent: true,
      scopes: [spec.scope],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: { type: 'object', properties, required: spec.required, additionalProperties: false },
    };
  });
  const writes: Array<{
    id: string;
    title: string;
    scope: string;
    fields: string[];
    required: string[];
    confirmation: 'authorization' | 'strong_confirmation';
  }> = [
    {
      id: 'create_app_store_version_phased_release',
      title: 'Enable staged rollout for an App Store version',
      scope: 'appstoreconnect.release.write',
      fields: ['version_id'],
      required: ['version_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'update_app_store_version_phased_release',
      title: 'Pause resume or complete App Store staged rollout',
      scope: 'appstoreconnect.release.write',
      fields: ['phased_release_id', 'state'],
      required: ['phased_release_id', 'state'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'delete_app_store_version_phased_release',
      title: 'Cancel inactive staged rollout',
      scope: 'appstoreconnect.release.write',
      fields: ['phased_release_id'],
      required: ['phased_release_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'set_app_store_version_build',
      title: 'Associate processed build with App Store version',
      scope: 'appstoreconnect.release.write',
      fields: ['version_id', 'build_id'],
      required: ['version_id', 'build_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'add_review_submission_item',
      title: 'Add version or purchase version to review submission',
      scope: 'appstoreconnect.release.write',
      fields: ['review_submission_id', 'item_type', 'item_id'],
      required: ['review_submission_id', 'item_type', 'item_id'],
      confirmation: 'strong_confirmation',
    },
    ...ASC_EXTRA_WRITE_SPECS,
    {
      id: 'update_app_store_review_detail',
      title: 'Update App Review contact and notes',
      scope: 'appstoreconnect.metadata.write',
      fields: [
        'review_detail_id',
        'contact_first_name',
        'contact_last_name',
        'contact_phone',
        'contact_email',
        'notes',
        'demo_account_required',
      ],
      required: ['review_detail_id'],
      confirmation: 'authorization',
    },
    {
      id: 'request_analytics_report',
      title: 'Request historical snapshot or ongoing Analytics reports',
      scope: 'appstoreconnect.analytics.write',
      fields: ['app_id', 'access_type'],
      required: ['access_type'],
      confirmation: 'authorization',
    },
    {
      id: 'delete_analytics_report_request',
      title: 'Delete Apple Analytics request and stop its ongoing reports',
      scope: 'appstoreconnect.analytics.write',
      fields: ['report_request_id'],
      required: ['report_request_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'create_in_app_purchase',
      title: 'Create in-app purchase v2',
      scope: 'appstoreconnect.commerce.write',
      fields: ['app_id', 'name', 'product_id', 'purchase_type'],
      required: ['name', 'product_id', 'purchase_type'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'update_in_app_purchase',
      title: 'Update in-app purchase v2',
      scope: 'appstoreconnect.commerce.write',
      fields: ['purchase_id', 'name', 'review_note', 'family_sharable'],
      required: ['purchase_id'],
      confirmation: 'authorization',
    },
    {
      id: 'create_customer_review_response',
      title: 'Respond to customer review',
      scope: 'appstoreconnect.reviews.write',
      fields: ['review_id', 'response_body'],
      required: ['review_id', 'response_body'],
      confirmation: 'strong_confirmation',
    },

    {
      id: 'create_asset_library_placement',
      title: 'Place a reusable asset on an App Store surface',
      scope: 'appstoreconnect.assets.write',
      fields: ['asset_id', 'asset_kind', 'target_type', 'localization_id', 'placement_type', 'placement_group'],
      required: ['asset_id', 'asset_kind', 'target_type', 'localization_id', 'placement_type', 'placement_group'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'delete_asset_library_placement',
      title: 'Remove one asset placement without deleting its image',
      scope: 'appstoreconnect.assets.write',
      fields: ['placement_id'],
      required: ['placement_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'order_asset_library_placements',
      title: 'Set exact placement order for one localization and group',
      scope: 'appstoreconnect.assets.write',
      fields: ['target_type', 'localization_id', 'placement_group', 'placement_ids'],
      required: ['target_type', 'localization_id', 'placement_group', 'placement_ids'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'update_asset_library_image',
      title: 'Rename or archive a reusable App Store image',
      scope: 'appstoreconnect.assets.write',
      fields: ['asset_id', 'reference_name', 'archived'],
      required: ['asset_id'],
      confirmation: 'strong_confirmation',
    },

    {
      id: 'update_asset_library_video',
      title: 'Rename set preview frame or archive reusable App Store video',
      scope: 'appstoreconnect.assets.write',
      fields: ['asset_id', 'reference_name', 'preview_frame_time_code', 'archived'],
      required: ['asset_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'delete_asset_library_video',
      title: 'Delete unplaced reusable App Store video',
      scope: 'appstoreconnect.assets.write',
      fields: ['asset_id'],
      required: ['asset_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'delete_asset_library_image',
      title: 'Delete unplaced image from App Store Asset Library',
      scope: 'appstoreconnect.assets.write',
      fields: ['asset_id'],
      required: ['asset_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'create_beta_group',
      title: 'Create TestFlight beta group',
      scope: 'appstoreconnect.testflight.write',
      fields: ['app_id', 'name', 'is_internal_group', 'public_link_enabled', 'public_link_limit'],
      required: ['name'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'update_beta_group',
      title: 'Update TestFlight group and public-link settings',
      scope: 'appstoreconnect.testflight.write',
      fields: ['group_id', 'name', 'public_link_enabled', 'public_link_limit'],
      required: ['group_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'create_beta_tester',
      title: 'Invite a TestFlight beta tester',
      scope: 'appstoreconnect.testflight.write',
      fields: ['group_id', 'email', 'first_name', 'last_name'],
      required: ['group_id', 'email'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'assign_beta_tester_to_group',
      title: 'Assign existing tester to TestFlight group',
      scope: 'appstoreconnect.testflight.write',
      fields: ['group_id', 'tester_id'],
      required: ['group_id', 'tester_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'remove_beta_tester_from_group',
      title: 'Revoke TestFlight group access for a tester',
      scope: 'appstoreconnect.testflight.write',
      fields: ['group_id', 'tester_id'],
      required: ['group_id', 'tester_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'remove_build_from_beta_group',
      title: 'Revoke TestFlight group access to a build',
      scope: 'appstoreconnect.testflight.write',
      fields: ['group_id', 'build_id'],
      required: ['group_id', 'build_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'send_beta_tester_invitation',
      title: 'Send or resend TestFlight invitation',
      scope: 'appstoreconnect.testflight.write',
      fields: ['app_id', 'tester_id'],
      required: ['tester_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'delete_beta_group',
      title: 'Delete TestFlight group and its build access',
      scope: 'appstoreconnect.testflight.write',
      fields: ['group_id'],
      required: ['group_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'delete_beta_tester',
      title: 'Remove TestFlight tester from all apps',
      scope: 'appstoreconnect.testflight.write',
      fields: ['tester_id'],
      required: ['tester_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'start_xcode_cloud_build',
      title: 'Start Xcode Cloud build (may consume quota)',
      scope: 'appstoreconnect.xcodecloud.write',
      fields: ['workflow_id'],
      required: ['workflow_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'create_in_app_purchase_version',
      title: 'Create versioned IAP review metadata draft',
      scope: 'appstoreconnect.commerce.write',
      fields: ['purchase_id'],
      required: ['purchase_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'create_in_app_purchase_version_localization',
      title: 'Create IAP version localization v2',
      scope: 'appstoreconnect.commerce.write',
      fields: ['version_id', 'locale', 'name', 'description'],
      required: ['version_id', 'locale', 'name'],
      confirmation: 'authorization',
    },
    {
      id: 'update_in_app_purchase_version_localization',
      title: 'Update IAP localization v2',
      scope: 'appstoreconnect.commerce.write',
      fields: ['localization_id', 'name', 'description'],
      required: ['localization_id'],
      confirmation: 'authorization',
    },
    {
      id: 'create_subscription_group',
      title: 'Create subscription group',
      scope: 'appstoreconnect.commerce.write',
      fields: ['app_id', 'reference_name'],
      required: ['reference_name'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'create_subscription',
      title: 'Create auto-renewable subscription',
      scope: 'appstoreconnect.commerce.write',
      fields: ['group_id', 'name', 'product_id', 'subscription_period', 'family_sharable'],
      required: ['group_id', 'name', 'product_id', 'subscription_period'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'create_subscription_version',
      title: 'Create subscription metadata version',
      scope: 'appstoreconnect.commerce.write',
      fields: ['subscription_id'],
      required: ['subscription_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'create_subscription_version_localization',
      title: 'Create subscription version localization v2',
      scope: 'appstoreconnect.commerce.write',
      fields: ['version_id', 'locale', 'name', 'description'],
      required: ['version_id', 'locale', 'name'],
      confirmation: 'authorization',
    },
    {
      id: 'create_subscription_group_version',
      title: 'Create subscription group metadata version',
      scope: 'appstoreconnect.commerce.write',
      fields: ['group_id'],
      required: ['group_id'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'create_subscription_group_version_localization',
      title: 'Create subscription group localization v2',
      scope: 'appstoreconnect.commerce.write',
      fields: ['version_id', 'locale', 'name', 'custom_app_name'],
      required: ['version_id', 'locale', 'name'],
      confirmation: 'authorization',
    },
    {
      id: 'create_in_app_purchase_price_schedule',
      title: 'Create or change IAP base-territory price schedule',
      scope: 'appstoreconnect.commerce.write',
      fields: ['purchase_id', 'price_point_id', 'base_territory', 'start_date'],
      required: ['purchase_id', 'price_point_id', 'base_territory'],
      confirmation: 'strong_confirmation',
    },
    {
      id: 'create_subscription_price',
      title: 'Set or schedule a subscription price in one territory',
      scope: 'appstoreconnect.commerce.write',
      fields: ['subscription_id', 'price_point_id', 'start_date', 'plan_type'],
      required: ['subscription_id', 'price_point_id'],
      confirmation: 'strong_confirmation',
    },
  ];
  const reports: AssistantPluginActionDescriptor[] = [
    {
      actionId: 'check_release_readiness',
      title: 'Inspect App Store release prerequisites',
      description:
        'Read Apple-owned build, localized metadata and review details without submitting. Returns candidate/unverified, never guarantees Apple acceptance.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 90_000,
      cancellable: true,
      idempotent: true,
      scopes: ['appstoreconnect.apps.read'],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: { version_id: { type: 'string' }, app_id: { type: 'string' } },
        required: ['version_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'summarize_analytics_instance',
      title: 'Aggregate all bounded Apple Analytics instance segments',
      description: 'Verify all segments or reject overflow and pagination, no duplicate history store.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 180_000,
      cancellable: true,
      idempotent: true,
      scopes: ['appstoreconnect.analytics.read'],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          instance_id: { type: 'string' },
          group_by: { type: 'string' },
          metric: { type: 'string' },
          filter_column: { type: 'string' },
          filter_value: { type: 'string' },
          max_groups: { type: 'number' },
          max_segments: { type: 'number' },
        },
        required: ['instance_id', 'group_by'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'summarize_analytics_segment',
      title: 'Summarize a historical Apple Analytics segment',
      description:
        'Read a checksum-verified Apple segment and aggregate any one or two available dimensions; no local history database.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: true,
      scopes: ['appstoreconnect.analytics.read'],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          segment_id: { type: 'string' },
          group_by: { type: 'string' },
          metric: { type: 'string' },
          filter_column: { type: 'string' },
          filter_value: { type: 'string' },
          max_groups: { type: 'number' },
        },
        required: ['segment_id', 'group_by'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'read_analytics_segment_data',
      title: 'Read Analytics data segment',
      description: 'Download and verify a signed Apple Analytics TSV segment.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: true,
      scopes: ['appstoreconnect.analytics.read'],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: { segment_id: { type: 'string' }, max_rows: { type: 'number' } },
        required: ['segment_id'],
        additionalProperties: false,
      },
    },
    ...['sales', 'finance'].map(
      (kind): AssistantPluginActionDescriptor => ({
        actionId: 'read_' + kind + '_report',
        title: 'Read Apple ' + kind + ' report',
        description: 'Download and decode a bounded Apple gzip report.',
        readOnly: true,
        risk: 'readonly',
        confirmation: 'none',
        defaultTimeoutMs: 60_000,
        cancellable: true,
        idempotent: true,
        scopes: ['appstoreconnect.reports.read'],
        resourceClaims: [{ resource: 'remote', mode: 'read' }],
        argumentsSchema: {
          type: 'object',
          properties: {
            vendor_number: { type: 'string' },
            report_date: { type: 'string' },
            region_code: { type: 'string' },
            frequency: { type: 'string' },
            report_type: { type: 'string' },
            report_sub_type: { type: 'string' },
            version: { type: 'string' },
            max_rows: { type: 'number' },
          },
          required:
            kind === 'finance' ? ['vendor_number', 'report_date', 'region_code'] : ['vendor_number', 'report_date'],
          additionalProperties: false,
        },
      }),
    ),
  ];
  return [
    ...reads,
    ...reports,
    ...writes.map((spec): AssistantPluginActionDescriptor => {
      const properties: Record<string, unknown> = { dry_run: { type: 'boolean' } };
      for (const field of spec.fields)
        properties[field] =
          field === 'placement_ids'
            ? { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10 }
            : field === 'release_type'
              ? { type: 'string', enum: [...ASC_RELEASE_TYPES] }
              : {
                  type: [
                    'demo_account_required',
                    'family_sharable',
                    'is_internal_group',
                    'public_link_enabled',
                    'archived',
                  ].includes(field)
                    ? 'boolean'
                    : field === 'public_link_limit'
                      ? 'number'
                      : 'string',
                };
      return {
        actionId: spec.id,
        title: spec.title,
        description: spec.title + '. Review dry_run before applying.',
        readOnly: false,
        risk: 'remote_write',
        confirmation: spec.confirmation,
        ...(spec.confirmation === 'strong_confirmation'
          ? { requiredConfirmationText: spec.id.replaceAll('_', '-') }
          : {}),
        defaultTimeoutMs: 60_000,
        cancellable: true,
        idempotent: false,
        scopes: [spec.scope],
        resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
        argumentsSchema: { type: 'object', properties, required: spec.required, additionalProperties: false },
      };
    }),
  ];
}
