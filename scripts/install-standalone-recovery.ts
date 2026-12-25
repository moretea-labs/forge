import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { isAbsolute, join, resolve } from 'path';
import { hostname } from 'os';
import { systemdUserUnitName } from '../src/runtime/platform/systemd-user';
import { openAiSecureTunnelConnectArgs } from '../src/runtime/standalone-recovery/openai-secure-tunnel';
import {
  loadRecoveryConfig,
  type OpenAiSecureTunnelServiceConfig,
  type PrimaryConnectorServiceConfig,
  type PublicTunnelServiceConfig,
  type RecoveryTunnelServiceConfig,
} from '../src/runtime/standalone-recovery/core';
import { installStandaloneRecovery } from '../src/runtime/standalone-recovery/installer';

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function integerOption(name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = option(name);
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum)
    throw new Error(`${name.slice(2).replace(/-/g, '_').toUpperCase()}_INVALID`);
  return value;
}

function endpointOption(name: string): string | undefined {
  const value = option(name);
  if (!value) return undefined;
  const errorCode = `${name.slice(2).replace(/-/g, '_').toUpperCase()}_INVALID`;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(errorCode);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    !host ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..')
  ) {
    throw new Error(errorCode);
  }
  parsed.hash = '';
  return parsed.toString();
}

function launchdService(label: string | undefined, plistPath: string | undefined, prefix: string) {
  if (plistPath && !label) throw new Error(`${prefix}_LABEL_REQUIRED`);
  if (!label) return undefined;
  if (!/^com\.[A-Za-z0-9._-]{1,180}$/.test(label)) throw new Error(`${prefix}_LABEL_INVALID`);
  if (plistPath && !isAbsolute(plistPath)) throw new Error(`${prefix}_PLIST_ABSOLUTE_REQUIRED`);
  return { platform: 'launchd' as const, label, ...(plistPath ? { plistPath } : {}) };
}

function openAiTunnelService(input: {
  tunnelId?: string;
  alias?: string;
  runtimeApiKeyRef?: string;
  profile?: string;
  profileDir?: string;
  adminProfile?: string;
  mcpServerUrl: string;
  defaultAlias: string;
  role: string;
}): OpenAiSecureTunnelServiceConfig | undefined {
  const supplied = Boolean(
    input.tunnelId || input.alias || input.runtimeApiKeyRef || input.profile || input.profileDir || input.adminProfile,
  );
  if (!supplied) return undefined;
  if (!input.tunnelId) throw new Error(`${input.role}_OPENAI_TUNNEL_ID_REQUIRED`);
  if (input.profileDir && !isAbsolute(input.profileDir))
    throw new Error(`${input.role}_OPENAI_PROFILE_DIR_ABSOLUTE_REQUIRED`);
  const service: OpenAiSecureTunnelServiceConfig = {
    platform: 'openai-secure-tunnel',
    alias: input.alias?.trim() || input.defaultAlias,
    tunnelId: input.tunnelId.trim(),
    mcpServerUrl: input.mcpServerUrl,
    ...(input.runtimeApiKeyRef?.trim() ? { runtimeApiKeyRef: input.runtimeApiKeyRef.trim() } : {}),
    ...(input.profile?.trim() ? { profile: input.profile.trim() } : {}),
    ...(input.profileDir ? { profileDir: resolve(input.profileDir) } : {}),
    ...(input.adminProfile?.trim() ? { adminProfile: input.adminProfile.trim() } : {}),
  };
  try {
    openAiSecureTunnelConnectArgs(service);
  } catch (error) {
    throw new Error(`${input.role}_${error instanceof Error ? error.message : 'OPENAI_TUNNEL_CONFIG_INVALID'}`);
  }
  return service;
}

function assertDistinctOpenAiTunnelIdentity(
  recovery: RecoveryTunnelServiceConfig | undefined,
  primary: PublicTunnelServiceConfig | undefined,
): void {
  if (recovery?.platform !== 'openai-secure-tunnel' || primary?.platform !== 'openai-secure-tunnel') return;
  if (recovery.alias === primary.alias) throw new Error('RECOVERY_OPENAI_TUNNEL_ALIAS_CONFLICT');
  if (recovery.tunnelId === primary.tunnelId) throw new Error('RECOVERY_OPENAI_TUNNEL_ID_CONFLICT');
}

function recoveryOpenAiTunnelDefaultAlias(controllerHome: string): string {
  const suffix = createHash('sha256')
    .update(`${hostname()}\0${process.platform}\0${resolve(controllerHome)}`)
    .digest('hex')
    .slice(0, 12);
  return `forge-recovery-${suffix}`;
}

