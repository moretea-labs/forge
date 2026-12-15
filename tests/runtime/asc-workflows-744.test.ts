import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildAppStoreConnectDiscoveryManifest,
  executeAppStoreConnectPluginAction,
} from '../../src/runtime/plugins/app-store-connect-adapter';
import { validatePluginManifestConformance } from '../../src/runtime/plugins/contract-conformance';
import { AssistantPluginError } from '../../src/runtime/plugins/errors';
import { describe, expect, test } from 'bun:test';
import {
  type AscAtomicActionExecutor,
  AscWorkflowError,
  auditAscMetadataAndAso,
  executeAscProductionReleaseAction,
  inspectAscReleaseReadiness,
  monitorAscReviewAndFeedback,
  requiredAscProductionConfirmationPhrase,
} from '../../src/runtime/plugins/app-store-connect-workflows.js';

describe('ASC High-Level Workflows (#744 item 09)', () => {
  test('inspectAscReleaseReadiness composes #643 atomic actions and surfaces blockers', async () => {
    const stub: AscAtomicActionExecutor = async (actionId) => {
      switch (actionId) {
        case 'get_app_store_version':
          return {
            data: { id: 'ver-1', attributes: { versionString: '1.0.6', appStoreState: 'PREPARE_FOR_SUBMISSION' } },
          };
        case 'get_app_store_version_build':
          return { data: { id: 'bld-42', attributes: { processingState: 'PROCESSING' } } };
        case 'get_app_store_review_detail':
          return { data: { id: 'rd-1', attributes: { contactEmail: '' } } };
        case 'get_app_store_version_phased_release':
          return { data: { id: 'pr-1', attributes: { phasedReleaseState: 'INACTIVE' } } };
        default:
          return {};
      }
    };

    const report = await inspectAscReleaseReadiness(stub, { versionId: 'ver-1' });
    expect(report.readyForSubmission).toBe(false);
    expect(report.blockers.length).toBe(2);
    expect(report.atomicActionsInvoked).toEqual([
      'get_app_store_version',
      'get_app_store_version_build',
      'get_app_store_review_detail',
      'get_app_store_version_phased_release',
    ]);
  });

  test('monitorAscReviewAndFeedback and auditAscMetadataAndAso summarize review/ASO health', async () => {
    const stub: AscAtomicActionExecutor = async (actionId) => {
      switch (actionId) {
        case 'get_review_submission':
          return { data: { id: 'sub-1', attributes: { state: 'UNRESOLVED_ISSUES' } } };
        case 'list_review_submission_items':
          return {
            data: [
              { id: 'item-1', attributes: { state: 'APPROVED' } },
              { id: 'item-2', attributes: { state: 'REJECTED' } },
            ],
          };
        case 'list_customer_reviews':
          return {
            data: [
              { id: 'r1', attributes: { rating: 5 } },
              { id: 'r2', attributes: { rating: 2 } },
            ],
          };
        case 'get_app_store_version_localization':
          return { data: { attributes: { description: 'Great app', keywords: 'a'.repeat(105) } } };
        case 'get_app_info_localization':
          return { data: { attributes: { name: 'Avela', subtitle: 'Medication tracker' } } };
        case 'list_version_localization_search_keywords':
          return { data: [{ id: 'kw1' }, { id: 'kw2' }] };
        default:
          return {};
      }
    };

    const reviewReport = await monitorAscReviewAndFeedback(stub, { reviewSubmissionId: 'sub-1' });
    expect(reviewReport.rejectedItemCount).toBe(1);
    expect(reviewReport.averageRating).toBe(3.5);
    expect(reviewReport.lowRatingCount).toBe(1);

    const asoReport = await auditAscMetadataAndAso(stub, {
      versionLocalizationId: 'vloc-1',
      appInfoLocalizationId: 'iloc-1',
    });
    expect(asoReport.compliant).toBe(false);
    expect(asoReport.issues[0]).toContain('100-character');
    expect(asoReport.keywordCount).toBe(2);
  });

  test('auditAscMetadataAndAso supports app-level multi-locale auto-audit and IAP v2 offer code manifest conformance', async () => {
    const manifest = buildAppStoreConnectDiscoveryManifest();
    const conformance = validatePluginManifestConformance(manifest);
    expect(conformance.ok).toBe(true);
    const actionIds = new Set(manifest.actions.map((a) => a.actionId));
    expect(actionIds.has('list_in_app_purchase_offer_codes')).toBe(true);
    expect(actionIds.has('get_in_app_purchase_offer_code')).toBe(true);
    expect(actionIds.has('list_in_app_purchase_offer_code_one_time_use_codes')).toBe(true);
    expect(actionIds.has('list_in_app_purchase_offer_code_custom_codes')).toBe(true);
    expect(actionIds.has('get_in_app_purchase_offer_code_one_time_use_code')).toBe(true);

    const stub: AscAtomicActionExecutor = async (actionId) => {
      switch (actionId) {
        case 'list_app_store_versions':
          return {
            data: [
              {
                id: 'ver-live',
                attributes: { versionString: '1.2', platform: 'IOS', appStoreState: 'READY_FOR_SALE' },
              },
            ],
          };
        case 'list_app_store_version_localizations':
          return {
            data: [
              {
                id: 'vloc-zh',
                attributes: {
                  locale: 'zh-Hans',
                  description: '本地优先知识库',
                  keywords: '笔记,手写,PDF',
                  marketingUrl: null,
                },
              },
              {
                id: 'vloc-en',
                attributes: {
                  locale: 'en-US',
                  description: 'Local-first notes',
                  keywords: 'notes,notebook,markdown,pdf,annotate,mindmap,pkm,wikilinks,local,offline,study,outline',
                  marketingUrl: 'https://moretea.top/leafspan',
                },
              },
            ],
          };
        case 'list_app_infos':
          return {
            data: [{ id: 'info-1' }],
            included: [
              {
                type: 'appInfoLocalizations',
                id: 'iloc-zh',
                attributes: { locale: 'zh-Hans', name: 'Leafspan', subtitle: '本地笔记' },
              },
              {
                type: 'appInfoLocalizations',
                id: 'iloc-en',
                attributes: { locale: 'en-US', name: 'Leafspan', subtitle: 'Local Notes' },
              },
            ],
          };
        default:
          return {};
      }
    };

    const report = await auditAscMetadataAndAso(stub, { appId: '6831932674', platform: 'IOS' });
    expect(report.compliant).toBe(true);
    expect(report.versionId).toBe('ver-live');
    expect(report.versionString).toBe('1.2');
    expect(report.locales?.length).toBe(2);
    expect(report.locales?.[0]?.locale).toBe('zh-Hans');
    expect(report.locales?.[0]?.hasMarketingUrl).toBe(false);
    expect(report.locales?.[0]?.keywordCharsRemaining).toBe(91);
    expect(report.locales?.[1]?.hasMarketingUrl).toBe(true);
    expect(report.warnings?.some((w) => w.includes('Missing marketingUrl'))).toBe(true);
    expect(report.warnings?.some((w) => w.includes('under-utilized'))).toBe(true);
  });

  test('executeAscProductionReleaseAction enforces dry-run default, strong confirmation, and unknownEffect on failure', async () => {
    let called = false;
    const executor: AscAtomicActionExecutor = async () => {
      called = true;
      return { submissionId: 'sub-99' };
    };

    const preview = await executeAscProductionReleaseAction(executor, {
      kind: 'submit_for_review',
      versionId: 'ver-9',
      atomicActionId: 'create_review_submission',
      atomicArgs: { version_id: 'ver-9' },
    });
    expect(preview.dryRun).toBe(true);
    expect(called).toBe(false);

    await expect(
      executeAscProductionReleaseAction(executor, {
        kind: 'submit_for_review',
        versionId: 'ver-9',
        atomicActionId: 'create_review_submission',
        atomicArgs: { version_id: 'ver-9' },
        dryRun: false,
        confirmProduction: true,
        confirmationPhrase: 'WRONG',
      }),
    ).rejects.toMatchObject({ code: 'ASC_PRODUCTION_CONFIRMATION_REQUIRED' });

    const confirmed = await executeAscProductionReleaseAction(executor, {
      kind: 'submit_for_review',
      versionId: 'ver-9',
      atomicActionId: 'create_review_submission',
      atomicArgs: { version_id: 'ver-9' },
      dryRun: false,
      confirmProduction: true,
      confirmationPhrase: requiredAscProductionConfirmationPhrase('ver-9'),
    });
    expect(confirmed.dryRun).toBe(false);
    expect(confirmed.receipt).toEqual({ submissionId: 'sub-99' });

    const failingExecutor: AscAtomicActionExecutor = async () => {
      throw new Error('504 gateway timeout');
    };
    await expect(
      executeAscProductionReleaseAction(failingExecutor, {
        kind: 'submit_for_review',
        versionId: 'ver-9',
        atomicActionId: 'create_review_submission',
        atomicArgs: { version_id: 'ver-9' },
        dryRun: false,
        confirmProduction: true,
        confirmationPhrase: requiredAscProductionConfirmationPhrase('ver-9'),
      }),
    ).rejects.toBeInstanceOf(AscWorkflowError);
  });
});

