import { AssistantPluginError } from '../errors';
import { buildAscExtraWriteRequest } from '../app-store-connect-release-extras';
import { buildAscGrowthWriteRequest } from './growth-requests';
import {
  type AppStoreConnectPluginConfig,
  apiRequest,
  appId,
  limit,
  requiredArg,
  stringValue,
} from './config-and-auth';
import type { AscReadSpec } from './catalog';

export async function listAppTerritoryAvailabilities(
  config: AppStoreConnectPluginConfig,
  args: Record<string, unknown>,
) {
  const app = requiredArg(args, 'app_id');
  const cursor = args.cursor === undefined ? undefined : requiredArg(args, 'cursor');
  const territoryId = args.territory_id === undefined ? undefined : requiredArg(args, 'territory_id');
  if (territoryId && !/^[A-Z]{3}$/.test(territoryId)) {
    throw new AssistantPluginError('PLUGIN_INVALID_ARGUMENT', 'territory_id must be a three-letter territory code.', {
      retryable: false,
    });
  }
  // Availability IDs are opaque Apple resources, not necessarily the App ID.
  const availability = await apiRequest<{ data?: { type?: string; id?: string } }>(config, {
    path: `/v1/apps/${encodeURIComponent(app)}/appAvailabilityV2`,
  });
  const id = availability.data?.id;
  if (
    availability.data?.type !== 'appAvailabilities' ||
    typeof id !== 'string' ||
    !id.trim() ||
    id.trim() !== id ||
    id.length > 256
  ) {
    throw new AssistantPluginError(
      'PLUGIN_PROVIDER_ERROR',
      'Apple app availability resource is missing or malformed.',
      { retryable: false },
    );
  }
  const response = await apiRequest<Record<string, unknown>>(config, {
    path: `/v2/appAvailabilities/${encodeURIComponent(id)}/territoryAvailabilities`,
    query: {
      include: 'territory',
      limit: limit(args.limit, 200),
      cursor,
      'fields[territoryAvailabilities]': 'available,releaseDate,contentStatuses,territory',
    },
  });
  if (!territoryId) return response;
  const belongsToTerritory = (value: unknown): boolean => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const relationships = (value as Record<string, unknown>).relationships;
    if (!relationships || typeof relationships !== 'object' || Array.isArray(relationships)) return false;
    const territory = (relationships as Record<string, unknown>).territory;
    if (!territory || typeof territory !== 'object' || Array.isArray(territory)) return false;
    const data = (territory as Record<string, unknown>).data;
    return Boolean(
      data && typeof data === 'object' && !Array.isArray(data) && (data as Record<string, unknown>).id === territoryId,
    );
  };
  return {
    ...response,
    ...(Array.isArray(response.data) ? { data: response.data.filter(belongsToTerritory) } : {}),
    ...(Array.isArray(response.included)
      ? {
          included: response.included.filter((value) => {
            if (!value || typeof value !== 'object' || Array.isArray(value)) return true;
            const resource = value as Record<string, unknown>;
            return resource.type !== 'territories' || resource.id === territoryId;
          }),
        }
      : {}),
  };
}

export function additionalAscReadRequest(
  spec: AscReadSpec,
  args: Record<string, unknown>,
  config: AppStoreConnectPluginConfig,
) {
  for (const required of spec.required) requiredArg(args, required);
  const path = spec.path.replace(/:([a-z_]+)/g, (_match, key: string) =>
    encodeURIComponent(key === 'app_id' ? appId(args, config) : requiredArg(args, key)),
  );
  const query: Record<string, string | number | undefined> = { ...spec.fixedQuery };
  for (const [arg, parameter] of Object.entries(spec.filters ?? {})) query[parameter] = stringValue(args[arg]);
  if (!spec.id.startsWith('get_')) {
    query.limit = limit(args.limit);
    if (args.cursor !== undefined) query.cursor = requiredArg(args, 'cursor');
  }
  return { path, query, ...(spec.accept ? { accept: spec.accept } : {}) };
}

