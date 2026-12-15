import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { agentProcessEnv, resolveAgentExecutable } from './executable-resolver';

const DEFAULT_CODEX_MAX_CONCURRENT = 2;
let activeCodexTurns = 0;
const codexTurnWaiters: Array<() => void> = [];

function codexMaxConcurrent(): number {
  const raw = Number(process.env.FORGE_CODEX_MAX_CONCURRENT);
  if (Number.isInteger(raw) && raw >= 1 && raw <= 8) return raw;
  return DEFAULT_CODEX_MAX_CONCURRENT;
}

async function acquireCodexTurnSlot(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) throw new Error('Codex run interrupted.');
  if (activeCodexTurns < codexMaxConcurrent()) {
    activeCodexTurns++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeCodexTurns = Math.max(0, activeCodexTurns - 1);
      const next = codexTurnWaiters.shift();
      if (next) next();
    };
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      const idx = codexTurnWaiters.indexOf(wake);
      if (idx >= 0) codexTurnWaiters.splice(idx, 1);
      reject(new Error('Codex run interrupted.'));
    };
    const wake = () => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    codexTurnWaiters.push(wake);
  });
  activeCodexTurns++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeCodexTurns = Math.max(0, activeCodexTurns - 1);
    const next = codexTurnWaiters.shift();
    if (next) next();
  };
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function readId(value: unknown, kind: string): string {
  const id = asRecord(value).id;
  if (typeof id !== 'string' || !id) throw new Error(`Codex returned no ${kind} ID.`);
  return id;
}

export interface CodexDynamicToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface CodexDynamicToolResult {
  text: string;
  success: boolean;
}

export type CodexToolCallHandler = (call: {
  callId: string;
  tool: string;
  arguments: Record<string, unknown>;
}) => Promise<CodexDynamicToolResult>;

export interface CodexTurnReceipt {
  threadId: string;
  turnId: string;
  status: 'completed';
  commandsCompleted: number;
  fileChangesCompleted: number;
  dynamicToolCallsCompleted: number;
  response: string;
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
}

