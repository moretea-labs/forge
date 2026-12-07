#!/usr/bin/env bun
import { spawn, spawnSync } from 'child_process';

const PORT = process.env.QUICK_CDP_PORT?.trim() || '9333';
const CDP = `http://127.0.0.1:${PORT}`;
const APP = '/Applications/Amazon Quick.app/Contents/MacOS/Amazon Quick';
const APP_NAME = 'Amazon Quick';

interface CdpTarget {
  type: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

interface CdpResponse<T = unknown> {
  id?: number;
  result?: T;
  error?: { code: number; message: string };
}

class RawCdp {
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private constructor(private readonly socket: WebSocket) {
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as CdpResponse;
      if (!message.id) return;
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(`CDP_${message.error.code}:${message.error.message}`));
      else entry.resolve(message.result);
    };
  }

  static async connect(): Promise<RawCdp> {
    const targets = (await fetch(`${CDP}/json/list`).then((response) => response.json())) as CdpTarget[];
    const target = targets.find((entry) => entry.type === 'page' && entry.webSocketDebuggerUrl);
    if (!target?.webSocketDebuggerUrl) throw new Error('QUICK_CONTROL_PAGE_NOT_FOUND');
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('QUICK_CONTROL_WEBSOCKET_TIMEOUT')), 5_000);
      socket.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error('QUICK_CONTROL_WEBSOCKET_FAILED'));
      };
    });
    const client = new RawCdp(socket);
    await client.call('Runtime.enable');
    return client;
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const response = await this.call<{
      result: { value?: T; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (response.exceptionDetails) {
      throw new Error(
        response.exceptionDetails.exception?.description ??
          response.exceptionDetails.text ??
          'QUICK_CONTROL_EVALUATE_FAILED',
      );
    }
    return response.result.value as T;
  }

  close(): void {
    this.socket.close();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cdpReady(): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_000);
    const response = await fetch(`${CDP}/json/version`, { signal: controller.signal });
    clearTimeout(timer);
    return response.ok;
  } catch {
    return false;
  }
}

export async function ensureQuickDebugMode(): Promise<void> {
  if (await cdpReady()) {
    process.stdout.write(`✓ Quick 已在调试模式 (port ${PORT})\n`);
    return;
  }
  const running = spawnSync('/usr/bin/pgrep', ['-f', 'MacOS/Amazon Quick'], { stdio: 'ignore' }).status === 0;
  if (running) {
    process.stdout.write('重启 Quick 以开调试端口...\n');
    spawnSync('/usr/bin/killall', [APP_NAME], { stdio: 'ignore' });
    await sleep(2_000);
  }
  const child = spawn(APP, [`--remote-debugging-port=${PORT}`], { detached: true, stdio: 'ignore' });
  child.unref();
  for (let attempt = 0; attempt < 25; attempt += 1) {
    await sleep(1_000);
    if (await cdpReady()) {
      process.stdout.write(`✓ 已带调试端口启动 (port ${PORT})\n`);
      return;
    }
  }
  throw new Error('QUICK_CONTROL_CDP_UNAVAILABLE');
}

async function withCdp<T>(run: (client: RawCdp) => Promise<T>): Promise<T> {
  const client = await RawCdp.connect();
  try {
    return await run(client);
  } finally {
    client.close();
  }
}

async function visibleText(client: RawCdp): Promise<string> {
  return client.evaluate<string>(
    `document.querySelector('[data-automation-id=\"app-shell-ready\"]')?.innerText || document.body.innerText || ''`,
  );
}

async function isGenerating(client: RawCdp): Promise<boolean> {
  return client.evaluate<boolean>(`(()=>[...document.querySelectorAll('button')].some(b=>{
    const text=(b.innerText||'').trim();
    const aria=b.getAttribute('aria-label')||'';
    const r=b.getBoundingClientRect();
    const style=getComputedStyle(b);
    const visible=r.width>0&&r.height>0&&style.visibility!=='hidden'&&style.display!=='none';
    return visible&&(text==='Stop'||aria==='Stop'||aria==='Stop generating');
  }))()`);
}

