import { bindRepositoryEntities } from '../../../repositories/entity-migration';
import {
  bootstrapLocalProject,
  diagnoseLatestLocalProjectSource,
} from '../../../repositories/local-project-onboarding';
import {
  disableRepository,
  findIdenticalRepositoryRegistration,
  getRepository,
  listRepositories,
  reconcileRepositoryCheckouts,
  refreshRepository,
  registerRepository,
  removeRepository,
  resolveRepositorySelection,
  updateRepository,
  validateRepository,
} from '../../../repositories/registry';
import { buildControllerWorkbench } from '../../../repositories/workbench';
import {
  repositorySourceGroups,
  repositorySourcePolicySummary,
  writeRepositorySourcePolicy,
  type RepositoryCheckoutPolicyMode,
} from '../../../repositories/source-policy';
import { repositoryGitStatus } from '../../../repositories/structured-git';
import { readRepositoryRange } from '../../../repositories/inspector';
import { getToolPolicy } from '../../tool-policy';
import { redactSensitiveText } from '../../../evidence/sensitive-output';
import {
  type RepositoryToolResult,
  type RepositoryToolHandlerContext,
  result,
  withResponseMeta,
  summarizeEntityMigrationReport,
  summarizeRepositoryRegistration,
  summarizeRepositoryInspection,
  failure,
  emptyRepositoryMigration,
  registrationOnlyMetadataRefresh,
  registrationOnlyAttachedExistingWorktree,
} from './shared';

