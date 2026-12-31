import type { Server } from 'node:http';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import {
  ForgeExecutorDispatcher,
  type DispatchCompleteRequest,
  type DispatchFollowUpRequest,
  type DispatchReleaseRequest,
  type DispatchSyncRequest,
} from '../../../src/runtime/autopilot/executor-dispatch';

export interface RegisterForgeDispatchRoutesOptions {
  dispatcher?: ForgeExecutorDispatcher;
  controllerHome?: string;
  serverVersion?: string;
}

export function isAllowedDispatchOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  if (parsed.pathname !== '' && parsed.pathname !== '/') return false;
  if (parsed.protocol === 'chrome-extension:') {
    return Boolean(parsed.hostname) && !parsed.port;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname.toLowerCase());
}

function applyDispatchCors(req: Request, res: Response, next: NextFunction): void {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  if (origin && isAllowedDispatchOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
}

export function registerForgeDispatchHttpRoutes(
  app: Express,
  options: RegisterForgeDispatchRoutesOptions = {},
): ForgeExecutorDispatcher {
  const dispatcher =
    options.dispatcher ??
    new ForgeExecutorDispatcher({
      controllerHome: options.controllerHome,
      serverVersion: options.serverVersion,
    });

  const router = express.Router();
  router.use(applyDispatchCors);
  router.use(express.json({ limit: '256kb' }));

  router.get('/state', (_req: Request, res: Response) => {
    res.json(dispatcher.getState());
  });

  router.get('/conductor', (_req: Request, res: Response) => {
    res.json(dispatcher.getConductorOverview());
  });

  router.post('/sync', (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as DispatchSyncRequest;
    res.json(dispatcher.sync(body));
  });

  router.post('/release', (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as DispatchReleaseRequest;
    const outcome = dispatcher.release(body);
    res.status(outcome.ok ? 200 : 409).json(outcome);
  });

  router.post('/complete', (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as DispatchCompleteRequest;
    const outcome = dispatcher.complete(body);
    res.status(outcome.ok ? 200 : 409).json(outcome);
  });

  router.post('/followup', (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as DispatchFollowUpRequest;
    const outcome = dispatcher.followup(body);
    res.status(outcome.ok ? 200 : 409).json(outcome);
  });

  app.use('/v1/dispatch', router);
  return dispatcher;
}

export interface StartForgeDispatchServerOptions extends RegisterForgeDispatchRoutesOptions {
  host?: string;
  port?: number;
}

export async function startForgeDispatchServer(options: StartForgeDispatchServerOptions = {}): Promise<{
  app: Express;
  server: Server;
  dispatcher: ForgeExecutorDispatcher;
  host: string;
  port: number;
  close: () => Promise<void>;
}> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 18766;
  const app = express();
  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'forge-dispatch', protocolVersion: '1.0' });
  });
  const dispatcher = registerForgeDispatchHttpRoutes(app, options);

  const server = await new Promise<Server>((resolve, reject) => {
    const srv = app.listen(port, host, () => resolve(srv));
    srv.on('error', reject);
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  return {
    app,
    server,
    dispatcher,
    host,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
