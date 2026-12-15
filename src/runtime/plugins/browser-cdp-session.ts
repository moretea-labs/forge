export type BrowserCdpSessionLike = {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach?(): Promise<void>;
};

export function connectNativeBrowserCdp(endpoint: string, timeoutMs: number): Promise<BrowserCdpSessionLike> {
  const boundedTimeoutMs = Math.max(250, Math.min(timeoutMs, 30_000));
  return new Promise<BrowserCdpSessionLike>((resolveSession, rejectSession) => {
    const socket = new WebSocket(endpoint);
    const pending = new Map<
      number,
      {
        resolve(value: unknown): void;
        reject(error: Error): void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();
    let nextId = 1;
    let connectSettled = false;

    const failPending = (error: Error) => {
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(error);
      }
      pending.clear();
    };
    const failConnect = (error: Error) => {
      if (connectSettled) return;
      connectSettled = true;
      clearTimeout(connectTimer);
      rejectSession(error);
    };
    const connectTimer = setTimeout(() => {
      failConnect(new Error(`Browser CDP WebSocket did not open within ${boundedTimeoutMs}ms.`));
      try {
        socket.close();
      } catch {
        /* best-effort bounded cleanup */
      }
    }, boundedTimeoutMs);

    socket.onopen = () => {
      if (connectSettled) return;
      connectSettled = true;
      clearTimeout(connectTimer);
      resolveSession({
        send: (method, params) =>
          new Promise<unknown>((resolveResult, rejectResult) => {
            const id = nextId++;
            const timer = setTimeout(() => {
              pending.delete(id);
              rejectResult(new Error(`Browser CDP method ${method} timed out after ${boundedTimeoutMs}ms.`));
            }, boundedTimeoutMs);
            pending.set(id, { resolve: resolveResult, reject: rejectResult, timer });
            try {
              socket.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
            } catch (error) {
              clearTimeout(timer);
              pending.delete(id);
              rejectResult(error instanceof Error ? error : new Error(String(error)));
            }
          }),
        detach: async () => {
          failPending(new Error('Browser CDP session detached.'));
          try {
            socket.close();
          } catch {
            /* best-effort bounded cleanup */
          }
        },
      });
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let message: { id?: unknown; result?: unknown; error?: { message?: unknown } };
      try {
        message = JSON.parse(event.data) as typeof message;
      } catch {
        return;
      }
      if (!Number.isInteger(message.id)) return;
      const request = pending.get(Number(message.id));
      if (!request) return;
      pending.delete(Number(message.id));
      clearTimeout(request.timer);
      if (message.error) {
        request.reject(
          new Error(typeof message.error.message === 'string' ? message.error.message : 'Browser CDP command failed.'),
        );
      } else {
        request.resolve(message.result);
      }
    };
    socket.onerror = () => {
      const error = new Error('Browser CDP WebSocket transport failed.');
      failConnect(error);
      failPending(error);
    };
    socket.onclose = () => {
      const error = new Error('Browser CDP WebSocket transport closed.');
      failConnect(error);
      failPending(error);
    };
  });
}
