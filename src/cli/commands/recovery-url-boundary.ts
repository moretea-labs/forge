import { validateRecoveryProbeUrl } from '../../runtime/standalone-recovery/url-boundary';

function hasMalformedRawHost(rawUrl: string): boolean {
  const match = /^https?:\/\/([^/?#]+)/i.exec(rawUrl.trim());
  if (!match) return true;
  const authority = match[1];
  const hostPort = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
  const host = hostPort.startsWith('[')
    ? hostPort.slice(1, hostPort.indexOf(']'))
    : hostPort.replace(/:\d+$/, '');
  return !host || host.startsWith('.') || host.endsWith('.') || host.includes('..');
}

export function normalizeRecoveryEndpointOption(
  value: string | undefined,
  optionName: string,
): string | undefined {
  if (!value) return undefined;
  try {
    if (hasMalformedRawHost(value)) throw new Error('MALFORMED_RAW_HOST');
    const parsed = validateRecoveryProbeUrl(value);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    throw new Error(`${optionName}_INVALID`);
  }
}

export function parseRecoveryOAuthCallback(
  location: string | null | undefined,
  expectedRedirectUri: string,
): URL | undefined {
  if (!location) return undefined;
  try {
    if (hasMalformedRawHost(location) || hasMalformedRawHost(expectedRedirectUri)) return undefined;
    const callback = validateRecoveryProbeUrl(location);
    const expected = validateRecoveryProbeUrl(expectedRedirectUri);
    if (callback.origin !== expected.origin || callback.pathname !== expected.pathname) return undefined;
    return callback;
  } catch {
    return undefined;
  }
}
