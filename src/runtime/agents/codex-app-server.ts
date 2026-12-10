import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { agentProcessEnv, resolveAgentExecutable } from './executable-resolver';

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function readId(value: unknown, kind: string): string {
  const id = asRecord(value).id;
  if (typeof id !== 'string' || !id) throw new Error(`Codex returned no ${kind} ID.`);
  return id;
}

export interface CodexTurnReceipt {
  threadId: string;
  turnId: string;
  status: 'completed';
  commandsCompleted: number;
  fileChangesCompleted: number;
  response: string;
}

export async function runCodexTurn(input: {
  cwd: string;
  prompt: string;
  write: boolean;
  timeoutMs: number;
}): Promise<CodexTurnReceipt> {
  const { executablePath } = resolveAgentExecutable('codex');
  const env = agentProcessEnv();
  delete env.OPENAI_API_KEY;
  delete env.OPENAI_BASE_URL;

  const child = spawn(executablePath, ['-c', 'forced_login_method="chatgpt"', 'app-server', '--listen', 'stdio://'], {
    cwd: input.cwd,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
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

  const messages = lines[Symbol.asyncIterator]();
  async function nextMessage(): Promise<JsonRecord> {
    const message = await messages.next();
    if (failure) throw failure;
    if (message.done) throw new Error('Codex App Server closed before returning a result.');
    const value = asRecord(JSON.parse(message.value));
    if (typeof value.method === 'string' && value.id !== undefined) {
      child.stdin.write(
        `${JSON.stringify({ id: value.id, error: { code: -32601, message: 'Client requests are unsupported.' } })}\n`,
      );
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
      if (message.error) throw new Error(`Codex App Server rejected ${method} (RPC ${asRecord(message.error).code}).`);
      return asRecord(message.result);
    }
  }

  try {
    await request('initialize', { clientInfo: { name: 'forge', title: 'Forge', version: '1' } });
    child.stdin.write('{"method":"initialized"}\n');
    const { account } = await request('account/read', { refreshToken: false });
    if (asRecord(account).type !== 'chatgpt') {
      throw new Error('ChatGPT sign-in is required. Run forge chatgpt login and retry.');
    }
    const { thread } = await request('thread/start', {
      cwd: input.cwd,
      modelProvider: 'openai',
      approvalPolicy: 'never',
      sandbox: input.write ? 'workspace-write' : 'read-only',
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
      const completed = asRecord(params.turn);
      if (message.method !== 'turn/completed' || completed.id !== turnId) continue;
      turnSubmitted = false;
      if (completed.status !== 'completed')
        throw new Error(`Codex turn ${turnId} ended with status ${completed.status}.`);
      return receipt;
    }
  } catch (error) {
    if (!turnSubmitted) throw error;
    throw new Error(`${error instanceof Error ? error.message : String(error)} Inspect the checkout before retrying.`, {
      cause: error,
    });
  } finally {
    clearTimeout(timeout);
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onInterrupt);
    lines.close();
    child.stdin.end();
    child.kill();
  }
}
