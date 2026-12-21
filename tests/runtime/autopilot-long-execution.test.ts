import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createRequirement } from '../../src/runtime/control-plane/persistence/requirement-store';
import { authorizeAutopilot } from '../../src/runtime/autopilot/service';
import { createAutopilotRun, defaultAutopilotPolicy, readAutopilotRun } from '../../src/runtime/autopilot/store';
import { runAutopilotLoop } from '../../src/runtime/autopilot/runner';

function createFixture() {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-autopilot-long-'));
  const repoId = 'repo_test_long';
  const checkoutId = 'checkout_test_long';
  const requirementId = 'REQ-LONG-EXEC-1';
  createRequirement(
    { controllerHome },
    {
      requirementId,
      repoId,
      title: 'Long execution autopilot test',
      outcomeStatement: 'Verify reasoning_content preservation, transient retries, and long-run budgets.',
      acceptanceCriteria: ['Preserves reasoning_content', 'Retries transient 429/503', 'Supports long budgets'],
      state: 'open',
      status: 'planned',
    },
  );
  return {
    controllerHome,
    repoId,
    checkoutId,
    requirementId,
    cleanup: () => rmSync(controllerHome, { recursive: true, force: true }),
  };
}

describe('Autopilot Long Execution & DeepSeek Reasoning Compatibility', () => {
  test('supports expanded long-execution budget ceilings while preserving standard defaults', () => {
    const standard = defaultAutopilotPolicy({});
    expect(standard.maxTurns).toBe(12);
    expect(standard.maxToolCalls).toBe(32);
    expect(standard.maxTotalTokens).toBe(50_000);

    const longRun = defaultAutopilotPolicy({
      maxTurns: 80,
      maxToolCalls: 200,
      maxTotalTokens: 1_000_000,
    });
    expect(longRun.maxTurns).toBe(80);
    expect(longRun.maxToolCalls).toBe(200);
    expect(longRun.maxTotalTokens).toBe(1_000_000);

    const capped = defaultAutopilotPolicy({
      maxTurns: 999,
      maxToolCalls: 999,
      maxTotalTokens: 99_000_000,
    });
    expect(capped.maxTurns).toBe(120);
    expect(capped.maxToolCalls).toBe(320);
    expect(capped.maxTotalTokens).toBe(2_000_000);
  });

  test('preserves reasoning_content on assistant tool-call turns and retries transient HTTP 429/503', async () => {
    const fx = createFixture();
    try {
      const policy = defaultAutopilotPolicy({
        endpoint: 'https://api.example.test/v1',
        protocol: 'chat_completions',
        model: 'reasoning-model-v1',
        maxTurns: 10,
        maxToolCalls: 10,
        maxTotalTokens: 200_000,
      });
      const enrolled = authorizeAutopilot({
        controllerHome: fx.controllerHome,
        repoId: fx.repoId,
        checkoutId: fx.checkoutId,
        requirementId: fx.requirementId,
        confirmAuthorization: true,
        expectedRequirementRevision: 1,
        policy,
      });
      createAutopilotRun(fx.controllerHome, {
        repoId: fx.repoId,
        checkoutId: fx.checkoutId,
        requirementId: fx.requirementId,
        requirementRevision: 1,
        grantId: enrolled.grant.grantId,
        policy,
      });

      let fetchAttempts = 0;
      const seenBodies: Array<Record<string, unknown>> = [];
      const fetchImpl = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        fetchAttempts += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenBodies.push(body);

        // Attempt 1: transient 429 rate limit -> should retry
        if (fetchAttempts === 1) {
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
        }
        // Attempt 2: assistant emits reasoning_content + tool_call
        if (fetchAttempts === 2) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    reasoning_content: 'Step 1: inspect git status before editing.',
                    tool_calls: [
                      {
                        id: 'call_1',
                        type: 'function',
                        function: { name: 'repository_git_status', arguments: '{}' },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        // Attempt 3: transient 503 -> should retry
        if (fetchAttempts === 3) {
          return new Response('upstream unavailable', { status: 503 });
        }
        // Attempt 4: complete decision; verify reasoning_content was echoed back in messages
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  reasoning_content: 'Step 2: finish the slice cleanly.',
                  tool_calls: [
                    {
                      id: 'call_2',
                      type: 'function',
                      function: {
                        name: 'forge_autopilot_decision',
                        arguments: JSON.stringify({
                          action: 'complete',
                          summary: 'Verified reasoning_content and retry resilience.',
                          evidence_refs: ['test:autopilot-long-execution'],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 150, completion_tokens: 50, total_tokens: 200 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      await runAutopilotLoop(fx.controllerHome, fx.repoId, fx.requirementId, new AbortController().signal, {
        apiKey: 'test-key-123',
        fetchImpl,
        retryBaseDelayMs: 1,
        requestTimeoutMs: 5_000,
        toolDefinitions: [
          {
            name: 'repository_git_status',
            description: 'Read git status',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
        executeTool: async () => ({ clean: true }),
      });

      expect(fetchAttempts).toBe(4);
      const finalRequestMessages = seenBodies[3]?.messages as Array<Record<string, unknown>>;
      const echoedAssistant = finalRequestMessages.find((m) => m.role === 'assistant');
      expect(echoedAssistant?.reasoning_content).toBe('Step 1: inspect git status before editing.');

      const finalRun = readAutopilotRun(fx.controllerHome, fx.repoId, fx.requirementId)?.value;
      expect(finalRun?.status).toBe('completed');
      expect(finalRun?.recentToolNames).toContain('repository_git_status');
      expect(finalRun?.recentToolNames).toContain('forge_autopilot_decision');
    } finally {
      fx.cleanup();
    }
  });
});
