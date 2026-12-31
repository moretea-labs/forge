import { describe, expect, test } from 'bun:test';
import {
  MCP_TRUNCATED_TEXT_MESSAGE,
  budgetMcpTextMirror,
  refreshMcpTextMirror,
} from '../../adapters/mcp/response-text';
import { createServer, type ServerResponse } from 'http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { InMemoryTransport, Server } from '@modelcontextprotocol/server';
import {
  Client,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { forgeToolSurfaceFingerprint } from '../../src/runtime/shared/runtime-config';
import { mcpToolDefinitionToSdk } from '../../packages/protocols/mcp/tool-contract';
import {
  CANONICAL_RUNTIME_CONNECT_TIMEOUT_MS,
  CANONICAL_RUNTIME_HANDOFF_WAIT_MS,
  CANONICAL_RUNTIME_TOOL_CALL_TIMEOUT_MS,
  DEFAULT_CANONICAL_RUNTIME_PROXY_LANES,
  MAX_CANONICAL_RUNTIME_PROXY_LANES,
  callCanonicalRuntimeToolWithReplay,
  canonicalRuntimeForwardingIdentity,
  chatgptHostSessionIdFromMcpMeta,
  canonicalRuntimeProxyLaneLimit,
  canonicalRuntimeReleaseHandoffInProgress,
  canonicalRuntimeToolCallFailureIsCutoverOutcomeUnknown,
  canonicalRuntimeToolCallFailureIsTransient,
  canonicalRuntimeToolCallIsReplaySafe,
  createCanonicalRuntimeProxy,
  createCanonicalRuntimeLaneScheduler,
  createForgeMcpServerFromContext,
  createMcpToolContext,
  deriveCanonicalForwardingTiming,
  readCanonicalRuntimeToolSchema,
  retryCanonicalRuntimeConnectDuringHandoff,
  sameCanonicalRuntimeProxyIdentity,
  waitForCanonicalRuntimeReleaseHandoff,
  type CanonicalRuntimeProxy,
  type CanonicalRuntimeToolSchema,
} from '../../adapters/mcp/server';
import {
  createModernMcpHttpHandler,
  isMcpToolsListRequest,
  mcpSessionToolSurfaceFingerprintIsCurrent,
  resolveMcpSessionCurrentFingerprint,
} from '../../adapters/mcp/transports/http';
import {
  RUNTIME_MCP_CUTOVER_OUTCOME_UNKNOWN,
  RUNTIME_MCP_REQUEST_DRAIN_TIMEOUT_MS,
  closeRuntimeMcpTransportResources,
  startRuntimeMcpTransport,
} from '../../src/runtime/root/mcp-transport';
import { writeRuntimeStatusSnapshot } from '../../src/runtime/root/status';
import { addRepositoryCheckout, registerRepository } from '../../src/runtime/repositories/registry';
import { callRepositoryTool } from '../../src/runtime/control-plane/facade/repository-tool-dispatch';
import { waitRepositoryCommandProcess } from '../../src/runtime/execution/process-runtime/command-facade';
import { cognitionReadPort } from '../../src/runtime/control-plane/persistence/cognition-store';
import { ensureForgeInstanceIdentity } from '../../packages/kernel/identity/api/index';
import {
  writeProjectIdentity,
  writeProjectPlacement,
  writeWorkspaceIdentity,
} from '../../src/runtime/control-plane/workspace/workspace-store';
import { processToolDefinitions } from '../../adapters/mcp/runtime-gateway/process-tools';
import { routeDurableMcpCall } from '../../adapters/mcp/runtime-gateway/router';
import { callProcessTool } from '../../src/runtime/execution/process-runtime/tool-dispatch';
import { resetIosDevelopmentHooksForTest, setIosDevelopmentHooksForTest } from '../../src/runtime/safe-tooling';

describe('MCP text-channel response budget', () => {
  test('preserves a compact text summary across cognition and both trace layers', () => {
    const structured = { repoId: 'repo-test', stdout: '日志'.repeat(32768) };
    const summary = { repoId: 'repo-test', truncatedTextChannel: true, message: MCP_TRUNCATED_TEXT_MESSAGE };
    const cognition = { cognitionSettlement: { accepted: true } };
    const canonical = { responseMeta: { traceId: 'canonical' } };
    const gateway = { responseMeta: { traceId: 'gateway', canonicalTraceId: 'canonical' } };
    let mirror = JSON.stringify(summary);
    mirror = refreshMcpTextMirror(mirror, { ...structured, ...cognition }, cognition);
    mirror = refreshMcpTextMirror(mirror, { ...structured, ...cognition, ...canonical }, canonical);
    mirror = refreshMcpTextMirror(mirror, { ...structured, ...cognition, ...gateway }, gateway);
    expect(JSON.parse(mirror)).toEqual({ ...summary, ...cognition, ...gateway });
    expect(Buffer.byteLength(mirror)).toBeLessThan(1024);
    expect(structured.stdout.length).toBe(65536);
  });

  test('bounds oversized successful text mirrors while preserving authority fields and bounded head/tail previews', () => {
    const structured = {
      repoId: 'repo-test',
      process: { processId: 'proc-test', status: 'succeeded' },
      exitCode: 0,
      stdout: 'HEAD_MARKER\n' + 'x'.repeat(64 * 1024) + '\nTAIL_MARKER',
      responseMeta: { traceId: 'trace-test' },
    };
    const full = JSON.stringify(structured);
    const mirror = budgetMcpTextMirror(full, structured);
    expect(Buffer.byteLength(mirror, 'utf8')).toBeLessThanOrEqual(16 * 1024);
    const parsed = JSON.parse(mirror) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      repoId: 'repo-test',
      processId: 'proc-test',
      status: 'succeeded',
      exitCode: 0,
      responseMeta: { traceId: 'trace-test' },
      truncatedTextChannel: true,
      message: MCP_TRUNCATED_TEXT_MESSAGE,
    });
    expect(parsed.stdoutBytes).toBe(Buffer.byteLength(structured.stdout, 'utf8'));
    expect(String(parsed.stdoutPreview)).toContain('HEAD_MARKER');
    expect(String(parsed.stdoutPreview)).toContain('TAIL_MARKER');
    expect(String(parsed.stdoutPreview)).toContain('[truncated');

    const fileRead = {
      path: 'adapters/mcp/instructions.ts',
      startLine: 1,
      endLine: 50,
      totalLines: 50,
      content: '1: FIRST_LINE\n' + 'y'.repeat(32 * 1024) + '\n50: LAST_LINE',
    };
    const fileMirror = budgetMcpTextMirror(JSON.stringify(fileRead), fileRead);
    expect(Buffer.byteLength(fileMirror, 'utf8')).toBeLessThanOrEqual(16 * 1024);
    const parsedFile = JSON.parse(fileMirror) as Record<string, unknown>;
    expect(parsedFile).toMatchObject({
      path: 'adapters/mcp/instructions.ts',
      startLine: 1,
      endLine: 50,
      totalLines: 50,
      truncatedTextChannel: true,
    });
    expect(String(parsedFile.contentPreview)).toContain('FIRST_LINE');
    expect(String(parsedFile.contentPreview)).toContain('LAST_LINE');
    // Refreshing metadata must still keep the mirror under the 16KB budget.
    const refreshed = refreshMcpTextMirror(fileMirror, fileRead, { responseMeta: { traceId: 'gw' } });
    expect(Buffer.byteLength(refreshed, 'utf8')).toBeLessThanOrEqual(16 * 1024);
  });

  test('preserves compact repository and plugin list projections when text mirror exceeds budget', () => {
    const repoList = {
      sources: [
        {
          sourceId: 'src_1',
          displayName: 'moretea-labs/forge',
          installations: [
            { repoId: 'repo_forge', displayName: 'forge', path: '/tmp/forge', extra: 'x'.repeat(20 * 1024) },
          ],
        },
      ],
      sourceCount: 1,
      repositoryCount: 1,
      next: 'Select an installation repoId.',
    };
    const repoMirror = JSON.parse(budgetMcpTextMirror(JSON.stringify(repoList), repoList)) as Record<string, unknown>;
    expect(repoMirror.truncatedTextChannel).toBe(true);
    expect(repoMirror.sourceCount).toBe(1);
    expect(repoMirror.sources).toEqual([
      {
        sourceId: 'src_1',
        displayName: 'moretea-labs/forge',
        installations: [{ repoId: 'repo_forge', displayName: 'forge', path: '/tmp/forge' }],
      },
    ]);

    const pluginList = {
      result: {
        result: {
          plugins: [
            {
              pluginId: 'computer',
              displayName: 'Forge Computer',
              kind: 'first_party',
              enabled: true,
              lifecycle: { state: 'enabled' },
              health: { state: 'ready' },
              readiness: { failureKind: 'none' },
              actionCount: 76,
              hugeBlob: 'y'.repeat(20 * 1024),
            },
            {
              pluginId: 'agentmail',
              displayName: 'AgentMail',
              kind: 'external',
              enabled: true,
              lifecycle: { state: 'enabled' },
              health: { state: 'degraded' },
              readiness: { failureKind: 'unprobed' },
              actionCount: 12,
            },
          ],
          counts: { total: 1, ready: 1 },
        },
      },
    };
    const pluginMirror = JSON.parse(budgetMcpTextMirror(JSON.stringify(pluginList), pluginList)) as Record<
      string,
      unknown
    >;
    expect(pluginMirror.truncatedTextChannel).toBe(true);
    expect(pluginMirror.counts).toEqual({ total: 1, ready: 1 });
    expect(pluginMirror.plugins).toEqual([
      {
        pluginId: 'computer',
        displayName: 'Forge Computer',
        kind: 'first_party',
        enabled: true,
        lifecycleState: 'enabled',
        healthState: 'ready',
        failureKind: 'none',
        actionCount: 76,
      },
      {
        pluginId: 'agentmail',
        displayName: 'AgentMail',
        kind: 'external',
        enabled: true,
        lifecycleState: 'enabled',
        healthState: 'unprobed',
        failureKind: 'unprobed',
        actionCount: 12,
      },
    ]);
  });

  test('preserves compact bot.control run, phase, and gate fields when text mirror truncates', () => {
    const botRunPayload = {
      repoId: 'repo-test',
      run: {
        runId: 'shenbaobao-product-dev-live',
        botId: 'product-dev',
        repoId: 'repo-test',
        status: 'active',
        activePhaseIndex: 0,
        activeRequirementId: 'req-123',
        focusTag: 'design_slice_ocr',
        totalTurns: 4,
        updatedAt: '2026-12-21T13:00:00.000Z',
        allowedPaths: ['apps/ios/Foo.swift'],
        hugeHistory: 'x'.repeat(20 * 1024),
      },
      activePhase: {
        id: 'design_slice',
        title: 'Design Slice',
        writePolicy: 'readonly',
        maxTurns: 3,
        exitGate: {
          requireSelectedRequirement: true,
          requiredArtifactKeys: ['userGoal', 'minimalSlice'],
        },
      },
      bot: {
        botId: 'product-dev',
        name: 'Product Dev',
        systemInstructions: 'y'.repeat(10 * 1024),
        cadencePolicy: {
          phases: [
            { id: 'design_slice', writePolicy: 'readonly' },
            { id: 'review_optimize', writePolicy: 'readonly' },
          ],
        },
      },
    };
    const botMirror = JSON.parse(budgetMcpTextMirror(JSON.stringify(botRunPayload), botRunPayload)) as Record<
      string,
      unknown
    >;
    expect(botMirror.truncatedTextChannel).toBe(true);
    expect(botMirror.run).toEqual({
      runId: 'shenbaobao-product-dev-live',
      botId: 'product-dev',
      repoId: 'repo-test',
      status: 'active',
      activePhaseIndex: 0,
      activeRequirementId: 'req-123',
      focusTag: 'design_slice_ocr',
      totalTurns: 4,
      updatedAt: '2026-12-21T13:00:00.000Z',
      allowedPaths: ['apps/ios/Foo.swift'],
    });
    expect(botMirror.activePhase).toEqual({
      id: 'design_slice',
      title: 'Design Slice',
      writePolicy: 'readonly',
      maxTurns: 3,
      exitGate: {
        requireSelectedRequirement: true,
        requiredArtifactKeys: ['userGoal', 'minimalSlice'],
      },
    });
    expect(botMirror.bot).toEqual({
      botId: 'product-dev',
      name: 'Product Dev',
      phases: ['design_slice(readonly)', 'review_optimize(readonly)'],
    });
  });

  test('preserves object directive and activeRuns in truncated bot.control mirrors', () => {
    const directivePayload = {
      repoId: 'repo-test',
      bot: {
        botId: 'forge-core-dev',
        name: 'Forge Core Dev',
        systemInstructions: 'z'.repeat(18 * 1024),
        cadencePolicy: {
          phases: [
            { id: 'triage_design', writePolicy: 'readonly' },
            { id: 'implement', writePolicy: 'scoped' },
          ],
        },
      },
      run: {
        runId: 'forge-core-dev-live',
        botId: 'forge-core-dev',
        repoId: 'repo-test',
        status: 'active',
        activePhaseIndex: 1,
        activePhaseId: 'implement',
        writePolicy: 'scoped',
        activeRequirementId: 'req_forge_migrated_gh_300',
        totalTurns: 211,
      },
      directive: {
        phaseId: 'implement',
        phaseIndex: 1,
        phaseCount: 2,
        title: 'Implement',
        objective: 'x'.repeat(4000),
        writePolicy: 'scoped',
        activeRequirementId: 'req_forge_migrated_gh_300',
        exitGate: { requireEvidenceRefs: true, requiredArtifactKeys: ['verification'] },
        missingArtifactKeys: ['verification'],
        phaseTurns: 1,
        effectiveMaxTurns: 4,
        remainingTurns: 3,
        remainingMinutes: 45,
        deliveryLocked: false,
        shiftRequired: false,
        nextPhaseId: 'triage_design',
        nextPhaseTitle: 'Triage & Design',
        allowedPaths: ['adapters/mcp/response-text.ts'],
      },
      activeRuns: [
        {
          runId: 'forge-core-dev-live',
          botId: 'forge-core-dev',
          activePhaseId: 'implement',
          writePolicy: 'scoped',
        },
      ],
    };
    const mirror = JSON.parse(budgetMcpTextMirror(JSON.stringify(directivePayload), directivePayload)) as Record<
      string,
      unknown
    >;
    expect(mirror.truncatedTextChannel).toBe(true);
    expect(mirror.directive).toEqual({
      phaseId: 'implement',
      phaseIndex: 1,
      phaseCount: 2,
      title: 'Implement',
      writePolicy: 'scoped',
      activeRequirementId: 'req_forge_migrated_gh_300',
      exitGate: { requireEvidenceRefs: true, requiredArtifactKeys: ['verification'] },
      missingArtifactKeys: ['verification'],
      phaseTurns: 1,
      effectiveMaxTurns: 4,
      remainingTurns: 3,
      remainingMinutes: 45,
      shiftRequired: false,
      nextPhaseId: 'triage_design',
      nextPhaseTitle: 'Triage & Design',
      allowedPaths: ['adapters/mcp/response-text.ts'],
    });
    expect(mirror.activeRuns).toEqual([
      {
        runId: 'forge-core-dev-live',
        botId: 'forge-core-dev',
        activePhaseId: 'implement',
        writePolicy: 'scoped',
      },
    ]);
    expect(mirror.activeRunCount).toBe(1);
  });

  test('shrinks runs and activeRuns slices to stay within budget instead of dropping bot.control projection', () => {
    const makeRun = (i: number) => ({
      runId: `run-${i}-with-long-identifier-to-press-budget`,
      botId: 'forge-core-dev',
      repoId: 'repo-test-with-long-suffix',
      status: 'active',
      activePhaseIndex: 1,
      activePhaseId: 'implement',
      writePolicy: 'scoped',
      activeRequirementId: `req_forge_migrated_gh_${300 + i}`,
      focusTag: `focus_tag_long_value_${i}_${'f'.repeat(80)}`,
      totalTurns: 10 + i,
    });
    const payload = {
      repoId: 'repo-test',
      runs: Array.from({ length: 20 }, (_, i) => makeRun(i)),
      activeRuns: Array.from({ length: 10 }, (_, i) => makeRun(i)),
      directive: {
        phaseId: 'implement',
        writePolicy: 'scoped',
        activeRequirementId: 'req_forge_migrated_gh_300',
      },
      padding: 'x'.repeat(20 * 1024),
    };
    const budget = 3200;
    const mirrorText = budgetMcpTextMirror(JSON.stringify(payload), payload, false, budget);
    expect(Buffer.byteLength(mirrorText, 'utf8')).toBeLessThanOrEqual(budget);
    const mirror = JSON.parse(mirrorText) as Record<string, unknown>;
    expect(mirror.truncatedTextChannel).toBe(true);
    expect(mirror.directive).toEqual({
      phaseId: 'implement',
      writePolicy: 'scoped',
      activeRequirementId: 'req_forge_migrated_gh_300',
    });
    expect(mirror.runCount).toBe(20);
    expect(mirror.activeRunCount).toBe(10);
    const shrunkRuns = (mirror.runs as unknown[] | undefined) ?? [];
    const shrunkActiveRuns = (mirror.activeRuns as unknown[] | undefined) ?? [];
    expect(shrunkRuns.length).toBeLessThan(20);
    expect(shrunkActiveRuns.length).toBeLessThan(10);
  });

  test('bounds oversized dir.objective inside compactBotDirective when text mirror truncates', () => {
    const payload = {
      repoId: 'repo-test',
      directive: {
        phaseId: 'verify',
        writePolicy: 'open',
        activeRequirementId: 'req_forge_migrated_gh_300',
        release: { version: '1.0.0', mode: 'verify' },
        objective: 'O'.repeat(4000),
      },
      padding: 'x'.repeat(20 * 1024),
    };
    const mirrorText = budgetMcpTextMirror(JSON.stringify(payload), payload);
    const mirror = JSON.parse(mirrorText) as Record<string, unknown>;
    expect(mirror.truncatedTextChannel).toBe(true);
    const dir = mirror.directive as Record<string, unknown>;
    expect(dir.phaseId).toBe('verify');
    expect(dir.activeRequirementId).toBe('req_forge_migrated_gh_300');
    expect(typeof dir.objective).toBe('string');
    expect(Buffer.byteLength(dir.objective as string, 'utf8')).toBeLessThanOrEqual(600);
    expect(dir.objective as string).toContain('truncated');
  });

  test('progressively shrinks single-directive bot.control projection when runs and activeRuns are absent', () => {
    const payload = {
      repoId: 'repo-test',
      directive: {
        phaseId: 'implement',
        writePolicy: 'scoped',
        activeRequirementId: 'req_forge_migrated_gh_300',
        title: 'T'.repeat(200),
        blockedReason: 'B'.repeat(200),
        release: { version: '1.0.0', notes: 'N'.repeat(400) },
        objective: 'O'.repeat(600),
        allowedPaths: Array.from({ length: 12 }, (_, i) => `adapters/mcp/file-${i}-${'p'.repeat(40)}.ts`),
        missingArtifactKeys: Array.from({ length: 12 }, (_, i) => `artifact_${i}_${'a'.repeat(30)}`),
      },
      warnings: Array.from({ length: 12 }, (_, i) => `warning_${i}_${'w'.repeat(60)}`),
      reasons: Array.from({ length: 12 }, (_, i) => `reason_${i}_${'r'.repeat(60)}`),
      padding: 'x'.repeat(20 * 1024),
    };
    const budget = 1400;
    const mirrorText = budgetMcpTextMirror(JSON.stringify(payload), payload, false, budget);
    expect(Buffer.byteLength(mirrorText, 'utf8')).toBeLessThanOrEqual(budget);
    const mirror = JSON.parse(mirrorText) as Record<string, unknown>;
    expect(mirror.truncatedTextChannel).toBe(true);
    const dir = mirror.directive as Record<string, unknown>;
    expect(dir.phaseId).toBe('implement');
    expect(dir.writePolicy).toBe('scoped');
    expect(dir.activeRequirementId).toBe('req_forge_migrated_gh_300');
  });

  test('preserves compact rh_context capabilityLookup and capabilitySearch summaries when truncated', () => {
    const lookupPayload = {
      status: 'ok',
      summary: 'Exact capability bot.control is available.',
      data: {
        capabilityLookup: {
          requestedCapabilityId: 'bot.control',
          found: true,
          descriptor: {
            capabilityId: 'bot.control',
            title: 'Bot Control',
            executeWith: 'capability_execute',
            summary: 'Manage Bot runs and phase transitions.',
          },
          coreCapability: {
            capabilityId: 'bot.control',
            executeWith: 'capability_execute',
            actions: [
              {
                action: 'session_open',
                argumentsSchema: {
                  type: 'object',
                  required: ['bot_id', 'run_id'],
                  properties: { bot_id: { type: 'string' }, run_id: { type: 'string' } },
                },
              },
              {
                action: 'advance_phase',
                argumentsSchema: {
                  type: 'object',
                  required: ['run_id'],
                  properties: { run_id: { type: 'string' }, summary: { type: 'string' } },
                },
              },
            ],
          },
        },
      },
      padding: 'x'.repeat(20 * 1024),
    };
    const lookupMirror = JSON.parse(budgetMcpTextMirror(JSON.stringify(lookupPayload), lookupPayload)) as Record<string, unknown>;
    expect(lookupMirror.truncatedTextChannel).toBe(true);
    const lookup = lookupMirror.capabilityLookup as Record<string, unknown>;
    expect(lookup.requestedCapabilityId).toBe('bot.control');
    expect(lookup.found).toBe(true);
    const core = lookup.coreCapability as { actions: Array<{ action: string; required?: string[] }> };
    expect(core.actions.map((a) => a.action)).toEqual(['session_open', 'advance_phase']);
    expect(core.actions[0].required).toEqual(['bot_id', 'run_id']);

    const searchPayload = {
      status: 'ok',
      summary: 'Found 2 capability candidate(s)',
      data: {
        capabilitySearch: {
          query: 'requirement close',
          matches: [
            { capabilityId: 'bot.control', title: 'Bot Control', executeWith: 'capability_execute', summary: 'Bot lifecycle' },
            { capabilityId: 'project.semantics', title: 'Project Semantics', executeWith: 'capability_execute', summary: 'Requirements' },
          ],
        },
      },
      padding: 'y'.repeat(20 * 1024),
    };
    const searchMirror = JSON.parse(budgetMcpTextMirror(JSON.stringify(searchPayload), searchPayload)) as Record<string, unknown>;
    expect(searchMirror.truncatedTextChannel).toBe(true);
    const search = searchMirror.capabilitySearch as { matches: Array<{ capabilityId: string }>; matchCount: number };
    expect(search.matchCount).toBe(2);
    expect(search.matches.map((m) => m.capabilityId)).toEqual(['bot.control', 'project.semantics']);
  });

  test('keeps more of the tail for oversized stdout/stderr build logs', () => {
    const stdout = `${'warning: noisy line\n'.repeat(1800)}** TEST FAILED **\nfinal error line`;
    const payload = { repoId: 'repo-test', exitCode: 65, ok: false, stdout };
    const mirror = JSON.parse(budgetMcpTextMirror(JSON.stringify(payload), payload, false, 4096)) as Record<string, unknown>;
    expect(mirror.truncatedTextChannel).toBe(true);
    expect(typeof mirror.stdoutPreview).toBe('string');
    expect(mirror.stdoutPreview as string).toContain('** TEST FAILED **');
    expect(mirror.stdoutPreview as string).toContain('final error line');
  });

  test('keeps small successful mirrors and oversized error mirrors complete', () => {
    const small = { repoId: 'repo-test', status: 'ok' };
    expect(budgetMcpTextMirror(JSON.stringify(small), small)).toBe(JSON.stringify(small));

    const error = { error: { code: 'TEST', details: 'x'.repeat(20 * 1024) } };
    const fullError = JSON.stringify(error);
    expect(budgetMcpTextMirror(fullError, error, true)).toBe(fullError);
  });

  test('keeps ordinary and error text mirrors complete; nested or malformed markers do not trigger truncation', () => {
    const structured = { error: { message: MCP_TRUNCATED_TEXT_MESSAGE }, responseMeta: { traceId: 'trace' } };
    for (const prior of ['not JSON', JSON.stringify(structured), '{"truncatedTextChannel":true,']) {
      expect(refreshMcpTextMirror(prior, structured, { responseMeta: structured.responseMeta })).toBe(
        JSON.stringify(structured),
      );
    }
  });
});

