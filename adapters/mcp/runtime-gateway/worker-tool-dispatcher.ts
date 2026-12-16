import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import type { WorkerMcpToolDispatchInput } from '../../../src/runtime/execution/workers/mcp-tool-port';
import { listRepositories, resolveRepositorySelection } from '../../../src/runtime/repositories/registry';
import { type MultiRepositoryMcpToolContext, runtimePolicy } from '../multi-repository';
import { callMcpTool, type McpToolContext } from '../tool-mapping/tools';
import { callRuntimeTool } from './runtime-tools';

export async function dispatchWorkerMcpTool(input: WorkerMcpToolDispatchInput): Promise<CallToolResult> {
  const { controllerHome, repoRoot, repository, job } = input;
  const allowedAgents = Array.isArray(job.payload.allowedAgents)
    ? job.payload.allowedAgents.filter((value): value is string => typeof value === 'string')
    : [];
  const policy = runtimePolicy(repoRoot, {
    controllerHome,
    profile: job.payload.profile ?? 'controller',
    enableChatgptBrowser: job.payload.enableChatgptBrowser === true,
    enableDevRunner: job.payload.enableDevRunner === true,
    devRunnerAgents: allowedAgents.join(','),
    devRunnerTimeoutMs: typeof job.payload.runnerTimeoutMs === 'number' ? job.payload.runnerTimeoutMs : undefined,
    devRunnerMaxTimeoutMs:
      typeof job.payload.runnerMaxTimeoutMs === 'number' ? job.payload.runnerMaxTimeoutMs : undefined,
  });
  const context: McpToolContext = {
    repoRoot,
    policy,
    enableChatgptBrowser: job.payload.enableChatgptBrowser === true,
    sessionId: typeof job.payload.sessionId === 'string' ? job.payload.sessionId : undefined,
    principalId: typeof job.payload.principalId === 'string' ? job.payload.principalId : undefined,
    controllerInstanceId:
      typeof job.payload.controllerInstanceId === 'string' ? job.payload.controllerInstanceId : undefined,
  };
  const runtimeContext: MultiRepositoryMcpToolContext = {
    ...context,
    controllerHome,
    explicitRepository: repository,
    repositoryAccess: { list: listRepositories, resolve: resolveRepositorySelection },
    toolset: 'full',
  };
  const toolArguments = { ...(job.payload.arguments ?? {}) };
  const runtimeResult =
    policy.profile === 'controller'
      ? await callRuntimeTool(runtimeContext, job.payload.operation, toolArguments)
      : undefined;
  return runtimeResult ?? (await callMcpTool(context, job.payload.operation, toolArguments));
}
