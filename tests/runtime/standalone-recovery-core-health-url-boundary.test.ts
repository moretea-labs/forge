import { describe, expect, test } from 'bun:test';
import {
  primaryConnectorHealthEndpoint,
  recoveryExternalHealthEndpoint,
  type RecoveryConfig,
} from '../../src/runtime/standalone-recovery/core';

function configWith(patch: Partial<RecoveryConfig>): RecoveryConfig {
  return {
    recoveryPublicUrl: undefined,
    ...patch,
  } as RecoveryConfig;
}

describe('standalone recovery core health URL boundary', () => {
  test('recoveryExternalHealthEndpoint normalizes valid http/https recoveryPublicUrl to /recovery/health', () => {
    expect(
      recoveryExternalHealthEndpoint(
        configWith({ recoveryPublicUrl: 'https://forge.example.ts.net/recovery/mcp?foo=1#bar' }),
      ),
    ).toBe('https://forge.example.ts.net/recovery/health');
    expect(
      recoveryExternalHealthEndpoint(configWith({ recoveryPublicUrl: 'http://127.0.0.1:43123/recovery' })),
    ).toBe('http://127.0.0.1:43123/recovery/health');
    expect(recoveryExternalHealthEndpoint(configWith({ recoveryPublicUrl: undefined }))).toBeUndefined();
  });

  test('recoveryExternalHealthEndpoint rejects unsafe protocol, userinfo, and malformed hostnames', () => {
    expect(() =>
      recoveryExternalHealthEndpoint(configWith({ recoveryPublicUrl: 'javascript:alert(1)' })),
    ).toThrow(/INVALID_RECOVERY_PROBE_URL_PROTOCOL/);
    expect(() =>
      recoveryExternalHealthEndpoint(configWith({ recoveryPublicUrl: 'file:///etc/passwd' })),
    ).toThrow(/INVALID_RECOVERY_PROBE_URL_PROTOCOL/);
    expect(() =>
      recoveryExternalHealthEndpoint(configWith({ recoveryPublicUrl: 'ftp://forge.example.com/recovery' })),
    ).toThrow(/INVALID_RECOVERY_PROBE_URL_PROTOCOL/);
    expect(() =>
      recoveryExternalHealthEndpoint(configWith({ recoveryPublicUrl: 'https://user:pass@forge.example.com/recovery' })),
    ).toThrow(/INVALID_RECOVERY_PROBE_URL_USERINFO/);
    expect(() =>
      recoveryExternalHealthEndpoint(configWith({ recoveryPublicUrl: 'https://forge.example.com./recovery' })),
    ).toThrow(/INVALID_RECOVERY_PROBE_URL_HOST/);
    expect(() =>
      recoveryExternalHealthEndpoint(configWith({ recoveryPublicUrl: 'https://forge..example.com/recovery' })),
    ).toThrow(/INVALID_RECOVERY_PROBE_URL_HOST/);
  });

  test('primaryConnectorHealthEndpoint accepts loopback only and rejects userinfo/remote hosts', () => {
    expect(
      primaryConnectorHealthEndpoint(
        configWith({ primaryConnectorService: { localMcpUrl: 'http://127.0.0.1:43210/mcp?x=1#y' } } as Partial<RecoveryConfig>),
      ),
    ).toBe('http://127.0.0.1:43210/health');
    expect(
      primaryConnectorHealthEndpoint(
        configWith({ primaryConnectorService: { localMcpUrl: 'http://example.com:43210/mcp' } } as Partial<RecoveryConfig>),
      ),
    ).toBeUndefined();
    expect(
      primaryConnectorHealthEndpoint(
        configWith({ primaryConnectorService: { localMcpUrl: 'http://user:pass@127.0.0.1:43210/mcp' } } as Partial<RecoveryConfig>),
      ),
    ).toBeUndefined();
  });
});