export function additionalAscWriteRequest(
  actionId: string,
  args: Record<string, unknown>,
  config: AppStoreConnectPluginConfig,
): { path: string; method: 'POST' | 'PATCH' | 'DELETE'; body?: unknown } | undefined {
  const resource = (type: string, id: string) => ({ data: { type, id } });

  if (actionId === 'remove_beta_tester_from_group' || actionId === 'remove_build_from_beta_group') {
    const groupId = encodeURIComponent(requiredArg(args, 'group_id'));
    const isTester = actionId === 'remove_beta_tester_from_group';
    const type = isTester ? 'betaTesters' : 'builds';
    const id = requiredArg(args, isTester ? 'tester_id' : 'build_id');
    return {
      method: 'DELETE',
      path: '/v1/betaGroups/' + groupId + '/relationships/' + type,
      body: { data: [{ type, id }] },
    };
  }
  if (actionId === 'send_beta_tester_invitation')
    return {
      method: 'POST',
      path: '/v1/betaTesterInvitations',
      body: {
        data: {
          type: 'betaTesterInvitations',
          relationships: {
            app: resource('apps', appId(args, config)),
            betaTester: resource('betaTesters', requiredArg(args, 'tester_id')),
          },
        },
      },
    };
  if (actionId === 'delete_beta_group' || actionId === 'delete_beta_tester') {
    const group = actionId === 'delete_beta_group';
    const id = requiredArg(args, group ? 'group_id' : 'tester_id');
    return { method: 'DELETE', path: '/v1/' + (group ? 'betaGroups/' : 'betaTesters/') + encodeURIComponent(id) };
  }

  if (actionId === 'create_asset_library_placement') {
    const kind = requiredArg(args, 'asset_kind');
    if (!['image', 'video'].includes(kind))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'asset_kind must be image or video.', {
        retryable: false,
      });
    const target = requiredArg(args, 'target_type');
    const targetTypes: Record<string, string> = {
      appStoreVersionLocalization: 'appStoreVersionLocalizations',
      appCustomProductPageLocalization: 'appCustomProductPageLocalizations',
      appEventLocalization: 'appEventLocalizations',
      appStoreVersionExperimentTreatmentLocalization: 'appStoreVersionExperimentTreatmentLocalizations',
    };
    const type = targetTypes[target];
    if (!type)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Unsupported asset placement target.', {
        retryable: false,
      });
    const placementType = requiredArg(args, 'placement_type');
    const placementGroup = requiredArg(args, 'placement_group');
    if (!/^[A-Z][A-Z0-9_]+$/.test(placementType) || !/^[A-Z][A-Z0-9_]+$/.test(placementGroup))
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Placement type/group must be Apple reference-data identifiers.',
        { retryable: false },
      );
    return {
      method: 'POST',
      path: '/v1/appAssetLibraryPlacements',
      body: {
        data: {
          type: 'appAssetLibraryPlacements',
          attributes: { placementType, placementGroup },
          relationships: {
            [kind]: resource(
              kind === 'image' ? 'appAssetLibraryImages' : 'appAssetLibraryVideos',
              requiredArg(args, 'asset_id'),
            ),
            [target]: resource(type, requiredArg(args, 'localization_id')),
          },
        },
      },
    };
  }
  if (actionId === 'order_asset_library_placements') {
    const target = requiredArg(args, 'target_type');
    const types: Record<string, string> = {
      appStoreVersionLocalization: 'appStoreVersionLocalizations',
      appCustomProductPageLocalization: 'appCustomProductPageLocalizations',
      appStoreVersionExperimentTreatmentLocalization: 'appStoreVersionExperimentTreatmentLocalizations',
    };
    const targetType = types[target];
    if (!targetType)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Unsupported ordering target.', {
        retryable: false,
      });
    const ids = args.placement_ids;
    if (
      !Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > 10 ||
      !ids.every((v) => typeof v === 'string' && v.length > 0) ||
      new Set(ids).size !== ids.length
    )
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Provide 1-10 distinct placement IDs in desired order.',
        { retryable: false },
      );
    return {
      method: 'POST',
      path: '/v1/appAssetLibraryPlacementOrderingRequests',
      body: {
        data: {
          type: 'appAssetLibraryPlacementOrderingRequests',
          attributes: { placementGroup: requiredArg(args, 'placement_group') },
          relationships: {
            orderedPlacements: { data: ids.map((id) => ({ type: 'appAssetLibraryPlacements', id })) },
            [target]: resource(targetType, requiredArg(args, 'localization_id')),
          },
        },
      },
    };
  }
  if (actionId === 'delete_asset_library_placement')
    return {
      method: 'DELETE',
      path: '/v1/appAssetLibraryPlacements/' + encodeURIComponent(requiredArg(args, 'placement_id')),
    };
  if (actionId === 'update_asset_library_image') {
    const id = requiredArg(args, 'asset_id');
    const attrs: Record<string, unknown> = {};
    if (args.reference_name !== undefined) attrs.referenceName = requiredArg(args, 'reference_name');
    if (args.archived !== undefined) {
      if (args.archived !== true)
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Only archived=true is supported.', {
          retryable: false,
        });
      attrs.archived = true;
    }
    if (!Object.keys(attrs).length)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'No image fields to change.', {
        retryable: false,
      });
    return {
      method: 'PATCH',
      path: '/v1/appAssetLibraryImages/' + encodeURIComponent(id),
      body: { data: { type: 'appAssetLibraryImages', id, attributes: attrs } },
    };
  }

  if (actionId === 'update_asset_library_video') {
    const id = requiredArg(args, 'asset_id');
    const attrs: Record<string, unknown> = {};
    if (args.reference_name !== undefined) attrs.referenceName = requiredArg(args, 'reference_name');
    if (args.preview_frame_time_code !== undefined) {
      const timecode = requiredArg(args, 'preview_frame_time_code');
      if (!/^(?:[0-1]?\d|2[0-3]):[0-5]\d:[0-5]\d:\d{2}$/.test(timecode))
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'Invalid video preview frame timecode (HH:MM:SS:FF).',
          { retryable: false },
        );
      attrs.previewFrameTimeCode = timecode;
    }
    if (args.archived !== undefined) {
      if (args.archived !== true)
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Only archived=true is supported.', {
          retryable: false,
        });
      attrs.archived = true;
    }
    if (!Object.keys(attrs).length)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'No video fields to change.', {
        retryable: false,
      });
    return {
      method: 'PATCH',
      path: '/v1/appAssetLibraryVideos/' + encodeURIComponent(id),
      body: { data: { type: 'appAssetLibraryVideos', id, attributes: attrs } },
    };
  }
  if (actionId === 'delete_asset_library_video')
    return { method: 'DELETE', path: '/v1/appAssetLibraryVideos/' + encodeURIComponent(requiredArg(args, 'asset_id')) };
  if (actionId === 'delete_asset_library_image')
    return { method: 'DELETE', path: '/v1/appAssetLibraryImages/' + encodeURIComponent(requiredArg(args, 'asset_id')) };
  if (actionId === 'create_beta_group' || actionId === 'update_beta_group') {
    const create = actionId === 'create_beta_group';
    const groupId = create ? undefined : requiredArg(args, 'group_id');
    const attrs: Record<string, unknown> = {};
    if (args.name !== undefined) attrs.name = requiredArg(args, 'name');
    if (create) attrs.isInternalGroup = args.is_internal_group === true;
    if (args.public_link_enabled !== undefined) attrs.publicLinkEnabled = args.public_link_enabled;
    if (args.public_link_limit !== undefined) {
      const max = args.public_link_limit;
      if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > 10_000)
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'Public link limit must be an integer from 1 to 10000.',
          { retryable: false },
        );
      attrs.publicLinkLimit = max;
    }
    if (!create && Object.keys(attrs).length === 0)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'No beta group fields to change.', {
        retryable: false,
      });
    return {
      method: create ? 'POST' : 'PATCH',
      path: create ? '/v1/betaGroups' : '/v1/betaGroups/' + encodeURIComponent(groupId!),
      body: {
        data: {
          type: 'betaGroups',
          ...(groupId ? { id: groupId } : {}),
          attributes: attrs,
          ...(create ? { relationships: { app: resource('apps', appId(args, config)) } } : {}),
        },
      },
    };
  }
  if (actionId === 'create_beta_tester') {
    const email = requiredArg(args, 'email');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Tester email is invalid.', {
        retryable: false,
      });
    const attrs: Record<string, unknown> = { email };
    if (args.first_name !== undefined) attrs.firstName = args.first_name;
    if (args.last_name !== undefined) attrs.lastName = args.last_name;
    return {
      method: 'POST',
      path: '/v1/betaTesters',
      body: {
        data: {
          type: 'betaTesters',
          attributes: attrs,
          relationships: { betaGroups: { data: [{ type: 'betaGroups', id: requiredArg(args, 'group_id') }] } },
        },
      },
    };
  }
  if (actionId === 'assign_beta_tester_to_group')
    return {
      method: 'POST',
      path: '/v1/betaGroups/' + encodeURIComponent(requiredArg(args, 'group_id')) + '/relationships/betaTesters',
      body: { data: [{ type: 'betaTesters', id: requiredArg(args, 'tester_id') }] },
    };
  if (actionId === 'start_xcode_cloud_build')
    return {
      method: 'POST',
      path: '/v1/ciBuildRuns',
      body: {
        data: {
          type: 'ciBuildRuns',
          attributes: {},
          relationships: { workflow: resource('ciWorkflows', requiredArg(args, 'workflow_id')) },
        },
      },
    };
  if (actionId === 'create_in_app_purchase_version')
    return {
      method: 'POST',
      path: '/v1/inAppPurchaseVersions',
      body: {
        data: {
          type: 'inAppPurchaseVersions',
          relationships: { inAppPurchase: resource('inAppPurchases', requiredArg(args, 'purchase_id')) },
        },
      },
    };
  if (
    actionId === 'create_in_app_purchase_version_localization' ||
    actionId === 'update_in_app_purchase_version_localization'
  ) {
    const update = actionId.startsWith('update_');
    const id = update ? requiredArg(args, 'localization_id') : undefined;
    const attrs: Record<string, unknown> = {};
    for (const key of ['locale', 'name', 'description'])
      if (args[key] !== undefined && (!update || key !== 'locale')) attrs[key] = args[key];
    if (update && Object.keys(attrs).length === 0)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'No localization fields to update.', {
        retryable: false,
      });
    return {
      method: update ? 'PATCH' : 'POST',
      path: update ? '/v2/inAppPurchaseLocalizations/' + encodeURIComponent(id!) : '/v2/inAppPurchaseLocalizations',
      body: {
        data: {
          type: 'inAppPurchaseLocalizations',
          ...(id ? { id } : {}),
          attributes: attrs,
          ...(update
            ? {}
            : { relationships: { version: resource('inAppPurchaseVersions', requiredArg(args, 'version_id')) } }),
        },
      },
    };
  }
  if (actionId === 'create_subscription_group')
    return {
      method: 'POST',
      path: '/v1/subscriptionGroups',
      body: {
        data: {
          type: 'subscriptionGroups',
          attributes: { referenceName: requiredArg(args, 'reference_name') },
          relationships: { app: resource('apps', appId(args, config)) },
        },
      },
    };
  if (actionId === 'create_subscription') {
    const period = requiredArg(args, 'subscription_period');
    if (!['ONE_WEEK', 'ONE_MONTH', 'TWO_MONTHS', 'THREE_MONTHS', 'SIX_MONTHS', 'ONE_YEAR'].includes(period))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Invalid subscription period.', {
        retryable: false,
      });
    const attrs: Record<string, unknown> = {
      name: requiredArg(args, 'name'),
      productId: requiredArg(args, 'product_id'),
      subscriptionPeriod: period,
    };
    if (args.family_sharable !== undefined) attrs.familySharable = args.family_sharable;
    return {
      method: 'POST',
      path: '/v1/subscriptions',
      body: {
        data: {
          type: 'subscriptions',
          attributes: attrs,
          relationships: { group: resource('subscriptionGroups', requiredArg(args, 'group_id')) },
        },
      },
    };
  }
  if (actionId === 'create_subscription_version')
    return {
      method: 'POST',
      path: '/v1/subscriptionVersions',
      body: {
        data: {
          type: 'subscriptionVersions',
          relationships: { subscription: resource('subscriptions', requiredArg(args, 'subscription_id')) },
        },
      },
    };
  if (actionId === 'create_subscription_version_localization') {
    const attrs: Record<string, unknown> = { locale: requiredArg(args, 'locale'), name: requiredArg(args, 'name') };
    if (args.description !== undefined) attrs.description = args.description;
    return {
      method: 'POST',
      path: '/v2/subscriptionLocalizations',
      body: {
        data: {
          type: 'subscriptionLocalizations',
          attributes: attrs,
          relationships: { version: resource('subscriptionVersions', requiredArg(args, 'version_id')) },
        },
      },
    };
  }
  if (actionId === 'create_subscription_group_version')
    return {
      method: 'POST',
      path: '/v1/subscriptionGroupVersions',
      body: {
        data: {
          type: 'subscriptionGroupVersions',
          relationships: { subscriptionGroup: resource('subscriptionGroups', requiredArg(args, 'group_id')) },
        },
      },
    };
  if (actionId === 'create_subscription_group_version_localization') {
    const attrs: Record<string, unknown> = { locale: requiredArg(args, 'locale'), name: requiredArg(args, 'name') };
    if (args.custom_app_name !== undefined) attrs.customAppName = args.custom_app_name;
    return {
      method: 'POST',
      path: '/v2/subscriptionGroupLocalizations',
      body: {
        data: {
          type: 'subscriptionGroupLocalizations',
          attributes: attrs,
          relationships: { version: resource('subscriptionGroupVersions', requiredArg(args, 'version_id')) },
        },
      },
    };
  }

  if (actionId === 'create_in_app_purchase_price_schedule') {
    const purchaseId = requiredArg(args, 'purchase_id');
    const pointId = requiredArg(args, 'price_point_id');
    const territory = requiredArg(args, 'base_territory');
    const date = args.start_date === undefined ? null : requiredArg(args, 'start_date');
    if (!/^[A-Z]{3}$/.test(territory))
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Base territory must be an Apple three-letter territory code.',
        { retryable: false },
      );
    if (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Invalid IAP price start date.', {
        retryable: false,
      });
    // Apple JSON:API inline-create IDs must use the `${local-id}` marker in both the
    // relationship reference and included[]; a bare ID is rejected with HTTP 409
    // ENTITY_ERROR.INCLUDED.INVALID_ID (#733).
    const inlineId = '${price-1}';
    return {
      method: 'POST',
      path: '/v1/inAppPurchasePriceSchedules',
      body: {
        data: {
          type: 'inAppPurchasePriceSchedules',
          relationships: {
            inAppPurchase: resource('inAppPurchases', purchaseId),
            baseTerritory: resource('territories', territory),
            manualPrices: { data: [{ type: 'inAppPurchasePrices', id: inlineId }] },
          },
        },
        included: [
          {
            type: 'inAppPurchasePrices',
            id: inlineId,
            attributes: { startDate: date },
            relationships: {
              inAppPurchaseV2: resource('inAppPurchases', purchaseId),
              inAppPurchasePricePoint: resource('inAppPurchasePricePoints', pointId),
            },
          },
        ],
      },
    };
  }
  if (actionId === 'create_subscription_price') {
    const attrs: Record<string, unknown> = {
      startDate: args.start_date === undefined ? null : requiredArg(args, 'start_date'),
    };
    if (args.plan_type !== undefined) {
      const plan = requiredArg(args, 'plan_type');
      if (!['MONTHLY', 'UPFRONT'].includes(plan))
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Invalid subscription price plan type.', {
          retryable: false,
        });
      attrs.planType = plan;
    }
    return {
      method: 'POST',
      path: '/v1/subscriptionPrices',
      body: {
        data: {
          type: 'subscriptionPrices',
          attributes: attrs,
          relationships: {
            subscription: resource('subscriptions', requiredArg(args, 'subscription_id')),
            subscriptionPricePoint: resource('subscriptionPricePoints', requiredArg(args, 'price_point_id')),
          },
        },
      },
    };
  }

  if (actionId === 'create_app_store_version_phased_release')
    return {
      method: 'POST',
      path: '/v1/appStoreVersionPhasedReleases',
      body: {
        data: {
          type: 'appStoreVersionPhasedReleases',
          attributes: { phasedReleaseState: 'INACTIVE' },
          relationships: { appStoreVersion: resource('appStoreVersions', requiredArg(args, 'version_id')) },
        },
      },
    };
  if (actionId === 'update_app_store_version_phased_release') {
    const state = requiredArg(args, 'state');
    if (!['ACTIVE', 'PAUSED', 'COMPLETE'].includes(state))
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Phased release update state must be ACTIVE, PAUSED or COMPLETE.',
        { retryable: false },
      );
    const id = requiredArg(args, 'phased_release_id');
    return {
      method: 'PATCH',
      path: '/v1/appStoreVersionPhasedReleases/' + encodeURIComponent(id),
      body: { data: { type: 'appStoreVersionPhasedReleases', id, attributes: { phasedReleaseState: state } } },
    };
  }
  if (actionId === 'delete_app_store_version_phased_release')
    return {
      method: 'DELETE',
      path: '/v1/appStoreVersionPhasedReleases/' + encodeURIComponent(requiredArg(args, 'phased_release_id')),
    };

  if (actionId === 'set_app_store_version_build')
    return {
      method: 'PATCH',
      path: '/v1/appStoreVersions/' + encodeURIComponent(requiredArg(args, 'version_id')) + '/relationships/build',
      body: { data: { type: 'builds', id: requiredArg(args, 'build_id') } },
    };
  if (actionId === 'add_review_submission_item') {
    const type = requiredArg(args, 'item_type');
    if (
      !['appStoreVersions', 'inAppPurchaseVersions', 'subscriptionVersions', 'subscriptionGroupVersions'].includes(type)
    )
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Unsupported review submission item type.', {
        retryable: false,
      });
    return {
      method: 'POST',
      path: '/v1/reviewSubmissionItems',
      body: {
        data: {
          type: 'reviewSubmissionItems',
          relationships: {
            reviewSubmission: resource('reviewSubmissions', requiredArg(args, 'review_submission_id')),
            [type === 'appStoreVersions'
              ? 'appStoreVersion'
              : type === 'inAppPurchaseVersions'
                ? 'inAppPurchaseVersion'
                : type === 'subscriptionVersions'
                  ? 'subscriptionVersion'
                  : 'subscriptionGroupVersion']: resource(type, requiredArg(args, 'item_id')),
          },
        },
      },
    };
  }
  const extraWrite = buildAscExtraWriteRequest(actionId, args);
  if (extraWrite) return extraWrite;
  const growthWrite = buildAscGrowthWriteRequest(actionId, args, config);
  if (growthWrite) return growthWrite;
  if (actionId === 'update_app_store_review_detail') {
    const id = requiredArg(args, 'review_detail_id');
    const fields: Record<string, string> = {
      contact_first_name: 'contactFirstName',
      contact_last_name: 'contactLastName',
      contact_phone: 'contactPhone',
      contact_email: 'contactEmail',
      notes: 'notes',
      demo_account_required: 'demoAccountRequired',
    };
    const attrs: Record<string, unknown> = {};
    for (const [name, target] of Object.entries(fields)) if (args[name] !== undefined) attrs[target] = args[name];
    if (!Object.keys(attrs).length)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'No App Review fields to change.', {
        retryable: false,
      });
    return {
      method: 'PATCH',
      path: '/v1/appStoreReviewDetails/' + encodeURIComponent(id),
      body: { data: { type: 'appStoreReviewDetails', id, attributes: attrs } },
    };
  }
  if (actionId === 'delete_analytics_report_request')
    return {
      method: 'DELETE',
      path: '/v1/analyticsReportRequests/' + encodeURIComponent(requiredArg(args, 'report_request_id')),
    };
  if (actionId === 'create_custom_product_page') {
    const name = requiredArg(args, 'name');
    const locale = requiredArg(args, 'locale');
    const promotionalText = stringValue(args.promotional_text);
    if (promotionalText && promotionalText.length > 170) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'promotional_text must be 170 characters or fewer.',
        { retryable: false },
      );
    }
    const deepLink = stringValue(args.deep_link);
    const templateVersionId = stringValue(args.template_version_id);
    const versionInlineId = '${new-appCustomProductPageVersion-id}';
    const localizationInlineId = '${new-appCustomProductPageLocalization-id}';
    const relationships: Record<string, unknown> = {
      app: resource('apps', appId(args, config)),
      appCustomProductPageVersions: {
        data: [{ type: 'appCustomProductPageVersions', id: versionInlineId }],
      },
    };
    if (templateVersionId) {
      relationships.appStoreVersionTemplate = resource('appStoreVersions', templateVersionId);
    }
    const versionIncluded: Record<string, unknown> = {
      type: 'appCustomProductPageVersions',
      id: versionInlineId,
      ...(deepLink ? { attributes: { deepLink } } : {}),
      relationships: {
        appCustomProductPage: {},
        appCustomProductPageLocalizations: {
          data: [{ type: 'appCustomProductPageLocalizations', id: localizationInlineId }],
        },
      },
    };
    const localizationIncluded: Record<string, unknown> = {
      type: 'appCustomProductPageLocalizations',
      id: localizationInlineId,
      attributes: {
        locale,
        ...(promotionalText ? { promotionalText } : {}),
      },
    };
    return {
      method: 'POST',
      path: '/v1/appCustomProductPages',
      body: {
        data: {
          type: 'appCustomProductPages',
          attributes: { name },
          relationships,
        },
        included: [versionIncluded, localizationIncluded],
      },
    };
  }
  if (actionId === 'update_custom_product_page') {
    const id = requiredArg(args, 'custom_product_page_id');
    const attrs: Record<string, unknown> = {};
    if (args.name !== undefined) attrs.name = requiredArg(args, 'name');
    if (args.visible !== undefined) {
      if (typeof args.visible !== 'boolean') {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'visible must be a boolean.', {
          retryable: false,
        });
      }
      attrs.visible = args.visible;
    }
    if (!Object.keys(attrs).length) {
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'No custom product page fields to change.', {
        retryable: false,
      });
    }
    return {
      method: 'PATCH',
      path: '/v1/appCustomProductPages/' + encodeURIComponent(id),
      body: { data: { type: 'appCustomProductPages', id, attributes: attrs } },
    };
  }
  if (actionId === 'delete_custom_product_page') {
    return {
      method: 'DELETE',
      path: '/v1/appCustomProductPages/' + encodeURIComponent(requiredArg(args, 'custom_product_page_id')),
    };
  }
  if (actionId === 'create_custom_product_page_version') {
    const deepLink = stringValue(args.deep_link);
    return {
      method: 'POST',
      path: '/v1/appCustomProductPageVersions',
      body: {
        data: {
          type: 'appCustomProductPageVersions',
          ...(deepLink ? { attributes: { deepLink } } : {}),
          relationships: {
            appCustomProductPage: resource('appCustomProductPages', requiredArg(args, 'custom_product_page_id')),
          },
        },
      },
    };
  }
  if (actionId === 'update_custom_product_page_version') {
    const id = requiredArg(args, 'custom_product_page_version_id');
    return {
      method: 'PATCH',
      path: '/v1/appCustomProductPageVersions/' + encodeURIComponent(id),
      body: {
        data: {
          type: 'appCustomProductPageVersions',
          id,
          attributes: { deepLink: requiredArg(args, 'deep_link') },
        },
      },
    };
  }
  if (actionId === 'create_custom_product_page_localization') {
    const promotionalText = stringValue(args.promotional_text);
    if (promotionalText && promotionalText.length > 170) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'promotional_text must be 170 characters or fewer.',
        { retryable: false },
      );
    }
    return {
      method: 'POST',
      path: '/v1/appCustomProductPageLocalizations',
      body: {
        data: {
          type: 'appCustomProductPageLocalizations',
          attributes: {
            locale: requiredArg(args, 'locale'),
            ...(promotionalText ? { promotionalText } : {}),
          },
          relationships: {
            appCustomProductPageVersion: resource(
              'appCustomProductPageVersions',
              requiredArg(args, 'custom_product_page_version_id'),
            ),
          },
        },
      },
    };
  }
  if (actionId === 'update_custom_product_page_localization') {
    const id = requiredArg(args, 'localization_id');
    const promotionalText = requiredArg(args, 'promotional_text');
    if (promotionalText.length > 170) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'promotional_text must be 170 characters or fewer.',
        { retryable: false },
      );
    }
    return {
      method: 'PATCH',
      path: '/v1/appCustomProductPageLocalizations/' + encodeURIComponent(id),
      body: {
        data: {
          type: 'appCustomProductPageLocalizations',
          id,
          attributes: { promotionalText },
        },
      },
    };
  }
  if (actionId === 'delete_custom_product_page_localization') {
    return {
      method: 'DELETE',
      path: '/v1/appCustomProductPageLocalizations/' + encodeURIComponent(requiredArg(args, 'localization_id')),
    };
  }
  if (
    actionId === 'add_custom_product_page_search_keywords' ||
    actionId === 'remove_custom_product_page_search_keywords'
  ) {
    const localizationId = requiredArg(args, 'localization_id');
    const rawKeywords = args.keywords;
    if (!Array.isArray(rawKeywords) || rawKeywords.length === 0) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'keywords must be a non-empty array of strings.',
        { retryable: false },
      );
    }
    const keywords = rawKeywords
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item.length > 0);
    if (keywords.length !== rawKeywords.length) {
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Each keyword must be a non-empty string.', {
        retryable: false,
      });
    }
    return {
      method: actionId === 'add_custom_product_page_search_keywords' ? 'POST' : 'DELETE',
      path: `/v1/appCustomProductPageLocalizations/${encodeURIComponent(localizationId)}/relationships/searchKeywords`,
      body: {
        data: keywords.map((keyword) => ({ type: 'appKeywords', id: keyword })),
      },
    };
  }
  if (actionId === 'request_analytics_report') {
    const accessType = requiredArg(args, 'access_type');
    if (!['ONGOING', 'ONE_TIME_SNAPSHOT'].includes(accessType))
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'access_type must be ONGOING or ONE_TIME_SNAPSHOT.',
        { retryable: false },
      );
    return {
      method: 'POST',
      path: '/v1/analyticsReportRequests',
      body: {
        data: {
          type: 'analyticsReportRequests',
          attributes: { accessType },
          relationships: { app: resource('apps', appId(args, config)) },
        },
      },
    };
  }
  if (actionId === 'create_in_app_purchase') {
    const kind = requiredArg(args, 'purchase_type');
    if (!['CONSUMABLE', 'NON_CONSUMABLE', 'NON_RENEWING_SUBSCRIPTION'].includes(kind))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Invalid in-app purchase type.', {
        retryable: false,
      });
    return {
      method: 'POST',
      path: '/v2/inAppPurchases',
      body: {
        data: {
          type: 'inAppPurchases',
          attributes: {
            name: requiredArg(args, 'name'),
            productId: requiredArg(args, 'product_id'),
            inAppPurchaseType: kind,
          },
          relationships: { app: resource('apps', appId(args, config)) },
        },
      },
    };
  }
  if (actionId === 'update_in_app_purchase') {
    const id = requiredArg(args, 'purchase_id');
    const attrs: Record<string, unknown> = {};
    if (args.name !== undefined) attrs.name = args.name;
    if (args.review_note !== undefined) attrs.reviewNote = args.review_note;
    if (args.family_sharable !== undefined) attrs.familySharable = args.family_sharable;
    if (!Object.keys(attrs).length)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'No purchase fields to change.', {
        retryable: false,
      });
    return {
      method: 'PATCH',
      path: '/v2/inAppPurchases/' + encodeURIComponent(id),
      body: { data: { type: 'inAppPurchases', id, attributes: attrs } },
    };
  }
  if (actionId === 'create_customer_review_response')
    return {
      method: 'POST',
      path: '/v1/customerReviewResponses',
      body: {
        data: {
          type: 'customerReviewResponses',
          attributes: { responseBody: requiredArg(args, 'response_body') },
          relationships: { review: resource('customerReviews', requiredArg(args, 'review_id')) },
        },
      },
    };
  return undefined;
}