export async function handleRepositoryRegistrationAndReadTool(
  ctx: RepositoryToolHandlerContext,
): Promise<RepositoryToolResult | undefined> {
  const { controllerHome, name, args, caller, repoIdValue, callRepositoryTool } = ctx;
  switch (name) {
    case 'read_repository_file': {
      const startedAt = performance.now();
      const repository = resolveRepositorySelection({
        repoId: typeof args.repo_id === 'string' ? args.repo_id : undefined,
        checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
        controllerHome,
        allowSoleRepository: true,
      });
      const path = String(args.path ?? '').trim();
      if (!path) throw new Error('REPOSITORY_PATH_REQUIRED: path is required');
      const session = caller?.sessionId
        ? { sessionId: caller.sessionId, repoId: repository.repoId, checkoutId: repository.activeCheckoutId }
        : undefined;
      const range = readRepositoryRange(
        repository.canonicalRoot,
        getToolPolicy('controller', { repoRoot: repository.canonicalRoot }),
        path,
        typeof args.start_line === 'number' ? args.start_line : 1,
        typeof args.end_line === 'number' ? args.end_line : 200,
        session,
      );
      const redacted = redactSensitiveText(range.content);
      return result(withResponseMeta({ ...range, content: redacted.text, redactions: redacted.redactions }, startedAt));
    }
    case 'repository_register': {
      const startedAt = performance.now();
      const registerInput = {
        path: String(args.path ?? ''),
        controllerHome,
        displayName: typeof args.display_name === 'string' ? args.display_name : undefined,
        remoteUrl: typeof args.remote_url === 'string' ? args.remote_url : undefined,
        defaultBranch: typeof args.default_branch === 'string' ? args.default_branch : undefined,
        allowNonGit: args.allow_non_git === undefined ? true : Boolean(args.allow_non_git),
        workspaceId: typeof args.workspace_id === 'string' ? args.workspace_id : undefined,
        tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
        aliases: Array.isArray(args.aliases) ? args.aliases.map(String) : undefined,
      };
      const identical = findIdenticalRepositoryRegistration(registerInput);
      if (identical?.identical) {
        const repository = identical.repository;
        // Repeat registration with identical identity returns immediately.
        // No legacy migration / edit-session migration / historical issue
        // scan / old issue rebinding runs on this hot path.
        const migration = emptyRepositoryMigration(repository);
        return result(
          withResponseMeta(
            summarizeRepositoryRegistration(repository, migration, args.detail_level === 'detail', true),
            startedAt,
          ),
        );
      }
      const metadataRefresh = registrationOnlyMetadataRefresh(identical);
      const repository = registerRepository(registerInput);
      // Adding a worktree checkout or changing only display/remote/default-branch
      // metadata preserves repository + checkout authority. Existing entities
      // are already bound to the stable repoId, so a historical migration scan
      // would only add latency and stale unresolved diagnostics.
      const migration =
        registrationOnlyAttachedExistingWorktree(repository) || metadataRefresh
          ? emptyRepositoryMigration(repository)
          : bindRepositoryEntities(repository);
      return result(
        withResponseMeta(
          summarizeRepositoryRegistration(repository, migration, args.detail_level === 'detail', metadataRefresh),
          startedAt,
        ),
      );
    }
    case 'repository_latest_source_diagnose':
      return result({
        diagnosis: diagnoseLatestLocalProjectSource({
          path: typeof args.path === 'string' ? args.path : undefined,
          repoId: typeof args.repo_id === 'string' ? args.repo_id : undefined,
          controllerHome,
        }),
      });
    case 'repository_bootstrap_local_project':
      return result({
        bootstrap: bootstrapLocalProject({
          path: String(args.path ?? ''),
          controllerHome,
          displayName: typeof args.display_name === 'string' ? args.display_name : undefined,
          defaultBranch: typeof args.default_branch === 'string' ? args.default_branch : undefined,
          mode:
            typeof args.mode === 'string'
              ? (args.mode as 'init_git_only' | 'init_git_and_register' | 'replace_registration')
              : undefined,
          replaceRegisteredRepoId:
            typeof args.replace_registered_repo_id === 'string' ? args.replace_registered_repo_id : undefined,
          confirmAuthorization: args.confirm_authorization === true,
        }),
      });
    case 'repository_list': {
      const repositories = listRepositories(controllerHome, { includeRemoved: args.include_removed === true });
      const sources = repositorySourceGroups(controllerHome);
      return result({
        sources,
        sourceCount: sources.length,
        repositoryCount: repositories.length,
        repositoriesOmitted: true,
        next: 'Repository list is source-first. Select an installation repoId from sources[].installations and call repository_get only when physical checkout detail is needed.',
      });
    }
    case 'repository_manage':
    case 'repository_get':
    case 'repository_validate':
    case 'repository_refresh':
    case 'repository_update':
    case 'repository_disable':
    case 'repository_remove': {
      const op =
        name === 'repository_manage'
          ? typeof args.operation === 'string' && args.operation.trim()
            ? args.operation.trim()
            : 'inspect'
          : name === 'repository_get'
            ? 'inspect'
            : name.replace('repository_', '');
      if (op === 'inspect') {
        // Repository inspection is also the bounded reconciliation point for
        // checkout lifecycle drift caused by worktrees being removed outside
        // Forge. Reuse the existing registry reconciler so stale worktrees are
        // not exposed as lifecycle=active to automation callers.
        const { repository } = reconcileRepositoryCheckouts(repoIdValue, controllerHome);
        if (repository.removedAt && args.include_removed !== true) {
          throw new Error(`repository not found: ${repoIdValue}`);
        }
        return result({
          ...summarizeRepositoryInspection(
            repository,
            args.detail_level === 'detail',
            name === 'repository_get' ? args.include_removed === true : true,
          ),
          sourcePolicy: repositorySourcePolicySummary(controllerHome, repository),
        });
      }
      if (op === 'validate') {
        const startedAt = performance.now();
        const repository = getRepository(repoIdValue, controllerHome, { includeRemoved: true });
        const payload = {
          detailLevel: args.detail_level === 'detail' ? 'detail' : 'summary',
          validation: validateRepository(repoIdValue, controllerHome),
          migration: summarizeEntityMigrationReport(bindRepositoryEntities(repository), args.detail_level === 'detail'),
        };
        return result(withResponseMeta(payload, startedAt));
      }
      if (op === 'refresh') {
        const startedAt = performance.now();
        const repository = refreshRepository(repoIdValue, controllerHome);
        const migration = bindRepositoryEntities(repository);
        return result(
          withResponseMeta(
            summarizeRepositoryRegistration(repository, migration, args.detail_level === 'detail'),
            startedAt,
          ),
        );
      }
      if (op === 'update') {
        const repository = updateRepository(
          repoIdValue,
          {
            displayName: typeof args.display_name === 'string' ? args.display_name : undefined,
            defaultBranch: typeof args.default_branch === 'string' ? args.default_branch : undefined,
            enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
          },
          controllerHome,
        );
        const requestedMode = typeof args.checkout_policy === 'string' ? args.checkout_policy.trim() : '';
        let sourcePolicy;
        if (requestedMode) {
          if (!['canonical', 'adaptive', 'isolated', 'current'].includes(requestedMode)) {
            throw new Error('SOURCE_POLICY_MODE_INVALID:' + requestedMode);
          }
          const checkoutId = typeof args.checkout_id === 'string' ? args.checkout_id.trim() : '';
          if (args.canonical_targets !== undefined && !Array.isArray(args.canonical_targets)) {
            throw new Error('SOURCE_POLICY_CANONICAL_TARGETS_INVALID');
          }
          const canonicalTargets = (Array.isArray(args.canonical_targets) ? args.canonical_targets : []).map(
            (value, index) => {
              if (!value || typeof value !== 'object' || Array.isArray(value)) {
                throw new Error('SOURCE_POLICY_CANONICAL_TARGET_INVALID:' + index);
              }
              const row = value as Record<string, unknown>;
              const targetRepoId = typeof row.repo_id === 'string' ? row.repo_id.trim() : '';
              const targetCheckoutId = typeof row.checkout_id === 'string' ? row.checkout_id.trim() : '';
              const branch = typeof row.branch === 'string' ? row.branch.trim() : '';
              if (!targetRepoId || !targetCheckoutId) {
                throw new Error('SOURCE_POLICY_CANONICAL_TARGET_INVALID:' + index);
              }
              return {
                repoId: targetRepoId,
                checkoutId: targetCheckoutId,
                ...(branch ? { branch } : {}),
              };
            },
          );
          if (checkoutId && canonicalTargets.length > 0) {
            throw new Error('SOURCE_POLICY_TARGET_INPUT_CONFLICT');
          }
          if (!checkoutId && canonicalTargets.length === 0) {
            throw new Error('SOURCE_POLICY_TARGET_REQUIRED');
          }
          sourcePolicy = writeRepositorySourcePolicy({
            controllerHome,
            repository,
            ...(checkoutId ? { checkoutId } : {}),
            ...(canonicalTargets.length > 0 ? { targets: canonicalTargets } : {}),
            mode: requestedMode as RepositoryCheckoutPolicyMode,
            developmentBranch: typeof args.development_branch === 'string' ? args.development_branch : undefined,
            expectedRevision:
              typeof args.expected_policy_revision === 'number' ? args.expected_policy_revision : undefined,
          });
        }
        return result({
          repository,
          sourcePolicy: sourcePolicy ?? repositorySourcePolicySummary(controllerHome, repository),
        });
      }
      if (op === 'disable') {
        return result({ repository: disableRepository(repoIdValue, controllerHome) });
      }
      if (op === 'remove') {
        return result({ repository: removeRepository(repoIdValue, controllerHome) });
      }
      return failure(new Error(`REPOSITORY_MANAGE_OPERATION_INVALID: ${op}`));
    }
    case 'repository_workbench': {
      const operation = typeof args.operation === 'string' ? args.operation : 'summary';
      if (operation === 'summary') {
        const workbench = buildControllerWorkbench(controllerHome, {
          repoId: repoIdValue || undefined,
          includeRemoved: args.include_removed === true,
        });
        const checkoutId = typeof args.checkout_id === 'string' ? args.checkout_id.trim() : '';
        if (!checkoutId) return result({ workbench });
        const selected = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId,
          controllerHome,
          allowSoleRepository: true,
        });
        return result({
          workbench: {
            ...workbench,
            selectedCheckout: {
              repoId: selected.repoId,
              checkoutId: selected.activeCheckoutId,
              canonicalRoot: selected.canonicalRoot,
              gitStatus: repositoryGitStatus(selected),
            },
          },
        });
      }
      const payload =
        typeof args.payload === 'object' && args.payload !== null ? (args.payload as Record<string, unknown>) : {};
      const internalTool = {
        batch_execute: 'repository_batch_execute',
        lanes_execute: 'repository_lanes_execute',
        lanes_integrate: 'repository_lanes_integrate',
        execution_route: 'repository_execution_route',
      }[operation];
      if (!internalTool) {
        return failure(new Error(`REPOSITORY_WORKBENCH_OPERATION_INVALID: ${operation}`));
      }
      return callRepositoryTool(controllerHome, internalTool, {
        ...payload,
        repo_id: repoIdValue || payload.repo_id,
        checkout_id: typeof args.checkout_id === 'string' ? args.checkout_id : payload.checkout_id,
      });
    }
    default:
      return undefined;
  }
}
