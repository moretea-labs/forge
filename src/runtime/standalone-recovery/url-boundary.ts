export function validateRecoveryProbeUrl(rawUrl: string): URL {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`INVALID_RECOVERY_PROBE_URL_PROTOCOL: unsupported protocol ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new Error('INVALID_RECOVERY_PROBE_URL_USERINFO: userinfo is not allowed');
  }
  const host = url.hostname.toLowerCase();
  if (!host || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    throw new Error('INVALID_RECOVERY_PROBE_URL_HOST: malformed hostname');
  }
  return url;
}
