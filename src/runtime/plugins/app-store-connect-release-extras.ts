import type { AssistantPluginActionDescriptor } from './types';
import { AssistantPluginError } from './errors';

export interface AscWriteSpec {
  id: string;
  title: string;
  scope: string;
  fields: string[];
  required: string[];
  confirmation: 'authorization' | 'strong_confirmation';
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function requiredArg(args: Record<string, unknown>, name: string): string {
  const value = stringValue(args[name]);
  if (!value) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `${name} is required.`, { retryable: false });
  }
  return value;
}

function resource(type: string, id: string) {
  return { data: { type, id } };
}

export const ASC_EXTRA_WRITE_SPECS: AscWriteSpec[] = [
  { id: 'release_app_store_version', title: 'Manually release an approved App Store version', scope: 'appstoreconnect.release.write', fields: ['version_id'], required: ['version_id'], confirmation: 'strong_confirmation' },
  { id: 'delete_review_submission_item', title: 'Remove an item from a review submission', scope: 'appstoreconnect.release.write', fields: ['item_id'], required: ['item_id'], confirmation: 'strong_confirmation' },
  { id: 'cancel_review_submission', title: 'Cancel an in-progress App Review submission', scope: 'appstoreconnect.release.write', fields: ['review_submission_id'], required: ['review_submission_id'], confirmation: 'strong_confirmation' },
  { id: 'create_app_store_version_localization', title: 'Create a new locale localization for an App Store version', scope: 'appstoreconnect.metadata.write', fields: ['version_id', 'locale', 'description', 'keywords', 'marketing_url', 'promotional_text', 'support_url', 'whats_new'], required: ['version_id', 'locale'], confirmation: 'authorization' },
  { id: 'create_app_info_localization', title: 'Create a new locale localization for App Info', scope: 'appstoreconnect.metadata.write', fields: ['app_info_id', 'locale', 'name', 'subtitle', 'privacy_policy_url', 'privacy_policy_text'], required: ['app_info_id', 'locale'], confirmation: 'authorization' },
];

export const DELETE_APP_SCREENSHOT_DESCRIPTOR: AssistantPluginActionDescriptor = {
  actionId: 'delete_app_screenshot',
  title: 'Delete localized App screenshot',
  description: 'Verify exact App/version/locale/device and set membership, then delete one screenshot from the editable version. Requires strong confirmation.',
  readOnly: false,
  risk: 'remote_write',
  confirmation: 'strong_confirmation',
  requiredConfirmationText: 'delete-app-screenshot',
  defaultTimeoutMs: 60_000,
  cancellable: true,
  idempotent: false,
  scopes: ['appstoreconnect.screenshots.write'],
  resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
  argumentsSchema: {
    type: 'object',
    properties: {
      app_id: { type: 'string' },
      version_id: { type: 'string' },
      localization_id: { type: 'string' },
      locale: { type: 'string' },
      display_type: { type: 'string' },
      screenshot_id: { type: 'string' },
      dry_run: { type: 'boolean' },
    },
    required: ['app_id', 'version_id', 'localization_id', 'locale', 'display_type', 'screenshot_id'],
    additionalProperties: false,
  },
};

export const SUMMARIZE_ASC_ANALYTICS_DESCRIPTOR: AssistantPluginActionDescriptor = {
  actionId: 'summarize_asc_analytics',
  title: 'Summarize App Store Connect analytics, reviews, versions, and optional sales data',
  description: 'Compose App Store versions, Analytics report discovery/instances (with optional group_by aggregation), customer review rating distribution, and optional Sales TSV rollups strictly over atomic App Store Connect read actions.',
  readOnly: true,
  risk: 'readonly',
  confirmation: 'none',
  defaultTimeoutMs: 180_000,
  cancellable: true,
  idempotent: true,
  scopes: [
    'appstoreconnect.apps.read',
    'appstoreconnect.analytics.read',
    'appstoreconnect.reviews.read',
    'appstoreconnect.reports.read',
  ],
  resourceClaims: [{ resource: 'remote', mode: 'read' }],
  argumentsSchema: {
    type: 'object',
    properties: {
      app_id: { type: 'string' },
      category: { type: 'string' },
      report_request_id: { type: 'string' },
      report_id: { type: 'string' },
      granularity: { type: 'string' },
      processing_date: { type: 'string' },
      group_by: { type: 'string' },
      metric: { type: 'string' },
      max_groups: { type: 'number' },
      max_segments: { type: 'number' },
      vendor_number: { type: 'string' },
      report_date: { type: 'string' },
      frequency: { type: 'string' },
      report_type: { type: 'string' },
      report_sub_type: { type: 'string' },
      version: { type: 'string' },
      low_rating_threshold: { type: 'number', minimum: 1, maximum: 5 },
    },
    additionalProperties: false,
  },
};

