import type { RepositoryRecord } from '../../core/repository/types';
import { buildIncrementalWriteFeedbackField } from '../../runtime/control-plane/facade/architecture-write-feedback';
import { buildSyncOperationDigest, classifyUserFacingError } from '../../runtime/control-plane/facade';
import { applySessionlessMutationBatch, isSessionlessTextEditBatch } from '../../runtime/repositories/safe-patch';
import {
  assertNoRetiredSafePatchValidationFlags,
  buildAtomicPatchReviewEvidence,
  resolveSafePatchLeaseWaitMs,
} from '../../runtime/repositories/safe-patch-contract';
import { withRepositoryMutationExclusion } from '../../runtime/resources/leases/store';
import { claimPathWrites } from '../../runtime/execution/process-runtime/resource-claims';
import { extractPatchPaths } from '../../runtime/execution/thin-harness/execution-router';

export interface ConsoleSafePatchContext {
  controllerHome: string;
  repository: RepositoryRecord;
}

/**
 * Interactive safe patch for console/GUI: always sync, returns readable digest
 * with parity to the MCP direct_edit upstream contract (retired-flag guard,
 * bounded leaseWaitMs, exact-path claims, partial-apply status, and reviewEvidence).
 */
export function applyConsoleSafePatch(
  ctx: ConsoleSafePatchContext,
  input: {
    operations: unknown;
    purpose?: string;
    allowedPaths?: string[];
    refreshFingerprints?: boolean;
    leaseWaitMs?: number;
  },
): Record<string, unknown> {
  assertNoRetiredSafePatchValidationFlags(input as Record<string, unknown>);
  if (!isSessionlessTextEditBatch(input.operations)) {
    throw new Error('SAFE_PATCH_MUTATION_NOT_SUPPORTED_BY_SESSIONLESS_PLANNER');
  }
  const patchPaths = extractPatchPaths(input.operations);
  const mutationClaims =
    patchPaths.length > 0 ? claimPathWrites(patchPaths, ctx.repository.activeCheckoutId, ctx.repository.repoId) : [];
  const applied = withRepositoryMutationExclusion(
    ctx.controllerHome,
    ctx.repository.repoId,
    'console:safe_patch_apply',
    () =>
      applySessionlessMutationBatch(ctx.repository, {
        operations: input.operations,
        allowedPaths: input.allowedPaths,
        refreshFingerprints: input.refreshFingerprints,
      }),
    resolveSafePatchLeaseWaitMs(input.leaseWaitMs),
    mutationClaims,
  );
  const changedFiles = applied.changedFiles;
  const ok = applied.status === 'applied';
  const partial = applied.status === 'partial';
  const firstFailure = applied.failures?.[0];
  const digest = buildSyncOperationDigest({
    ok,
    operation: 'safe_patch_apply',
    summary: ok
      ? `已保存修改（${changedFiles.length} 个文件）。`
      : partial
        ? `局部修改已应用：${changedFiles.join(', ')}；冲突语义组未落地：${firstFailure?.message || '需要局部合并'}`
        : `修改失败：${firstFailure?.message || '请检查路径或内容后重试'}`,
    changedFiles,
    errorClass: ok
      ? undefined
      : classifyUserFacingError({
          code: firstFailure?.code,
          message: firstFailure?.message,
        }),
    errorMessage: firstFailure?.message,
  });
  return {
    ...applied,
    digest,
    summary: digest.summary,
    phase: digest.phase,
    statusLabel: digest.statusLabel,
    terminal: true,
    partial,
    applyMode: 'sync',
    changedFiles,
    ...buildIncrementalWriteFeedbackField(ctx.repository.canonicalRoot, applied.status, changedFiles),
    reviewEvidence: buildAtomicPatchReviewEvidence(applied),
    errorClass: digest.errorClass,
    errorMessage: digest.errorMessage,
    suggestedNextActions: digest.suggestedNextActions,
  };
}
