import { buildIncrementalWriteFeedbackField } from '../architecture-write-feedback';
import { withRepositoryMutationExclusion } from '../../../resources/leases/store';
import { getRepository, resolveRepositorySelection } from '../../../repositories/registry';
import { repositoryGitRemoveWorktree } from '../../../repositories/structured-worktree-cleanup';
import {
  applySessionlessMutationBatch,
  buildSafePatchPlan,
  isSessionlessTextEditBatch,
} from '../../../repositories/safe-patch';
import { buildSyncOperationDigest, classifyUserFacingError } from '../operation-digest';
import {
  repositoryGitCommit,
  repositoryGitCreateBranch,
  repositoryGitDeleteBranch,
  repositoryGitDiff,
  repositoryGitFinishWorkflow,
  repositoryGitMergeBranch,
  repositoryGitSwitchBranch,
} from '../../../repositories/structured-git';
import { readRepositoryGitStatusSample, writeRepositoryGitStatusSample } from '../../../projections/git-status-sampler';
import { extractPatchPaths } from '../../../execution/thin-harness';
import { claimPathWrites } from '../../../execution/process-runtime/resource-claims';
import {
  type RepositoryToolResult,
  type RepositoryToolHandlerContext,
  result,
  withResponseMeta,
  resolveRepositorySelectionForTool,
  failure,
} from './shared';