export async function runCodexTurn(input: {
  cwd: string;
  prompt: string;
  write: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
  model?: string;
  proposalOnly?: boolean;
  dynamicTools?: CodexDynamicToolSpec[];
  onToolCall?: CodexToolCallHandler;
}): Promise<CodexTurnReceipt> {
  if (input.signal?.aborted) throw new Error('Codex run interrupted.');
  if (input.proposalOnly && (input.write || !input.dynamicTools?.length || !input.onToolCall)) {
    throw new Error('CODEX_PROPOSAL_MODE_INVALID');
  }
  const releaseSlot = await acquireCodexTurnSlot(input.signal);
  try {
    const { executablePath } = resolveAgentExecutable('codex');
    const env = agentProcessEnv();
    delete env.OPENAI_API_KEY;
    delete env.OPENAI_BASE_URL;

    const child = spawn(
      executablePath,
      [
        '-c',
        'forced_login_method="chatgpt"',
        ...(input.proposalOnly ? ['-c', 'mcp_servers={}', '-c', 'web_search="disabled"'] : []),
        'app-server',
        '--listen',
        'stdio://',
      ],
      {
        cwd: input.cwd,
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let failure: Error | undefined;
    let turnSubmitted = false;

    const stop = (error: Error) => {
      failure ??= error;
      lines.close();
      child.kill();
    };
    child.on('error', stop);
    child.stdin.on('error', stop);
    const onInterrupt = () => stop(new Error('Codex run interrupted.'));
    const timeout = setTimeout(() => stop(new Error('Codex run timed out.')), input.timeoutMs);
    process.once('SIGINT', onInterrupt);
    process.once('SIGTERM', onInterrupt);
    input.signal?.addEventListener('abort', onInterrupt, { once: true });
    if (input.signal?.aborted) onInterrupt();

    const messages = lines[Symbol.asyncIterator]();
    const hasDynamicTools = Array.isArray(input.dynamicTools) && input.dynamicTools.length > 0;
    let dynamicToolCallsCompleted = 0;

    async function handleServerRequest(value: JsonRecord): Promise<void> {
      const method = value.method;
      const rpcId = value.id;
      if (typeof method !== 'string' || rpcId === undefined) return;

      if (method === 'item/tool/call') {
        if (!input.onToolCall) {
          child.stdin.write(
            `${JSON.stringify({ id: rpcId, error: { code: -32601, message: 'No dynamic tool handler configured.' } })}\n`,
          );
          return;
        }
        const params = asRecord(value.params);
        const tool = typeof params.tool === 'string' ? params.tool : '';
        const callId = typeof params.callId === 'string' ? params.callId : '';
        const rawArgs = params.arguments;
        const args =
          typeof rawArgs === 'string'
            ? (() => {
                try {
                  return asRecord(JSON.parse(rawArgs));
                } catch {
                  return {};
                }
              })()
            : asRecord(rawArgs);
        try {
          const res = await input.onToolCall({ callId, tool, arguments: args });
          if (res.success) dynamicToolCallsCompleted++;
          child.stdin.write(
            `${JSON.stringify({
              id: rpcId,
              result: {
                contentItems: [{ type: 'inputText', text: res.text }],
                success: res.success,
              },
            })}\n`,
          );
        } catch (err) {
          child.stdin.write(
            `${JSON.stringify({
              id: rpcId,
              result: {
                contentItems: [{ type: 'inputText', text: err instanceof Error ? err.message : String(err) }],
                success: false,
              },
            })}\n`,
          );
        }
        return;
      }

      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        child.stdin.write(`${JSON.stringify({ id: rpcId, result: { decision: 'decline' } })}\n`);
        return;
      }

      child.stdin.write(
        `${JSON.stringify({ id: rpcId, error: { code: -32601, message: 'Client requests are unsupported.' } })}\n`,
      );
    }

    async function nextMessage(): Promise<JsonRecord> {
      const message = await messages.next();
      if (failure) throw failure;
      if (message.done) throw new Error('Codex App Server closed before returning a result.');
      const value = asRecord(JSON.parse(message.value));
      if (typeof value.method === 'string' && value.id !== undefined) {
        await handleServerRequest(value);
      }
      return value;
    }

    let sequence = 0;
    async function request(method: string, params: JsonRecord): Promise<JsonRecord> {
      const id = ++sequence;
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      while (true) {
        const message = await nextMessage();
        if (message.id !== id || message.method !== undefined) continue;
        if (message.error)
          throw new Error(`Codex App Server rejected ${method} (RPC ${asRecord(message.error).code}).`);
        return asRecord(message.result);
      }
    }

    try {
      await request('initialize', {
        clientInfo: { name: 'forge', title: 'Forge', version: '1' },
        ...(hasDynamicTools ? { capabilities: { experimentalApi: true } } : {}),
      });
      child.stdin.write('{"method":"initialized"}\n');
      const { account } = await request('account/read', { refreshToken: false });
      if (asRecord(account).type !== 'chatgpt') {
        throw new Error('ChatGPT sign-in is required. Run forge chatgpt login and retry.');
      }
      const { thread } = await request('thread/start', {
        cwd: input.cwd,
        modelProvider: 'openai',
        ...(input.model ? { model: input.model } : {}),
        ...(input.proposalOnly
          ? {
              developerInstructions:
                'Propose exactly one next Forge action through the supplied dynamic tool. Do not use shell, direct filesystem tools, network, MCP, or other built-in tools.',
            }
          : {}),
        approvalPolicy: 'never',
        sandbox: hasDynamicTools ? 'read-only' : input.write ? 'workspace-write' : 'read-only',
        ...(hasDynamicTools ? { dynamicTools: input.dynamicTools } : {}),
      });
      const threadId = readId(thread, 'thread');
      turnSubmitted = true;
      const { turn } = await request('turn/start', { threadId, input: [{ type: 'text', text: input.prompt }] });
      const turnId = readId(turn, 'turn');
      const receipt: CodexTurnReceipt = {
        threadId,
        turnId,
        status: 'completed',
        commandsCompleted: 0,
        fileChangesCompleted: 0,
        dynamicToolCallsCompleted: 0,
        response: '',
      };
      while (true) {
        const message = await nextMessage();
        const params = asRecord(message.params);
        if (params.threadId !== threadId) continue;
        if (message.method === 'item/completed' && params.turnId === turnId) {
          const item = asRecord(params.item);
          if (item.type === 'agentMessage' && item.phase !== 'commentary' && typeof item.text === 'string') {
            receipt.response = item.text;
          }
          if (item.type === 'commandExecution' && item.status === 'completed') receipt.commandsCompleted++;
          if (item.type === 'fileChange' && item.status === 'completed') receipt.fileChangesCompleted++;
        }
        if (message.method === 'thread/tokenUsage/updated' && params.turnId === turnId) {
          const total = asRecord(asRecord(params.tokenUsage).total);
          const values = [total.inputTokens, total.outputTokens, total.totalTokens];
          if (values.every((v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) {
            receipt.usage = {
              promptTokens: total.inputTokens as number,
              completionTokens: total.outputTokens as number,
              totalTokens: total.totalTokens as number,
            };
          }
        }
        const completed = asRecord(params.turn);
        if (message.method !== 'turn/completed' || completed.id !== turnId) continue;
        turnSubmitted = false;
        if (completed.status !== 'completed')
          throw new Error(`Codex turn ${turnId} ended with status ${completed.status}.`);
        receipt.dynamicToolCallsCompleted = dynamicToolCallsCompleted;
        if (input.proposalOnly && (receipt.commandsCompleted || receipt.fileChangesCompleted)) {
          throw new Error('CODEX_PROPOSAL_DIRECT_TOOL_ACTIVITY');
        }
        return receipt;
      }
    } catch (error) {
      if (!turnSubmitted) throw error;
      throw new Error(
        `${error instanceof Error ? error.message : String(error)} Inspect the checkout before retrying.`,
        {
          cause: error,
        },
      );
    } finally {
      clearTimeout(timeout);
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onInterrupt);
      input.signal?.removeEventListener('abort', onInterrupt);
      lines.close();
      child.stdin.end();
      child.kill();
    }
  } finally {
    releaseSlot();
  }
}