function makeAscActionInput(
  controllerHome: string,
  actionId: string,
  args: Record<string, unknown>,
  requestId = `req-asc-wf-${actionId}`,
) {
  return {
    controllerHome,
    repoId: 'controller:global',
    repoRoot: controllerHome,
    pluginId: 'app_store_connect',
    actionId,
    requestId,
    args,
    origin: { surface: 'mcp' as const, actor: 'test' },
  };
}

describe('ASC Adapter High-Level Workflow Wiring (#744 item 09)', () => {
  test('discovery manifest advertises high-level workflow actions and passes contract conformance', () => {
    const manifest = buildAppStoreConnectDiscoveryManifest();
    const conformance = validatePluginManifestConformance(manifest);
    expect(conformance.ok).toBe(true);
    expect(conformance.violations).toEqual([]);

    const actionIds = new Set(manifest.actions.map((a) => a.actionId));
    expect(actionIds.has('monitor_review_and_feedback')).toBe(true);
    expect(actionIds.has('audit_metadata_and_aso')).toBe(true);
    expect(actionIds.has('execute_production_release_workflow')).toBe(true);

    const execDesc = manifest.actions.find((a) => a.actionId === 'execute_production_release_workflow');
    expect(execDesc?.risk).toBe('remote_write');
    expect(execDesc?.confirmation).toBe('strong_confirmation');
    expect(execDesc?.readOnly).toBe(false);
  });

  test('executes read and gated production workflows over atomic actions with typed error mapping', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-asc-wf-744-'));
    try {
      await executeAppStoreConnectPluginAction(
        makeAscActionInput(controllerHome, 'configure', { enabled: true, provider: 'mock', default_app_id: 'app-123' }),
      );

      const reviewReport = await executeAppStoreConnectPluginAction(
        makeAscActionInput(controllerHome, 'monitor_review_and_feedback', {
          review_submission_id: 'sub-1',
          app_id: 'app-123',
        }),
      );
      expect(reviewReport.ok).toBe(true);
      expect(reviewReport.atomicActionsInvoked).toEqual([
        'get_review_submission',
        'list_review_submission_items',
        'list_customer_reviews',
      ]);

      const asoReport = await executeAppStoreConnectPluginAction(
        makeAscActionInput(controllerHome, 'audit_metadata_and_aso', {
          version_localization_id: 'vloc-1',
          app_info_localization_id: 'iloc-1',
        }),
      );
      expect(asoReport.ok).toBe(true);
      expect(asoReport.atomicActionsInvoked).toEqual([
        'get_app_store_version_localization',
        'get_app_info_localization',
        'list_version_localization_search_keywords',
      ]);

      await expect(
        executeAppStoreConnectPluginAction(
          makeAscActionInput(controllerHome, 'execute_production_release_workflow', {
            kind: 'submit_for_review',
            version_id: 'ver-1',
            atomic_action_id: 'assign_build_to_beta_group',
            atomic_args: { build_id: 'b1', beta_group_id: 'g1' },
          }),
        ),
      ).rejects.toMatchObject({ name: 'AssistantPluginError', code: 'PLUGIN_ACTION_ARGUMENT_INVALID' });

      const dryRunResult = await executeAppStoreConnectPluginAction(
        makeAscActionInput(controllerHome, 'execute_production_release_workflow', {
          kind: 'submit_for_review',
          version_id: 'ver-42',
          atomic_action_id: 'submit_for_review',
          atomic_args: { review_submission_id: 'sub-42' },
        }),
      );
      expect(dryRunResult.ok).toBe(true);
      expect(dryRunResult.dryRun).toBe(true);

      let confirmationErr: unknown;
      try {
        await executeAppStoreConnectPluginAction(
          makeAscActionInput(controllerHome, 'execute_production_release_workflow', {
            kind: 'submit_for_review',
            version_id: 'ver-42',
            atomic_action_id: 'submit_for_review',
            atomic_args: { review_submission_id: 'sub-42' },
            dry_run: false,
            confirm_production: true,
            confirmation_phrase: 'WRONG',
          }),
        );
      } catch (err) {
        confirmationErr = err;
      }
      expect(confirmationErr).toBeInstanceOf(AssistantPluginError);
      expect((confirmationErr as AssistantPluginError).code).toBe('ASC_PRODUCTION_CONFIRMATION_REQUIRED');
      expect((confirmationErr as AssistantPluginError).effectOutcome).toBe('failed');

      const confirmed = await executeAppStoreConnectPluginAction(
        makeAscActionInput(controllerHome, 'execute_production_release_workflow', {
          kind: 'submit_for_review',
          version_id: 'ver-42',
          atomic_action_id: 'submit_for_review',
          atomic_args: { review_submission_id: 'sub-42' },
          dry_run: false,
          confirm_production: true,
          confirmation_phrase: requiredAscProductionConfirmationPhrase('ver-42'),
        }),
      );
      expect(confirmed.ok).toBe(true);
      expect(confirmed.dryRun).toBe(false);
      expect(confirmed.receipt).toBeDefined();

      await expect(
        executeAppStoreConnectPluginAction({
          ...makeAscActionInput(controllerHome, 'configure', { enabled: true }),
          controllerHome: '',
        }),
      ).rejects.toMatchObject({ name: 'AssistantPluginError', code: 'PLUGIN_CONFIGURATION_INVALID' });
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });
});
