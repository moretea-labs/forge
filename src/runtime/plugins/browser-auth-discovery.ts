import { inspectForgeLocalVaultOwnerStatus } from '../safe-tooling/forge-local-vault-computer';
import {
  listManagedCredentialAuthorizations,
  type ManagedCredentialAuthorizationSummary,
} from '../safe-tooling/managed-credential-authorization';

const AUTH_HOST_PREFIXES = ['idmsa.', 'accounts.', 'login.', 'signin.', 'sign-in.', 'auth.', 'sso.', 'id.'];
const AUTH_PATH_PATTERN =
  /\/(sign[-_]?in|log[-_]?in|auth|oauth2?|sso|idmswebauth|session\/new|authenticate|account\/login)(\/|$)/i;

export type BrowserAuthRecommendedAction =
  | 'autofill_forge_vault_password'
  | 'autofill_saved_password'
  | 'unlock_local_vault_or_use_saved_password'
  | 'enroll_or_authorize_credential'
  | 'request_human_handoff';

export interface BrowserAuthHintGrant {
  credentialRef: string;
  provider: ManagedCredentialAuthorizationSummary['provider'];
  accountBound: boolean;
  account?: string;
  expiresAt: string;
}

export interface BrowserAuthHints {
  detectedAuthPage: boolean;
  origin: string;
  browserProvider: string;
  localVault: {
    nativeOwnerAttached: boolean;
    unlocked: boolean;
  };
  matchingGrants: BrowserAuthHintGrant[];
  recommendedAction: BrowserAuthRecommendedAction;
  requiresHumanSubmitConfirmation: boolean;
  handoffRecommended: boolean;
  guidance: string;
  credentialMaterialReturned: false;
}

/**
 * Heuristic check for login / SSO / identity-provider URLs.
 * Used only to surface non-secret authHints and validate same-site HTTPS auth redirects.
 */
function isValidHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return Boolean(host) && !host.startsWith('.') && !host.endsWith('.') && !host.includes('..');
}

export function isDetectedAuthPageUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password || !isValidHostname(parsed.hostname)) return false;
  const host = parsed.hostname.toLowerCase();
  if (AUTH_HOST_PREFIXES.some((prefix) => host.startsWith(prefix))) return true;
  if (AUTH_PATH_PATTERN.test(parsed.pathname)) return true;
  return false;
}

/**
 * Checks whether a navigation from requestedUrl to actualUrl is a same-site HTTPS auth redirect
 * (for example https://developer.apple.com/contact/ -> https://idmsa.apple.com/IDMSWebAuth/signin.html?...).
 */
export function isSameSiteHttpsAuthRedirect(requestedUrl: string, actualUrl: string): boolean {
  let requested: URL;
  let actual: URL;
  try {
    requested = new URL(requestedUrl);
    actual = new URL(actualUrl);
  } catch {
    return false;
  }
  if (requested.protocol !== 'https:' || actual.protocol !== 'https:') return false;
  if (requested.username || requested.password || actual.username || actual.password) return false;
  if (!isValidHostname(requested.hostname) || !isValidHostname(actual.hostname)) return false;
  if (!isDetectedAuthPageUrl(actualUrl)) return false;
  const reqHost = requested.hostname.toLowerCase();
  const actHost = actual.hostname.toLowerCase();
  if (reqHost === actHost) return true;
  const reqParts = reqHost.split('.').filter(Boolean);
  const actParts = actHost.split('.').filter(Boolean);
  if (reqParts.length < 2 || actParts.length < 2) return false;
  const reqBase = reqParts.slice(-2).join('.');
  const actBase = actParts.slice(-2).join('.');
  return reqBase === actBase;
}

/**
 * Builds a strictly secret-free auth discovery hint for browser navigation responses.
 * Returns undefined on ordinary non-auth pages with no matching credential grants.
 */