async function waitGoalStarted(client: RawCdp, beforeLength: number, timeoutMs = 90_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(1_000);
    const current = await visibleText(client);
    if (current.length > beforeLength && current.includes('Goal underway:')) return current;
  }
  throw new Error('QUICK_CONTROL_GOAL_START_TIMEOUT');
}

async function waitIdle(client: RawCdp, beforeLength: number, timeoutMs = 20 * 60_000): Promise<string> {
  let stable = 0;
  let last = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(1_500);
    const current = await visibleText(client);
    const busy = await isGenerating(client);
    if (current === last && !busy) stable += 1;
    else {
      stable = 0;
      last = current;
    }
    if (stable >= 4 && current.length > beforeLength) return current;
  }
  throw new Error('QUICK_CONTROL_WAIT_IDLE_TIMEOUT');
}

export async function quickStatus(): Promise<{
  connected: true;
  port: string;
  url: string;
  model: string;
  effort?: string;
}> {
  return withCdp(async (client) => {
    const state = await client.evaluate<{ url: string; model: string; effort?: string }>(`(()=>{
      const mode=document.querySelector('[data-automation-id=\"chat-mode-selector\"]')||[...document.querySelectorAll('button')].find(b=>['Smart mode','Fast mode','Balanced mode'].includes(b.getAttribute('title')||''));
      const model=(mode?.innerText||mode?.getAttribute('title')||'?').trim().replace(/ mode$/,'');
      const thinking=[...document.querySelectorAll('[role=menuitem]')].find(e=>(e.innerText||'').includes('Thinking'));
      const t=thinking ? (thinking.innerText||'') : '';
      const effort=t.includes('High')?'High':t.includes('Med')?'Med':t.includes('Low')?'Low':undefined;
      return {url:location.href,model,effort};
    })()`);
    return {
      connected: true,
      port: PORT,
      url: state.url.slice(0, 75),
      model: state.model,
      ...(state.effort ? { effort: state.effort } : {}),
    };
  });
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

export async function setQuickModel(model: 'Smart' | 'Balanced' | 'Fast'): Promise<void> {
  await withCdp(async (client) => {
    const current = await client.evaluate<string>(`(()=>{
      const b=document.querySelector('[data-automation-id=\"chat-mode-selector\"]')||[...document.querySelectorAll('button')].find(x=>['Smart mode','Fast mode','Balanced mode'].includes(x.getAttribute('title')||''));
      return b ? (b.innerText||'').trim() : '';
    })()`);
    if (current === model) return;
    const opened = await client.evaluate<boolean>(`(()=>{
      const b=document.querySelector('[data-automation-id=\"chat-mode-selector\"]')||[...document.querySelectorAll('button')].find(x=>['Smart mode','Fast mode','Balanced mode'].includes(x.getAttribute('title')||''));
      if(!b)return false;b.click();return true;
    })()`);
    if (!opened) throw new Error('QUICK_CONTROL_MODEL_MENU_NOT_FOUND');
    await sleep(400);
    const selected = await client.evaluate<boolean>(`(()=>{
      const target=${quoted(model)};
      const all=[...document.querySelectorAll('button,[role=menuitem],[role=option],div,span')];
      const e=all.find(x=>(x.innerText||'').trim()===target);
      if(!e)return false;e.click();return true;
    })()`);
    if (!selected) throw new Error('QUICK_CONTROL_MODEL_OPTION_NOT_FOUND');
  });
  process.stdout.write(`✓ 模型 → ${model}\n`);
}

export async function setQuickEffort(effort: 'High' | 'Med' | 'Low'): Promise<void> {
  await withCdp(async (client) => {
    let current = await client.evaluate<string>(`(()=>{
      const item=[...document.querySelectorAll('[role=menuitem]')].find(x=>(x.innerText||'').includes('Thinking'));
      return item ? (item.innerText||'') : '';
    })()`);
    if (!current) {
      const opened = await client.evaluate<boolean>(`(()=>{
        const b=document.querySelector('[data-automation-id=\"chat-mode-selector\"]')||[...document.querySelectorAll('button')].find(x=>x.getAttribute('title')==='Smart mode');
        if(!b)return false;b.click();return true;
      })()`);
      if (!opened) throw new Error('QUICK_CONTROL_SMART_MODEL_REQUIRED');
      await sleep(400);
      current = await client.evaluate<string>(`(()=>{
        const item=[...document.querySelectorAll('[role=menuitem]')].find(x=>(x.innerText||'').includes('Thinking'));
        return item ? (item.innerText||'') : '';
      })()`);
    }
    if (current.includes(effort)) return;
    const selected = await client.evaluate<boolean>(`(()=>{
      const target=${quoted(effort)};
      const all=[...document.querySelectorAll('button,[role=menuitem],[role=option],div,span')];
      const e=all.find(x=>(x.innerText||'').trim()===target);
      if(!e)return false;e.click();return true;
    })()`);
    if (!selected) throw new Error('QUICK_CONTROL_EFFORT_OPTION_NOT_FOUND');
  });
  process.stdout.write(`✓ 思考强度 → ${effort}\n`);
}

export async function newQuickChat(): Promise<void> {
  await withCdp(async (client) => {
    const clicked = await client.evaluate<boolean>(`(()=>{
      const home=document.querySelector('button[aria-label="AWS Quick Home"]');
      if(home){home.click();return true;}
      const chat=[...document.querySelectorAll('button')].find(x=>(x.innerText||'').trim()==='Chat');
      if(chat){chat.click();return true;}
      return false;
    })()`);
    if (!clicked) throw new Error('QUICK_CONTROL_NEW_CHAT_ENTRY_NOT_FOUND');
    await sleep(700);
    const ready = await client.evaluate<boolean>(
      `Boolean(document.querySelector('textarea[data-automation-id="chat-message-input"]'))`,
    );
    if (!ready) throw new Error('QUICK_CONTROL_CHAT_INPUT_NOT_FOUND');
  });
  process.stdout.write('✓ 新对话\n');
}

async function focusAndClearInput(client: RawCdp): Promise<void> {
  const focused = await client.evaluate<boolean>(`(()=>{
    const e=document.querySelector('textarea[data-automation-id="chat-message-input"]');
    if(!e)return false;e.focus();
    const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')?.set;
    setter?.call(e,'');
    e.dispatchEvent(new Event('input',{bubbles:true}));
    return true;
  })()`);
  if (!focused) throw new Error('QUICK_CONTROL_CHAT_INPUT_NOT_FOUND');
}

export async function askQuick(text: string): Promise<string> {
  return withCdp(async (client) => {
    await focusAndClearInput(client);
    await client.call('Input.insertText', { text });
    await sleep(150);
    const beforeLength = (await visibleText(client)).length;
    await client.call('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await client.call('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    const result = text.trimStart().startsWith('/goal')
      ? await waitGoalStarted(client, beforeLength)
      : await waitIdle(client, beforeLength);
    const tail = result
      .split('\n')
      .filter((line) => line.trim())
      .slice(-14)
      .join('\n');
    process.stdout.write(`=== 对话尾部 ===\n${tail}\n`);
    return tail;
  });
}

function usage(): never {
  throw new Error(
    'QUICK_CONTROL_USAGE: ensure|status|set-model <Smart|Balanced|Fast>|set-effort <High|Med|Low>|new-chat|ask <text>',
  );
}

async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  if (command === 'ensure') return ensureQuickDebugMode();
  if (command === 'status') {
    process.stdout.write(`${JSON.stringify(await quickStatus())}\n`);
    return;
  }
  if (command === 'set-model') {
    const model = args[0];
    if (!['Smart', 'Balanced', 'Fast'].includes(model)) usage();
    return setQuickModel(model as 'Smart' | 'Balanced' | 'Fast');
  }
  if (command === 'set-effort') {
    const effort = args[0];
    if (!['High', 'Med', 'Low'].includes(effort)) usage();
    return setQuickEffort(effort as 'High' | 'Med' | 'Low');
  }
  if (command === 'new-chat') return newQuickChat();
  if (command === 'ask') {
    const text = args[0]?.trim();
    if (!text) usage();
    await askQuick(text);
    return;
  }
  usage();
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
