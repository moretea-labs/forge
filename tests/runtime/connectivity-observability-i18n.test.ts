import { describe, expect, test } from 'bun:test';
import {
  classifyConnectivityAttribution,
  createConnectivityObservation,
  deriveExecutionJobTimingSnapshot,
} from '../../src/runtime/diagnostics/connectivity-observability';

describe('connectivity-observability i18n codes', () => {
  test('emits stable summaryCode across attribution branches while keeping legacy summary', () => {
    const controllerIssue = classifyConnectivityAttribution({
      observations: [
        createConnectivityObservation('controller_daemon', 'Controller', 'failed', 'down'),
      ],
    });
    expect(controllerIssue.summaryCode).toBe('controller_or_scheduler_issue');
    expect(controllerIssue.summary.length).toBeGreaterThan(0);

    const publicPath = classifyConnectivityAttribution({
      observations: [
        createConnectivityObservation('local_mcp', 'Local MCP', 'ready', 'ok'),
        createConnectivityObservation('public_mcp', 'Public MCP', 'degraded', 'slow'),
        createConnectivityObservation('local_bridge', 'Local Bridge', 'ready', 'ok'),
        createConnectivityObservation('controller_daemon', 'Controller', 'ready', 'ok'),
        createConnectivityObservation('scheduler', 'Scheduler', 'ready', 'ok'),
      ],
    });
    expect(publicPath.summaryCode).toBe('public_mcp_path_unstable');

    const healthy = classifyConnectivityAttribution({
      observations: [
        createConnectivityObservation('local_mcp', 'Local MCP', 'ready', 'ok'),
      ],
    });
    expect(healthy.summaryCode).toBe('no_anomaly_detected');

    const unknown = classifyConnectivityAttribution({
      observations: [
        createConnectivityObservation('local_mcp', 'Local MCP', 'unknown', 'pending'),
      ],
    });
    expect(unknown.summaryCode).toBe('insufficient_evidence');
  });

  test('emits stable stageCode on execution job timing snapshots', () => {
    const queued = deriveExecutionJobTimingSnapshot({
      jobId: 'j1',
      status: 'waiting_for_workspace',
      queuedAt: '2026-12-22T00:00:00.000Z',
      payload: { operation: 'run_check' },
    });
    expect(queued.stageCode).toBe('queued');

    const running = deriveExecutionJobTimingSnapshot({
      jobId: 'j2',
      status: 'running',
      queuedAt: '2026-12-22T00:00:00.000Z',
      startedAt: '2026-12-22T00:00:01.000Z',
      payload: { operation: 'run_check' },
    });
    expect(running.stageCode).toBe('running');

    const done = deriveExecutionJobTimingSnapshot({
      jobId: 'j3',
      status: 'succeeded',
      queuedAt: '2026-12-22T00:00:00.000Z',
      startedAt: '2026-12-22T00:00:01.000Z',
      finishedAt: '2026-12-22T00:00:03.000Z',
      payload: { operation: 'run_check' },
    });
    expect(done.stageCode).toBe('terminal');
  });
});