export function buildBrowserAuthHints(input: {
  controllerHome: string;
  url: string;
  browserProvider: string;
}): BrowserAuthHints | undefined {
  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !isValidHostname(parsed.hostname)) return undefined;

  const origin = parsed.origin;
  const detectedAuthPage = isDetectedAuthPageUrl(input.url);

  let activeGrants: ManagedCredentialAuthorizationSummary[] = [];
  try {
    activeGrants = listManagedCredentialAuthorizations({
      controllerHome: input.controllerHome,
      endpoint: origin,
    }).filter((grant) => grant.provider === 'forge_local_vault' || grant.provider === 'browser_password_manager');
  } catch {
    activeGrants = [];
  }

  if (!detectedAuthPage && activeGrants.length === 0) return undefined;

  const vaultStatus = inspectForgeLocalVaultOwnerStatus(input.controllerHome);
  const hasVaultGrant = activeGrants.some((grant) => grant.provider === 'forge_local_vault');
  const hasSavedPasswordGrant = activeGrants.some((grant) => grant.provider === 'browser_password_manager');

  let recommendedAction: BrowserAuthRecommendedAction;
  let guidance: string;

  const isClientWebView = input.browserProvider === 'forge-client-webview';
  const requiresHumanSubmitConfirmation = detectedAuthPage;
  let handoffRecommended = false;

  if (hasVaultGrant && vaultStatus.unlocked && input.browserProvider !== 'macos-apple-events') {
    recommendedAction = 'autofill_forge_vault_password';
    guidance = isClientWebView
      ? 'An active Forge local vault grant is ready and unlocked. Call autofill_forge_vault_password (routes via Playwright fallback from forge-client-webview) with the exact origin, credential_ref, and password selector. Keep sensitive login submission gated by human confirmation.'
      : 'An active Forge local vault grant is ready and the local vault is unlocked. Call autofill_forge_vault_password with the exact origin, credential_ref, and password selector (plus frame_url/frame_name if inside an iframe).';
  } else if (hasVaultGrant) {
    recommendedAction = 'unlock_local_vault_or_use_saved_password';
    handoffRecommended = isClientWebView && detectedAuthPage;
    guidance = isClientWebView
      ? 'A Forge local vault grant exists for this origin, but the local vault is not attached/unlocked. Unlock the local vault on this Mac, or call request_human_handoff to complete login in the native drawer and resume.'
      : 'A Forge local vault grant exists for this origin, but the local vault is not attached/unlocked. Unlock the local vault on this Mac or fall back to autofill_saved_password.';
  } else if (hasSavedPasswordGrant) {
    recommendedAction = 'autofill_saved_password';
    guidance = isClientWebView
      ? 'An active browser_password_manager grant exists for this origin. Call autofill_saved_password (routes via Playwright fallback) with the exact origin, selector, and paired username_selector + credential_ref. Keep sensitive login submission gated by human confirmation.'
      : 'An active browser_password_manager grant exists for this origin. Call autofill_saved_password with the exact origin, selector, and paired username_selector + credential_ref (or frame_url/frame_name if inside an iframe).';
  } else if (isClientWebView && detectedAuthPage) {
    recommendedAction = 'request_human_handoff';
    handoffRecommended = true;
    guidance =
      'Login page detected in Forge Client browser with no active Forge credential grant for this origin. Call request_human_handoff to open the native handoff drawer so the user can sign in, then call resolve_handoff to resume.';
  } else {
    recommendedAction = 'enroll_or_authorize_credential';
    guidance =
      'Login page detected with no active Forge credential grant for this origin. You may call autofill_saved_password to trigger browser/OS saved-password autofill, or check rh_access(operation="credential_list") / enroll via controller.credentials.';
  }

  return {
    detectedAuthPage,
    origin,
    browserProvider: input.browserProvider,
    localVault: {
      nativeOwnerAttached: vaultStatus.nativeOwnerAttached,
      unlocked: vaultStatus.unlocked,
    },
    matchingGrants: activeGrants.map((grant) => ({
      credentialRef: grant.credentialRef,
      provider: grant.provider,
      accountBound: grant.accountBound,
      ...(grant.account ? { account: grant.account } : {}),
      expiresAt: grant.expiresAt,
    })),
    recommendedAction,
    requiresHumanSubmitConfirmation,
    handoffRecommended,
    guidance,
    credentialMaterialReturned: false,
  };
}
