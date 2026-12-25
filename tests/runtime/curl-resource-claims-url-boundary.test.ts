import { describe, expect, test } from 'bun:test';
import { claimsForRepositoryCommand } from '../../src/runtime/execution/process-runtime/resource-claims.js';

describe('stdout-only curl resource claims URL host boundary', () => {
  test('allows clean loopback http/https probes', () => {
    for (const url of [
      'http://127.0.0.1:38417/health',
      'http://localhost:8080/status',
      'http://[::1]:9000/ping',
      'https://127.0.0.1/ready',
    ]) {
      expect(claimsForRepositoryCommand(['curl', url], 'repo1', 'co1')).toEqual([
        { resourceKey: 'host-service:tcp-client:loopback', mode: 'read' },
      ]);
    }
  });

  test('allows clean external http/https probes as tcp-client:http', () => {
    expect(claimsForRepositoryCommand(['curl', 'https://example.com/health'], 'repo1', 'co1')).toEqual([
      { resourceKey: 'host-service:tcp-client:http', mode: 'read' },
    ]);
  });

  test('fails closed for userinfo, empty userinfo, malformed dot hostnames, backslashes, and whitespace/control chars', () => {
    const rejectedUrls = [
      'http://user:pass@127.0.0.1:38417/health',
      'http://@127.0.0.1:38417/health',
      'http://:@localhost:8080/health',
      'https://127.0.0.1:8080@evil.example/health',
      'http://localhost./health',
      'http://.localhost/health',
      'http://a..b.example/health',
      'http://127.0.0.1\\@evil.example/health',
      'http://127.0.0.1:8080/health\nignored',
      'https://example.com/path with space',
    ];
    for (const url of rejectedUrls) {
      const claims = claimsForRepositoryCommand(['curl', '--url', url], 'repo1', 'co1');
      expect(claims.some((c) => c.resourceKey.startsWith('host-service:tcp-client:'))).toBe(false);
    }
  });
});
