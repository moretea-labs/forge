import { describe, expect, it } from 'bun:test';
import type { RecoveryHttpTransport } from '../../src/runtime/standalone-recovery/http-transport';
import {
  probeExternalMcp,
  probePublicGatewayReadiness,
  publicGatewayReadinessEndpoint,
  validateRecoveryProbeUrl,
} from '../../src/runtime/standalone-recovery/probe-observation';

describe('standalone-recovery probe-observation URL boundaries', () => {
  describe('validateRecoveryProbeUrl', () => {
    it('accepts clean http and https URLs', () => {
      expect(validateRecoveryProbeUrl('https://forge.example.ts.net/mcp').href).toBe(
        'https://forge.example.ts.net/mcp',
      );
      expect(validateRecoveryProbeUrl('http://127.0.0.1:43123/recovery/health').href).toBe(
        'http://127.0.0.1:43123/recovery/health',
      );
    });

    it('rejects unsafe schemes, userinfo, malformed dot hostnames, and invalid URLs', () => {
      expect(() => validateRecoveryProbeUrl('not-a-url')).toThrow();
      expect(() => validateRecoveryProbeUrl('javascript:alert(1)')).toThrow('INVALID_RECOVERY_PROBE_URL_PROTOCOL');
      expect(() => validateRecoveryProbeUrl('file:///etc/passwd')).toThrow('INVALID_RECOVERY_PROBE_URL_PROTOCOL');
      expect(() => validateRecoveryProbeUrl('ftp://forge.example.com/mcp')).toThrow(
        'INVALID_RECOVERY_PROBE_URL_PROTOCOL',
      );
      expect(() => validateRecoveryProbeUrl('https://user:pass@forge.example.com/mcp')).toThrow(
        'INVALID_RECOVERY_PROBE_URL_USERINFO',
      );
      expect(() => validateRecoveryProbeUrl('https://user@forge.example.com/mcp')).toThrow(
        'INVALID_RECOVERY_PROBE_URL_USERINFO',
      );
      expect(() => validateRecoveryProbeUrl('https://forge.example.com./mcp')).toThrow(
        'INVALID_RECOVERY_PROBE_URL_HOST',
      );
      expect(() => validateRecoveryProbeUrl('https://..forge.example.com/mcp')).toThrow(
        'INVALID_RECOVERY_PROBE_URL_HOST',
      );
      expect(() => validateRecoveryProbeUrl('https://forge..example.com/mcp')).toThrow(
        'INVALID_RECOVERY_PROBE_URL_HOST',
      );
    });
  });

  describe('publicGatewayReadinessEndpoint', () => {
    it('rewrites valid endpoints to /transport-ready and clears query/hash', () => {
      expect(publicGatewayReadinessEndpoint('https://forge.example.ts.net/mcp?token=abc#frag')).toBe(
        'https://forge.example.ts.net/transport-ready',
      );
    });

    it('rejects unsafe schemes, userinfo, and malformed dot hostnames', () => {
      expect(() => publicGatewayReadinessEndpoint('file:///etc/passwd')).toThrow('INVALID_RECOVERY_PROBE_URL_PROTOCOL');
      expect(() => publicGatewayReadinessEndpoint('https://user:pass@forge.example.com/mcp')).toThrow(
        'INVALID_RECOVERY_PROBE_URL_USERINFO',
      );
      expect(() => publicGatewayReadinessEndpoint('https://forge.example.com./mcp')).toThrow(
        'INVALID_RECOVERY_PROBE_URL_HOST',
      );
    });
  });

  describe('probeExternalMcp & probePublicGatewayReadiness', () => {
    it('fails closed without invoking transport.request for unsafe URLs', async () => {
      let called = 0;
      const transport: RecoveryHttpTransport = {
        request: async () => {
          called += 1;
          return { ok: true, status: 200, headers: {}, body: '' };
        },
      };

      const extUnsafe = await probeExternalMcp(transport, 'https://user:pass@forge.example.com/mcp');
      expect(extUnsafe.ok).toBe(false);
      expect(extUnsafe.detail).toContain('INVALID_RECOVERY_PROBE_URL_USERINFO');

      const extMalformed = await probeExternalMcp(transport, 'https://forge..example.com/mcp');
      expect(extMalformed.ok).toBe(false);
      expect(extMalformed.detail).toContain('INVALID_RECOVERY_PROBE_URL_HOST');

      const readyUnsafe = await probePublicGatewayReadiness(transport, 'file:///etc/passwd');
      expect(readyUnsafe.ok).toBe(false);
      expect(readyUnsafe.detail).toContain('INVALID_RECOVERY_PROBE_URL_PROTOCOL');

      expect(called).toBe(0);
    });
  });
});