const controllerHomeRaw = option('--controller-home') ?? process.env.FORGE_CONTROLLER_HOME ?? '';
const controllerHome = resolve(controllerHomeRaw);
if (!controllerHomeRaw || controllerHome === resolve('.')) throw new Error('RECOVERY_CONTROLLER_HOME_REQUIRED');
const port = integerOption('--port', 8787, 1024, 65535);
const stageOnly = process.argv.includes('--stage-only');
const existingRecoveryConfig = loadRecoveryConfig(controllerHome);
const requestedPrimaryRuntimeSourceRoot = option('--primary-runtime-source-root')?.trim();
const requestedPrimaryRuntimeSourceRepositoryId = option('--primary-runtime-source-repository-id')?.trim();
const expectedPrimaryRuntimeSourceRevision = option('--expected-primary-runtime-source-revision')?.trim();
const sourceAuthorityOverrideRequested = Boolean(
  requestedPrimaryRuntimeSourceRoot ||
    requestedPrimaryRuntimeSourceRepositoryId ||
    expectedPrimaryRuntimeSourceRevision,
);
if (
  sourceAuthorityOverrideRequested &&
  (!requestedPrimaryRuntimeSourceRoot ||
    !requestedPrimaryRuntimeSourceRepositoryId ||
    !expectedPrimaryRuntimeSourceRevision)
) {
  throw new Error('RECOVERY_PRIMARY_RUNTIME_SOURCE_OVERRIDE_INCOMPLETE');
}
if (
  requestedPrimaryRuntimeSourceRepositoryId &&
  !/^repo_[A-Za-z0-9_-]+$/.test(requestedPrimaryRuntimeSourceRepositoryId)
) {
  throw new Error('RECOVERY_PRIMARY_RUNTIME_SOURCE_REPOSITORY_ID_INVALID');
}
if (expectedPrimaryRuntimeSourceRevision && !/^[a-f0-9]{40}$/i.test(expectedPrimaryRuntimeSourceRevision)) {
  throw new Error('RECOVERY_PRIMARY_RUNTIME_SOURCE_REVISION_INVALID');
}
const primaryRuntimeSourceRoot = requestedPrimaryRuntimeSourceRoot
  ? resolve(requestedPrimaryRuntimeSourceRoot)
  : existingRecoveryConfig.primaryRuntimeSourceRoot;
const primaryRuntimeSourceRepositoryId =
  requestedPrimaryRuntimeSourceRepositoryId ?? existingRecoveryConfig.primaryRuntimeSourceRepositoryId;