export function buildAscExtraWriteRequest(
  actionId: string,
  args: Record<string, unknown>,
): { path: string; method: 'POST' | 'PATCH' | 'DELETE'; body?: unknown } | undefined {
  if (actionId === 'release_app_store_version') {
    return {
      method: 'POST',
      path: '/v1/appStoreVersionReleaseRequests',
      body: {
        data: {
          type: 'appStoreVersionReleaseRequests',
          relationships: { appStoreVersion: resource('appStoreVersions', requiredArg(args, 'version_id')) },
        },
      },
    };
  }
  if (actionId === 'delete_review_submission_item') {
    return { method: 'DELETE', path: '/v1/reviewSubmissionItems/' + encodeURIComponent(requiredArg(args, 'item_id')) };
  }
  if (actionId === 'cancel_review_submission') {
    const id = requiredArg(args, 'review_submission_id');
    return {
      method: 'PATCH',
      path: '/v1/reviewSubmissions/' + encodeURIComponent(id),
      body: { data: { type: 'reviewSubmissions', id, attributes: { canceled: true } } },
    };
  }
  if (actionId === 'create_app_store_version_localization') {
    const attributes: Record<string, string> = { locale: requiredArg(args, 'locale') };
    for (const [argName, attrName] of [
      ['description', 'description'],
      ['keywords', 'keywords'],
      ['marketing_url', 'marketingUrl'],
      ['promotional_text', 'promotionalText'],
      ['support_url', 'supportUrl'],
      ['whats_new', 'whatsNew'],
    ] as const) {
      const value = stringValue(args[argName]);
      if (value !== undefined) attributes[attrName] = value;
    }
    return {
      method: 'POST',
      path: '/v1/appStoreVersionLocalizations',
      body: {
        data: {
          type: 'appStoreVersionLocalizations',
          attributes,
          relationships: { appStoreVersion: resource('appStoreVersions', requiredArg(args, 'version_id')) },
        },
      },
    };
  }
  if (actionId === 'create_app_info_localization') {
    const attributes: Record<string, string> = { locale: requiredArg(args, 'locale') };
    for (const [argName, attrName] of [
      ['name', 'name'],
      ['subtitle', 'subtitle'],
      ['privacy_policy_url', 'privacyPolicyUrl'],
      ['privacy_policy_text', 'privacyPolicyText'],
    ] as const) {
      const value = stringValue(args[argName]);
      if (value !== undefined) attributes[attrName] = value;
    }
    return {
      method: 'POST',
      path: '/v1/appInfoLocalizations',
      body: {
        data: {
          type: 'appInfoLocalizations',
          attributes,
          relationships: { appInfo: resource('appInfos', requiredArg(args, 'app_info_id')) },
        },
      },
    };
  }
  return undefined;
}

export function localizationPatch(args: Record<string, unknown>): Record<string, unknown> {
  const attributes: Record<string, string> = {};
  const mapping = new Map([
    ['name', 'name'],
    ['subtitle', 'subtitle'],
    ['privacy_policy_url', 'privacyPolicyUrl'],
    ['privacy_policy_text', 'privacyPolicyText'],
  ]);
  for (const [argName, attributeName] of mapping) {
    const value = stringValue(args[argName]);
    if (value !== undefined) attributes[attributeName] = value;
  }
  if (Object.keys(attributes).length === 0) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Provide at least one metadata field to update.', { retryable: false });
  }
  const id = stringValue(args.localization_id);
  if (!id) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'localization_id is required.', { retryable: false });
  }
  return { data: { type: 'appInfoLocalizations', id, attributes } };
}

export function versionLocalizationPatch(args: Record<string, unknown>): Record<string, unknown> {
  const attributes: Record<string, string> = {};
  const mapping = new Map([
    ['description', 'description'],
    ['keywords', 'keywords'],
    ['marketing_url', 'marketingUrl'],
    ['promotional_text', 'promotionalText'],
    ['support_url', 'supportUrl'],
    ['whats_new', 'whatsNew'],
  ]);
  for (const [argName, attributeName] of mapping) {
    const value = stringValue(args[argName]);
    if (value !== undefined) attributes[attributeName] = value;
  }
  if (Object.keys(attributes).length === 0) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Provide at least one version metadata field to update.', { retryable: false });
  }
  const id = stringValue(args.localization_id);
  if (!id) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'localization_id is required.', { retryable: false });
  }
  return { data: { type: 'appStoreVersionLocalizations', id, attributes } };
}

export function xcodeCloudWorkflowPatch(args: Record<string, unknown>): Record<string, unknown> {
  const id = requiredArg(args, 'workflow_id');
  const attributes: Record<string, unknown> = {};
  const stringFields = new Map([
    ['name', 'name'],
    ['description', 'description'],
    ['container_file_path', 'containerFilePath'],
  ]);
  for (const [inputName, attributeName] of stringFields) {
    const value = stringValue(args[inputName]);
    if (value !== undefined) attributes[attributeName] = value;
  }
  if (typeof args.is_enabled === 'boolean') attributes.isEnabled = args.is_enabled;
  if (typeof args.clean === 'boolean') attributes.clean = args.clean;
  const objectFields = new Map([
    ['branch_start_condition', 'branchStartCondition'],
    ['tag_start_condition', 'tagStartCondition'],
    ['pull_request_start_condition', 'pullRequestStartCondition'],
    ['scheduled_start_condition', 'scheduledStartCondition'],
    ['manual_branch_start_condition', 'manualBranchStartCondition'],
    ['manual_tag_start_condition', 'manualTagStartCondition'],
    ['manual_pull_request_start_condition', 'manualPullRequestStartCondition'],
  ]);
  for (const [inputName, attributeName] of objectFields) {
    const value = args[inputName];
    if (value === null || (value && typeof value === 'object' && !Array.isArray(value))) attributes[attributeName] = value;
  }
  if (Array.isArray(args.actions)) attributes.actions = args.actions;
  if (Object.keys(attributes).length === 0) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Provide at least one Xcode Cloud workflow field to update.', { retryable: false });
  }
  return { data: { type: 'ciWorkflows', id, attributes } };
}
