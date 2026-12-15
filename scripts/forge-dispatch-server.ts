import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { resolveControllerHome } from '../src/effects/controller-home';
import {
  ForgeExecutorDispatcher,
  normalizeProjectKey,
  type DispatchProject,
} from '../src/runtime/autopilot/executor-dispatch';
import { startForgeDispatchServer } from '../adapters/mcp/transports/dispatch-http';

interface ProjectPreset {
  id: string;
  name: string;
  aliases: string[];
}

const KNOWN_PROJECT_PRESETS: Record<string, ProjectPreset> = {
  leafspan: {
    id: 'leafspan',
    name: 'Leafspan',
    aliases: ['leaf', 'ls', 'leafspan'],
  },
  肾宝保v2: {
    id: 'shenbaobao-v2',
    name: '肾宝保v2',
    aliases: ['sbb', 'shenbaobao', 'yao', '肾宝保', '肾宝保v2', '药'],
  },
  'shenbaobao-v2': {
    id: 'shenbaobao-v2',
    name: '肾宝保v2',
    aliases: ['sbb', 'shenbaobao', 'yao', '肾宝保', '肾宝保v2', '药'],
  },
  forge: {
    id: 'forge',
    name: 'Forge',
    aliases: ['fg', 'fo', 'forge'],
  },
  节拍器: {
    id: 'metronome',
    name: '节拍器',
    aliases: ['jpq', 'jiepaiqi', 'metronome', 'beat', '节拍器', '节拍'],
  },
  metronome: {
    id: 'metronome',
    name: '节拍器',
    aliases: ['jpq', 'jiepaiqi', 'metronome', 'beat', '节拍器', '节拍'],
  },
  avela: {
    id: 'avela',
    name: 'Avela',
    aliases: ['av', 'avela'],
  },
};

function parseArg(args: string[], flag: string): string {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? String(args[idx + 1]) : '';
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function parseCsv(raw: string): string[] {
  return String(raw || '')
    .split(/[,，]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parsePort(args: string[]): number {
  const argPort = Number.parseInt(parseArg(args, '--port'), 10);
  if (Number.isInteger(argPort) && argPort > 0 && argPort <= 65535) return argPort;
  const envPort = Number.parseInt(process.env.FORGE_DISPATCH_PORT || '', 10);
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) return envPort;
  return 18769;
}

function parseSeedProjects(args: string[]): DispatchProject[] {
  const raw = parseArg(args, '--projects') || process.env.FORGE_DISPATCH_PROJECTS || '';
  if (!raw.trim()) return [];
  const seen = new Set<string>();
  const out: DispatchProject[] = [];
  const names = parseCsv(raw);
  names.forEach((name, index) => {
    const preset = KNOWN_PROJECT_PRESETS[name.toLowerCase()] ?? KNOWN_PROJECT_PRESETS[name];
    const id = preset ? preset.id : normalizeProjectKey(name);
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({
      id,
      name: preset ? preset.name : name,
      ...(preset ? { aliases: [...preset.aliases] } : {}),
      connectorName: 'Forge MCP',
      status: 'ready' as const,
      priority: Math.max(1, 40 - index * 5),
    });
  });
  return out;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const port = parsePort(args);
  const controllerHome = parseArg(args, '--controller-home') || resolveControllerHome();
  const seedProjects = parseSeedProjects(args);
  const excludeAccounts = parseCsv(
    parseArg(args, '--exclude-accounts') || process.env.FORGE_DISPATCH_EXCLUDE_ACCOUNTS || '',
  );
  const rawMaxPerAccount = Number.parseInt(
    parseArg(args, '--max-per-account') || process.env.FORGE_DISPATCH_MAX_PER_ACCOUNT || '',
    10,
  );
  const maxPerAccount =
    Number.isInteger(rawMaxPerAccount) && rawMaxPerAccount >= 1 && rawMaxPerAccount <= 5 ? rawMaxPerAccount : 2;
  // Optional exact binding is set only by the local service operator, not /sync or shared config.
  const serialExecutorId = (process.env.FORGE_DISPATCH_SERIAL_EXECUTOR_ID || '').trim();
  const serialAccountId = (process.env.FORGE_DISPATCH_SERIAL_ACCOUNT_ID || '').trim();
  if (Boolean(serialExecutorId) !== Boolean(serialAccountId)) {
    throw new Error('DISPATCH_SERIAL_BINDING_INCOMPLETE');
  }
  const selectSeeded = hasFlag(args, '--select-seeded');
  const resetState = hasFlag(args, '--reset-state');

  if (resetState) {
    try {
      rmSync(join(controllerHome, 'executor-dispatch-state.json'), { force: true });
    } catch {
      // Ignore if state file does not exist
    }
  }

  const baseDispatcher = new ForgeExecutorDispatcher({ controllerHome });
  const dispatcher = new ForgeExecutorDispatcher({
    controllerHome,
    defaultSelectedProjects: selectSeeded ? seedProjects.map((p) => p.id) : undefined,
    defaultExcludedAccountIds: excludeAccounts.length > 0 ? excludeAccounts : undefined,
    defaultMaxConcurrentPerAccount: maxPerAccount,
    singleInFlightBindings: serialExecutorId
      ? [{ executorId: serialExecutorId, accountId: serialAccountId }]
      : undefined,
    overwriteSharedConfig: selectSeeded || excludeAccounts.length > 0,
    loadProjects:
      seedProjects.length > 0
        ? () => {
            const discovered = baseDispatcher.getState().projects;
            const merged = new Map<string, DispatchProject>();
            for (const p of discovered) merged.set(p.id, p);
            for (const p of seedProjects) {
              const existing = merged.get(p.id);
              merged.set(p.id, existing ? { ...existing, ...p } : p);
            }
            return [...merged.values()];
          }
        : undefined,
  });

  const instance = await startForgeDispatchServer({
    host: '127.0.0.1',
    port,
    controllerHome,
    dispatcher,
    serverVersion: 'forge-dispatch-1.2.0',
  });
  process.stdout.write(
    `[Forge Dispatch] Central scheduler listening on http://${instance.host}:${instance.port} (controllerHome=${controllerHome}, projects=${seedProjects.map((p) => p.name).join(',') || 'auto'}, excluded=${excludeAccounts.join(',') || 'none'}, maxPerAccount=${maxPerAccount})\n`,
  );

  const shutdown = () => {
    void instance.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main();