describe('MCP tool cognition settlement', () => {
  test('keeps routine reads lean and settles model-authored learning on a successful execution outcome', async () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-mcp-cognition-settlement-'));
    const controllerHome = join(root, 'controller');
    const repoRoot = join(root, 'repo');
    mkdirSync(repoRoot, { recursive: true });
    runPostFinalizeGit(repoRoot, ['init', '-b', 'main']);
    runPostFinalizeGit(repoRoot, ['config', 'user.name', 'Forge Cognition Test']);
    runPostFinalizeGit(repoRoot, ['config', 'user.email', 'forge-cognition@example.test']);
    writeFileSync(join(repoRoot, 'README.md'), 'ordinary cognition settlement\n');
    runPostFinalizeGit(repoRoot, ['add', 'README.md']);
    runPostFinalizeGit(repoRoot, ['commit', '-m', 'init']);
    const repository = registerRepository({ path: repoRoot, controllerHome, defaultBranch: 'main' });
    const instance = ensureForgeInstanceIdentity({
      controllerHome,
      preferredInstanceId: 'forge-mcp-cognition-settlement',
      label: 'MCP Cognition Settlement Test',
    });
    const workspaceId = 'workspace-mcp-cognition-settlement';
    const projectId = 'project-mcp-cognition-settlement';
    writeWorkspaceIdentity({ controllerHome, value: { workspaceId, title: 'MCP Cognition Settlement Workspace' } });
    writeProjectIdentity({
      controllerHome,
      value: { projectId, workspaceId, displayName: 'MCP Cognition Settlement Project' },
    });
    writeProjectPlacement({
      controllerHome,
      value: {
        projectId,
        forgeInstanceId: instance.instanceId,
        repositoryId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
      },
    });

    const context = {
      ...createMcpToolContext({ controllerHome, profile: 'controller' }),
      principalId: 'controller-http-client',
      sessionId: 'session-mcp-cognition-settlement',
      controllerInstanceId: 'runtime-mcp-cognition-settlement',
      controllerType: 'chatgpt' as const,
    };
    const server = createForgeMcpServerFromContext(context);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'mcp-cognition-settlement', version: '1.0.0' }, { capabilities: {} });
    await client.connect(clientTransport);
    try {
      const listed = await client.listTools();
      const schemaProperties = (name: string): Record<string, unknown> => {
        const tool = listed.tools.find((entry) => entry.name === name);
        const schema = tool?.inputSchema as { properties?: Record<string, unknown> } | undefined;
        return schema?.properties ?? {};
      };
      const repositoryReadProperties = schemaProperties('read_repository_file');
      const executeCommandProperties = schemaProperties('execute_command');
      const processWaitProperties = schemaProperties('process_wait');
      const resultReadProperties = schemaProperties('result_read');
      expect(repositoryReadProperties.cognition_settlement).toBeUndefined();
      expect(executeCommandProperties.cognition_settlement).toBeUndefined();
      expect(executeCommandProperties.admission_timeout_ms).toBeUndefined();
      expect(executeCommandProperties.queue_timeout_ms).toBeUndefined();
      expect(executeCommandProperties.execution_timeout_ms).toBeUndefined();
      expect(executeCommandProperties.interactive_wait_ms).toBeDefined();
      expect(executeCommandProperties.wait_ms).toBeDefined();
      expect(processWaitProperties.cognition_settlement).toBeDefined();
      expect(resultReadProperties.cognition_settlement).toBeDefined();

      const result = await client.callTool({
        name: 'execute_command',
        arguments: {
          repo_id: repository.repoId,
          command: ['git', 'status', '--short'],
          cognition_settlement: {
            learning_signals: [
              {
                scope_kind: 'project',
                kind: 'principle',
                valence: 'positive',
                summary:
                  'Meaningful execution outcomes can settle reusable learning without a separate learning lifecycle.',
                concepts: ['mcp.cognition.settlement', 'execution-outcome'],
                facets: ['architecture'],
                admission_source: 'controller_observation',
                portability: 'local',
                salience: 0.9,
                confidence: 0.9,
                utility: 0.9,
              },
            ],
          },
        },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        cognitionSettlement: { recorded: true, storedMemoryIds: [expect.any(String)] },
      });
      const stored = cognitionReadPort(controllerHome).exactByConcept(
        [{ schemaVersion: 1, kind: 'project', id: projectId }],
        ['mcp.cognition.settlement'],
        4,
      );
      expect(stored).toHaveLength(1);
      expect(stored[0]?.provenance.sourceKind).toBe('controller');
    } finally {
      await client.close();
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('MCP canonical Runtime proxy routing', () => {
  test('bounds inner Runtime proxy lanes and leases them exclusively under concurrency', async () => {
    expect(canonicalRuntimeProxyLaneLimit(undefined)).toBe(DEFAULT_CANONICAL_RUNTIME_PROXY_LANES);
    expect(canonicalRuntimeProxyLaneLimit('0')).toBe(DEFAULT_CANONICAL_RUNTIME_PROXY_LANES);
    expect(canonicalRuntimeProxyLaneLimit('999')).toBe(MAX_CANONICAL_RUNTIME_PROXY_LANES);
    expect(canonicalRuntimeProxyLaneLimit('3')).toBe(3);

    const scheduler = createCanonicalRuntimeLaneScheduler(2);
    const first = await scheduler.acquire();
    const second = await scheduler.acquire();
    expect(first).not.toBe(second);
    expect(scheduler.size()).toBe(2);

    let thirdResolved = false;
    const thirdPromise = scheduler.acquire().then((laneId) => {
      thirdResolved = true;
      return laneId;
    });
    await Bun.sleep(1);
    expect(thirdResolved).toBe(false);

    scheduler.release(first);
    expect(await thirdPromise).toBe(first);
    scheduler.release(second);
    scheduler.release(first);
    scheduler.close();
    await expect(scheduler.acquire()).rejects.toThrow('CANONICAL_RUNTIME_PROXY_CLOSED');
  });

  test('reserves proxy capacity for interactive calls when process_wait saturates its lane budget', async () => {
    const scheduler = createCanonicalRuntimeLaneScheduler(3);
    const waitLane = await scheduler.acquire('wait');
    let secondWaitResolved = false;
    const secondWait = scheduler.acquire('wait').then((laneId) => {
      secondWaitResolved = true;
      return laneId;
    });
    await Bun.sleep(1);
    expect(secondWaitResolved).toBe(false);

    const interactiveLane = await scheduler.acquire('interactive');
    expect(interactiveLane).not.toBe(waitLane);
    scheduler.release(waitLane);
    expect(await secondWait).toBe(waitLane);
    scheduler.release(interactiveLane);
    scheduler.release(waitLane);
    scheduler.close();
  });

  test('invalidates a hot inner lane when the Canonical Runtime instance changes at the same endpoint and token', () => {
    const baseline = {
      endpoint: new URL('http://127.0.0.1:8766/mcp-bearer'),
      token: 'fixture-token',
      runtimeInstanceId: 'runtime-a',
    };
    expect(sameCanonicalRuntimeProxyIdentity(baseline, { ...baseline })).toBe(true);
    expect(sameCanonicalRuntimeProxyIdentity(baseline, { ...baseline, runtimeInstanceId: 'runtime-b' })).toBe(false);
  });

  test('replays one transient inner disconnect for an execute_command with a stable request id and no Work', async () => {
    const args = {
      repo_id: 'repo-fixture',
      request_id: 'stable-process-request',
      command: ['bun', 'x', 'tsc', '--noEmit'],
    };
    expect(canonicalRuntimeToolCallIsReplaySafe('execute_command', args)).toBe(true);
    expect(canonicalRuntimeToolCallIsReplaySafe('execute_command', { ...args, request_id: '' })).toBe(false);
    expect(canonicalRuntimeToolCallIsReplaySafe('rh_project', args)).toBe(false);
    expect(
      canonicalRuntimeToolCallIsReplaySafe('computer_console_unlock_prepare', { confirm_authorization: true }),
    ).toBe(false);
    for (const name of [
      'computer_console_unlock_enroll',
      'computer_console_unlock_status',
      'computer_console_unlock_recover',
      'computer_console_unlock_revoke',
    ]) {
      expect(canonicalRuntimeToolCallIsReplaySafe(name, { confirm_authorization: true })).toBe(false);
    }
    expect(
      canonicalRuntimeToolCallIsReplaySafe('computer_console_unlock', {
        credential_handle: '11111111-1111-4111-8111-111111111111',
        confirm_authorization: true,
      }),
    ).toBe(false);
    expect(
      canonicalRuntimeToolCallFailureIsTransient(new SdkError(SdkErrorCode.ConnectionClosed, 'connection closed')),
    ).toBe(true);
    expect(
      canonicalRuntimeToolCallFailureIsTransient(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })),
    ).toBe(true);
    expect(
      canonicalRuntimeToolCallFailureIsTransient(
        new SdkHttpError(SdkErrorCode.ConnectionClosed, 'expired inner Runtime session', {
          status: 404,
          statusText: 'Not Found',
        }),
      ),
    ).toBe(true);
    const cutoverOutcomeUnknown = new SdkHttpError(SdkErrorCode.ConnectionClosed, 'runtime cutover outcome unknown', {
      status: 409,
      statusText: 'Conflict',
    });
    expect(canonicalRuntimeToolCallFailureIsTransient(cutoverOutcomeUnknown)).toBe(false);
    expect(canonicalRuntimeToolCallFailureIsCutoverOutcomeUnknown(cutoverOutcomeUnknown)).toBe(true);
    expect(
      canonicalRuntimeToolCallFailureIsCutoverOutcomeUnknown(
        new SdkHttpError(SdkErrorCode.ConnectionClosed, 'semantic HTTP conflict', {
          status: 409,
          statusText: 'Conflict',
        }),
      ),
    ).toBe(false);
    expect(canonicalRuntimeToolCallFailureIsCutoverOutcomeUnknown(new Error('Connection closed'))).toBe(false);
    expect(canonicalRuntimeToolCallFailureIsTransient(new Error('WORK_CONTROLLER_CLAIM_REQUIRED'))).toBe(false);

    let calls = 0;
    let reconnects = 0;
    const result = await callCanonicalRuntimeToolWithReplay({
      name: 'execute_command',
      args,
      call: async () => {
        calls += 1;
        if (calls === 1) throw new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed');
        return 'original-process';
      },
      reconnect: async () => {
        reconnects += 1;
      },
    });
    expect(result).toBe('original-process');
    expect(calls).toBe(2);
    expect(reconnects).toBe(1);

    let unkeyedCalls = 0;
    let unkeyedReconnects = 0;
    await expect(
      callCanonicalRuntimeToolWithReplay({
        name: 'execute_command',
        args: { ...args, request_id: '' },
        call: async () => {
          unkeyedCalls += 1;
          throw new Error('Connection closed');
        },
        reconnect: async () => {
          unkeyedReconnects += 1;
        },
      }),
    ).rejects.toThrow('Connection closed');
    expect(unkeyedCalls).toBe(1);
    expect(unkeyedReconnects).toBe(0);

    let cutoverCalls = 0;
    let cutoverReconnects = 0;
    await expect(
      callCanonicalRuntimeToolWithReplay({
        name: 'execute_command',
        args,
        call: async () => {
          cutoverCalls += 1;
          throw new SdkHttpError(SdkErrorCode.ConnectionClosed, 'runtime cutover outcome unknown', {
            status: 409,
            statusText: 'Conflict',
          });
        },
        reconnect: async () => {
          cutoverReconnects += 1;
        },
      }),
    ).rejects.toThrow(RUNTIME_MCP_CUTOVER_OUTCOME_UNKNOWN);
    expect(cutoverCalls).toBe(1);
    expect(cutoverReconnects).toBe(0);
  });

  test('a lost proxy response reconciles one real Process without a second effect', async () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-proxy-response-loss-'));
    const controllerHome = join(root, 'controller');
    const repoRoot = join(root, 'repo');
    mkdirSync(repoRoot, { recursive: true });
    let processId: string | undefined;
    let repoId: string | undefined;
    try {
      runPostFinalizeGit(repoRoot, ['init', '-b', 'main']);
      runPostFinalizeGit(repoRoot, ['config', 'user.name', 'Forge Proxy Test']);
      runPostFinalizeGit(repoRoot, ['config', 'user.email', 'forge-proxy@example.test']);
      writeFileSync(join(repoRoot, 'README.md'), 'base\n');
      runPostFinalizeGit(repoRoot, ['add', 'README.md']);
      runPostFinalizeGit(repoRoot, ['commit', '-m', 'init']);
      const repository = registerRepository({ path: repoRoot, controllerHome, defaultBranch: 'main' });
      repoId = repository.repoId;
      const effectPath = join(repoRoot, 'effect.log');
      const scriptPath = join(root, 'effect.cjs');
      writeFileSync(
        scriptPath,
        [
          "const { appendFileSync } = require('node:fs');",
          'appendFileSync(' + JSON.stringify(effectPath) + ", 'effect\\n');",
          "setTimeout(() => process.stdout.write('done\\n'), 250);",
        ].join('\n'),
      );
      const args = {
        repo_id: repoId,
        checkout_id: repository.activeCheckoutId,
        command: [process.execPath, scriptPath],
        mutation_paths: ['effect.log'],
        request_id: 'proxy-response-lost-reconcile-same-process',
        apply_mode: 'async',
        timeout_ms: 15_000,
      };
      let calls = 0;
      let reconnects = 0;
      const observed = await callCanonicalRuntimeToolWithReplay({
        name: 'execute_command',
        args,
        call: async () => {
          calls += 1;
          const response = await callRepositoryTool(controllerHome, 'execute_command', args);
          expect(response?.isError).not.toBe(true);
          const data = response?.structuredContent as { accepted?: boolean; processId?: string } | undefined;
          expect(data?.accepted).toBe(true);
          expect(data?.processId).toBeTruthy();
          if (calls === 1) {
            processId = data!.processId;
            throw new SdkError(SdkErrorCode.ConnectionClosed, 'reply lost after Process admission');
          }
          return response;
        },
        reconnect: async () => {
          reconnects += 1;
        },
      });
      expect((observed?.structuredContent as { processId?: string } | undefined)?.processId).toBe(processId);
      expect(calls).toBe(2);
      expect(reconnects).toBe(1);
      const terminal = await waitRepositoryCommandProcess(controllerHome, repoId, processId!, { timeoutMs: 15_000 });
      expect(terminal).toMatchObject({ completed: true, status: 'succeeded' });
      expect(readFileSync(effectPath, 'utf8')).toBe('effect\n');
      const later = await callRepositoryTool(controllerHome, 'execute_command', args);
      expect((later?.structuredContent as { processId?: string } | undefined)?.processId).toBe(processId);
      expect(readFileSync(effectPath, 'utf8')).toBe('effect\n');
    } finally {
      if (processId)
        await waitRepositoryCommandProcess(controllerHome, repoId, processId, { timeoutMs: 5_000 }).catch(
          () => undefined,
        );
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  test('does not replay keyed repository commands for non-transient failures or beyond one retry', async () => {
    const args = { request_id: 'stable-bound', command: ['true'] };
    let semanticCalls = 0;
    let semanticReconnects = 0;
    await expect(
      callCanonicalRuntimeToolWithReplay({
        name: 'execute_command',
        args,
        call: async () => {
          semanticCalls += 1;
          throw new Error('WORK_CONTROLLER_OWNERSHIP_MISMATCH');
        },
        reconnect: async () => {
          semanticReconnects += 1;
        },
      }),
    ).rejects.toThrow('WORK_CONTROLLER_OWNERSHIP_MISMATCH');
    expect(semanticCalls).toBe(1);
    expect(semanticReconnects).toBe(0);

    let repeatedCalls = 0;
    let repeatedReconnects = 0;
    await expect(
      callCanonicalRuntimeToolWithReplay({
        name: 'execute_command',
        args,
        call: async () => {
          repeatedCalls += 1;
          throw new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed');
        },
        reconnect: async () => {
          repeatedReconnects += 1;
        },
      }),
    ).rejects.toThrow('Connection closed');
    expect(repeatedCalls).toBe(2);
    expect(repeatedReconnects).toBe(1);
  });

  test('reuses one shared Runtime proxy across outer MCP sessions without collapsing caller session identity', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-runtime-proxy-reuse-'));
    const runtimeSchema: CanonicalRuntimeToolSchema = {
      definitions: [{ name: 'rh_status', description: 'fixture', inputSchema: { type: 'object' } }],
      toolNames: ['rh_status'],
      fingerprint: 'fixture-runtime-schema',
    };
    const observedSessions: string[] = [];
    const observedRequestIds: Array<unknown> = [];
    let closeCalls = 0;
    const sharedProxy: CanonicalRuntimeProxy = {
      listTools: async () => ({ tools: runtimeSchema.definitions.map(mcpToolDefinitionToSdk) }),
      callTool: async (ctx, _name, args) => {
        observedSessions.push(ctx.sessionId ?? 'missing');
        observedRequestIds.push(args.request_id);
        return {
          content: [{ type: 'text', text: '{"ok":true}' }],
          structuredContent: { ok: true },
        };
      },
      close: async () => {
        closeCalls += 1;
      },
    };
    const invoke = async (sessionId: string, requestId?: string): Promise<void> => {
      const context = {
        ...createMcpToolContext({ controllerHome, profile: 'controller' }),
        principalId: 'oauth-client:fixture',
        sessionId,
        controllerType: 'chatgpt' as const,
      };
      const server = createForgeMcpServerFromContext(context, runtimeSchema, sharedProxy);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: `proxy-client-${sessionId}`, version: '1.0.0' }, { capabilities: {} });
      await client.connect(clientTransport);
      try {
        if (sessionId === 'outer-session-a') {
          const staleTool = await client.callTool({ name: 'summarize_forge_state', arguments: {} });
          expect(staleTool.isError).toBe(true);
          expect(staleTool.structuredContent).toMatchObject({
            error: { code: 'TOOL_NOT_FOUND', action: 'refresh_tools_list' },
            recovery: {
              action: 'refresh_tools_list',
              retrySameTool: false,
              discoverCapabilitiesWith: { tool: 'rh_context', operation: 'list' },
              compatibilityAliasCreated: false,
              toolSurfaceFingerprint: 'fixture-runtime-schema',
            },
          });
        }
        const currentTool = await client.callTool({
          name: 'rh_status',
          arguments: requestId ? { request_id: requestId } : {},
        });
        expect(currentTool.structuredContent).toMatchObject({ ok: true });
      } finally {
        await client.close();
        await server.close();
      }
    };
    try {
      await invoke('outer-session-a', 'explicit-request-a');
      await invoke('outer-session-b');
      await invoke('outer-session-c');
      expect(observedSessions).toEqual(['outer-session-a', 'outer-session-b', 'outer-session-c']);
      expect(observedRequestIds).toEqual(['explicit-request-a', undefined, undefined]);
      expect(closeCalls).toBe(0);
    } finally {
      await sharedProxy.close();
      rmSync(controllerHome, { recursive: true, force: true });
    }
    expect(closeCalls).toBe(1);
  });

  test('keeps the real inner Runtime connection hot from schema discovery through separate outer sessions', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-runtime-proxy-real-reuse-'));
    const runtimeToken = 'fixture-runtime-token';
    const runtimeSchema: CanonicalRuntimeToolSchema = {
      definitions: [{ name: 'rh_status', description: 'fixture', inputSchema: { type: 'object' } }],
      toolNames: ['rh_status'],
      fingerprint: 'fixture-runtime-schema',
    };
    let initializedRuntimeSessions = 0;
    const runtimeTransport = await startRuntimeMcpTransport({
      host: '127.0.0.1',
      port: 0,
      authToken: runtimeToken,
      readiness: () => ({
        ready: true,
        reasonCodes: [],
        observedAt: new Date().toISOString(),
        diagnostics: {
          database: { outcome: 'pass' },
          scheduler: { outcome: 'pass' },
          releaseCoherence: { outcome: 'pass' },
          mcpEndToEnd: { outcome: 'pass' },
        },
      }),
      createServer: () => {
        initializedRuntimeSessions += 1;
        const server = new Server(
          { name: 'fixture-runtime', version: '1.0.0' },
          { capabilities: { tools: { listChanged: false } } },
        );
        server.setRequestHandler('tools/list', async () => ({
          tools: runtimeSchema.definitions.map(mcpToolDefinitionToSdk),
        }));
        server.setRequestHandler('tools/call', async () => ({
          content: [{ type: 'text', text: '{"ok":true}' }],
          structuredContent: { ok: true },
        }));
        return server;
      },
    });
    const observedAt = new Date().toISOString();
    mkdirSync(join(controllerHome, 'mcp'), { recursive: true });
    writeFileSync(join(controllerHome, 'mcp', 'runtime-token'), runtimeToken, 'utf8');
    writeRuntimeStatusSnapshot(controllerHome, {
      schemaVersion: 1,
      runtimeInstanceId: 'runtime-proxy-reuse-fixture',
      pid: process.pid,
      releaseId: 'release-proxy-reuse-fixture',
      artifactIdentity: 'artifact-proxy-reuse-fixture',
      endpoint: runtimeTransport.endpoint,
      readiness: {
        ready: true,
        reasonCodes: [],
        observedAt,
        diagnostics: {
          database: { outcome: 'pass' },
          scheduler: { outcome: 'pass' },
          releaseCoherence: { outcome: 'pass' },
          mcpEndToEnd: { outcome: 'pass' },
        },
      },
      startedAt: observedAt,
      updatedAt: observedAt,
    });
    const baseContext = createMcpToolContext({ controllerHome, profile: 'controller' });
    const proxy = createCanonicalRuntimeProxy(baseContext);
    const invokeOuterSession = async (sessionId: string, schema: CanonicalRuntimeToolSchema): Promise<void> => {
      const server = createForgeMcpServerFromContext(
        {
          ...baseContext,
          principalId: 'oauth-client:fixture',
          sessionId,
          controllerType: 'chatgpt',
        },
        schema,
        proxy,
      );
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: `real-proxy-client-${sessionId}`, version: '1.0.0' }, { capabilities: {} });
      await client.connect(clientTransport);
      try {
        await client.callTool({ name: 'rh_status', arguments: { request_id: `req-${sessionId}` } });
      } finally {
        await client.close();
        await server.close();
      }
    };
    try {
      const schema = await readCanonicalRuntimeToolSchema(baseContext, proxy);
      await invokeOuterSession('outer-session-a', schema);
      await invokeOuterSession('outer-session-b', schema);

      // `startRuntimeMcpTransport` creates a Server only for an MCP initialize.
      // One initialize therefore proves schema discovery and both outer sessions
      // shared the same real inner Client instead of reconnecting per request.
      expect(initializedRuntimeSessions).toBe(1);
    } finally {
      await proxy.close();
      await runtimeTransport.close();
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('propagates observation cancellation without cancelling a dispatched mutation across MCP sessions', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-proxy-observation-cancel-'));
    const runtimeToken = 'fixture-observation-cancel-token';
    const processId = 'proc-fixture-observation-only';
    const schema: CanonicalRuntimeToolSchema = {
      definitions: ['process_wait', 'process_get', 'execute_command'].map((name) => ({
        name,
        description: 'fixture call',
        inputSchema: { type: 'object' },
      })),
      toolNames: ['process_wait', 'process_get', 'execute_command'],
      fingerprint: 'fixture-observation-cancel',
    };
    let waitCalls = 0;
    let waitCancelled = false;
    let mutationCalls = 0;
    let mutationCancelled = false;
    let mutationCompleted = false;
    let signalWaitAdmitted!: () => void;
    let signalMutationAdmitted!: () => void;
    const waitAdmitted = new Promise<void>((resolve) => {
      signalWaitAdmitted = resolve;
    });
    const mutationAdmitted = new Promise<void>((resolve) => {
      signalMutationAdmitted = resolve;
    });
    const runtimeTransport = await startRuntimeMcpTransport({
      host: '127.0.0.1',
      port: 0,
      authToken: runtimeToken,
      readiness: () => ({
        ready: true,
        reasonCodes: [],
        observedAt: new Date().toISOString(),
        diagnostics: {
          database: { outcome: 'pass' },
          scheduler: { outcome: 'pass' },
          releaseCoherence: { outcome: 'pass' },
          mcpEndToEnd: { outcome: 'pass' },
        },
      }),
      createServer: () => {
        const runtimeServer = new Server(
          { name: 'fixture-runtime-observation-cancel', version: '1.0.0' },
          { capabilities: { tools: { listChanged: false } } },
        );
        runtimeServer.setRequestHandler('tools/list', async () => ({
          tools: schema.definitions.map(mcpToolDefinitionToSdk),
        }));
        runtimeServer.setRequestHandler('tools/call', async (request, ctx) => {
          if (request.params.name === 'process_wait') {
            waitCalls += 1;
            signalWaitAdmitted();
            await new Promise<void>((resolve) => {
              const timeout = setTimeout(resolve, 1_500);
              const signal = ctx.mcpReq.signal;
              if (signal.aborted) {
                waitCancelled = true;
                clearTimeout(timeout);
                resolve();
              } else {
                signal.addEventListener(
                  'abort',
                  () => {
                    waitCancelled = true;
                    clearTimeout(timeout);
                    resolve();
                  },
                  { once: true },
                );
              }
            });
          }
          if (request.params.name === 'execute_command') {
            mutationCalls += 1;
            signalMutationAdmitted();
            await Bun.sleep(100);
            mutationCancelled = ctx.mcpReq.signal.aborted;
            mutationCompleted = true;
          }
          return {
            content: [{ type: 'text', text: JSON.stringify({ processId, completed: true }) }],
            structuredContent: { processId, completed: true, ok: true },
          };
        });
        return runtimeServer;
      },
    });
    const observedAt = new Date().toISOString();
    mkdirSync(join(controllerHome, 'mcp'), { recursive: true });
    writeFileSync(join(controllerHome, 'mcp', 'runtime-token'), runtimeToken, 'utf8');
    writeRuntimeStatusSnapshot(controllerHome, {
      schemaVersion: 1,
      runtimeInstanceId: 'runtime-observation-cancel-fixture',
      pid: process.pid,
      releaseId: 'release-observation-cancel-fixture',
      artifactIdentity: 'artifact-observation-cancel-fixture',
      endpoint: runtimeTransport.endpoint,
      readiness: {
        ready: true,
        reasonCodes: [],
        observedAt,
        diagnostics: {
          database: { outcome: 'pass' },
          scheduler: { outcome: 'pass' },
          releaseCoherence: { outcome: 'pass' },
          mcpEndToEnd: { outcome: 'pass' },
        },
      },
      startedAt: observedAt,
      updatedAt: observedAt,
    });
    const baseContext = createMcpToolContext({ controllerHome, profile: 'controller' });
    const proxy = createCanonicalRuntimeProxy(baseContext);
    const gateway = createModernMcpHttpHandler({ controllerHome, profile: 'controller' }, async () => schema, proxy);
    let gatewayResponseClosed = 0;
    let activeToolResponse: ServerResponse | undefined;
    const gatewayServer = createServer((request, response) => {
      response.once('close', () => {
        gatewayResponseClosed += 1;
        if (activeToolResponse === response) activeToolResponse = undefined;
      });
      if (request.method === 'POST') activeToolResponse = response;
      void gateway.nodeHandler(request, response);
    });
    const disconnectActiveToolResponse = () => {
      if (!activeToolResponse) throw new Error('Gateway did not retain the active tool response');
      activeToolResponse.destroy();
    };
    await new Promise<void>((resolve, reject) => {
      gatewayServer.once('error', reject);
      gatewayServer.listen(0, '127.0.0.1', resolve);
    });
    const gatewayAddress = gatewayServer.address();
    if (!gatewayAddress || typeof gatewayAddress === 'string') throw new Error('gateway HTTP server did not bind');
    const gatewayUrl = new URL(`http://127.0.0.1:${gatewayAddress.port}/mcp`);
    const createOuterSession = async (sessionId: string) => {
      const transport = new StreamableHTTPClientTransport(gatewayUrl);
      const client = new Client(
        { name: sessionId, version: '1.0.0' },
        {
          capabilities: {},
          versionNegotiation: { mode: { pin: '2026-07-28' } },
        },
      );
      await client.connect(transport);
      return { client, transport };
    };
    let first: Awaited<ReturnType<typeof createOuterSession>> | undefined;
    let second: Awaited<ReturnType<typeof createOuterSession>> | undefined;
    try {
      first = await createOuterSession('outer-observation-cancel');
      const responseCloseBaseline = gatewayResponseClosed;
      const pendingObservation = first.client.callTool(
        { name: 'process_wait', arguments: { process_id: processId } },
        { timeout: 5_000 },
      );
      await waitAdmitted;
      disconnectActiveToolResponse();
      await expect(pendingObservation).rejects.toThrow();
      for (let i = 0; i < 30 && gatewayResponseClosed === responseCloseBaseline; i += 1) await Bun.sleep(10);
      expect(gatewayResponseClosed).toBeGreaterThan(responseCloseBaseline);
      for (let i = 0; i < 30 && !waitCancelled; i += 1) await Bun.sleep(10);
      expect(waitCancelled).toBe(true);

      await first.client.close().catch(() => undefined);
      first = undefined;
      second = await createOuterSession('outer-observation-readback');
      const readback = await second.client.callTool({
        name: 'process_get',
        arguments: { process_id: processId },
      });
      expect(readback.structuredContent).toMatchObject({ processId, completed: true, ok: true });
      expect(waitCalls).toBe(1);

      // Closing the HTTP response stream does not cancel or replay an accepted mutation.
      const mutationResponseCloseBaseline = gatewayResponseClosed;
      const pendingMutation = second.client.callTool(
        { name: 'execute_command', arguments: { request_id: 'one-mutation', command: ['git', 'status'] } },
        { timeout: 5_000 },
      );
      await mutationAdmitted;
      disconnectActiveToolResponse();
      await expect(pendingMutation).rejects.toThrow();
      for (let i = 0; i < 30 && gatewayResponseClosed === mutationResponseCloseBaseline; i += 1) await Bun.sleep(10);
      expect(gatewayResponseClosed).toBeGreaterThan(mutationResponseCloseBaseline);
      for (let i = 0; i < 30 && !mutationCompleted; i += 1) await Bun.sleep(10);
      expect(mutationCompleted).toBe(true);
      expect(mutationCancelled).toBe(false);
      expect(mutationCalls).toBe(1);
    } finally {
      await first?.client.close().catch(() => undefined);
      await second?.client.close().catch(() => undefined);
      if (gatewayServer.listening) {
        await new Promise<void>((resolve, reject) => {
          gatewayServer.close((error) => (error ? reject(error) : resolve()));
        });
      }
      await proxy.close();
      await runtimeTransport.close();
      rmSync(controllerHome, { recursive: true, force: true });
    }
  }, 15_000);

  test('durable Process survives real MCP client Session and Canonical Runtime HTTP transport replacement', async () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-process-session-replacement-'));
    const controllerHome = join(root, 'controller');
    const repoRoot = join(root, 'repo');
    mkdirSync(repoRoot, { recursive: true });
    runPostFinalizeGit(repoRoot, ['init', '-b', 'main']);
    runPostFinalizeGit(repoRoot, ['config', 'user.name', 'Forge Session Replacement Test']);
    runPostFinalizeGit(repoRoot, ['config', 'user.email', 'forge-session-replacement@example.test']);
    writeFileSync(join(repoRoot, 'README.md'), 'durable process survives MCP session replacement\n');
    runPostFinalizeGit(repoRoot, ['add', 'README.md']);
    runPostFinalizeGit(repoRoot, ['commit', '-m', 'init']);
    mkdirSync(join(repoRoot, '.forge'), { recursive: true });
    const marker = join(root, 'session-replacement-process-ran.txt');
    writeFileSync(
      join(repoRoot, '.forge', 'checks.json'),
      JSON.stringify(
        {
          version: 1,
          checks: {
            session_survival: {
              description: 'long check survives MCP transport session replacement',
              command: [
                process.execPath,
                '-e',
                `setTimeout(() => { require('node:fs').appendFileSync(${JSON.stringify(marker)}, '1'); console.log('session-survived'); }, 3_000);`,
              ],
              timeoutMs: 10_000,
            },
          },
        },
        null,
        2,
      ),
    );
    const repository = registerRepository({ path: repoRoot, controllerHome, defaultBranch: 'main' });
    const context = {
      ...createMcpToolContext({ controllerHome, profile: 'controller', repo: repoRoot }),
      principalId: 'oauth-client:session-replacement-fixture',
      sessionId: 'runtime-session-replacement-fixture',
      controllerInstanceId: 'runtime-session-replacement-fixture',
      controllerType: 'chatgpt' as const,
    };
    const definitions = processToolDefinitions.filter((tool) =>
      ['run_check', 'process_get', 'process_wait'].includes(tool.name),
    );
    const runtimeSchema: CanonicalRuntimeToolSchema = {
      definitions,
      toolNames: definitions.map((tool) => tool.name),
      fingerprint: forgeToolSurfaceFingerprint(definitions),
    };
    const runtimeToken = 'runtime-session-replacement-token';
    const observedAt = new Date().toISOString();
    let runtimeTransport: Awaited<ReturnType<typeof startRuntimeMcpTransport>> | undefined;
    let proxy: CanonicalRuntimeProxy | undefined;
    let gatewayServer: ReturnType<typeof createServer> | undefined;
    let first: { client: Client; transport: StreamableHTTPClientTransport } | undefined;
    let second: { client: Client; transport: StreamableHTTPClientTransport } | undefined;
    let processId: string | undefined;

    try {
      mkdirSync(join(controllerHome, 'mcp'), { recursive: true });
      writeFileSync(join(controllerHome, 'mcp', 'runtime-token'), runtimeToken, 'utf8');
      runtimeTransport = await startRuntimeMcpTransport({
        host: '127.0.0.1',
        port: 0,
        authToken: runtimeToken,
        readiness: () => ({
          ready: true,
          reasonCodes: [],
          observedAt: new Date().toISOString(),
          diagnostics: {
            database: { outcome: 'pass' },
            scheduler: { outcome: 'pass' },
            releaseCoherence: { outcome: 'pass' },
            mcpEndToEnd: { outcome: 'pass' },
          },
        }),
        createServer: () => {
          const runtimeServer = new Server(
            { name: 'fixture-runtime-process-session-replacement', version: '1.0.0' },
            { capabilities: { tools: { listChanged: false } } },
          );
          runtimeServer.setRequestHandler('tools/list', async () => ({
            tools: definitions.map(mcpToolDefinitionToSdk),
          }));
          runtimeServer.setRequestHandler('tools/call', async (request) => {
            const name = request.params.name;
            const args = (request.params.arguments ?? {}) as Record<string, unknown>;
            const result =
              name === 'run_check'
                ? await routeDurableMcpCall(context, name, args)
                : await callProcessTool(context, name, args);
            if (!result) throw new Error(`test Runtime did not handle ${name}`);
            return {
              content: result.content,
              ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
              ...(result.isError ? { isError: true } : {}),
            };
          });
          return runtimeServer;
        },
      });
      writeRuntimeStatusSnapshot(controllerHome, {
        schemaVersion: 1,
        runtimeInstanceId: 'runtime-process-session-replacement',
        pid: process.pid,
        releaseId: 'release-process-session-replacement',
        artifactIdentity: 'artifact-process-session-replacement',
        endpoint: runtimeTransport.endpoint,
        readiness: {
          ready: true,
          reasonCodes: [],
          observedAt,
          diagnostics: {
            database: { outcome: 'pass' },
            scheduler: { outcome: 'pass' },
            releaseCoherence: { outcome: 'pass' },
            mcpEndToEnd: { outcome: 'pass' },
          },
        },
        startedAt: observedAt,
        updatedAt: observedAt,
      });
      proxy = createCanonicalRuntimeProxy(context);
      const gateway = createModernMcpHttpHandler(
        { controllerHome, profile: 'controller' },
        async () => runtimeSchema,
        proxy,
      );
      gatewayServer = createServer((request, response) => {
        void gateway.nodeHandler(request, response);
      });
      await new Promise<void>((resolve, reject) => {
        gatewayServer!.once('error', reject);
        gatewayServer!.listen(0, '127.0.0.1', resolve);
      });
      const gatewayAddress = gatewayServer.address();
      if (!gatewayAddress || typeof gatewayAddress === 'string')
        throw new Error('session replacement Gateway did not bind');
      const gatewayUrl = new URL(`http://127.0.0.1:${gatewayAddress.port}/mcp`);
      const createOuterSession = async (name: string) => {
        const transport = new StreamableHTTPClientTransport(gatewayUrl);
        const client = new Client(
          { name, version: '1.0.0' },
          {
            capabilities: {},
            versionNegotiation: { mode: { pin: '2026-07-28' } },
          },
        );
        await client.connect(transport);
        return { client, transport };
      };

      first = await createOuterSession('process-session-before-replacement');
      const started = await first.client.callTool({
        name: 'run_check',
        arguments: {
          repo_id: repository.repoId,
          check_id: 'session_survival',
          interactive_wait_ms: 25,
          request_id: 'mcp-session-survival-process',
        },
      });
      expect(started.isError).not.toBe(true);
      const startedPayload = started.structuredContent as Record<string, unknown>;
      expect(startedPayload).toMatchObject({ path: 'process_managed', completed: false });
      processId = String(startedPayload.processId ?? '');
      expect(processId).toBeTruthy();
      expect(existsSync(marker)).toBe(false);

      await first.client.close();
      first = undefined;
      expect(existsSync(marker)).toBe(false);

      second = await createOuterSession('process-session-after-replacement');
      const stillRunning = await second.client.callTool({
        name: 'process_get',
        arguments: { repo_id: repository.repoId, process_id: processId },
      });
      expect(stillRunning.isError).not.toBe(true);
      expect(stillRunning.structuredContent).toMatchObject({
        process: { processId, completed: false, status: 'running' },
      });

      // process_wait attach is transport-capped (~5s). A still-running durable
      // Process returns continue_independent_work; one later dependency-boundary
      // reattach is allowed. Do not treat attach budget as Process timeout.
      let waited = await second.client.callTool({
        name: 'process_wait',
        arguments: { repo_id: repository.repoId, process_id: processId, timeout_ms: 10_000 },
      });
      expect(waited.isError).not.toBe(true);
      const firstWait = waited.structuredContent as { synchronization?: string };
      if (firstWait.synchronization === 'continue_independent_work') {
        waited = await second.client.callTool({
          name: 'process_wait',
          arguments: { repo_id: repository.repoId, process_id: processId, timeout_ms: 10_000 },
        });
        expect(waited.isError).not.toBe(true);
      }
      expect(waited.structuredContent).toMatchObject({
        synchronization: 'terminal_result_available',
        process: { processId, completed: true, ok: true },
      });
      expect(readFileSync(marker, 'utf8')).toBe('1');
      const terminalReadback = await second.client.callTool({
        name: 'process_get',
        arguments: { repo_id: repository.repoId, process_id: processId },
      });
      expect(terminalReadback.structuredContent).toMatchObject({ process: { processId, completed: true, ok: true } });
      // Keep the outer Gateway MCP session alive while replacing only the
      // Canonical Runtime HTTP listener. The Process identity is durable.
      const previousRuntimePort = runtimeTransport!.port;
      const previousRuntimeEndpoint = runtimeTransport!.endpoint;
      await runtimeTransport!.close();
      runtimeTransport = undefined;
      runtimeTransport = await startRuntimeMcpTransport({
        host: '127.0.0.1',
        port: previousRuntimePort,
        authToken: runtimeToken,
        readiness: () => ({
          ready: true,
          reasonCodes: [],
          observedAt: new Date().toISOString(),
          diagnostics: {
            database: { outcome: 'pass' },
            scheduler: { outcome: 'pass' },
            releaseCoherence: { outcome: 'pass' },
            mcpEndToEnd: { outcome: 'pass' },
          },
        }),
        createServer: () => {
          const replacementServer = new Server(
            { name: 'fixture-runtime-process-session-replacement-v2', version: '1.0.0' },
            { capabilities: { tools: { listChanged: false } } },
          );
          replacementServer.setRequestHandler('tools/list', async () => ({
            tools: definitions.map(mcpToolDefinitionToSdk),
          }));
          replacementServer.setRequestHandler('tools/call', async (request) => {
            const name = request.params.name;
            const args = (request.params.arguments ?? {}) as Record<string, unknown>;
            const result =
              name === 'run_check'
                ? await routeDurableMcpCall(context, name, args)
                : await callProcessTool(context, name, args);
            if (!result) throw new Error('replacement Runtime did not handle ' + name);
            return {
              content: result.content,
              ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
              ...(result.isError ? { isError: true } : {}),
            };
          });
          return replacementServer;
        },
      });
      expect(runtimeTransport.endpoint).toBe(previousRuntimeEndpoint);
      const replacementObservedAt = new Date().toISOString();
      writeRuntimeStatusSnapshot(controllerHome, {
        schemaVersion: 1,
        runtimeInstanceId: 'runtime-process-session-replacement-v2',
        pid: process.pid,
        releaseId: 'release-process-session-replacement-v2',
        artifactIdentity: 'artifact-process-session-replacement-v2',
        endpoint: runtimeTransport.endpoint,
        readiness: {
          ready: true,
          reasonCodes: [],
          observedAt: replacementObservedAt,
          diagnostics: {
            database: { outcome: 'pass' },
            scheduler: { outcome: 'pass' },
            releaseCoherence: { outcome: 'pass' },
            mcpEndToEnd: { outcome: 'pass' },
          },
        },
        startedAt: replacementObservedAt,
        updatedAt: replacementObservedAt,
      });
      const canaryTransport = new StreamableHTTPClientTransport(new URL(runtimeTransport.endpoint), {
        requestInit: { headers: { Authorization: `Bearer ${runtimeToken}` } },
      });
      const canaryClient = new Client({ name: 'canary-after-runtime-replacement', version: '1.0.0' });
      try {
        await canaryClient.connect(canaryTransport);
        expect(canaryClient.getServerVersion()?.name).toBe('fixture-runtime-process-session-replacement-v2');
        expect(runtimeTransport.sessionSnapshot?.().active).toBe(1);
        await canaryClient.listTools();
      } finally {
        await canaryTransport.terminateSession().catch(() => undefined);
        await canaryClient.close().catch(() => undefined);
      }
      const proxyTiming: Parameters<CanonicalRuntimeProxy['callTool']>[3] = {};
      const proxyReadback = await proxy!
        .callTool(
          context,
          'process_get',
          {
            repo_id: repository.repoId,
            process_id: processId,
          },
          proxyTiming,
        )
        .catch((error: unknown) => {
          throw new Error(
            `DIRECT_PROXY_RECONNECT_FAILED state=${proxyTiming.gatewayProxyConnectionState ?? 'unset'} active=${runtimeTransport?.sessionSnapshot?.().active ?? -1} cause=${error instanceof Error ? error.stack : String(error)}`,
          );
        });
      expect(proxyReadback.structuredContent).toMatchObject({
        process: { processId, completed: true, ok: true },
      });
      expect(proxyTiming.gatewayProxyConnectionState).toBe('identity_reconnect');

      const sameRequest = await second.client.callTool({
        name: 'run_check',
        arguments: {
          repo_id: repository.repoId,
          check_id: 'session_survival',
          interactive_wait_ms: 25,
          request_id: 'mcp-session-survival-process',
        },
      });
      expect(sameRequest.isError).not.toBe(true);
      expect((sameRequest.structuredContent as Record<string, unknown>).processId).toBe(processId);
      expect(readFileSync(marker, 'utf8')).toBe('1');

      const afterRuntimeReplacement = await second.client.callTool({
        name: 'process_get',
        arguments: { repo_id: repository.repoId, process_id: processId },
      });
      expect(afterRuntimeReplacement.structuredContent).toMatchObject({
        process: { processId, completed: true, ok: true },
      });
      expect(readFileSync(marker, 'utf8')).toBe('1');
    } finally {
      await first?.client.close().catch(() => undefined);
      await second?.client.close().catch(() => undefined);
      if (processId)
        await callProcessTool(context, 'process_wait', {
          repo_id: repository.repoId,
          process_id: processId,
          timeout_ms: 10_000,
        }).catch(() => undefined);
      if (gatewayServer?.listening) {
        await new Promise<void>((resolve, reject) => {
          gatewayServer!.close((error) => (error ? reject(error) : resolve()));
        });
      }
      await proxy?.close();
      await runtimeTransport?.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  test('keeps an active Gateway MCP session usable across a real Canonical Runtime process restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-mcp-runtime-process-restart-'));
    const controllerHome = join(root, 'controller');
    const runtimeToken = 'runtime-process-restart-token';
    const runtimeScript = `
      import { writeJsonAtomic } from './src/runtime/shared/json-files.ts';
      import { Server } from '@modelcontextprotocol/server';
      import { startRuntimeMcpTransport } from './src/runtime/root/mcp-transport.ts';
      const label = process.env.FORGE_TEST_RUNTIME_LABEL ?? 'unknown';
      const readyFile = process.env.FORGE_TEST_RUNTIME_READY_FILE ?? '';
      const token = process.env.FORGE_TEST_RUNTIME_TOKEN ?? '';
      const handle = await startRuntimeMcpTransport({
        host: '127.0.0.1',
        port: 0,
        authToken: token,
        readiness: () => ({
          ready: true,
          reasonCodes: [],
          observedAt: new Date().toISOString(),
          diagnostics: {
            database: { outcome: 'pass' },
            scheduler: { outcome: 'pass' },
            releaseCoherence: { outcome: 'pass' },
            mcpEndToEnd: { outcome: 'pass' },
          },
        }),
        createServer: () => {
          const server = new Server({ name: label, version: '1.0.0' }, { capabilities: { tools: { listChanged: false } } });
          server.setRequestHandler('tools/list', async () => ({
            tools: [{
              name: 'runtime_probe',
              description: 'Read the active Canonical Runtime process identity.',
              inputSchema: { type: 'object', properties: {}, additionalProperties: false },
              annotations: { readOnlyHint: true },
            }],
          }));
          server.setRequestHandler('tools/call', async (request) => {
            if (request.params.name !== 'runtime_probe') throw new Error('unexpected runtime tool');
            return { content: [{ type: 'text', text: label }] };
          });
          return server;
        },
      });
      writeJsonAtomic(readyFile, { pid: process.pid, endpoint: handle.endpoint });
    `;
    const startRuntime = (label: string, readyFile: string) =>
      Bun.spawn(['bun', '-e', runtimeScript], {
        cwd: process.cwd(),
        stdout: 'ignore',
        stderr: 'ignore',
        env: {
          ...process.env,
          FORGE_TEST_RUNTIME_LABEL: label,
          FORGE_TEST_RUNTIME_READY_FILE: readyFile,
          FORGE_TEST_RUNTIME_TOKEN: runtimeToken,
        },
      });
    const waitForRuntime = async (readyFile: string): Promise<{ pid: number; endpoint: string }> => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (existsSync(readyFile)) {
          const ready = JSON.parse(readFileSync(readyFile, 'utf8')) as { pid: number; endpoint: string };
          const response = await fetch(ready.endpoint.replace(/\/mcp$/, '/ready')).catch(() => undefined);
          if (response?.ok) return ready;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('Canonical Runtime process did not become ready: ' + readyFile);
    };
    const runtimeSnapshot = (runtimeInstanceId: string, pid: number, endpoint: string) => {
      const observedAt = new Date().toISOString();
      return {
        schemaVersion: 1 as const,
        runtimeInstanceId,
        pid,
        releaseId: runtimeInstanceId,
        artifactIdentity: 'artifact-' + runtimeInstanceId,
        endpoint,
        readiness: {
          ready: true,
          reasonCodes: [],
          observedAt,
          diagnostics: {
            database: { outcome: 'pass' as const },
            scheduler: { outcome: 'pass' as const },
            releaseCoherence: { outcome: 'pass' as const },
            mcpEndToEnd: { outcome: 'pass' as const },
          },
        },
        startedAt: observedAt,
        updatedAt: observedAt,
      };
    };
    let firstRuntime: Bun.Subprocess<'ignore', 'ignore', 'ignore'> | undefined;
    let secondRuntime: Bun.Subprocess<'ignore', 'ignore', 'ignore'> | undefined;
    let gatewayServer: ReturnType<typeof createServer> | undefined;
    let client: Client | undefined;
    let proxy: CanonicalRuntimeProxy | undefined;

    try {
      mkdirSync(join(controllerHome, 'mcp'), { recursive: true });
      writeFileSync(join(controllerHome, 'mcp', 'runtime-token'), runtimeToken, 'utf8');
      ensureForgeInstanceIdentity({
        controllerHome,
        preferredInstanceId: 'forge-mcp-runtime-process-restart',
        label: 'MCP Runtime Process Restart Test',
      });

      const firstReadyFile = join(root, 'runtime-before.json');
      const startedFirstRuntime = startRuntime('runtime-before-process-restart', firstReadyFile);
      firstRuntime = startedFirstRuntime;
      const firstReady = await waitForRuntime(firstReadyFile);
      expect(firstReady.pid).toBe(startedFirstRuntime.pid);
      writeRuntimeStatusSnapshot(
        controllerHome,
        runtimeSnapshot('runtime-before-process-restart', firstReady.pid, firstReady.endpoint),
      );

      const context = {
        ...createMcpToolContext({ controllerHome, profile: 'controller' }),
        principalId: 'oauth-client:runtime-process-restart-fixture',
        sessionId: 'runtime-process-restart-fixture',
        controllerInstanceId: 'runtime-process-restart-fixture',
        controllerType: 'chatgpt' as const,
      };
      const definitions = [
        {
          name: 'runtime_probe',
          description: 'Read the active Canonical Runtime process identity.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          annotations: { readOnlyHint: true },
        },
      ];
      const runtimeSchema: CanonicalRuntimeToolSchema = {
        definitions,
        toolNames: ['runtime_probe'],
        fingerprint: forgeToolSurfaceFingerprint(definitions),
      };
      proxy = createCanonicalRuntimeProxy(context);
      const gateway = createModernMcpHttpHandler(
        { controllerHome, profile: 'controller' },
        async () => runtimeSchema,
        proxy,
      );
      gatewayServer = createServer((request, response) => {
        void gateway.nodeHandler(request, response);
      });
      await new Promise<void>((resolve, reject) => {
        gatewayServer!.once('error', reject);
        gatewayServer!.listen(0, '127.0.0.1', resolve);
      });
      const gatewayAddress = gatewayServer.address();
      if (!gatewayAddress || typeof gatewayAddress === 'string')
        throw new Error('Runtime restart Gateway did not bind');
      const gatewayUrl = new URL(`http://127.0.0.1:${gatewayAddress.port}/mcp`);
      client = new Client(
        { name: 'runtime-process-restart-client', version: '1.0.0' },
        {
          capabilities: {},
          versionNegotiation: { mode: { pin: '2026-07-28' } },
        },
      );
      await client.connect(new StreamableHTTPClientTransport(gatewayUrl));
      const beforeRestart = await client.callTool({ name: 'runtime_probe', arguments: {} });
      expect(beforeRestart.isError).not.toBe(true);
      expect(beforeRestart.content).toContainEqual({ type: 'text', text: 'runtime-before-process-restart' });

      const previousPid = firstReady.pid;
      startedFirstRuntime.kill('SIGTERM');
      await startedFirstRuntime.exited;
      firstRuntime = undefined;

      const secondReadyFile = join(root, 'runtime-after.json');
      const startedSecondRuntime = startRuntime('runtime-after-process-restart', secondReadyFile);
      secondRuntime = startedSecondRuntime;
      const secondReady = await waitForRuntime(secondReadyFile);
      expect(secondReady.pid).toBe(startedSecondRuntime.pid);
      expect(secondReady.pid).not.toBe(previousPid);
      writeRuntimeStatusSnapshot(
        controllerHome,
        runtimeSnapshot('runtime-after-process-restart', secondReady.pid, secondReady.endpoint),
      );

      const afterRestart = await client.callTool({ name: 'runtime_probe', arguments: {} });
      expect(afterRestart.isError).not.toBe(true);
      expect(afterRestart.content).toContainEqual({ type: 'text', text: 'runtime-after-process-restart' });
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('runtime_probe');
    } finally {
      await client?.close().catch(() => undefined);
      if (gatewayServer?.listening) {
        await new Promise<void>((resolve, reject) => {
          gatewayServer!.close((error) => (error ? reject(error) : resolve()));
        });
      }
      await proxy?.close();
      for (const child of [firstRuntime, secondRuntime]) {
        if (!child) continue;
        if (child.exitCode === null) child.kill('SIGTERM');
        await child.exited;
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  test('reclaims idle shared proxy lanes and reconnects on demand', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-runtime-proxy-idle-reclaim-'));
    const runtimeToken = 'runtime-proxy-idle-token';
    let initializedRuntimeSessions = 0;
    const runtimeTransport = await startRuntimeMcpTransport({
      host: '127.0.0.1',
      port: 0,
      authToken: runtimeToken,
      readiness: () => ({
        ready: true,
        reasonCodes: [],
        observedAt: new Date().toISOString(),
        diagnostics: {
          database: { outcome: 'pass' },
          scheduler: { outcome: 'pass' },
          releaseCoherence: { outcome: 'pass' },
          mcpEndToEnd: { outcome: 'pass' },
        },
      }),
      createServer: () => {
        initializedRuntimeSessions += 1;
        const server = new Server(
          { name: 'fixture-runtime-idle-reclaim', version: '1.0.0' },
          { capabilities: { tools: { listChanged: false } } },
        );
        server.setRequestHandler('tools/list', async () => ({ tools: [] }));
        return server;
      },
    });
    const observedAt = new Date().toISOString();
    mkdirSync(join(controllerHome, 'mcp'), { recursive: true });
    writeFileSync(join(controllerHome, 'mcp', 'runtime-token'), runtimeToken, 'utf8');
    writeRuntimeStatusSnapshot(controllerHome, {
      schemaVersion: 1,
      runtimeInstanceId: 'runtime-proxy-idle-reclaim-fixture',
      pid: process.pid,
      releaseId: 'release-proxy-idle-reclaim-fixture',
      artifactIdentity: 'artifact-proxy-idle-reclaim-fixture',
      endpoint: runtimeTransport.endpoint,
      readiness: {
        ready: true,
        reasonCodes: [],
        observedAt,
        diagnostics: {
          database: { outcome: 'pass' },
          scheduler: { outcome: 'pass' },
          releaseCoherence: { outcome: 'pass' },
          mcpEndToEnd: { outcome: 'pass' },
        },
      },
      startedAt: observedAt,
      updatedAt: observedAt,
    });
    const proxy = createCanonicalRuntimeProxy(createMcpToolContext({ controllerHome, profile: 'controller' }), {
      idleTtlMs: 5,
    });
    try {
      await proxy.listTools();
      expect(initializedRuntimeSessions).toBe(1);
      expect(runtimeTransport.sessionSnapshot!().active).toBe(1);

      for (let attempt = 0; attempt < 20 && runtimeTransport.sessionSnapshot!().active !== 0; attempt += 1) {
        await Bun.sleep(5);
      }
      expect(runtimeTransport.sessionSnapshot!().active).toBe(0);

      await proxy.listTools();
      expect(initializedRuntimeSessions).toBe(2);
      expect(runtimeTransport.sessionSnapshot!().active).toBe(1);
    } finally {
      await proxy.close();
      await runtimeTransport.close();
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('bounds orphanable root Runtime sessions and evicts the least-recent idle session', async () => {
    const runtimeToken = 'runtime-session-capacity-fixture';
    const runtimeTransport = await startRuntimeMcpTransport({
      host: '127.0.0.1',
      port: 0,
      authToken: runtimeToken,
      maximumSessions: 2,
      readiness: () => ({
        ready: true,
        reasonCodes: [],
        observedAt: new Date().toISOString(),
        diagnostics: {
          database: { outcome: 'pass' },
          scheduler: { outcome: 'pass' },
          releaseCoherence: { outcome: 'pass' },
          mcpEndToEnd: { outcome: 'pass' },
        },
      }),
      createServer: () => {
        const server = new Server(
          { name: 'fixture-runtime-capacity', version: '1.0.0' },
          { capabilities: { tools: { listChanged: false } } },
        );
        server.setRequestHandler('tools/list', async () => ({ tools: [] }));
        return server;
      },
    });
    const clients: Client[] = [];
    const connect = async (name: string): Promise<Client> => {
      const transport = new StreamableHTTPClientTransport(new URL(runtimeTransport.endpoint), {
        requestInit: { headers: { Authorization: `Bearer ${runtimeToken}` } },
      });
      const client = new Client({ name, version: '1.0.0' }, { capabilities: {} });
      await client.connect(transport);
      clients.push(client);
      return client;
    };

    try {
      const first = await connect('capacity-first');
      await Bun.sleep(2);
      const second = await connect('capacity-second');
      expect(runtimeTransport.sessionSnapshot!()).toMatchObject({
        active: 2,
        maximum: 2,
        initializing: 0,
        capacityAvailable: 0,
        capacityEvictions: 0,
      });

      const third = await connect('capacity-third');
      expect(runtimeTransport.sessionSnapshot!()).toMatchObject({
        active: 2,
        maximum: 2,
        initializing: 0,
        capacityAvailable: 0,
        capacityEvictions: 1,
      });
      await expect(first.listTools()).rejects.toThrow();
      await expect(second.listTools()).resolves.toMatchObject({ tools: [] });
      await expect(third.listTools()).resolves.toMatchObject({ tools: [] });
    } finally {
      await Promise.allSettled(clients.map(async (client) => await client.close()));
      await runtimeTransport.close();
    }
  });

  test('never evicts a root Runtime session while its request is in flight', async () => {
    const runtimeToken = 'runtime-session-protection-fixture';
    let releaseCall!: () => void;
    let markCallStarted!: () => void;
    const callStarted = new Promise<void>((resolve) => {
      markCallStarted = resolve;
    });
    const callReleased = new Promise<void>((resolve) => {
      releaseCall = resolve;
    });
    const runtimeTransport = await startRuntimeMcpTransport({
      host: '127.0.0.1',
      port: 0,
      authToken: runtimeToken,
      maximumSessions: 1,
      readiness: () => ({
        ready: true,
        reasonCodes: [],
        observedAt: new Date().toISOString(),
        diagnostics: {
          database: { outcome: 'pass' },
          scheduler: { outcome: 'pass' },
          releaseCoherence: { outcome: 'pass' },
          mcpEndToEnd: { outcome: 'pass' },
        },
      }),
      createServer: () => {
        const server = new Server(
          { name: 'fixture-runtime-protected', version: '1.0.0' },
          { capabilities: { tools: { listChanged: false } } },
        );
        server.setRequestHandler('tools/call', async () => {
          markCallStarted();
          await callReleased;
          return { content: [{ type: 'text', text: 'ok' }] };
        });
        return server;
      },
    });
    const transport = new StreamableHTTPClientTransport(new URL(runtimeTransport.endpoint), {
      requestInit: { headers: { Authorization: `Bearer ${runtimeToken}` } },
    });
    const client = new Client({ name: 'protected-client', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);

    try {
      const activeCall = client.callTool({ name: 'block', arguments: {} });
      await callStarted;
      expect(runtimeTransport.sessionSnapshot!()).toMatchObject({ active: 1, protected: 1, capacityEvictions: 0 });
      const initializeAttempt = await fetch(runtimeTransport.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${runtimeToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'capacity-probe', method: 'initialize', params: {} }),
      });
      expect(initializeAttempt.status).toBe(503);
      expect(await initializeAttempt.json()).toEqual({ error: 'mcp_session_capacity_exhausted' });
      expect(runtimeTransport.sessionSnapshot!()).toMatchObject({ active: 1, protected: 1, capacityEvictions: 0 });
      releaseCall();
      await activeCall;
    } finally {
      releaseCall();
      await client.close().catch(() => undefined);
      await runtimeTransport.close();
    }
  });

  test('settles a real in-flight Runtime tool POST as cutover outcome-unknown before socket teardown', async () => {
    const runtimeToken = 'runtime-cutover-token';
    let releaseCall!: () => void;
    let markCallStarted!: () => void;
    const callStarted = new Promise<void>((resolve) => {
      markCallStarted = resolve;
    });
    const callReleased = new Promise<void>((resolve) => {
      releaseCall = resolve;
    });
    const runtimeTransport = await startRuntimeMcpTransport({
      host: '127.0.0.1',
      port: 0,
      authToken: runtimeToken,
      requestDrainTimeoutMs: 10,
      readiness: () => ({
        ready: true,
        reasonCodes: [],
        observedAt: new Date().toISOString(),
        diagnostics: {
          database: { outcome: 'pass' },
          scheduler: { outcome: 'pass' },
          releaseCoherence: { outcome: 'pass' },
          mcpEndToEnd: { outcome: 'pass' },
        },
      }),
      createServer: () => {
        const server = new Server(
          { name: 'fixture-runtime-cutover', version: '1.0.0' },
          { capabilities: { tools: { listChanged: false } } },
        );
        server.setRequestHandler('tools/call', async () => {
          markCallStarted();
          await callReleased;
          return { content: [{ type: 'text', text: 'late result' }] };
        });
        return server;
      },
    });
    const transport = new StreamableHTTPClientTransport(new URL(runtimeTransport.endpoint), {
      requestInit: { headers: { Authorization: `Bearer ${runtimeToken}` } },
    });
    const client = new Client({ name: 'cutover-client', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);

    try {
      const activeCall = client.callTool({ name: 'block', arguments: {} });
      await callStarted;
      const closing = runtimeTransport.close();
      let observed: unknown;
      try {
        await activeCall;
      } catch (error) {
        observed = error;
      }
      expect(observed).toBeDefined();
      expect(canonicalRuntimeToolCallFailureIsCutoverOutcomeUnknown(observed)).toBe(true);
      releaseCall();
      await closing;
    } finally {
      releaseCall();
      await client.close().catch(() => undefined);
      await runtimeTransport.close().catch(() => undefined);
    }
  });

  test('accepts only bounded internal Runtime forwarding identity metadata', () => {
    expect(
      canonicalRuntimeForwardingIdentity({
        forgeRuntimeForwarding: {
          principalId: ' oauth-client:fixture ',
          sessionId: ' session-a ',
          controllerType: 'chatgpt',
          hostConversationSessionId: ' host-session-a ',
        },
      }),
    ).toEqual({
      principalId: 'oauth-client:fixture',
      sessionId: 'session-a',
      controllerType: 'chatgpt',
      hostConversationSessionId: 'host-session-a',
    });
    expect(
      canonicalRuntimeForwardingIdentity({
        forgeRuntimeForwarding: { principalId: 'fixture', sessionId: 'session-b', controllerType: 'root' },
      }),
    ).toEqual({ principalId: 'fixture', sessionId: 'session-b' });
    expect(canonicalRuntimeForwardingIdentity({ forgeRuntimeForwarding: 'invalid' })).toEqual({});
    expect(chatgptHostSessionIdFromMcpMeta({ 'openai/session': ' chat-session-1 ' })).toBe('chat-session-1');
    expect(chatgptHostSessionIdFromMcpMeta({ 'openai/session': 42 })).toBeUndefined();
    expect(chatgptHostSessionIdFromMcpMeta({})).toBeUndefined();
  });

  test('gracefully drains an in-flight Runtime request before closing sessions and forcing residual connections', async () => {
    const events: string[] = [];
    let releaseRequest!: () => void;
    let releaseListener!: () => void;
    const requestDrain = new Promise<void>((resolve) => {
      releaseRequest = resolve;
    });
    const listenerClosed = new Promise<void>((resolve) => {
      releaseListener = resolve;
    });
    const closing = closeRuntimeMcpTransportResources({
      closeListener: async () => {
        events.push('listener');
        await listenerClosed;
      },
      waitForRequestDrain: async () => {
        events.push('request-drain');
        await requestDrain;
      },
      closeSessions: [
        async () => {
          events.push('session');
        },
      ],
      forceCloseConnections: () => {
        events.push('force');
        releaseListener();
      },
      requestDrainTimeoutMs: 1_000,
      sessionCloseTimeoutMs: 1_000,
    });
    await Bun.sleep(10);
    expect(events).toEqual(['listener', 'request-drain']);
    releaseRequest();
    await closing;
    expect(events).toEqual(['listener', 'request-drain', 'session', 'force']);
  });

  test('settles over-budget Runtime requests before session and socket teardown', async () => {
    const events: string[] = [];
    let releaseRequest!: () => void;
    let releaseListener!: () => void;
    const requestDrain = new Promise<void>((resolve) => {
      releaseRequest = resolve;
    });
    const listenerClosed = new Promise<void>((resolve) => {
      releaseListener = resolve;
    });
    await closeRuntimeMcpTransportResources({
      closeListener: async () => {
        events.push('listener');
        await listenerClosed;
      },
      waitForRequestDrain: async () => {
        events.push('request-drain');
        await requestDrain;
      },
      settleActiveRequests: () => {
        events.push('settle');
        releaseRequest();
      },
      closeSessions: [
        async () => {
          events.push('session');
        },
      ],
      forceCloseConnections: () => {
        events.push('force');
        releaseListener();
      },
      requestDrainTimeoutMs: 5,
      sessionCloseTimeoutMs: 1_000,
    });
    expect(events).toEqual(['listener', 'request-drain', 'settle', 'session', 'force']);
  });

  test('keeps loopback connect fail-fast without capping valid tool work at five seconds', () => {
    expect(CANONICAL_RUNTIME_CONNECT_TIMEOUT_MS).toBe(5_000);
    expect(CANONICAL_RUNTIME_TOOL_CALL_TIMEOUT_MS).toBeGreaterThan(CANONICAL_RUNTIME_CONNECT_TIMEOUT_MS);
    expect(CANONICAL_RUNTIME_TOOL_CALL_TIMEOUT_MS).toBe(120_000);
    expect(RUNTIME_MCP_REQUEST_DRAIN_TIMEOUT_MS).toBe(5_000);
  });

  test('recognizes only recent Canonical Runtime release handoff states', () => {
    const nowMs = Date.parse('2026-08-18T04:00:30.000Z');
    expect(
      canonicalRuntimeReleaseHandoffInProgress({
        authorityReleaseId: 'release-new',
        authorityCommittedAt: '2026-08-18T04:00:25.000Z',
        runtimeReleaseId: 'release-old',
        runtimeRunning: false,
        runtimeReady: false,
        runtimeUpdatedAt: '2026-08-18T04:00:24.000Z',
        nowMs,
      }),
    ).toBe(true);
    expect(
      canonicalRuntimeReleaseHandoffInProgress({
        authorityReleaseId: 'release-new',
        authorityCommittedAt: '2026-08-18T04:00:25.000Z',
        runtimeReleaseId: 'release-new',
        runtimeRunning: true,
        runtimeReady: false,
        runtimeStartedAt: '2026-08-18T04:00:26.000Z',
        nowMs,
      }),
    ).toBe(true);
    expect(
      canonicalRuntimeReleaseHandoffInProgress({
        authorityReleaseId: 'release-old',
        authorityCommittedAt: '2026-08-17T04:00:00.000Z',
        runtimeReleaseId: 'release-old',
        runtimeRunning: false,
        runtimeReady: false,
        runtimeUpdatedAt: '2026-08-18T04:00:24.000Z',
        recoveryActivationInProgress: true,
        nowMs,
      }),
    ).toBe(true);
    expect(
      canonicalRuntimeReleaseHandoffInProgress({
        authorityReleaseId: 'release-old',
        authorityCommittedAt: '2026-08-17T04:00:00.000Z',
        runtimeReleaseId: 'release-old',
        runtimeRunning: false,
        runtimeReady: false,
        runtimeUpdatedAt: '2026-08-18T04:00:29.000Z',
        recoveryActivationInProgress: false,
        nowMs,
      }),
    ).toBe(false);
    expect(
      canonicalRuntimeReleaseHandoffInProgress({
        runtimeReleaseId: 'release-old',
        runtimeRunning: false,
        runtimeReady: false,
        runtimeUpdatedAt: '2026-08-18T04:00:29.000Z',
        nowMs,
      }),
    ).toBe(false);
  });

  test('waits boundedly for a release handoff to settle', async () => {
    let nowMs = 0;
    let observations = 0;
    const result = await waitForCanonicalRuntimeReleaseHandoff(() => ++observations < 4, {
      maxWaitMs: 1_000,
      intervalMs: 100,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
    });
    expect(result.waited).toBe(true);
    expect(result.settled).toBe(true);
    expect(nowMs).toBe(300);
    expect(observations).toBe(4);
    expect(CANONICAL_RUNTIME_HANDOFF_WAIT_MS).toBeGreaterThan(CANONICAL_RUNTIME_CONNECT_TIMEOUT_MS);
  });

  test('retries only connection establishment during a proven release handoff', async () => {
    let attempts = 0;
    let nowMs = 0;
    let handoff = false;
    const value = await retryCanonicalRuntimeConnectDuringHandoff(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          handoff = true;
          throw new Error('ECONNREFUSED');
        }
        return 'connected';
      },
      () => handoff,
      {
        maxWaitMs: 1_000,
        intervalMs: 100,
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
          handoff = false;
        },
      },
    );
    expect(value).toBe('connected');
    expect(attempts).toBe(2);
  });

  test('keeps ordinary Canonical Runtime outages fail-fast when no handoff is active', async () => {
    let attempts = 0;
    await expect(
      retryCanonicalRuntimeConnectDuringHandoff(
        async () => {
          attempts += 1;
          throw new Error('ECONNREFUSED');
        },
        () => false,
        { maxWaitMs: 1_000 },
      ),
    ).rejects.toThrow('ECONNREFUSED');
    expect(attempts).toBe(1);
  });

  test('derives pre-canonical dispatch and return transport phases from canonical response timing', () => {
    const response = {
      content: [{ type: 'text' as const, text: '{}' }],
      structuredContent: {
        responseMeta: {
          serverStartedAt: '2026-08-17T03:31:46.332Z',
          serverDurationMs: 66.22,
        },
      },
    };
    expect(
      deriveCanonicalForwardingTiming({
        gatewayCallStartedAtMs: Date.parse('2026-08-17T03:31:41.699Z'),
        gatewayCallDurationMs: 4701.36,
        response,
      }),
    ).toEqual({
      gatewayProxyCanonicalDispatchLagMs: 4633,
      gatewayProxyCanonicalDurationMs: 66.22,
      gatewayProxyReturnMs: 2.14,
    });
  });
});

