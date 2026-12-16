import type { CallToolResult } from '../../../../packages/protocols/mcp/tool-contract';
import type { RepositoryRecord } from '../../../core/repository/types';
import type { ExecutionJob } from '../jobs/types';

export interface WorkerMcpToolDispatchInput {
  controllerHome: string;
  repoRoot: string;
  repository: RepositoryRecord;
  job: ExecutionJob;
}

export type WorkerMcpToolDispatcher = (input: WorkerMcpToolDispatchInput) => Promise<CallToolResult>;

let registeredDispatcher: WorkerMcpToolDispatcher | undefined;

export function registerWorkerMcpToolDispatcher(dispatcher: WorkerMcpToolDispatcher): void {
  registeredDispatcher = dispatcher;
}

export function getWorkerMcpToolDispatcher(): WorkerMcpToolDispatcher | undefined {
  return registeredDispatcher;
}
