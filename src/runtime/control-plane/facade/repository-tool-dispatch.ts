/**
 * Protocol-neutral Repository tool dispatch authority.
 *
 * One dispatcher below every transport: the MCP tool-mapping surface and the
 * desktop native Agent local harness both call this module, so tool semantics,
 * permission checks and receipts cannot fork between surfaces. The MCP adapter
 * keeps only its tool schema definitions and depends one-way on this module.
 */
import { resolveRepositorySelection } from '../../repositories/registry';
import { repositoryGitDiff } from '../../repositories/structured-git';
import { readRepositoryGitStatusSample, writeRepositoryGitStatusSample } from '../../projections/git-status-sampler';
import {
  failure,
  result,
  withResponseMeta,
  type RepositoryToolCallerContext,
  type RepositoryToolHandlerContext,
  type RepositoryToolResult,
} from './repository-tool-handlers/shared';
import { handleRepositoryRegistrationAndReadTool } from './repository-tool-handlers/registration-and-read';
import { handleRepositoryGitAndPatchTool } from './repository-tool-handlers/git-and-patch';
import { handleRepositoryExecutionAndLanesTool } from './repository-tool-handlers/execution-and-lanes';

export type { RepositoryToolCallerContext, RepositoryToolResult };

export async function callRepositoryTool(
  controllerHome: string,
  name: string,
  args: Record<string, unknown>,
  caller?: RepositoryToolCallerContext,
): Promise<RepositoryToolResult | undefined> {
  if (!name.startsWith('repository_') && name !== 'read_repository_file' && name !== 'execute_command')
    return undefined;
  try {
    const repoIdValue = typeof args.repo_id === 'string' ? args.repo_id.trim() : '';
    switch (name) {
      case 'repository_git_status': {
        const startedAt = performance.now();
        const repository = resolveRepositorySelection({
          repoId: repoIdValue || undefined,
          checkoutId: typeof args.checkout_id === 'string' ? args.checkout_id : undefined,
          controllerHome,
          allowSoleRepository: true,
        });
        const status =
          args.refresh !== false
            ? await writeRepositoryGitStatusSample(controllerHome, repository)
            : readRepositoryGitStatusSample(controllerHome, repository.repoId, repository.activeCheckoutId);
        return result(
          withResponseMeta(
            {
              status: status ?? {
                repoId: repository.repoId,
                checkoutId: repository.activeCheckoutId,
                sampleSource: 'daemon-sample',
                sampled: false,
                observedAt: null,
                staleAgeMs: null,
                message: 'No cached Git status snapshot exists. Omit refresh=false to read the current Git status.',
              },
            },
            startedAt,
          ),
        );
      }
      case 'repository_git_diff': {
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
              diff: repositoryGitDiff(repository, { staged: args.staged, paths: args.paths, maxBytes: args.max_bytes }),
            },
            startedAt,
          ),
        );
      }
      default: {
        const ctx: RepositoryToolHandlerContext = {
          controllerHome,
          name,
          args,
          caller,
          repoIdValue,
          callRepositoryTool,
        };
        const handlers = [
          handleRepositoryRegistrationAndReadTool,
          handleRepositoryGitAndPatchTool,
          handleRepositoryExecutionAndLanesTool,
        ];
        for (const handler of handlers) {
          const handled = await handler(ctx);
          if (handled !== undefined) return handled;
        }
        return failure(new Error(`UNKNOWN_REPOSITORY_TOOL: ${name}`));
      }
    }
  } catch (error) {
    return failure(error);
  }
}