describe('MCP canonical Runtime schema fencing', () => {
  test('recognizes only pure tools/list refresh requests', () => {
    expect(isMcpToolsListRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).toBe(true);
    expect(
      isMcpToolsListRequest([
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      ]),
    ).toBe(true);
    expect(isMcpToolsListRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call' })).toBe(false);
    expect(
      isMcpToolsListRequest([
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { jsonrpc: '2.0', id: 2, method: 'tools/call' },
      ]),
    ).toBe(false);
  });

  test('changes only when the exposed schema changes, not when a release identity changes', () => {
    const surface = [
      {
        name: 'rh_project',
        description: 'Stable facade.',
        inputSchema: { type: 'object', properties: { operation: { type: 'string' } } },
        annotations: { readOnlyHint: false },
      },
    ];
    const baseline = forgeToolSurfaceFingerprint(surface);
    expect(forgeToolSurfaceFingerprint(structuredClone(surface))).toBe(baseline);
    expect(mcpSessionToolSurfaceFingerprintIsCurrent(baseline, baseline)).toBe(true);
  });

  test('invalidates a session when discovery schema changes', () => {
    const before = forgeToolSurfaceFingerprint([{ name: 'rh_status', inputSchema: { type: 'object' } }]);
    const after = forgeToolSurfaceFingerprint([{ name: 'rh_context', inputSchema: { type: 'object' } }]);
    expect(before).not.toBe(after);
    expect(mcpSessionToolSurfaceFingerprintIsCurrent(before, after)).toBe(false);
  });

  test('uses the published Runtime fingerprint without rediscovering tools on the hot path', async () => {
    let discoveryCalls = 0;
    const fingerprint = await resolveMcpSessionCurrentFingerprint('runtime-schema-v1', async () => {
      discoveryCalls += 1;
      return 'runtime-schema-v1';
    });

    expect(fingerprint).toBe('runtime-schema-v1');
    expect(discoveryCalls).toBe(0);
  });

  test('falls back to live Runtime discovery when the published fingerprint is unavailable', async () => {
    let discoveryCalls = 0;
    const fingerprint = await resolveMcpSessionCurrentFingerprint(undefined, async () => {
      discoveryCalls += 1;
      return 'runtime-schema-v1';
    });

    expect(fingerprint).toBe('runtime-schema-v1');
    expect(discoveryCalls).toBe(1);
  });
});

function runPostFinalizeGit(root: string, args: string[]): string {
  const executed = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (executed.status !== 0) throw new Error(executed.stderr || `git ${args.join(' ')} failed`);
  return executed.stdout.trim();
}

test('plugin_action_execute honors an exact checkout_id for iOS repository path validation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'forge-plugin-checkout-routing-'));
  const controllerHome = join(root, 'controller');
  const repoRoot = join(root, 'repo');
  const checkoutRoot = join(root, 'checkout-b');
  mkdirSync(repoRoot, { recursive: true });
  runPostFinalizeGit(repoRoot, ['init', '-b', 'main']);
  runPostFinalizeGit(repoRoot, ['config', 'user.name', 'Forge Checkout Test']);
  runPostFinalizeGit(repoRoot, ['config', 'user.email', 'forge-checkout@example.test']);
  writeFileSync(join(repoRoot, 'README.md'), 'checkout routing fixture\n');
  runPostFinalizeGit(repoRoot, ['add', 'README.md']);
  runPostFinalizeGit(repoRoot, ['commit', '-m', 'init']);
  const repository = registerRepository({ path: repoRoot, controllerHome, defaultBranch: 'main' });
  const worktree = spawnSync('git', ['worktree', 'add', '-b', 'ios/checkout-b', checkoutRoot, 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  expect(worktree.status).toBe(0);
  const updatedRepository = addRepositoryCheckout({ repoId: repository.repoId, path: checkoutRoot, controllerHome });
  const checkoutB = updatedRepository.checkouts.find((entry) => entry.checkoutId !== repository.activeCheckoutId);
  expect(checkoutB).toBeDefined();

  // This project belongs to checkout A. An iOS action explicitly routed to B
  // must reject it before xcodebuild or any provider-side work is attempted.
  const outsideProject = join(repoRoot, 'App.xcodeproj');
  mkdirSync(outsideProject, { recursive: true });
  const context = {
    ...createMcpToolContext({ repo: repoRoot, controllerHome, profile: 'controller' }),
    principalId: 'controller-ios-checkout-test',
    sessionId: 'session-ios-checkout-test',
    controllerInstanceId: 'runtime-ios-checkout-test',
    controllerType: 'chatgpt' as const,
  };
  // This test exercises repository path policy, not the host's Xcode availability.
  // Explicitly expose the iOS adapter on non-macOS CI and stub all Xcode probes.
  setIosDevelopmentHooksForTest({
    platform: () => 'darwin',
    runCommand: (command, args) => ({
      ok: false,
      status: 1,
      stdout: '',
      stderr: 'Xcode intentionally unavailable in the path-guard fixture.',
      command: [command, ...args],
    }),
  });
  const server = createForgeMcpServerFromContext(context);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'ios-checkout-routing', version: '1.0.0' }, { capabilities: {} });
  await client.connect(clientTransport);
  try {
    const listed = await client.listTools();
    const actionTool = listed.tools.find((tool) => tool.name === 'plugin_action_execute');
    expect((actionTool?.inputSchema as any)?.properties?.checkout_id).toBeDefined();

    const response = await client.callTool({
      name: 'plugin_action_execute',
      arguments: {
        repo_id: repository.repoId,
        checkout_id: checkoutB!.checkoutId,
        plugin_id: 'ios',
        action_id: 'list_schemes',
        request_id: 'ios-list-schemes-exact-checkout',
        arguments: { project: outsideProject },
      },
    });
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.structuredContent ?? response)).toContain('IOS_PATH_OUTSIDE_REPOSITORY');
  } finally {
    resetIosDevelopmentHooksForTest();
    await client.close();
    await server.close();
    rmSync(checkoutRoot, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
