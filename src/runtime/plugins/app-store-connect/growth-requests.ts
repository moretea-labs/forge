import { AssistantPluginError } from '../errors';
import { type AppStoreConnectPluginConfig, appId, requiredArg, stringValue } from './config-and-auth';

const VALID_INTRO_OFFER_DURATIONS = [
  'THREE_DAYS',
  'ONE_WEEK',
  'TWO_WEEKS',
  'ONE_MONTH',
  'TWO_MONTHS',
  'THREE_MONTHS',
  'SIX_MONTHS',
  'ONE_YEAR',
] as const;

const VALID_IN_APP_EVENT_BADGES = [
  'LIVE_EVENT',
  'PREMIERE',
  'CHALLENGE',
  'COMPETITION',
  'NEW_SEASON',
  'MAJOR_UPDATE',
  'SPECIAL_EVENT',
] as const;

const VALID_PURCHASE_REQUIREMENTS = [
  'NO_COST_ASSOCIATED',
  'IN_APP_PURCHASE',
  'SUBSCRIPTION',
  'IN_APP_PURCHASE_AND_SUBSCRIPTION',
  'IN_APP_PURCHASE_OR_SUBSCRIPTION',
] as const;

const VALID_IN_APP_EVENT_PURPOSES = [
  'APPROPRIATE_FOR_ALL_USERS',
  'ATTRACT_NEW_USERS',
  'KEEP_ACTIVE_USERS_INFORMED',
  'BRING_BACK_LAPSED_USERS',
] as const;

function resource(type: string, id: string) {
  return { data: { type, id } };
}

