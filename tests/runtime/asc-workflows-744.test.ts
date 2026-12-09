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
