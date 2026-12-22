import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
  createAutopilotCodexModelRound,
  parseCodexAutopilotRoundProposal,
} from '../../src/runtime/autopilot/codex-model-round';

const BASE_TOOLS = [
  { type: 'function', function: { name: 'read_repository_file', parameters: { type: 'object' } } },
  { type: 'function', function: { name: 'forge_autopilot_decision', parameters: { type: 'object' } } },
];

describe('Autopilot Codex modelRound adapter', () => {
  test('parses an allowed tool call proposal and rejects disallowed tool names', () => {
    const allowed = new Set(['read_repository_file', 'forge_autopilot_decision']);
    const valid = parseCodexAutopilotRoundProposal(
      {
        tool_name: 'forge_autopilot_decision',
        tool_args: { action: 'complete', summary: 'done' },
        summary: 'Recording completion',
      },
      allowed,
    );
    expect(valid?.content).toBe('Recording completion');
    expect(valid?.toolCalls?.[0]?.function.name).toBe('forge_autopilot_decision');
    expect(JSON.parse(valid?.toolCalls?.[0]?.function.arguments ?? '{}')).toEqual({
      action: 'complete',
      summary: 'done',
    });

    expect(
      parseCodexAutopilotRoundProposal({ tool_name: 'execute_shell_unrestricted', tool_args: {} }, allowed),
    ).toBeUndefined();
    expect(
      parseCodexAutopilotRoundProposal({ tool_name: 'read_repository_file', tool_args: 'not-an-object' }, allowed),
    ).toBeUndefined();
  });

  test('executes a proposal-only turn, normalizes usage, and cleans up temp cwd', async () => {
    let observedCwd = '';
    const modelRound = createAutopilotCodexModelRound({
      runTurn: async (input) => {
        observedCwd = input.cwd;
        expect(input.write).toBe(false);
        expect(input.proposalOnly).toBe(true);
        const toolResult = await input.onToolCall?.({
          callId: 'call_1',
          tool: 'forge_autopilot_propose_round',
          arguments: {
            tool_name: 'read_repository_file',
            tool_args: { path: 'README.md' },
            summary: 'Inspect README',
          },
        });
        expect(toolResult?.success).toBe(true);
        return {
          threadId: 'thread_1',
          turnId: 'turn_1',
          status: 'completed',
          text: '',
          response: '',
          completedItems: 1,
          commandsCompleted: 0,
          fileChangesCompleted: 0,
          dynamicToolCallsCompleted: 1,
          usage: { promptTokens: 120, completionTokens: 30, totalTokens: 150 },
        };
      },
    });

    const response = await modelRound(
      { body: { model: 'codex-chatgpt', messages: [{ role: 'user', content: 'start' }], tools: BASE_TOOLS } },
      new AbortController().signal,
    );
    expect(observedCwd.length).toBeGreaterThan(0);
    expect(existsSync(observedCwd)).toBe(false);
    expect(response.choices[0]?.message.content).toBe('Inspect README');
    expect(response.choices[0]?.message.tool_calls?.[0]?.function.name).toBe('read_repository_file');
    expect(response.usage).toEqual({ prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 });
  });

  test('fails closed when usage is missing or multiple proposals are attempted', async () => {
    const missingUsage = createAutopilotCodexModelRound({
      runTurn: async (input) => {
        await input.onToolCall?.({
          callId: 'call_2',
          tool: 'forge_autopilot_propose_round',
          arguments: { tool_name: 'read_repository_file', tool_args: { path: 'a.ts' } },
        });
        return {
          threadId: 't1',
          turnId: 'u1',
          status: 'completed',
          text: '',
          response: '',
          completedItems: 1,
          commandsCompleted: 0,
          fileChangesCompleted: 0,
          dynamicToolCallsCompleted: 1,
        };
      },
    });
    await expect(
      missingUsage({ body: { model: 'default', messages: [], tools: BASE_TOOLS } }, new AbortController().signal),
    ).rejects.toThrow('CODEX_AUTOPILOT_USAGE_NOT_CONFIRMED');

    const doubleCall = createAutopilotCodexModelRound({
      runTurn: async (input) => {
        await input.onToolCall?.({
          callId: 'call_3',
          tool: 'forge_autopilot_propose_round',
          arguments: { tool_name: 'read_repository_file', tool_args: { path: 'a.ts' } },
        });
        const second = await input.onToolCall?.({
          callId: 'call_4',
          tool: 'forge_autopilot_propose_round',
          arguments: { tool_name: 'read_repository_file', tool_args: { path: 'b.ts' } },
        });
        expect(second?.success).toBe(false);
        return {
          threadId: 't2',
          turnId: 'u2',
          status: 'completed',
          text: '',
          response: '',
          completedItems: 1,
          commandsCompleted: 0,
          fileChangesCompleted: 0,
          dynamicToolCallsCompleted: 2,
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
      },
    });
    await expect(
      doubleCall({ body: { model: 'default', messages: [], tools: BASE_TOOLS } }, new AbortController().signal),
    ).rejects.toThrow('CODEX_AUTOPILOT_PROPOSAL_NOT_CONFIRMED');
  });
});