export function buildAscGrowthWriteRequest(
  actionId: string,
  args: Record<string, unknown>,
  config: AppStoreConnectPluginConfig,
): { path: string; method: 'POST' | 'PATCH' | 'DELETE'; body?: unknown } | undefined {
  if (actionId === 'create_subscription_introductory_offer') {
    const duration = requiredArg(args, 'duration');
    if (!(VALID_INTRO_OFFER_DURATIONS as readonly string[]).includes(duration)) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        `duration must be one of ${VALID_INTRO_OFFER_DURATIONS.join(', ')}.`,
        { retryable: false },
      );
    }
    const offerMode = requiredArg(args, 'offer_mode');
    if (!['FREE_TRIAL', 'PAY_AS_YOU_GO', 'PAY_UP_FRONT'].includes(offerMode)) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'offer_mode must be FREE_TRIAL, PAY_AS_YOU_GO, or PAY_UP_FRONT.',
        { retryable: false },
      );
    }
    const periods = args.number_of_periods;
    if (typeof periods !== 'number' || !Number.isInteger(periods) || periods < 1 || periods > 12) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'number_of_periods must be an integer between 1 and 12.',
        { retryable: false },
      );
    }
    const attrs: Record<string, unknown> = {
      duration,
      offerMode,
      numberOfPeriods: periods,
    };
    const startDate = stringValue(args.start_date);
    if (startDate !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'start_date must be YYYY-MM-DD.', {
          retryable: false,
        });
      }
      attrs.startDate = startDate;
    }
    const endDate = stringValue(args.end_date);
    if (endDate !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'end_date must be YYYY-MM-DD.', {
          retryable: false,
        });
      }
      attrs.endDate = endDate;
    }
    const relationships: Record<string, unknown> = {
      subscription: resource('subscriptions', requiredArg(args, 'subscription_id')),
    };
    const territory = requiredArg(args, 'territory');
    if (!/^[A-Z]{3}$/.test(territory)) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'territory must be an Apple three-letter territory code.',
        { retryable: false },
      );
    }
    relationships.territory = resource('territories', territory);
    const pricePointId = stringValue(args.price_point_id);
    if (offerMode !== 'FREE_TRIAL' && !pricePointId) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'price_point_id is required when offer_mode is PAY_AS_YOU_GO or PAY_UP_FRONT.',
        { retryable: false },
      );
    }
    if (pricePointId) {
      relationships.subscriptionPricePoint = resource('subscriptionPricePoints', pricePointId);
    }
    return {
      method: 'POST',
      path: '/v1/subscriptionIntroductoryOffers',
      body: {
        data: {
          type: 'subscriptionIntroductoryOffers',
          attributes: attrs,
          relationships,
        },
      },
    };
  }
  if (actionId === 'delete_subscription_introductory_offer') {
    return {
      method: 'DELETE',
      path: '/v1/subscriptionIntroductoryOffers/' + encodeURIComponent(requiredArg(args, 'introductory_offer_id')),
    };
  }
  if (actionId === 'create_promoted_purchase') {
    const subscriptionId = stringValue(args.subscription_id);
    const purchaseId = stringValue(args.purchase_id);
    if ((subscriptionId && purchaseId) || (!subscriptionId && !purchaseId)) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Provide exactly one of subscription_id or purchase_id.',
        { retryable: false },
      );
    }
    const attrs: Record<string, unknown> = {
      visibleForAllUsers: args.visible_for_all_users === undefined ? true : Boolean(args.visible_for_all_users),
    };
    if (args.enabled !== undefined) {
      if (typeof args.enabled !== 'boolean') {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'enabled must be a boolean.', {
          retryable: false,
        });
      }
      attrs.enabled = args.enabled;
    }
    const relationships: Record<string, unknown> = {
      app: resource('apps', appId(args, config)),
      ...(subscriptionId
        ? { subscription: resource('subscriptions', subscriptionId) }
        : { inAppPurchaseV2: resource('inAppPurchases', purchaseId!) }),
    };
    return {
      method: 'POST',
      path: '/v1/promotedPurchases',
      body: {
        data: {
          type: 'promotedPurchases',
          attributes: attrs,
          relationships,
        },
      },
    };
  }
  if (actionId === 'update_promoted_purchase') {
    const id = requiredArg(args, 'promoted_purchase_id');
    const attrs: Record<string, unknown> = {};
    if (args.visible_for_all_users !== undefined) {
      if (typeof args.visible_for_all_users !== 'boolean') {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'visible_for_all_users must be a boolean.', {
          retryable: false,
        });
      }
      attrs.visibleForAllUsers = args.visible_for_all_users;
    }
    if (args.enabled !== undefined) {
      if (typeof args.enabled !== 'boolean') {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'enabled must be a boolean.', {
          retryable: false,
        });
      }
      attrs.enabled = args.enabled;
    }
    if (!Object.keys(attrs).length) {
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'No promoted purchase fields to change.', {
        retryable: false,
      });
    }
    return {
      method: 'PATCH',
      path: '/v1/promotedPurchases/' + encodeURIComponent(id),
      body: { data: { type: 'promotedPurchases', id, attributes: attrs } },
    };
  }
  if (actionId === 'delete_promoted_purchase') {
    return {
      method: 'DELETE',
      path: '/v1/promotedPurchases/' + encodeURIComponent(requiredArg(args, 'promoted_purchase_id')),
    };
  }
  if (actionId === 'create_in_app_event' || actionId === 'update_in_app_event') {
    const isCreate = actionId === 'create_in_app_event';
    const id = isCreate ? undefined : requiredArg(args, 'app_event_id');
    const attrs: Record<string, unknown> = {};
    const referenceName = stringValue(args.reference_name);
    if (referenceName !== undefined) attrs.referenceName = referenceName;
    const badge = stringValue(args.badge);
    if (badge !== undefined) {
      if (!(VALID_IN_APP_EVENT_BADGES as readonly string[]).includes(badge)) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          `badge must be one of ${VALID_IN_APP_EVENT_BADGES.join(', ')}.`,
          { retryable: false },
        );
      }
      attrs.badge = badge;
    }
    const deepLink = stringValue(args.deep_link);
    if (deepLink !== undefined) attrs.deepLink = deepLink;
    const purchaseRequirement = stringValue(args.purchase_requirement);
    if (purchaseRequirement !== undefined) {
      if (!(VALID_PURCHASE_REQUIREMENTS as readonly string[]).includes(purchaseRequirement)) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          `purchase_requirement must be one of ${VALID_PURCHASE_REQUIREMENTS.join(', ')}.`,
          { retryable: false },
        );
      }
      attrs.purchaseRequirement = purchaseRequirement;
    }
    const primaryLocale = stringValue(args.primary_locale);
    if (primaryLocale !== undefined) attrs.primaryLocale = primaryLocale;
    const priority = stringValue(args.priority);
    if (priority !== undefined) {
      if (!['HIGH', 'NORMAL'].includes(priority)) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'priority must be HIGH or NORMAL.', {
          retryable: false,
        });
      }
      attrs.priority = priority;
    }
    const purpose = stringValue(args.purpose);
    if (purpose !== undefined) {
      if (!(VALID_IN_APP_EVENT_PURPOSES as readonly string[]).includes(purpose)) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          `purpose must be one of ${VALID_IN_APP_EVENT_PURPOSES.join(', ')}.`,
          { retryable: false },
        );
      }
      attrs.purpose = purpose;
    }
    if (!isCreate && !Object.keys(attrs).length) {
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'No in-app event fields to change.', {
        retryable: false,
      });
    }
    if (isCreate) {
      attrs.referenceName = requiredArg(args, 'reference_name');
      return {
        method: 'POST',
        path: '/v1/appEvents',
        body: {
          data: {
            type: 'appEvents',
            attributes: attrs,
            relationships: { app: resource('apps', appId(args, config)) },
          },
        },
      };
    }
    return {
      method: 'PATCH',
      path: '/v1/appEvents/' + encodeURIComponent(id!),
      body: { data: { type: 'appEvents', id, attributes: attrs } },
    };
  }
  if (actionId === 'delete_in_app_event') {
    return {
      method: 'DELETE',
      path: '/v1/appEvents/' + encodeURIComponent(requiredArg(args, 'app_event_id')),
    };
  }
  if (actionId === 'create_in_app_event_localization' || actionId === 'update_in_app_event_localization') {
    const isCreate = actionId === 'create_in_app_event_localization';
    const attrs: Record<string, unknown> = {};
    const name = stringValue(args.name);
    if (name !== undefined) {
      if (name.length > 30) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'In-app event name must be 30 characters or fewer.',
          { retryable: false },
        );
      }
      attrs.name = name;
    }
    const shortDescription = stringValue(args.short_description);
    if (shortDescription !== undefined) {
      if (shortDescription.length > 50) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'In-app event short_description must be 50 characters or fewer.',
          { retryable: false },
        );
      }
      attrs.shortDescription = shortDescription;
    }
    const longDescription = stringValue(args.long_description);
    if (longDescription !== undefined) {
      if (longDescription.length > 120) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'In-app event long_description must be 120 characters or fewer.',
          { retryable: false },
        );
      }
      attrs.longDescription = longDescription;
    }
    if (isCreate) {
      attrs.locale = requiredArg(args, 'locale');
      attrs.name = requiredArg(args, 'name');
      return {
        method: 'POST',
        path: '/v1/appEventLocalizations',
        body: {
          data: {
            type: 'appEventLocalizations',
            attributes: attrs,
            relationships: { appEvent: resource('appEvents', requiredArg(args, 'app_event_id')) },
          },
        },
      };
    }
    const id = requiredArg(args, 'localization_id');
    if (!Object.keys(attrs).length) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'No in-app event localization fields to change.',
        { retryable: false },
      );
    }
    return {
      method: 'PATCH',
      path: '/v1/appEventLocalizations/' + encodeURIComponent(id),
      body: { data: { type: 'appEventLocalizations', id, attributes: attrs } },
    };
  }
  return undefined;
}