export async function handleRepositoryGitAndPatchTool(
  ctx: RepositoryToolHandlerContext,
): Promise<RepositoryToolResult | undefined> {
  const { controllerHome, name, args, repoIdValue } = ctx;
  switch (name) {
    case 'repository_git_manage':
    case 'repository_git_create_branch':
    case 'repository_git_switch_branch':
    case 'repository_git_merge_branch':
    case 'repository_git_delete_branch':
    case 'repository_git_remove_worktree': {
      const op =
        name === 'repository_git_manage'
          ? typeof args.operation === 'string'
            ? args.operation.trim()
            : ''
          : name.replace('repository_git_', '');
      if (op === 'create_branch') {
        const repository = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        return result({
          repoId: repository.repoId,
          checkoutId: repository.activeCheckoutId,
          ...(repositoryGitCreateBranch(controllerHome, repository, {
            branch: args.branch,
            startPoint: args.start_point,
            switchTo: args.switch_to,
          }) as unknown as Record<string, unknown>),
        });
      }
      if (op === 'switch_branch') {
        const repository = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        return result({
          repoId: repository.repoId,
          checkoutId: repository.activeCheckoutId,
          ...(repositoryGitSwitchBranch(controllerHome, repository, { branch: args.branch }) as unknown as Record<
            string,
            unknown
          >),
        });
      }
      if (op === 'merge_branch') {
        const repository = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        return result({
          repoId: repository.repoId,
          checkoutId: repository.activeCheckoutId,
          ...(repositoryGitMergeBranch(controllerHome, repository, {
            branch: args.branch,
            noFf: args.no_ff,
          }) as unknown as Record<string, unknown>),
        });
      }
      if (op === 'delete_branch') {
        const repository = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        return result({
          repoId: repository.repoId,
          checkoutId: repository.activeCheckoutId,
          ...(repositoryGitDeleteBranch(controllerHome, repository, {
            branch: args.branch,
            force: args.force,
            remote: args.remote,
            expectedRemoteSha: args.expected_remote_sha,
            approvalRequestId: typeof args.approval_request_id === 'string' ? args.approval_request_id : undefined,
          }) as unknown as Record<string, unknown>),
        });
      }
      if (op === 'remove_worktree') {
        if (!repoIdValue) throw new Error('REPOSITORY_ID_REQUIRED');
        const repository = getRepository(repoIdValue, controllerHome);
        if (!repository) throw new Error('REPOSITORY_NOT_FOUND');
        return result({
          cleanup: repositoryGitRemoveWorktree(controllerHome, repository, {
            checkoutId: String(args.checkout_id ?? '').trim(),
            expectedHead: typeof args.expected_head === 'string' ? args.expected_head : undefined,
            expectedIdentity: typeof args.expected_identity === 'string' ? args.expected_identity : undefined,
            previewToken: typeof args.preview_token === 'string' ? args.preview_token : undefined,
            confirmCleanup: args.confirm_cleanup === true,
          }),
        });
      }
      return failure(new Error(`REPOSITORY_GIT_MANAGE_OPERATION_INVALID: ${op}`));
    }
    case 'repository_git_commit': {
      const startedAt = performance.now();
      const repository = resolveRepositorySelection({
        repoId: repoIdValue || undefined,
        checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
        controllerHome,
        allowSoleRepository: true,
      });
      return result(
        withResponseMeta(
          {
            commit: repositoryGitCommit(controllerHome, repository, {
              message: args.message,
              paths: args.paths,
              allowEmpty: args.allow_empty,
            }),
          },
          startedAt,
        ),
      );
    }
    case 'repository_git_finish_workflow': {
      const repository = resolveRepositorySelection({
        repoId: repoIdValue || undefined,
        checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
        controllerHome,
        allowSoleRepository: true,
      });
      return result({
        finish: repositoryGitFinishWorkflow(controllerHome, repository, {
          featureBranch: args.feature_branch,
          targetBranch: args.target_branch,
          deleteBranch: args.delete_branch,
          noFf: args.no_ff,
        }),
      });
    }
    case 'repository_safe_patch_plan': {
      const startedAt = performance.now();
      const repository = resolveRepositorySelection({
        repoId: repoIdValue || undefined,
        checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
        controllerHome,
        allowSoleRepository: true,
      });
      return result(
        withResponseMeta(
          {
            repoId: repository.repoId,
            checkoutId: repository.activeCheckoutId,
            plan: buildSafePatchPlan(repository, { operations: args.operations, chunkSize: args.chunk_size }),
          },
          startedAt,
        ),
      );
    }
    case 'repository_safe_patch_apply': {
      const startedAt = performance.now();
      const repository = resolveRepositorySelectionForTool(controllerHome, args, repoIdValue);
      const patchPaths = extractPatchPaths(args.operations);
      if (
        args.validation_only === true ||
        args.check_ids ||
        args.validation_request_id ||
        args.continue_on_error === true
      ) {
        throw new Error('SAFE_PATCH_LEGACY_SESSION_RETIRED');
      }
      if (!isSessionlessTextEditBatch(args.operations)) {
        throw new Error('SAFE_PATCH_MUTATION_NOT_SUPPORTED_BY_SESSIONLESS_PLANNER');
      }
      const atomicClaims =
        patchPaths.length > 0 ? claimPathWrites(patchPaths, repository.activeCheckoutId, repository.repoId) : [];
      const atomic = withRepositoryMutationExclusion(
        controllerHome,
        repository.repoId,
        'mcp:repository_safe_patch_atomic',
        () =>
          applySessionlessMutationBatch(repository, {
            operations: args.operations,
            allowedPaths: args.allowed_paths,
            refreshFingerprints: args.refresh_fingerprints,
          }),
        60_000,
        atomicClaims,
      );
      const firstFailure = atomic.failures[0];
      const digest = buildSyncOperationDigest({
        ok: atomic.status === 'applied',
        operation: 'repository_safe_patch_apply',
        summary:
          atomic.status === 'applied'
            ? `原子补丁已应用：${atomic.changedFiles.join(', ')}（无持久编辑生命周期）。`
            : atomic.status === 'partial'
              ? `原子补丁已局部应用：${atomic.changedFiles.join(', ')}；冲突语义组未落地：${firstFailure?.message ?? '需要局部合并'}`
              : `原子补丁未应用：${firstFailure?.message ?? '请刷新源码后重试'}`,
        changedFiles: atomic.changedFiles,
        errorClass:
          atomic.status === 'applied'
            ? undefined
            : classifyUserFacingError({ code: firstFailure?.code, message: firstFailure?.message }),
        errorMessage: firstFailure?.message,
      });
      const payload = {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        ...atomic,
        terminal: true,
        phase: digest.phase,
        statusLabel: digest.statusLabel,
        summary: digest.summary,
        digest,
        ...buildIncrementalWriteFeedbackField(repository.canonicalRoot, atomic.status, atomic.changedFiles),
        reviewEvidence:
          atomic.receipts?.length || atomic.receipt
            ? {
                source: 'atomic_patch',
                receipts: atomic.receipts ?? (atomic.receipt ? [atomic.receipt] : []),
                semanticReviewAuthority: 'chatgpt',
                next: 'Use repository.git diff_paths for the exact reviewable diff; no persistent edit lifecycle was created.',
              }
            : undefined,
        suggestedNextActions: digest.suggestedNextActions,
      };
      const response = result(withResponseMeta(payload, startedAt));
      return atomic.status === 'applied' ? response : { ...response, isError: true };
    }
    default:
      return undefined;
  }
}
