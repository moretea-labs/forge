import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runCodexTurn } from '../../src/runtime/agents/codex-app-server';
import {
  createCodexNativeTransport,
  CODEX_LOCAL_BINDING,
  CODEX_LOCAL_ENDPOINT,
} from '../../src/runtime/agents/codex-native-transport';
import { runNativeAgentLoop } from '../../src/runtime/execution/native-agent-runtime';

const CLI = join(import.meta.dir, '../../src/cli/index.ts');

function createFakeCodex(root: string, mode: string): string {
  const scriptPath = join(root, 'fake-codex');
  const script = `#!/usr/bin/env bun
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_CODEX_MODE || 'success';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('codex 0.1.0-fake');
  process.exit(0);
}

const send = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n');
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

let receivedClientError = false;
let experimentalApiSeen = false;
let dynamicToolsCount = 0;
let dynamicToolResultSeen = '';
let sandboxSeen = '';

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.id === 'srv-req-1' && msg.error?.code === -32601) {
    receivedClientError = true;
    return;
  }

  if (msg.id === 'srv-tool-1' && msg.result) {
    dynamicToolResultSeen = \`\${msg.result.success}:\${msg.result.contentItems?.[0]?.text || ''}\`;
    return;
  }

  if (msg.method === 'initialize') {
    experimentalApiSeen = msg.params?.capabilities?.experimentalApi === true;
    send({ id: msg.id, result: { protocolVersion: '1' } });
    return;
  }

  if (msg.method === 'account/read') {
    const accountType = mode === 'no-chatgpt' ? 'api_key' : 'chatgpt';
    send({ id: msg.id, result: { account: { type: accountType } } });
    return;
  }

  if (msg.method === 'thread/start') {
    sandboxSeen = msg.params?.sandbox || '';
    dynamicToolsCount = Array.isArray(msg.params?.dynamicTools) ? msg.params.dynamicTools.length : 0;
    send({ id: msg.id, result: { thread: { id: 'thr_1' } } });
    return;
  }

  if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'turn_1' } } });

    if (mode === 'disconnect-mid-turn') {
      process.exit(0);
    }

    if (mode === 'failed-turn') {
      send({
        method: 'turn/completed',
        params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'failed' } },
      });
      return;
    }

    if (mode.startsWith('native-proposal')) {
      const prompt = msg.params?.input?.[0]?.text || '';
      const isFirstTool = mode === 'native-proposal-tool' && !prompt.includes('"completedTools":["read_file"]');
      const proposal = isFirstTool || mode === 'native-proposal-missing-usage'
        ? {kind:'tool_call',name:'read_file',args:{path:'fixture.txt'}}
        : {kind:'complete',summary:'verified proposal'};
      send({ id:'srv-tool-1',method:'item/tool/call',params:{
        callId:'proposal_1',tool:'forge_propose_action',arguments:proposal
      }});
      setTimeout(() => {
        if (mode !== 'native-proposal-missing-usage') {
          send({method:'thread/tokenUsage/updated',params:{threadId:'thr_1',turnId:'turn_1',
            tokenUsage:{total:{inputTokens:12,outputTokens:8,totalTokens:20}}}});
        }
        if (mode === 'native-proposal-direct-tool') {
          send({method:'item/completed',params:{threadId:'thr_1',turnId:'turn_1',
            item:{type:'commandExecution',status:'completed'}}});
        }
        send({method:'turn/completed',params:{threadId:'thr_1',turn:{id:'turn_1',status:'completed'}}});
      },25);
      return;
    }

    if (mode === 'dynamic-tools') {
      send({
        id: 'srv-tool-1',
        method: 'item/tool/call',
        params: { callId: 'call_1', tool: 'forge_status', arguments: { detail: 'summary' } },
      });
    } else {
      // Exercise server-to-client unsupported request handling (-32601).
      send({ id: 'srv-req-1', method: 'client/unsupportedProbe', params: {} });
    }

    setTimeout(() => {
      send({
        method: 'item/completed',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          item: { type: 'agentMessage', phase: 'commentary', text: 'thinking aloud' },
        },
      });
      send({
        method: 'item/completed',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          item: { type: 'commandExecution', status: 'completed' },
        },
      });
      send({
        method: 'item/completed',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          item: { type: 'commandExecution', status: 'failed' },
        },
      });
      send({
        method: 'item/completed',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          item: { type: 'fileChange', status: 'completed' },
        },
      });
      send({
        method: 'item/completed',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          item: {
            type: 'agentMessage',
            phase: 'final',
            text: mode === 'dynamic-tools'
              ? \`dyn:\${sandboxSeen}:exp=\${experimentalApiSeen}:tools=\${dynamicToolsCount}:call=\${dynamicToolResultSeen}\`
              : \`ok:\${sandboxSeen}:rpc_err=\${receivedClientError}\`,
          },
        },
      });
      send({
        method: 'turn/completed',
        params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed' } },
      });
    }, 25);
  }
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

async function withFakeCodex<T>(mode: string, fn: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'forge-codex-app-server-'));
  const prevExec = process.env.FORGE_CODEX_EXECUTABLE;
  const prevMode = process.env.FAKE_CODEX_MODE;
  try {
    process.env.FORGE_CODEX_EXECUTABLE = createFakeCodex(root, mode);
    process.env.FAKE_CODEX_MODE = mode;
    return await fn(root);
  } finally {
    if (prevExec === undefined) delete process.env.FORGE_CODEX_EXECUTABLE;
    else process.env.FORGE_CODEX_EXECUTABLE = prevExec;
    if (prevMode === undefined) delete process.env.FAKE_CODEX_MODE;
    else process.env.FAKE_CODEX_MODE = prevMode;
    rmSync(root, { recursive: true, force: true });
  }
}

describe('codex-app-server runCodexTurn', () => {
  test('completes read-only and workspace-write turns, counts completed items, ignores commentary, and rejects server requests', async () => {
    await withFakeCodex('success', async (root) => {
      const readOnly = await runCodexTurn({
        cwd: root,
        prompt: 'Inspect repo',
        write: false,
        timeoutMs: 10_000,
      });
      expect(readOnly).toEqual({
        threadId: 'thr_1',
        turnId: 'turn_1',
        status: 'completed',
        commandsCompleted: 1,
        fileChangesCompleted: 1,
        dynamicToolCallsCompleted: 0,
        response: 'ok:read-only:rpc_err=true',
      });

      const writeTurn = await runCodexTurn({
        cwd: root,
        prompt: 'Apply edit',
        write: true,
        timeoutMs: 10_000,
      });
      expect(writeTurn.response).toBe('ok:workspace-write:rpc_err=true');
    });
  });

  test('fails closed when local Codex account is not signed in with ChatGPT', async () => {
    await withFakeCodex('no-chatgpt', async (root) => {
      await expect(runCodexTurn({ cwd: root, prompt: 'Inspect', write: false, timeoutMs: 10_000 })).rejects.toThrow(
        'ChatGPT sign-in is required',
      );
    });
  });

  test('adds checkout inspection warning when app-server disconnects mid-turn', async () => {
    await withFakeCodex('disconnect-mid-turn', async (root) => {
      await expect(runCodexTurn({ cwd: root, prompt: 'Edit', write: true, timeoutMs: 10_000 })).rejects.toThrow(
        'Inspect the checkout before retrying.',
      );
    });
  });

  test('throws turn failure without checkout-disconnect warning when turn ends with non-completed status', async () => {
    await withFakeCodex('failed-turn', async (root) => {
      let message = '';
      try {
        await runCodexTurn({ cwd: root, prompt: 'Inspect', write: false, timeoutMs: 10_000 });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain('Codex turn turn_1 ended with status failed.');
      expect(message).not.toContain('Inspect the checkout before retrying.');
    });
  });

  test('CLI chatgpt run validates empty prompt and excessive timeout-ms', () => {
    const emptyPrompt = spawnSync('bun', [CLI, 'chatgpt', 'run', '--prompt', '   '], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(emptyPrompt.status).toBe(2);
    expect(emptyPrompt.stderr).toContain('--prompt must not be empty.');

    const hugeTimeout = spawnSync('bun', [CLI, 'chatgpt', 'run', '--prompt', 'hello', '--timeout-ms', '9999999999'], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(hugeTimeout.status).toBe(2);
    expect(hugeTimeout.stderr).toContain('2147483647');
  });

  test('routes item/tool/call through Forge dynamicTools handler with experimentalApi and read-only sandbox', async () => {
    await withFakeCodex('dynamic-tools', async (root) => {
      const seenCalls: Array<{ callId: string; tool: string; arguments: Record<string, unknown> }> = [];
      const receipt = await runCodexTurn({
        cwd: root,
        prompt: 'Check status via Forge tool',
        write: true,
        timeoutMs: 10_000,
        dynamicTools: [
          {
            name: 'forge_status',
            description: 'Read Forge runtime status',
            inputSchema: { type: 'object', properties: { detail: { type: 'string' } } },
          },
        ],
        onToolCall: async (call) => {
          seenCalls.push(call);
          return { text: 'forge-ready', success: true };
        },
      });
      expect(seenCalls).toEqual([{ callId: 'call_1', tool: 'forge_status', arguments: { detail: 'summary' } }]);
      expect(receipt.dynamicToolCallsCompleted).toBe(1);
      expect(receipt.response).toBe('dyn:read-only:exp=true:tools=1:call=true:forge-ready');
    });
  });
});

test('Native Runtime executes an official Codex transport proposal with bounded usage and no API key', async () => {
  await withFakeCodex('native-proposal', async (root) => {
    let effects = 0;
    const result = await runNativeAgentLoop({
      controllerHome: root,
      repoId: 'repo_native_codex',
      taskId: 'task_native_codex',
      runId: 'run_native_codex',
      candidates: [
        {
          providerId: 'codex_chatgpt',
          modelId: 'default',
          protocol: 'codex_app_server',
          endpoint: CODEX_LOCAL_ENDPOINT,
          credentialBindingRef: CODEX_LOCAL_BINDING,
          quotaState: 'available',
          availability: 'ready',
          capabilities: {},
        },
      ],
      credentials: [],
      directTools: {
        read_file: async () => {
          effects++;
          return { ok: true };
        },
        edit_file: async () => {
          effects++;
          return { ok: true };
        },
        run_command: async () => {
          effects++;
          return { ok: true, exitCode: 0 };
        },
        run_test: async () => {
          effects++;
          return { ok: true, passed: 1, failed: 0 };
        },
      },
      transport: async () => {
        throw new Error('wrong transport');
      },
      localCodexTransport: createCodexNativeTransport(),
      maxTokens: 100,
      maxSteps: 3,
    });
    expect(result.value.status).toBe('completed');
    expect(result.value.budgets.spentTokens).toBe(20);
    expect(result.value.activeProtocol).toBe('codex_app_server');
    expect(effects).toBe(0);
  });
});

test('Codex proposal executes through the native dispatcher exactly once and receives prior receipts', async () => {
  await withFakeCodex('native-proposal-tool', async (root) => {
    let reads = 0;
    const result = await runNativeAgentLoop({
      controllerHome: root,
      repoId: 'repo_tool',
      taskId: 'task_tool',
      runId: 'run_tool',
      candidates: [
        {
          providerId: 'codex_chatgpt',
          modelId: 'default',
          protocol: 'codex_app_server',
          endpoint: CODEX_LOCAL_ENDPOINT,
          credentialBindingRef: CODEX_LOCAL_BINDING,
          quotaState: 'available',
          availability: 'ready',
          capabilities: {},
        },
      ],
      credentials: [],
      directTools: {
        read_file: async ({ path }) => {
          expect(path).toBe('fixture.txt');
          reads++;
          return { ok: true, content: 'fixture evidence' };
        },
        edit_file: async () => {
          throw Error('unexpected write');
        },
        run_command: async () => {
          throw Error('unexpected command');
        },
        run_test: async () => {
          throw Error('unexpected test');
        },
      },
      transport: async () => {
        throw Error('wrong transport');
      },
      localCodexTransport: createCodexNativeTransport(),
      maxTokens: 100,
      maxSteps: 3,
    });
    expect(result.value.status).toBe('completed');
    expect(reads).toBe(1);
    expect(result.value.completedReceipts).toHaveLength(1);
    expect(result.value.budgets.spentTokens).toBe(40);
  });
});

test('Codex missing usage or direct tool activity fails before Forge effects', async () => {
  for (const mode of ['native-proposal-missing-usage', 'native-proposal-direct-tool']) {
    await withFakeCodex(mode, async (root) => {
      let reads = 0;
      const result = await runNativeAgentLoop({
        controllerHome: root,
        repoId: 'repo_denied',
        taskId: 'task_denied',
        runId: 'run_denied',
        candidates: [
          {
            providerId: 'codex_chatgpt',
            modelId: 'default',
            protocol: 'codex_app_server',
            endpoint: CODEX_LOCAL_ENDPOINT,
            credentialBindingRef: CODEX_LOCAL_BINDING,
            quotaState: 'available',
            availability: 'ready',
            capabilities: {},
          },
        ],
        credentials: [],
        directTools: {
          read_file: async () => {
            reads++;
            return { ok: true };
          },
          edit_file: async () => {
            throw Error('unexpected write');
          },
          run_command: async () => {
            throw Error('unexpected command');
          },
          run_test: async () => {
            throw Error('unexpected test');
          },
        },
        transport: async () => {
          throw Error('wrong transport');
        },
        localCodexTransport: createCodexNativeTransport(),
        maxTokens: 100,
        maxSteps: 3,
      });
      expect(result.value.status).toBe('failed');
      expect(reads).toBe(0);
      expect(result.value.completedReceipts).toHaveLength(0);
      expect(result.value.events.some((event) => event.type === 'transport_failed')).toBe(true);
    });
  }
});
