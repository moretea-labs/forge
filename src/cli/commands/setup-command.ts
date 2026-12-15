import { Command } from 'commander';
import { runMcpSetupChatgpt } from '../../../adapters/mcp/setup';
import { createSetupBootstrapControlApi } from './bootstrap-control';
import {
  closeSetupSession,
  formatInitHook,
  formatSetupSession,
  openSetupSession,
  readSetupSession,
  runInitHook,
  setupTarget,
  VALID_TARGETS,
  type InitHookTarget,
} from './init-hook';
import {
  configureSetupProfile,
  formatSetupProfile,
  readSetupProfile,
  setupConnectorAuthMode,
  setupHostTarget,
  type SetupProfile,
} from './setup-profile';

interface SetupCycleRawOptions {
  target?: string;
  controller?: string;
  addController?: string[];
  capability?: string[];
  tunnel?: string;
  endpoint?: string;
  tunnelId?: string;
  checkUpdates?: boolean;
  json?: boolean;
}

function collectOption(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function syncRemoteControllerTransport(profile: SetupProfile | undefined): void {
  if (!profile || !profile.controllers.some((controller) => controller === 'chatgpt' || controller === 'mcp')) return;
  runMcpSetupChatgpt({
    userLevel: true,
    ...(profile.tunnel.endpoint ? { endpoint: profile.tunnel.endpoint } : {}),
    clearEndpoint: !profile.tunnel.endpoint,
    connectorAuthMode: setupConnectorAuthMode(profile),
  });
}

function setupCycle(rawOpts: SetupCycleRawOptions, surface: string): void {
  try {
    let profile = readSetupProfile();
    if (
      rawOpts.controller ||
      rawOpts.addController?.length ||
      rawOpts.capability?.length ||
      rawOpts.tunnel ||
      rawOpts.endpoint ||
      rawOpts.tunnelId
    ) {
      profile = configureSetupProfile({
        controller: rawOpts.controller,
        addControllers: rawOpts.addController,
        capabilities: rawOpts.capability,
        tunnel: rawOpts.tunnel,
        endpoint: rawOpts.endpoint,
        tunnelId: rawOpts.tunnelId,
      });
    }
    syncRemoteControllerTransport(profile);
    const session = openSetupSession({
      profile,
      target: setupTarget(rawOpts.target, surface) ?? setupHostTarget(profile),
      checkUpdates: rawOpts.checkUpdates === true,
    });
    console.log(formatSetupSession(session, rawOpts.json === true));
    process.exitCode = session.status === 'blocked' ? 1 : 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}

function addSetupSelectionOptions(command: Command): Command {
  return command
    .option('--controller <controller>', 'Primary external controller: chatgpt|codex|claude|mcp')
    .option(
      '--add-controller <controller>',
      'Also configure another external controller entry (repeatable)',
      collectOption,
      [],
    )
    .option(
      '--capability <capability-id>',
      'Require a provider-neutral semantic capability (repeatable)',
      collectOption,
      [],
    )
    .option('--tunnel <provider>', 'Remote connection: auto|openai|cloudflare|tailscale|existing|none')
    .option('--tunnel-id <id>', 'OpenAI Secure MCP Tunnel id (non-secret tunnel_...)')
    .option('--endpoint <url>', 'Existing/stable public HTTPS URL ending in /mcp')
    .option('--target <target>', `Deprecated host-tooling override: ${VALID_TARGETS.join('|')}`)
    .option('--check-updates', 'Include network-backed version update advisories')
    .option('--json', 'Output JSON instead of human-readable text');
}

export function buildSetupCommand(): Command {
  const command = new Command('setup');
  command
    .description('Configure Forge around one external controller brain and optional additional controller entries')
    .option('--check-updates', 'Include network-backed version update advisories')
    .option('--json', 'Output JSON instead of human-readable text')
    .action((rawOpts: SetupCycleRawOptions) => setupCycle(rawOpts, 'forge setup'));

  for (const name of ['open', 'next'] as const) {
    addSetupSelectionOptions(
      command
        .command(name)
        .description(
          name === 'open'
            ? 'Start or resume the guided Forge setup session'
            : 'Re-check configuration and advance to the next action',
        ),
    ).action((rawOpts: SetupCycleRawOptions) => setupCycle(rawOpts, `forge setup ${name}`));
  }

  command
    .command('configure')
    .description('Choose the primary external controller, optional additional controllers, and public access provider')
    .requiredOption('--controller <controller>', 'Primary external controller: chatgpt|codex|claude|mcp')
    .option(
      '--add-controller <controller>',
      'Also configure another external controller entry (repeatable)',
      collectOption,
      [],
    )
    .option(
      '--capability <capability-id>',
      'Require a provider-neutral semantic capability (repeatable)',
      collectOption,
      [],
    )
    .option('--tunnel <provider>', 'Remote connection: auto|openai|cloudflare|tailscale|existing|none')
    .option('--tunnel-id <id>', 'OpenAI Secure MCP Tunnel id (non-secret tunnel_...)')
    .option('--endpoint <url>', 'Existing/stable public HTTPS URL ending in /mcp')
    .option('--json', 'Output JSON instead of human-readable text')
    .action(
      (rawOpts: {
        controller: string;
        addController?: string[];
        capability?: string[];
        tunnel?: string;
        tunnelId?: string;
        endpoint?: string;
        json?: boolean;
      }) => {
        try {
          const profile = configureSetupProfile({
            controller: rawOpts.controller,
            addControllers: rawOpts.addController,
            capabilities: rawOpts.capability,
            tunnel: rawOpts.tunnel,
            endpoint: rawOpts.endpoint,
            tunnelId: rawOpts.tunnelId,
          });
          syncRemoteControllerTransport(profile);
          console.log(
            rawOpts.json
              ? JSON.stringify(profile, null, 2)
              : `${formatSetupProfile(profile)}\n\nNext: forge setup next`,
          );
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
          process.exitCode = 2;
        }
      },
    );

  command
    .command('bridge-browser')
    .description('Provision or repair the dedicated WSL Windows Chromium profile used by the ChatGPT bridge')
    .option('--json', 'Output JSON instead of human-readable text')
    .action(async (rawOpts: { json?: boolean }) => {
      try {
        const profile = readSetupProfile();
        const api = createSetupBootstrapControlApi({ profile });
        const snapshot = await api.act('chatgpt.bridge.bootstrap');
        if (rawOpts.json) console.log(JSON.stringify(snapshot, null, 2));
        else
          console.log(
            snapshot.status === 'ready'
              ? 'Forge WSL ChatGPT bridge browser is ready.'
              : `${snapshot.blockers.find((entry) => entry.stepId === 'chatgpt-wsl-bridge')?.summary ?? 'Dedicated bridge browser was provisioned. Complete any visible ChatGPT login step, then run forge setup next.'}\nNext: forge setup next`,
          );
        process.exitCode = snapshot.status === 'ready' ? 0 : 1;
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 2;
      }
    });

  command
    .command('status')
    .description('Read the persisted setup session and external-controller profile')
    .option('--json', 'Output JSON instead of human-readable text')
    .action((rawOpts: { json?: boolean }) => {
      const session = readSetupSession();
      const profile = readSetupProfile();
      if (!session) {
        if (rawOpts.json) console.log(JSON.stringify({ status: 'not_started', profile }, null, 2));
        else
          console.log(
            profile
              ? `forge setup: not started\n${formatSetupProfile(profile)}\nRun: forge setup open`
              : 'forge setup: not started\nRun: forge setup',
          );
        return;
      }
      console.log(formatSetupSession(session, rawOpts.json === true));
    });

  command
    .command('close')
    .description('Close setup after the selected external controller path is ready')
    .option('--check-updates', 'Include network-backed version update advisories')
    .option('--force', 'Close even when checks still need attention')
    .option('--json', 'Output JSON instead of human-readable text')
    .action((rawOpts: { checkUpdates?: boolean; force?: boolean; json?: boolean }) => {
      try {
        const profile = readSetupProfile();
        const session = closeSetupSession({
          profile,
          target: setupHostTarget(profile),
          checkUpdates: rawOpts.checkUpdates === true,
          force: rawOpts.force === true,
        });
        console.log(formatSetupSession(session, rawOpts.json === true));
        process.exitCode = session.status === 'closed' ? 0 : 1;
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 2;
      }
    });

  command
    .command('check')
    .description('Run the read-only readiness checklist for the configured external controller set')
    .option('--target <target>', `Host-tooling override: ${VALID_TARGETS.join('|')}`)
    .option('--check-updates', 'Include network-backed version update advisories')
    .option('--json', 'Output JSON instead of human-readable text')
    .action((rawOpts: { target?: string; checkUpdates?: boolean; json?: boolean }) => {
      try {
        const profile = readSetupProfile();
        const report = runInitHook({
          target: setupTarget(rawOpts.target, 'forge setup check') ?? setupHostTarget(profile),
          checkUpdates: rawOpts.checkUpdates === true,
        });
        console.log(formatInitHook(report, rawOpts.json === true));
        process.exitCode = report.status === 'blocked' ? 1 : 0;
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 2;
      }
    });

  return command;
}
