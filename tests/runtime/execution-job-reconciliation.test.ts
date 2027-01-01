import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { executionJobRoot, getExecutionJob } from '../../src/runtime/execution/jobs/store';
import { ACTIVE_JOB_STATUSES, type ExecutionJob } from '../../src/runtime/execution/jobs/types';
import type { AgentJobMetaReadShape } from '../../src/runtime/agent-jobs/read-model';
import type { LocalBridgeJob } from '../../src/runtime/local-bridge/types';
import { summarizeExecutionJobForMcp } from '../../src/runtime/safe-tooling/job-summary';
import { recoverCompletedReceipt } from '../../src/runtime/execution/jobs/receipt-recovery';

const roots: string[] = [];

function tempControllerHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'forge-execution-reconciliation-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function executionJob(jobId: string, status: ExecutionJob['status'], patch: Partial<ExecutionJob> = {}): ExecutionJob {
  const timestamp = new Date().toISOString();
  return {
    schemaVersion: 1,
    revision: 1,
    jobId,
    repoId: 'repo-test',
    type: 'check',
    status,
    priority: 'P2',
    requestId: `request-${jobId}`,
    semanticKey: `test:${jobId}`,
    payload: { operation: 'run_check', target: 'mcp-tool' },
    origin: { surface: 'system', actor: 'test' },
    resourceClaims: [],
    dependencies: [],
    leaseRefs: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    queuedAt: timestamp,
    attempt: status === 'running' ? 1 : 0,
    maxAttempts: 1,
    ...patch,
  };
}

function persistFixtureJobs(controllerHome: string, jobs: ExecutionJob[]): void {
  const records = join(executionJobRoot(controllerHome, 'repo-test'), 'records');
  mkdirSync(records, { recursive: true });
  for (const job of jobs) {
    writeFileSync(join(records, `${job.jobId}.json`), `${JSON.stringify(job)}\n`, 'utf8');
  }
  const indexRoot = join(controllerHome, 'indexes', 'execution-jobs');
  mkdirSync(indexRoot, { recursive: true });
  writeFileSync(
    join(indexRoot, 'active.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      jobs: jobs
        .filter((job) => ACTIVE_JOB_STATUSES.has(job.status))
        .map((job) => ({
          jobId: job.jobId,
          repoId: job.repoId,
          status: job.status,
          priority: job.priority,
          queuedAt: job.queuedAt,
          updatedAt: job.updatedAt,
        })),
    })}\n`,
    'utf8',
  );
}

describe('ExecutionJob native receipt recovery', () => {
  for (const outcome of ['succeeded', 'failed'] as const) {
    test(`recovers ${outcome} from native receipt without copying retired EVD metadata`, () => {
      const controllerHome = tempControllerHome();
      const job = executionJob(`recover-${outcome}`, 'running', { workerPid: 12345 });
      persistFixtureJobs(controllerHome, [job]);
      const receipts = join(executionJobRoot(controllerHome, job.repoId), 'receipts');
      mkdirSync(receipts, { recursive: true });
      const receipt = {
        schemaVersion: 1,
        jobId: job.jobId,
        repoId: job.repoId,
        attempt: job.attempt,
        workerPid: job.workerPid,
        state: 'completed',
        startedAt: job.createdAt,
        completedAt: new Date().toISOString(),
        outcome,
        ...(outcome === 'succeeded'
          ? { result: { output: 'native-result' } }
          : { error: { code: 'TEST_FAILURE', message: 'native-error', retryable: false } }),
        evidenceIds: ['EVD-historical-only'],
      };
      const receiptPath = join(receipts, `${job.jobId}.json`);
      writeFileSync(receiptPath, JSON.stringify({ ...receipt, attempt: job.attempt + 1 }));
      expect(recoverCompletedReceipt(controllerHome, job)).toBeUndefined();
      expect(getExecutionJob(controllerHome, job.repoId, job.jobId).status).toBe('running');
      writeFileSync(receiptPath, JSON.stringify(receipt));
      const recovered = recoverCompletedReceipt(controllerHome, job);
      expect(recovered?.recoveredAs).toBe('completed');
      expect(recovered?.job.status).toBe(outcome);
      expect(recovered?.job.result).toEqual(outcome === 'succeeded' ? { output: 'native-result' } : undefined);
      expect(recovered?.job.error?.code).toBe(outcome === 'failed' ? 'TEST_FAILURE' : undefined);
      const stored = getExecutionJob(controllerHome, job.repoId, job.jobId);
      expect(JSON.stringify(stored)).not.toContain('EVD-historical-only');
      expect(JSON.stringify(summarizeExecutionJobForMcp(stored, undefined))).not.toContain('EVD-historical-only');
      expect(recoverCompletedReceipt(controllerHome, stored)).toBeUndefined();
    });
  }
});

describe('ExecutionJob delegated summary snapshots', () => {
  test('reads child snapshots without reconciling or mutating lifecycle state', () => {
    const repoRoot = tempControllerHome();
    const timestamp = new Date().toISOString();
    const localJob: LocalBridgeJob = {
      schemaVersion: 1,
      jobId: 'local-child',
      action: 'quick-agent-session',
      payload: { title: 'Child run', objective: 'Exercise read-only summary' },
      requestedBy: 'test',
      approval: 'auto',
      status: 'running',
      createdAt: timestamp,
      updatedAt: timestamp,
      runId: 'run-child',
      issueId: 'ISSUE-7',
      taskId: 'task-7',
      ephemeral: false,
    };
    const localJobPath = join(repoRoot, '.ai/harness/local-jobs/local-child/job.json');
    mkdirSync(join(repoRoot, '.ai/harness/local-jobs/local-child'), { recursive: true });
    const localJobContents = `${JSON.stringify(localJob)}\n`;
    writeFileSync(localJobPath, localJobContents, 'utf8');

    // A dead worker with no result would be terminalized by getAgentJob; summaries must not trigger that reconciliation.
    const agentMeta: AgentJobMetaReadShape & { resultPath: string; workerPid: number } = {
      schemaVersion: 3,
      runId: 'run-child',
      issueId: 'ISSUE-7',
      taskId: 'task-7',
      agent: 'codex',
      provider: 'local',
      status: 'running',
      repoRoot,
      worktree: repoRoot,
      createdAt: timestamp,
      resultPath: 'missing-result.json',
      workerPid: 2_147_483_647,
    };
    const agentMetaPath = join(repoRoot, '.ai/harness/jobs/run-child/meta.json');
    mkdirSync(join(repoRoot, '.ai/harness/jobs/run-child'), { recursive: true });
    const agentMetaContents = `${JSON.stringify(agentMeta)}\n`;
    writeFileSync(agentMetaPath, agentMetaContents, 'utf8');

    const job = executionJob('delegated-summary', 'succeeded', {
      type: 'agent-run',
      payload: { operation: 'dispatch_task', target: 'mcp-tool' },
      result: { childReference: { localJobId: 'local-child' } },
    });
    const summary = summarizeExecutionJobForMcp(job, repoRoot);

    expect(summary.childLocalJobStatus).toBe('running');
    expect(summary.childRunStatus).toBe('running');
    expect(summary.childReference).toMatchObject({
      localJobId: 'local-child',
      runId: 'run-child',
      issueId: 'ISSUE-7',
      taskId: 'task-7',
    });
    expect(readFileSync(localJobPath, 'utf8')).toBe(localJobContents);
    expect(readFileSync(agentMetaPath, 'utf8')).toBe(agentMetaContents);
  });
});
