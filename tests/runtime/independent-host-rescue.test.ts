import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import {
  controllerServiceUnit,
  createIndependentHostRescueConfig,
  renderIndependentHostRescueEnv,
  renderIndependentHostRescueSystemdUnit,
  renderWindowsHostRescueConfig,
} from '../../src/runtime/standalone-recovery/independent-host-rescue';

const TEST_LINUX_HOME = '/home' + '/forge-test';

function config() {
  return createIndependentHostRescueConfig({
    wslDistro: 'UbuntuDev',
    controllerHome: `${TEST_LINUX_HOME}/.forge/controller`,
    sourceRoot: `${TEST_LINUX_HOME}/src/forge`,
    rescueRoot: `${TEST_LINUX_HOME}/.forge-recovery`,
    tunnelClient: `${TEST_LINUX_HOME}/.local/bin/tunnel-client`,
    tunnelAlias: 'forge',
    tunnelId: 'tunnel_6a8a862b52188191b859cf61e7cdb9a3',
    tunnelRuntimeApiKeyRef: 'file:' + TEST_LINUX_HOME + '/.forge-recovery/secrets/openai-tunnel-runtime-api-key',
    tunnelProfileDir: `${TEST_LINUX_HOME}/.config/tunnel-client`,
  });
}

describe('independent Windows/WSL host rescue', () => {
  test('binds exactly the canonical controller-home unit identities', () => {
    const value = config();
    expect(value.runtimeUnit).toBe('com.moretea.forge.runtime.54527f1a8504.service');
    expect(value.connectorUnit).toBe('com.moretea.forge.mcp-gateway.54527f1a8504.service');
    expect(controllerServiceUnit('runtime', value.controllerHome)).toBe(value.runtimeUnit);
    expect(controllerServiceUnit('connector', value.controllerHome)).toBe(value.connectorUnit);
  });

  test('emits root-owned, fixed-unit configuration with no credential field', () => {
    const value = config();
    const env = renderIndependentHostRescueEnv(value);
    const unit = renderIndependentHostRescueSystemdUnit(value);
    const windows = renderWindowsHostRescueConfig(value);
    expect(env).toContain(`CONTROLLER_HOME='${TEST_LINUX_HOME}/.forge/controller'`);
    expect(env).toContain("TUNNEL_ID='tunnel_6a8a862b52188191b859cf61e7cdb9a3'");
    expect(env).toContain(
      `TUNNEL_RUNTIME_API_KEY_REF='file:${TEST_LINUX_HOME}/.forge-recovery/secrets/openai-tunnel-runtime-api-key'`,
    );
    expect(env).not.toContain('sk-');
    expect(unit).toContain(`ExecStart=${TEST_LINUX_HOME}/.forge-recovery/bin/forge-wsl-rescue watch`);
    expect(unit).toContain('Restart=always');
    expect(unit).toContain('StartLimitIntervalSec=0');
    expect(windows).toContain(`"wslRescuePath": "${TEST_LINUX_HOME}/.forge-recovery/bin/forge-wsl-rescue"`);
    expect(windows).not.toContain('sk-');
  });

  test('rejects noncanonical paths and command-injection characters', () => {
    expect(() =>
      createIndependentHostRescueConfig({
        wslDistro: 'UbuntuDev;whoami',
        controllerHome: `${TEST_LINUX_HOME}/.forge/controller`,
        sourceRoot: `${TEST_LINUX_HOME}/src/forge`,
        rescueRoot: `${TEST_LINUX_HOME}/.forge-recovery`,
        tunnelClient: `${TEST_LINUX_HOME}/.local/bin/tunnel-client`,
        tunnelAlias: 'forge',
        tunnelId: 'tunnel_6a8a862b52188191b859cf61e7cdb9a3',
        tunnelRuntimeApiKeyRef: 'file:' + TEST_LINUX_HOME + '/.forge-recovery/secrets/openai-tunnel-runtime-api-key',
        tunnelProfileDir: `${TEST_LINUX_HOME}/.config/tunnel-client`,
      }),
    ).toThrow('HOST_RESCUE_WSL_DISTRO_INVALID');
    expect(() =>
      createIndependentHostRescueConfig({
        wslDistro: 'UbuntuDev',
        controllerHome: `${TEST_LINUX_HOME}/src/forge/_ops/controller-home`,
        sourceRoot: `${TEST_LINUX_HOME}/src/forge`,
        rescueRoot: `${TEST_LINUX_HOME}/.forge-recovery`,
        tunnelClient: `${TEST_LINUX_HOME}/.local/bin/tunnel-client`,
        tunnelAlias: 'forge',
        tunnelId: 'tunnel_6a8a862b52188191b859cf61e7cdb9a3',
        tunnelRuntimeApiKeyRef: 'file:' + TEST_LINUX_HOME + '/.forge-recovery/secrets/openai-tunnel-runtime-api-key',
        tunnelProfileDir: `${TEST_LINUX_HOME}/.config/tunnel-client`,
      }),
    ).toThrow('HOST_RESCUE_CONTROLLER_HOME_CANONICAL_REQUIRED');
  });

  function runTunnelStartWithProxySnapshots(options: {
    runtimeEnvironment?: string;
    runtimeStatus?: number;
    managerEnvironment?: string;
    managerStatus?: number;
  }) {
    const root = mkdtempSync(join(tmpdir(), 'forge-wsl-rescue-proxy-'));
    const home = join(root, 'home');
    const rescueRoot = join(home, '.forge-recovery');
    const bin = join(root, 'bin');
    const tunnelClient = join(bin, 'tunnel-client');
    const systemctl = join(bin, 'systemctl');
    const curl = join(bin, 'curl');
    const flock = join(bin, 'flock');
    const capture = join(root, 'tunnel-env.txt');
    const script = resolve(import.meta.dir, '../../assets/recovery/forge-wsl-rescue');
    const alias = 'forge-test';

    mkdirSync(join(rescueRoot, 'config'), { recursive: true });
    mkdirSync(join(home, '.local/state/tunnel-client/health'), { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(rescueRoot, 'config/rescue.env'),
      [
        "WSL_DISTRO='UbuntuDev'",
        `CONTROLLER_HOME='${TEST_LINUX_HOME}/.forge/controller'`,
        `SOURCE_ROOT='${TEST_LINUX_HOME}/src/forge'`,
        "RUNTIME_UNIT='runtime.service'",
        "CONNECTOR_UNIT='connector.service'",
        "RECOVERY_UNIT='recovery.service'",
        `TUNNEL_CLIENT='${tunnelClient}'`,
        `TUNNEL_ALIAS='${alias}'`,
        "TUNNEL_ID='tunnel_6a8a862b52188191b859cf61e7cdb9a3'",
        `TUNNEL_RUNTIME_API_KEY_REF=[REDACTED]`,
        `TUNNEL_PROFILE='${alias}'`,
        `TUNNEL_PROFILE_DIR='${home}/.config/tunnel-client'`,
        "TUNNEL_ADMIN_PROFILE='default'",
        "MCP_LOCAL_URL='http://127.0.0.1:8767/mcp'",
        '',
      ].join('\n'),
    );
    writeFileSync(
      systemctl,
      `#!/usr/bin/env bash
if [[ "$*" == "--user show runtime.service -p Environment --value" ]]; then
  printf '%b' ${JSON.stringify(options.runtimeEnvironment ?? '')}
  exit ${options.runtimeStatus ?? 0}
fi
if [[ "$*" == "--user show-environment" ]]; then
  printf '%b' ${JSON.stringify(options.managerEnvironment ?? '')}
  exit ${options.managerStatus ?? 0}
fi
exit 0
`,
    );
    writeFileSync(
      tunnelClient,
      `#!/usr/bin/env bash
printf 'HTTP_PROXY=%s\\nHTTPS_PROXY=%s\\nALL_PROXY=%s\\nNO_PROXY=%s\\nhttp_proxy=%s\\nhttps_proxy=%s\\nall_proxy=%s\\nno_proxy=%s\\n' \\\n  "\${HTTP_PROXY-}" "\${HTTPS_PROXY-}" "\${ALL_PROXY-}" "\${NO_PROXY-}" \\\n  "\${http_proxy-}" "\${https_proxy-}" "\${all_proxy-}" "\${no_proxy-}" > '${capture}'
printf 'http://127.0.0.1:9999\\n' > '${join(home, '.local/state/tunnel-client/health', `${alias}.url`)}'
`,
    );
    writeFileSync(curl, "#!/usr/bin/env bash\nprintf '200'\n");
    writeFileSync(flock, '#!/usr/bin/env bash\nexit 0\n');
    for (const executable of [systemctl, tunnelClient, curl, flock]) chmodSync(executable, 0o755);

    const result = spawnSync('bash', [script, 'tunnel_start'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        FORGE_RESCUE_ROOT: rescueRoot,
        HTTP_PROXY: 'http://127.0.0.1:7890',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        ALL_PROXY: 'socks5://127.0.0.1:7892',
        NO_PROXY: 'stale.local',
        http_proxy: 'http://127.0.0.1:7893',
        https_proxy: 'http://127.0.0.1:7894',
        all_proxy: 'socks5://127.0.0.1:7895',
        no_proxy: 'stale-lower.local',
      },
    });
    return { result, capture };
  }

  test('uses the Runtime unit proxy policy before reconnecting the independent WSL tunnel', () => {
    const { result, capture } = runTunnelStartWithProxySnapshots({
      runtimeEnvironment:
        'FORGE_RELEASE_ID=release HTTP_PROXY=http://127.0.0.1:6080 HTTPS_PROXY=http://127.0.0.1:6081 NO_PROXY=internal.local',
      managerEnvironment: 'HTTP_PROXY=http://127.0.0.1:7000\nHTTPS_PROXY=http://127.0.0.1:7000\n',
    });
    expect(result.status).toBe(0);
    const environment = readFileSync(capture, 'utf8');
    expect(environment).toContain('HTTP_PROXY=http://127.0.0.1:6080');
    expect(environment).toContain('HTTPS_PROXY=http://127.0.0.1:6081');
    expect(environment).toContain('ALL_PROXY=');
    expect(environment).toContain('NO_PROXY=internal.local,localhost,127.0.0.1,::1');
    expect(environment).not.toContain('7890');
    expect(environment).not.toContain('7000');
  });

  test('treats a successful Runtime unit direct policy as authoritative', () => {
    const { result, capture } = runTunnelStartWithProxySnapshots({
      runtimeEnvironment: 'FORGE_RELEASE_ID=release PATH=/usr/bin:/bin',
      managerEnvironment: 'HTTP_PROXY=http://127.0.0.1:7000\n',
    });
    expect(result.status).toBe(0);
    const environment = readFileSync(capture, 'utf8');
    expect(environment).toContain('HTTP_PROXY=');
    expect(environment).toContain('HTTPS_PROXY=');
    expect(environment).toContain('ALL_PROXY=');
    expect(environment).toContain('NO_PROXY=localhost,127.0.0.1,::1');
    expect(environment).not.toContain('7890');
    expect(environment).not.toContain('7000');
  });

  test('falls back to the current systemd manager proxy when the Runtime unit cannot be queried', () => {
    const { result, capture } = runTunnelStartWithProxySnapshots({
      runtimeStatus: 1,
      managerEnvironment:
        'http_proxy=http://127.0.0.1:6080\nHTTPS_PROXY=http://127.0.0.1:6081\nNO_PROXY=internal.local\n',
    });
    expect(result.status).toBe(0);
    const environment = readFileSync(capture, 'utf8');
    expect(environment).toContain('HTTP_PROXY=http://127.0.0.1:6080');
    expect(environment).toContain('HTTPS_PROXY=http://127.0.0.1:6081');
    expect(environment).toContain('NO_PROXY=internal.local,localhost,127.0.0.1,::1');
    expect(environment).not.toContain('7890');
  });

  test('preserves inherited tunnel proxy when Runtime lookup fails and manager publishes no proxy', () => {
    const { result, capture } = runTunnelStartWithProxySnapshots({
      runtimeStatus: 1,
      managerEnvironment: '',
    });
    expect(result.status).toBe(0);
    const environment = readFileSync(capture, 'utf8');
    expect(environment).toContain('HTTP_PROXY=http://127.0.0.1:7890');
    expect(environment).toContain('HTTPS_PROXY=http://127.0.0.1:7890');
    expect(environment).toContain('ALL_PROXY=socks5://127.0.0.1:7892');
    expect(environment).toContain('NO_PROXY=stale.local,localhost,127.0.0.1,::1');
    expect(environment).not.toContain('http_proxy=http://127.0.0.1:7893');
  });

  test('binds the loopback Connector to Secure Tunnel authorization', () => {
    const migration = readFileSync(
      resolve(import.meta.dir, '../../scripts/migrate-windows-wsl-controller-home.ts'),
      'utf8',
    );
    const installer = readFileSync(
      resolve(import.meta.dir, '../../scripts/install-independent-windows-wsl-recovery.ts'),
      'utf8',
    );
    const rescue = readFileSync(resolve(import.meta.dir, '../../assets/recovery/forge-wsl-rescue'), 'utf8');
    expect(migration).toContain("'--auth', 'none'");
    expect(migration).toContain("externalAuthorization: 'openai-secure-tunnel'");
    expect(migration).toContain('Description=Forge ChatGPT Secure Tunnel Gateway');
    expect(rescue).toContain('"method":"initialize"');
    expect(rescue).toContain('health --json');
    expect(rescue).toContain('--require-control-plane-poll');
    expect(rescue).toContain('timeout --kill-after=2s 8s');
    expect(rescue).toContain('TUNNEL_RECONNECT_COOLDOWN_SECONDS=180');
    expect(rescue).toContain('elif ! tunnel_control_plane_ready; then');
    expect(rescue).toContain('reconnect_stale_tunnel_if_due || status=1');
    expect(installer).toContain("!stageOnly && !process.argv.includes('--skip-windows-logon-task')");
    expect(installer).toContain("'task_install'");
    const windowsRecovery = readFileSync(resolve(import.meta.dir, '../../assets/recovery/ForgeRecovery.ps1'), 'utf8');
    expect(windowsRecovery).toContain("'watch' {");
    expect(windowsRecovery).toContain("Invoke-WslRescue 'watch'");
    expect(windowsRecovery).toContain('while ($true)');
    expect(windowsRecovery).toContain('Start-Sleep -Seconds 10');
  });
});
