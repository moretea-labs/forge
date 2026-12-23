import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  buildAppStoreConnectPluginManifest,
  executeAppStoreConnectPluginAction,
} from '../../src/runtime/plugins/app-store-connect-adapter';
import { validatePluginManifestConformance } from '../../src/runtime/plugins/contract-conformance';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function createRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'forge-asc-growth-'));
  tempDirs.push(dir);
  return dir;
}

function actionInput(
  repoRoot: string,
  actionId: string,
  args: Record<string, unknown>,
  controllerHome = join(repoRoot, '.controller'),
) {
  return {
    repoId: 'repo_test',
    repoRoot,
    controllerHome,
    pluginId: 'app_store_connect',
    actionId,
    args,
    requestId: `req-${actionId}`,
    origin: { surface: 'system', actor: 'test', correlationId: `req-${actionId}` } as const,
  };
}

describe('App Store Connect growth actions (introductory offers, promoted purchases, in-app events)', () => {
  test('manifest advertises all growth read/write actions with exact scopes and confirmation gates', async () => {
    const repoRoot = createRoot();
    const controllerHome = join(repoRoot, '.controller');
    await executeAppStoreConnectPluginAction(
      actionInput(repoRoot, 'configure', { enabled: true, provider: 'mock' }, controllerHome),
    );
    const manifest = buildAppStoreConnectPluginManifest(1, undefined, repoRoot, {
      repoId: 'repo_test',
      repoRoot,
      controllerHome,
      controllerScoped: false,
    });
    expect(validatePluginManifestConformance(manifest).ok).toBe(true);

    expect(manifest.actions.find((a) => a.actionId === 'list_promoted_purchases')).toMatchObject({
      readOnly: true,
      confirmation: 'none',
      scopes: ['appstoreconnect.commerce.read'],
    });
    expect(manifest.actions.find((a) => a.actionId === 'list_in_app_event_localizations')).toMatchObject({
      readOnly: true,
      confirmation: 'none',
      scopes: ['appstoreconnect.analytics.read'],
    });
    expect(manifest.actions.find((a) => a.actionId === 'create_subscription_introductory_offer')).toMatchObject({
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'strong_confirmation',
      requiredConfirmationText: 'create-subscription-introductory-offer',
      scopes: ['appstoreconnect.commerce.write'],
    });
    expect(manifest.actions.find((a) => a.actionId === 'create_promoted_purchase')).toMatchObject({
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'strong_confirmation',
      requiredConfirmationText: 'create-promoted-purchase',
      scopes: ['appstoreconnect.commerce.write'],
    });
    expect(manifest.actions.find((a) => a.actionId === 'create_in_app_event')).toMatchObject({
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'strong_confirmation',
      requiredConfirmationText: 'create-in-app-event',
      scopes: ['appstoreconnect.analytics.write'],
    });
    expect(manifest.actions.find((a) => a.actionId === 'create_in_app_event_localization')).toMatchObject({
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      scopes: ['appstoreconnect.analytics.write'],
    });
  });

  test('builds official Apple JSON:API payloads for introductory offers, promoted purchases, and in-app events', async () => {
    const repoRoot = createRoot();
    const controllerHome = join(repoRoot, '.controller');
    await executeAppStoreConnectPluginAction(
      actionInput(
        repoRoot,
        'configure',
        { enabled: true, provider: 'mock', default_app_id: '6771288893' },
        controllerHome,
      ),
    );

    const introOffer = (await executeAppStoreConnectPluginAction(
      actionInput(
        repoRoot,
        'create_subscription_introductory_offer',
        {
          subscription_id: '6771295062',
          duration: 'ONE_WEEK',
          offer_mode: 'FREE_TRIAL',
          number_of_periods: 1,
          territory: 'CHN',
          dry_run: true,
        },
        controllerHome,
      ),
    )) as { dryRun: boolean; request: { method: string; path: string; body: Record<string, unknown> } };
    expect(introOffer.dryRun).toBe(true);
    expect(introOffer.request.method).toBe('POST');
    expect(introOffer.request.path).toBe('/v1/subscriptionIntroductoryOffers');
    expect(introOffer.request.body).toEqual({
      data: {
        type: 'subscriptionIntroductoryOffers',
        attributes: {
          duration: 'ONE_WEEK',
          offerMode: 'FREE_TRIAL',
          numberOfPeriods: 1,
        },
        relationships: {
          subscription: { data: { type: 'subscriptions', id: '6771295062' } },
          territory: { data: { type: 'territories', id: 'CHN' } },
        },
      },
    });

    const promoted = (await executeAppStoreConnectPluginAction(
      actionInput(
        repoRoot,
        'create_promoted_purchase',
        {
          subscription_id: '6771295062',
          visible_for_all_users: true,
          enabled: true,
          dry_run: true,
        },
        controllerHome,
      ),
    )) as { request: { method: string; path: string; body: Record<string, unknown> } };
    expect(promoted.request.method).toBe('POST');
    expect(promoted.request.path).toBe('/v1/promotedPurchases');
    expect(promoted.request.body).toEqual({
      data: {
        type: 'promotedPurchases',
        attributes: { visibleForAllUsers: true, enabled: true },
        relationships: {
          app: { data: { type: 'apps', id: '6771288893' } },
          subscription: { data: { type: 'subscriptions', id: '6771295062' } },
        },
      },
    });

    const eventRes = (await executeAppStoreConnectPluginAction(
      actionInput(
        repoRoot,
        'create_in_app_event',
        {
          reference_name: 'SBB Launch 7D Free Trial',
          badge: 'SPECIAL_EVENT',
          deep_link: 'shenbaobao://membership',
          purchase_requirement: 'NO_COST_ASSOCIATED',
          primary_locale: 'zh-Hans',
          priority: 'HIGH',
          purpose: 'ATTRACT_NEW_USERS',
          dry_run: true,
        },
        controllerHome,
      ),
    )) as { request: { method: string; path: string; body: Record<string, unknown> } };
    expect(eventRes.request.method).toBe('POST');
    expect(eventRes.request.path).toBe('/v1/appEvents');
    expect(eventRes.request.body).toEqual({
      data: {
        type: 'appEvents',
        attributes: {
          referenceName: 'SBB Launch 7D Free Trial',
          badge: 'SPECIAL_EVENT',
          deepLink: 'shenbaobao://membership',
          purchaseRequirement: 'NO_COST_ASSOCIATED',
          primaryLocale: 'zh-Hans',
          priority: 'HIGH',
          purpose: 'ATTRACT_NEW_USERS',
        },
        relationships: {
          app: { data: { type: 'apps', id: '6771288893' } },
        },
      },
    });

    const eventLoc = (await executeAppStoreConnectPluginAction(
      actionInput(
        repoRoot,
        'create_in_app_event_localization',
        {
          app_event_id: 'evt-1',
          locale: 'zh-Hans',
          name: '新版本上线 · 7天免费试用',
          short_description: '开启专业版图表与健康报告导出，零领码直接试用',
          long_description: '新用户首次开通专业版自动享7天免费试用，随时可在系统订阅管理中取消。',
          dry_run: true,
        },
        controllerHome,
      ),
    )) as { request: { method: string; path: string; body: Record<string, unknown> } };
    expect(eventLoc.request.method).toBe('POST');
    expect(eventLoc.request.path).toBe('/v1/appEventLocalizations');
  });

  test('validates Apple schema constraints strictly before sending requests', async () => {
    const repoRoot = createRoot();
    const controllerHome = join(repoRoot, '.controller');
    await executeAppStoreConnectPluginAction(
      actionInput(
        repoRoot,
        'configure',
        { enabled: true, provider: 'mock', default_app_id: '6771288893' },
        controllerHome,
      ),
    );

    await expect(
      executeAppStoreConnectPluginAction(
        actionInput(
          repoRoot,
          'create_subscription_introductory_offer',
          {
            subscription_id: '6771295062',
            duration: 'ONE_WEEK',
            offer_mode: 'PAY_AS_YOU_GO',
            number_of_periods: 1,
            territory: 'CHN',
          },
          controllerHome,
        ),
      ),
    ).rejects.toThrow('price_point_id is required');

    await expect(
      executeAppStoreConnectPluginAction(
        actionInput(
          repoRoot,
          'create_subscription_introductory_offer',
          {
            subscription_id: '6771295062',
            duration: 'ONE_WEEK',
            offer_mode: 'FREE_TRIAL',
            number_of_periods: 1,
          },
          controllerHome,
        ),
      ),
    ).rejects.toThrow('territory is required');

    await expect(
      executeAppStoreConnectPluginAction(
        actionInput(
          repoRoot,
          'create_promoted_purchase',
          { subscription_id: '6771295062', purchase_id: 'iap-1' },
          controllerHome,
        ),
      ),
    ).rejects.toThrow('Provide exactly one of subscription_id or purchase_id');

    await expect(
      executeAppStoreConnectPluginAction(
        actionInput(
          repoRoot,
          'create_in_app_event_localization',
          {
            app_event_id: 'evt-1',
            locale: 'en-US',
            name: 'This title is definitely longer than thirty characters',
          },
          controllerHome,
        ),
      ),
    ).rejects.toThrow('30 characters or fewer');
  });
});