if (sourceAuthorityOverrideRequested && primaryRuntimeSourceRoot && expectedPrimaryRuntimeSourceRevision) {
  const sourceHead = execFileSync('git', ['-C', primaryRuntimeSourceRoot, 'rev-parse', '--verify', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  if (sourceHead !== expectedPrimaryRuntimeSourceRevision) {
    throw new Error(
      'RECOVERY_PRIMARY_RUNTIME_SOURCE_REVISION_MISMATCH: expected ' +
        expectedPrimaryRuntimeSourceRevision +
        ', got ' +
        sourceHead,
    );
  }
  const dirty = execFileSync(
    'git',
    ['-C', primaryRuntimeSourceRoot, 'status', '--porcelain=v1', '--untracked-files=no'],
    { encoding: 'utf8' },
  ).trim();
  if (dirty) {
    throw new Error('RECOVERY_PRIMARY_RUNTIME_SOURCE_DIRTY: ' + dirty.split(/\r?\n/).slice(0, 20).join(', '));
  }
}
if (!stageOnly && !primaryRuntimeSourceRoot) throw new Error('RECOVERY_PRIMARY_RUNTIME_SOURCE_ROOT_REQUIRED');
if (!stageOnly && !primaryRuntimeSourceRepositoryId)
  throw new Error('RECOVERY_PRIMARY_RUNTIME_SOURCE_REPOSITORY_ID_REQUIRED');
const publicMcpUrl = endpointOption('--public-mcp-url');
const recoveryPublicUrl = endpointOption('--recovery-public-url');

const recoveryLaunchdTunnelService = launchdService(
  option('--recovery-tunnel-service-label'),
  option('--recovery-tunnel-service-plist'),
  'RECOVERY_TUNNEL_SERVICE',
);
const recoverySystemdUnitRaw = option('--recovery-tunnel-systemd-unit');
const recoverySystemdTunnelService = recoverySystemdUnitRaw
  ? { platform: 'systemd-user' as const, unitName: systemdUserUnitName(recoverySystemdUnitRaw) }
  : undefined;
if (recoveryLaunchdTunnelService && recoverySystemdTunnelService) throw new Error('RECOVERY_TUNNEL_OWNER_CONFLICT');
if (recoveryLaunchdTunnelService && process.platform === 'linux')
  throw new Error('RECOVERY_TUNNEL_LAUNCHD_UNSUPPORTED_ON_LINUX');
if (recoverySystemdTunnelService && process.platform !== 'linux')
  throw new Error('RECOVERY_TUNNEL_SYSTEMD_UNSUPPORTED_ON_THIS_PLATFORM');
const recoveryLocalMcpUrl = `http://127.0.0.1:${port}/recovery/mcp`;
const recoveryOpenAiTunnelService = openAiTunnelService({
  tunnelId: option('--recovery-openai-tunnel-id'),
  alias: option('--recovery-openai-tunnel-alias'),
  runtimeApiKeyRef: option('--recovery-openai-runtime-api-key-ref'),
  profile: option('--recovery-openai-profile'),
  profileDir: option('--recovery-openai-profile-dir'),
  adminProfile: option('--recovery-openai-admin-profile'),
  mcpServerUrl: recoveryLocalMcpUrl,
  defaultAlias: recoveryOpenAiTunnelDefaultAlias(controllerHome),
  role: 'RECOVERY',
});
const recoveryTunnelOwners = [
  recoverySystemdTunnelService,
  recoveryLaunchdTunnelService,
  recoveryOpenAiTunnelService,
].filter(Boolean);
if (recoveryTunnelOwners.length > 1) throw new Error('RECOVERY_TUNNEL_OWNER_CONFLICT');
const recoveryTunnelService =
  recoveryOpenAiTunnelService ?? recoverySystemdTunnelService ?? recoveryLaunchdTunnelService;
if (recoveryOpenAiTunnelService && recoveryPublicUrl) throw new Error('RECOVERY_OPENAI_TUNNEL_PUBLIC_URL_CONFLICT');
if ((recoverySystemdTunnelService || recoveryLaunchdTunnelService) && !recoveryPublicUrl) {
  throw new Error('RECOVERY_PUBLIC_URL_AND_TUNNEL_SERVICE_MUST_BE_CONFIGURED_TOGETHER');
}
if (!recoveryTunnelService && recoveryPublicUrl)
  throw new Error('RECOVERY_PUBLIC_URL_AND_TUNNEL_SERVICE_MUST_BE_CONFIGURED_TOGETHER');
const primaryConnectorLocalUrl = endpointOption('--primary-connector-local-url');
const primaryConnectorBase = launchdService(
  option('--primary-connector-service-label'),
  option('--primary-connector-service-plist'),
  'RECOVERY_PRIMARY_CONNECTOR',
);
let primaryConnectorService: PrimaryConnectorServiceConfig | undefined;
if (process.platform === 'linux') {
  if (primaryConnectorBase) throw new Error('RECOVERY_PRIMARY_CONNECTOR_LAUNCHD_UNSUPPORTED_ON_LINUX');
  primaryConnectorService = primaryConnectorLocalUrl
    ? { platform: 'systemd-user', localMcpUrl: primaryConnectorLocalUrl }
    : undefined;
} else {
  if (primaryConnectorLocalUrl && !primaryConnectorBase)
    throw new Error('RECOVERY_PRIMARY_CONNECTOR_LABEL_REQUIRED_FOR_LOCAL_URL');
  primaryConnectorService = primaryConnectorBase
    ? { ...primaryConnectorBase, ...(primaryConnectorLocalUrl ? { localMcpUrl: primaryConnectorLocalUrl } : {}) }
    : undefined;
}
const primaryLaunchdTunnelService = launchdService(
  option('--primary-tunnel-service-label'),
  option('--primary-tunnel-service-plist'),
  'RECOVERY_PRIMARY_TUNNEL',
) as PublicTunnelServiceConfig | undefined;
const primaryOpenAiTunnelService = primaryConnectorLocalUrl
  ? openAiTunnelService({
      tunnelId: option('--primary-openai-tunnel-id'),
      alias: option('--primary-openai-tunnel-alias'),
      runtimeApiKeyRef: option('--primary-openai-runtime-api-key-ref'),
      profile: option('--primary-openai-profile'),
      profileDir: option('--primary-openai-profile-dir'),
      adminProfile: option('--primary-openai-admin-profile'),
      mcpServerUrl: primaryConnectorLocalUrl,
      defaultAlias: 'forge',
      role: 'RECOVERY_PRIMARY',
    })
  : undefined;
const primaryOpenAiOptionsSupplied = Boolean(
  option('--primary-openai-tunnel-id') ||
    option('--primary-openai-tunnel-alias') ||
    option('--primary-openai-runtime-api-key-ref') ||
    option('--primary-openai-profile') ||
    option('--primary-openai-profile-dir') ||
    option('--primary-openai-admin-profile'),
);
if (primaryOpenAiOptionsSupplied && !primaryConnectorLocalUrl)
  throw new Error('RECOVERY_PRIMARY_CONNECTOR_LOCAL_URL_REQUIRED_FOR_OPENAI_TUNNEL');
if (primaryLaunchdTunnelService && primaryOpenAiTunnelService)
  throw new Error('RECOVERY_PRIMARY_TUNNEL_OWNER_CONFLICT');
const primaryPublicTunnelService = primaryOpenAiTunnelService ?? primaryLaunchdTunnelService;
if (primaryPublicTunnelService && !primaryConnectorService)
  throw new Error('RECOVERY_PRIMARY_CONNECTOR_REQUIRED_FOR_PRIMARY_TUNNEL');
assertDistinctOpenAiTunnelIdentity(recoveryTunnelService, primaryPublicTunnelService);

const result = await installStandaloneRecovery({
  controllerHome,
  // Build Recovery from this clean checkout, but keep primary Runtime source authority on its registered durable root.
  repoRoot: primaryRuntimeSourceRoot ?? process.cwd(),
  primaryRuntimeSourceRepositoryId,
  sourceRoot: process.cwd(),
  port,
  stageOnly,
  publicMcpUrl,
  recoveryPublicUrl,
  recoveryTunnelService,
  primaryPublicTunnelService,
  primaryConnectorService,
});
const config = result.config;
console.log(
  JSON.stringify(
    {
      status: stageOnly ? 'staged' : 'installed',
      controllerHome,
      stagedRelease: result.staged.release,
      activation: result.activated,
      binary: join(controllerHome, 'recovery', 'bin', 'forge-recovery'),
      config: {
        controllerHome: config.controllerHome,
        primaryRuntimeSourceRoot: config.primaryRuntimeSourceRoot,
        primaryRuntimeSourceRepositoryId: config.primaryRuntimeSourceRepositoryId,
        gateway: { host: config.gateway?.host, port: config.gateway?.port },
        publicMcpUrl: config.publicMcpUrl,
        recoveryPublicUrl: config.recoveryPublicUrl,
        recoveryTunnelService: config.recoveryTunnelService
          ? config.recoveryTunnelService.platform === 'launchd'
            ? {
                platform: config.recoveryTunnelService.platform,
                label: config.recoveryTunnelService.label,
                plistPath: config.recoveryTunnelService.plistPath,
              }
            : config.recoveryTunnelService.platform === 'systemd-user'
              ? { platform: config.recoveryTunnelService.platform, unitName: config.recoveryTunnelService.unitName }
              : {
                  platform: config.recoveryTunnelService.platform,
                  alias: config.recoveryTunnelService.alias,
                  tunnelId: config.recoveryTunnelService.tunnelId,
                  mcpServerUrl: config.recoveryTunnelService.mcpServerUrl,
                  runtimeApiKeyRef: config.recoveryTunnelService.runtimeApiKeyRef,
                  profile: config.recoveryTunnelService.profile,
                  profileDir: config.recoveryTunnelService.profileDir,
                }
          : undefined,
        primaryConnectorService: config.primaryConnectorService
          ? config.primaryConnectorService.platform === 'launchd'
            ? {
                platform: config.primaryConnectorService.platform,
                label: config.primaryConnectorService.label,
                plistPath: config.primaryConnectorService.plistPath,
                localMcpUrl: config.primaryConnectorService.localMcpUrl,
              }
            : {
                platform: config.primaryConnectorService.platform,
                label: config.primaryConnectorService.label,
                localMcpUrl: config.primaryConnectorService.localMcpUrl,
              }
          : undefined,
        primaryPublicTunnelService: config.primaryPublicTunnelService
          ? config.primaryPublicTunnelService.platform === 'launchd'
            ? {
                platform: config.primaryPublicTunnelService.platform,
                label: config.primaryPublicTunnelService.label,
                plistPath: config.primaryPublicTunnelService.plistPath,
              }
            : {
                platform: config.primaryPublicTunnelService.platform,
                alias: config.primaryPublicTunnelService.alias,
                tunnelId: config.primaryPublicTunnelService.tunnelId,
                mcpServerUrl: config.primaryPublicTunnelService.mcpServerUrl,
                runtimeApiKeyRef: config.primaryPublicTunnelService.runtimeApiKeyRef,
                profile: config.primaryPublicTunnelService.profile,
                profileDir: config.primaryPublicTunnelService.profileDir,
              }
          : undefined,
      },
    },
    null,
    2,
  ),
);
