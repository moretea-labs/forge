import { afterEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  buildAppStoreConnectPluginManifest,
  executeAppStoreConnectPluginAction,
} from '../../src/runtime/plugins/app-store-connect-adapter';
import { summarizeAscAnalytics } from '../../src/runtime/plugins/app-store-connect-workflows';
import { validatePluginManifestConformance } from '../../src/runtime/plugins/contract-conformance';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function createRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'forge-asc-extras-'));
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

async function configureLive(repoRoot: string) {
  const keyPath = join(repoRoot, 'asc.p8');
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  await executeAppStoreConnectPluginAction(
    actionInput(repoRoot, 'configure', {
      enabled: true,
      provider: 'app-store-connect-api',
      issuer_id: 'issuer-1',
      key_id: 'KEY1234567',
      private_key_path: keyPath,
      default_app_id: 'app-1',
    }),
  );
}

describe('App Store Connect release, localization, and screenshot-delete extras (v1.15.0)', () => {
  test('manifest advertises all 6 new actions with exact confirmation gates and passes conformance', async () => {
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
    expect(manifest.pluginVersion).toBe('1.16.0');
    expect(validatePluginManifestConformance(manifest).ok).toBe(true);

    expect(manifest.actions.find((a) => a.actionId === 'delete_app_screenshot')).toMatchObject({
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'strong_confirmation',
      requiredConfirmationText: 'delete-app-screenshot',
      scopes: ['appstoreconnect.screenshots.write'],
    });
    expect(manifest.actions.find((a) => a.actionId === 'release_app_store_version')).toMatchObject({
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'strong_confirmation',
      requiredConfirmationText: 'release-app-store-version',
      scopes: ['appstoreconnect.release.write'],
    });
    expect(manifest.actions.find((a) => a.actionId === 'cancel_review_submission')).toMatchObject({
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'strong_confirmation',
      requiredConfirmationText: 'cancel-review-submission',
      scopes: ['appstoreconnect.release.write'],
    });
    expect(manifest.actions.find((a) => a.actionId === 'delete_review_submission_item')).toMatchObject({
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'strong_confirmation',
      requiredConfirmationText: 'delete-review-submission-item',
      scopes: ['appstoreconnect.release.write'],
    });
    expect(manifest.actions.find((a) => a.actionId === 'create_app_store_version_localization')).toMatchObject({
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      scopes: ['appstoreconnect.metadata.write'],
    });
    expect(manifest.actions.find((a) => a.actionId === 'create_app_info_localization')).toMatchObject({
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      scopes: ['appstoreconnect.metadata.write'],
    });
  });

  test('localization creation, manual release, and review cancellation build official Apple JSON:API requests', async () => {
    const repoRoot = createRoot();
    await configureLive(repoRoot);
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return Response.json({ data: { id: 'res-1' } });
    }) as typeof fetch;

    try {
      const dryLoc = await executeAppStoreConnectPluginAction(
        actionInput(repoRoot, 'create_app_store_version_localization', {
          version_id: 'ver-1',
          locale: 'ja',
          description: '説明文',
          keywords: 'メモ,ノート',
          whats_new: '新機能',
          dry_run: true,
        }),
      );
      expect(dryLoc).toEqual({
        dryRun: true,
        request: {
          method: 'POST',
          path: '/v1/appStoreVersionLocalizations',
          body: {
            data: {
              type: 'appStoreVersionLocalizations',
              attributes: {
                locale: 'ja',
                description: '説明文',
                keywords: 'メモ,ノート',
                whatsNew: '新機能',
              },
              relationships: {
                appStoreVersion: { data: { type: 'appStoreVersions', id: 'ver-1' } },
              },
            },
          },
        },
      });
      expect(calls).toHaveLength(0);

      await executeAppStoreConnectPluginAction(
        actionInput(repoRoot, 'create_app_info_localization', {
          app_info_id: 'info-1',
          locale: 'zh-Hans',
          name: '测试应用',
          subtitle: '简洁副标题',
          privacy_policy_url: 'https://example.com/privacy',
        }),
      );
      await executeAppStoreConnectPluginAction(
        actionInput(repoRoot, 'release_app_store_version', { version_id: 'ver-1' }),
      );
      await executeAppStoreConnectPluginAction(
        actionInput(repoRoot, 'cancel_review_submission', { review_submission_id: 'sub-1' }),
      );
      await executeAppStoreConnectPluginAction(
        actionInput(repoRoot, 'delete_review_submission_item', { item_id: 'item-1' }),
      );

      expect(calls).toEqual([
        {
          url: 'https://api.appstoreconnect.apple.com/v1/appInfoLocalizations',
          method: 'POST',
          body: {
            data: {
              type: 'appInfoLocalizations',
              attributes: {
                locale: 'zh-Hans',
                name: '测试应用',
                subtitle: '简洁副标题',
                privacyPolicyUrl: 'https://example.com/privacy',
              },
              relationships: { appInfo: { data: { type: 'appInfos', id: 'info-1' } } },
            },
          },
        },
        {
          url: 'https://api.appstoreconnect.apple.com/v1/appStoreVersionReleaseRequests',
          method: 'POST',
          body: {
            data: {
              type: 'appStoreVersionReleaseRequests',
              relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: 'ver-1' } } },
            },
          },
        },
        {
          url: 'https://api.appstoreconnect.apple.com/v1/reviewSubmissions/sub-1',
          method: 'PATCH',
          body: {
            data: {
              type: 'reviewSubmissions',
              id: 'sub-1',
              attributes: { canceled: true },
            },
          },
        },
        {
          url: 'https://api.appstoreconnect.apple.com/v1/reviewSubmissionItems/item-1',
          method: 'DELETE',
          body: undefined,
        },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('delete_app_screenshot verifies editable version and set membership, honors dry_run, and deletes via Apple API', async () => {
    const repoRoot = createRoot();
    await configureLive(repoRoot);
    const deleteCalls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (init?.method === 'DELETE') {
        deleteCalls.push(target);
        return new Response(null, { status: 204 });
      }
      if (target.includes('/v1/apps/app-1/appStoreVersions')) {
        return Response.json({
          data: [
            { id: 'ver-edit', attributes: { platform: 'IOS', appStoreState: 'PREPARE_FOR_SUBMISSION' } },
            { id: 'ver-waiting', attributes: { platform: 'IOS', appStoreState: 'WAITING_FOR_REVIEW' } },
          ],
        });
      }
      if (target.includes('/v1/appStoreVersions/ver-edit/appStoreVersionLocalizations')) {
        return Response.json({ data: [{ id: 'loc-en', attributes: { locale: 'en-US' } }] });
      }
      if (target.includes('/v1/appStoreVersionLocalizations/loc-en/appScreenshotSets')) {
        return Response.json({ data: [{ id: 'set-67', attributes: { screenshotDisplayType: 'APP_IPHONE_67' } }] });
      }
      if (target.includes('/v1/appScreenshotSets/set-67/appScreenshots')) {
        return Response.json({ data: [{ id: 'shot-1', attributes: { fileName: '1.png' } }] });
      }
      throw new Error(`Unexpected URL: ${target}`);
    }) as typeof fetch;

    try {
      await expect(
        executeAppStoreConnectPluginAction(
          actionInput(repoRoot, 'delete_app_screenshot', {
            app_id: 'app-1',
            version_id: 'ver-waiting',
            localization_id: 'loc-en',
            locale: 'en-US',
            display_type: 'APP_IPHONE_67',
            screenshot_id: 'shot-1',
          }),
        ),
      ).rejects.toThrow('Screenshot target must be an editable iOS version of the specified App.');

      await expect(
        executeAppStoreConnectPluginAction(
          actionInput(repoRoot, 'delete_app_screenshot', {
            app_id: 'app-1',
            version_id: 'ver-edit',
            localization_id: 'loc-en',
            locale: 'en-US',
            display_type: 'APP_IPHONE_67',
            screenshot_id: 'shot-other',
          }),
        ),
      ).rejects.toThrow('Screenshot ID does not belong to the verified screenshot set.');

      const dry = await executeAppStoreConnectPluginAction(
        actionInput(repoRoot, 'delete_app_screenshot', {
          app_id: 'app-1',
          version_id: 'ver-edit',
          localization_id: 'loc-en',
          locale: 'en-US',
          display_type: 'APP_IPHONE_67',
          screenshot_id: 'shot-1',
          dry_run: true,
        }),
      );
      expect(dry).toEqual({
        dryRun: true,
        request: { method: 'DELETE', path: '/v1/appScreenshots/shot-1' },
        setId: 'set-67',
        screenshotId: 'shot-1',
      });
      expect(deleteCalls).toHaveLength(0);

      const deleted = await executeAppStoreConnectPluginAction(
        actionInput(repoRoot, 'delete_app_screenshot', {
          app_id: 'app-1',
          version_id: 'ver-edit',
          localization_id: 'loc-en',
          locale: 'en-US',
          display_type: 'APP_IPHONE_67',
          screenshot_id: 'shot-1',
        }),
      );
      expect(deleted).toEqual({ deleted: true, setId: 'set-67', screenshotId: 'shot-1' });
      expect(deleteCalls).toEqual(['https://api.appstoreconnect.apple.com/v1/appScreenshots/shot-1']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('delete_app_screenshot rejects mock mode explicitly', async () => {
    const repoRoot = createRoot();
    await executeAppStoreConnectPluginAction(actionInput(repoRoot, 'configure', { enabled: true, provider: 'mock' }));
    await expect(
      executeAppStoreConnectPluginAction(
        actionInput(repoRoot, 'delete_app_screenshot', {
          app_id: 'app-1',
          version_id: 'ver-1',
          localization_id: 'loc-1',
          locale: 'en-US',
          display_type: 'APP_IPHONE_67',
          screenshot_id: 'shot-1',
        }),
      ),
    ).rejects.toThrow('Mock mode cannot perform screenshot deletion.');
  });

  test('summarize_asc_analytics composes versions, analytics, reviews, and sales rollups strictly over atomic reads', async () => {
    const report = await summarizeAscAnalytics(
      async (actionId) => {
        if (actionId === 'list_app_store_versions') {
          return {
            data: [
              { id: 'ver-2', attributes: { versionString: '1.2.0', platform: 'IOS', appStoreState: 'READY_FOR_SALE' } },
            ],
          };
        }
        if (actionId === 'list_analytics_report_requests') {
          return {
            data: [{ id: 'req-ongoing', attributes: { accessType: 'ONGOING' } }],
          };
        }
        if (actionId === 'list_analytics_reports') {
          return {
            data: [{ id: 'rep-usage', attributes: { name: 'App Sessions', category: 'APP_USAGE' } }],
          };
        }
        if (actionId === 'list_analytics_report_instances') {
          return {
            data: [{ id: 'inst-1', attributes: { granularity: 'DAILY', processingDate: '2026-12-12' } }],
          };
        }
        if (actionId === 'summarize_analytics_instance') {
          return { instanceId: 'inst-1', complete: true, groups: [{ key: 'US', total: 42 }] };
        }
        if (actionId === 'list_customer_reviews') {
          return {
            data: [
              { id: 'r1', attributes: { rating: 5 } },
              { id: 'r2', attributes: { rating: 4 } },
              { id: 'r3', attributes: { rating: 2 } },
            ],
          };
        }
        if (actionId === 'read_sales_report') {
          return {
            columns: ['Product Type Identifier', 'Country Code', 'Units', 'Developer Proceeds'],
            rows: [
              ['1F', 'US', '10', '0.00'],
              ['IA9', 'US', '3', '14.97'],
              ['IA9', 'JP', '2', '9.98'],
            ],
            totalRows: 3,
            truncated: false,
          };
        }
        throw new Error(`Unexpected atomic action: ${actionId}`);
      },
      {
        appId: 'app-1',
        category: 'APP_USAGE',
        groupBy: 'Territory',
        vendorNumber: '88001234',
        reportDate: '2026-12-12',
      },
    );

    expect(report.ok).toBe(true);
    expect(report.versions).toHaveLength(1);
    expect(report.analytics.selectedRequestId).toBe('req-ongoing');
    expect(report.analytics.selectedReportId).toBe('rep-usage');
    expect(report.analytics.aggregatedInstance).toEqual({
      instanceId: 'inst-1',
      complete: true,
      groups: [{ key: 'US', total: 42 }],
    });
    expect(report.reviews).toEqual({
      reviewCount: 3,
      averageRating: 3.67,
      lowRatingCount: 1,
      ratingDistribution: { '1': 0, '2': 1, '3': 0, '4': 1, '5': 1 },
    });
    expect(report.sales).toEqual({
      reportDate: '2026-12-12',
      vendorNumber: '88001234',
      totalRows: 3,
      truncated: false,
      totalUnits: 15,
      totalDeveloperProceeds: 24.95,
      byProductType: {
        '1F': { rows: 1, units: 10 },
        IA9: { rows: 2, units: 5 },
      },
      byCountry: {
        US: { rows: 2, units: 13 },
        JP: { rows: 1, units: 2 },
      },
      columns: ['Product Type Identifier', 'Country Code', 'Units', 'Developer Proceeds'],
    });
    expect(report.warnings).toEqual([]);
    expect(report.atomicActionsInvoked).toEqual([
      'list_app_store_versions',
      'list_analytics_report_requests',
      'list_analytics_reports',
      'list_analytics_report_instances',
      'summarize_analytics_instance',
      'list_customer_reviews',
      'read_sales_report',
    ]);
  });

  test('summarize_asc_analytics and execute_production_release_workflow work through the adapter in mock mode', async () => {
    const repoRoot = createRoot();
    await executeAppStoreConnectPluginAction(
      actionInput(repoRoot, 'configure', { enabled: true, provider: 'mock', default_app_id: 'app-1' }),
    );
    const summary = await executeAppStoreConnectPluginAction(
      actionInput(repoRoot, 'summarize_asc_analytics', {
        app_id: 'app-1',
        vendor_number: '88001234',
        report_date: '2026-12-12',
      }),
    );
    expect(summary.ok).toBe(true);
    expect((summary.warnings as string[]).length).toBeGreaterThanOrEqual(1);
    expect((summary.sales as Record<string, unknown>).totalUnits).toBe(2);

    const releaseDryRun = await executeAppStoreConnectPluginAction(
      actionInput(repoRoot, 'execute_production_release_workflow', {
        kind: 'release_phased_update',
        version_id: 'ver-1',
        atomic_action_id: 'release_app_store_version',
        atomic_args: { version_id: 'ver-1' },
      }),
    );
    expect(releaseDryRun).toMatchObject({
      ok: true,
      dryRun: true,
      atomicActionId: 'release_app_store_version',
    });

    const cancelDryRun = await executeAppStoreConnectPluginAction(
      actionInput(repoRoot, 'execute_production_release_workflow', {
        kind: 'submit_for_review',
        version_id: 'ver-1',
        atomic_action_id: 'cancel_review_submission',
        atomic_args: { review_submission_id: 'sub-1' },
      }),
    );
    expect(cancelDryRun).toMatchObject({
      ok: true,
      dryRun: true,
      atomicActionId: 'cancel_review_submission',
    });
  });

  test('summarize_asc_analytics degrades gracefully with warnings when Analytics API permission is rejected', async () => {
    const report = await summarizeAscAnalytics(
      async (actionId) => {
        if (actionId === 'list_app_store_versions') {
          return { data: [{ id: 'ver-1', attributes: { versionString: '1.0.6', appStoreState: 'READY_FOR_SALE' } }] };
        }
        if (actionId === 'list_analytics_report_requests') {
          throw new Error('App Store Connect rejected the API token.');
        }
        if (actionId === 'list_customer_reviews') {
          return { data: [{ id: 'r1', attributes: { rating: 5 } }] };
        }
        throw new Error(`Unexpected action: ${actionId}`);
      },
      { appId: '6775778505' },
    );
    expect(report.ok).toBe(true);
    expect(report.versions).toHaveLength(1);
    expect(report.reviews.averageRating).toBe(5);
    expect(report.analytics.requestCount).toBe(0);
    expect(report.warnings[0]).toContain('Analytics reports unavailable:');
  });

  test('create_app_store_version defaults releaseType to AFTER_APPROVAL and update_app_store_version patches release settings', async () => {
    const repoRoot = createRoot();
    const controllerHome = join(repoRoot, '.controller');
    await configureLive(repoRoot);

    const manifest = buildAppStoreConnectPluginManifest(1, undefined, repoRoot, { repoRoot, controllerHome, repoId: 'repo-1', controllerScoped: false });
    expect(validatePluginManifestConformance(manifest).ok).toBe(true);
    expect(manifest.actions.find((a) => a.actionId === 'update_app_store_version')).toMatchObject({
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'strong_confirmation',
      requiredConfirmationText: 'update-app-store-version',
      scopes: ['appstoreconnect.release.write'],
    });

    const dryCreateDefault = await executeAppStoreConnectPluginAction(
      actionInput(repoRoot, 'create_app_store_version', {
        app_id: 'app-1',
        version_string: '1.0.2',
        dry_run: true,
      }),
    );
    expect(dryCreateDefault).toEqual({
      dryRun: true,
      request: {
        method: 'POST',
        path: '/v1/appStoreVersions',
        body: {
          data: {
            type: 'appStoreVersions',
            attributes: {
              platform: 'IOS',
              versionString: '1.0.2',
              releaseType: 'AFTER_APPROVAL',
            },
            relationships: { app: { data: { type: 'apps', id: 'app-1' } } },
          },
        },
      },
    });

    const dryUpdate = await executeAppStoreConnectPluginAction(
      actionInput(repoRoot, 'update_app_store_version', {
        version_id: 'ver-1',
        release_type: 'AFTER_APPROVAL',
        copyright: '© 2026 小小纪念日',
        dry_run: true,
      }),
    );
    expect(dryUpdate).toEqual({
      dryRun: true,
      request: {
        method: 'PATCH',
        path: '/v1/appStoreVersions/ver-1',
        body: {
          data: {
            type: 'appStoreVersions',
            id: 'ver-1',
            attributes: {
              copyright: '© 2026 小小纪念日',
              releaseType: 'AFTER_APPROVAL',
            },
          },
        },
      },
    });

    await expect(
      executeAppStoreConnectPluginAction(
        actionInput(repoRoot, 'create_app_store_version', {
          app_id: 'app-1',
          version_string: '1.0.3',
          release_type: 'SCHEDULED',
          dry_run: true,
        }),
      ),
    ).rejects.toThrow('earliest_release_date is required');

    await expect(
      executeAppStoreConnectPluginAction(
        actionInput(repoRoot, 'update_app_store_version', {
          version_id: 'ver-1',
          dry_run: true,
        }),
      ),
    ).rejects.toThrow('No App Store version fields to update.');

    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return Response.json({ data: { id: 'ver-1' } });
    }) as typeof fetch;

    try {
      await executeAppStoreConnectPluginAction(
        actionInput(repoRoot, 'update_app_store_version', {
          version_id: 'ver-1',
          release_type: 'AFTER_APPROVAL',
        }),
      );
      expect(calls).toEqual([
        {
          url: 'https://api.appstoreconnect.apple.com/v1/appStoreVersions/ver-1',
          method: 'PATCH',
          body: {
            data: {
              type: 'appStoreVersions',
              id: 'ver-1',
              attributes: {
                releaseType: 'AFTER_APPROVAL',
              },
            },
          },
        },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
