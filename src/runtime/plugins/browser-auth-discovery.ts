import { inspectForgeLocalVaultOwnerStatus } from '../safe-tooling/forge-local-vault-computer';
import {
  listManagedCredentialAuthorizations,
  type ManagedCredentialAuthorizationSummary,
} from '../safe-tooling/managed-credential-authorization';

const AUTH_HOST_PREFIXES = ['idmsa.', 'accounts.', 'login.', 'signin.', 'sign-in.', 'auth.', 'sso.'];
const KNOWN_ID_SUBDOMAIN_HOSTS = new Set([
  'id.apple.com',
  'id.atlassian.com',
  'id.adobe.com',
  'id.docker.com',
  'id.heroku.com',
  'id.jetbrains.com',
  'id.mozilla.org',
  'id.shopify.com',
  'id.sonyentertainmentnetwork.com',
  'id.stripe.com',
  'id.twitch.tv',
]);
const AUTH_PATH_PATTERN =
  /\/(sign[-_]?in|log[-_]?in|auth|oauth2?|sso|idmswebauth|session\/new|authenticate|account\/login)(?:\.(?:html?|php|aspx?|jsp|cgi))?(\/|$)/i;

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
  grantLookupError?: string;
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
  if (KNOWN_ID_SUBDOMAIN_HOSTS.has(host)) return true;
  if (AUTH_PATH_PATTERN.test(parsed.pathname)) return true;
  return false;
}

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'net.uk', 'me.uk',
  'com.au', 'net.au', 'org.au', 'gov.au', 'edu.au',
  'co.jp', 'ne.jp', 'or.jp', 'go.jp', 'ac.jp', 'ed.jp', 'gr.jp', 'ad.jp',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
  'com.hk', 'org.hk', 'gov.hk', 'edu.hk', 'net.hk',
  'com.tw', 'org.tw', 'gov.tw', 'edu.tw', 'net.tw',
  'com.sg', 'org.sg', 'gov.sg', 'edu.sg', 'net.sg',
  'com.br', 'org.br', 'gov.br', 'edu.br', 'net.br',
  'co.in', 'org.in', 'gov.in', 'edu.in', 'net.in', 'ac.in',
  'co.nz', 'org.nz', 'gov.nz', 'ac.nz', 'net.nz',
  'co.kr', 'or.kr', 'go.kr', 'ac.kr', 'ne.kr',
  'co.za', 'org.za', 'gov.za', 'ac.za', 'net.za',
  'com.mx', 'org.mx', 'gov.mx', 'edu.mx', 'net.mx',
  'com.tr', 'org.tr', 'gov.tr', 'edu.tr', 'net.tr',
  'eu.org', 'github.io', 'gitlab.io', 'pages.dev', 'vercel.app', 'netlify.app',
  'herokuapp.com', 'cloudfront.net', 'azurewebsites.net', 'web.app',
  'workers.dev', 'fly.dev', 'onrender.com', 'railway.app', 'firebaseapp.com',
  'amplifyapp.com', 'myshopify.com', 'wordpress.com', 'blogspot.com',
  'r2.dev', 'deno.dev', 'surge.sh', 'glitch.me', 'replit.app', 'repl.co',
  'azurestaticapps.net', 'ondigitalocean.app', 'cloudfunctions.net',
]);

const THREE_LABEL_PUBLIC_SUFFIXES = new Set([
  'service.gov.uk',
]);

const EXACT_HOST_ONLY_CLOUD_SUFFIXES = [
  'amazonaws.com',
  'amazonaws.com.cn',
  'elasticbeanstalk.com',
  'run.app',
  'appspot.com',
  'cloudapp.azure.com',
  'azurecontainer.io',
  'blob.core.windows.net',
  'storage.googleapis.com',
  'trycloudflare.com',
  'ngrok-free.app',
  'ngrok.io',
  'ngrok.app',
  'hf.space',
  'googleusercontent.com',
  'aliyuncs.com',
  'myhuaweicloud.com',
  'loca.lt',
  'streamlit.app',
  'azureedge.net',
];

function isExactHostOnlyCloudDomain(host: string): boolean {
  return EXACT_HOST_ONLY_CLOUD_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}

function isIpLiteralHostname(host: string): boolean {
  return host.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

function getRegistrableSite(host: string): string | undefined {
  if (isIpLiteralHostname(host)) return undefined;
  if (isExactHostOnlyCloudDomain(host)) return undefined;
  const parts = host.split('.').filter(Boolean);
  if (parts.length < 2) return undefined;
  if (parts.length >= 3) {
    const lastThree = parts.slice(-3).join('.');
    if (THREE_LABEL_PUBLIC_SUFFIXES.has(lastThree)) {
      return parts.length >= 4 ? parts.slice(-4).join('.') : undefined;
    }
  }
  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo)) {
    return parts.length >= 3 ? parts.slice(-3).join('.') : undefined;
  }
  return lastTwo;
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
  const reqSite = getRegistrableSite(reqHost);
  const actSite = getRegistrableSite(actHost);
  return Boolean(reqSite && actSite && reqSite === actSite);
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
  let grantLookupError: string | undefined;
  try {
    activeGrants = listManagedCredentialAuthorizations({
      controllerHome: input.controllerHome,
      endpoint: origin,
    }).filter((grant) => grant.provider === 'forge_local_vault' || grant.provider === 'browser_password_manager');
  } catch (error) {
    activeGrants = [];
    const message = error instanceof Error ? error.message : String(error);
    grantLookupError = message.trim() || 'Unknown grant lookup error';
    console.warn(`[browser-auth-discovery] Failed to list credential grants for ${origin}: ${grantLookupError}`);
  }

  if (!detectedAuthPage && activeGrants.length === 0 && !grantLookupError) return undefined;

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
  } else if (hasVaultGrant && vaultStatus.unlocked && input.browserProvider === 'macos-apple-events') {
    recommendedAction = 'unlock_local_vault_or_use_saved_password';
    guidance = hasSavedPasswordGrant
      ? 'An active Forge local vault grant exists and the local vault is unlocked, but autofill_forge_vault_password is not supported on macos-apple-events. An active browser_password_manager grant is ready for autofill_saved_password, or switch to a Playwright-backed browser session for direct vault autofill.'
      : 'An active Forge local vault grant exists and the local vault is unlocked, but autofill_forge_vault_password is not supported on macos-apple-events. Use autofill_saved_password or switch to a Playwright-backed browser session for direct vault autofill.';
  } else if (hasVaultGrant) {
    recommendedAction = 'unlock_local_vault_or_use_saved_password';
    handoffRecommended = isClientWebView && detectedAuthPage && !hasSavedPasswordGrant;
    guidance = isClientWebView
      ? hasSavedPasswordGrant
        ? 'A Forge local vault grant exists for this origin, but the local vault is not attached/unlocked. An active browser_password_manager grant is ready: call autofill_saved_password (routes via Playwright fallback), or unlock the local vault on this Mac.'
        : 'A Forge local vault grant exists for this origin, but the local vault is not attached/unlocked. Unlock the local vault on this Mac, or call request_human_handoff to complete login in the native drawer and resume.'
      : hasSavedPasswordGrant
        ? 'A Forge local vault grant exists for this origin, but the local vault is not attached/unlocked. An active browser_password_manager grant is ready: call autofill_saved_password, or unlock the local vault on this Mac.'
        : 'A Forge local vault grant exists for this origin, but the local vault is not attached/unlocked. Unlock the local vault on this Mac or fall back to autofill_saved_password.';
  } else if (hasSavedPasswordGrant) {
    recommendedAction = 'autofill_saved_password';
    guidance = isClientWebView
      ? 'An active browser_password_manager grant exists for this origin. Call autofill_saved_password (routes via Playwright fallback) with the exact origin, selector, and paired username_selector + credential_ref. Keep sensitive login submission gated by human confirmation.'
      : 'An active browser_password_manager grant exists for this origin. Call autofill_saved_password with the exact origin, selector, and paired username_selector + credential_ref (or frame_url/frame_name if inside an iframe).';
  } else if (!detectedAuthPage && grantLookupError) {
    recommendedAction = 'enroll_or_authorize_credential';
    guidance = `Could not check active Forge credential grants for this origin (${grantLookupError}). Inspect the controller credential grant store before attempting autofill.`;
  } else if (isClientWebView && detectedAuthPage) {
    recommendedAction = 'request_human_handoff';
    handoffRecommended = true;
    guidance = grantLookupError
      ? `Login page detected in Forge Client browser, but checking active Forge credential grants failed (${grantLookupError}). Call request_human_handoff to open the native handoff drawer so the user can sign in, then call resolve_handoff to resume.`
      : 'Login page detected in Forge Client browser with no active Forge credential grant for this origin. Call request_human_handoff to open the native handoff drawer so the user can sign in, then call resolve_handoff to resume.';
  } else {
    recommendedAction = 'enroll_or_authorize_credential';
    guidance = grantLookupError
      ? `Login page detected, but checking active Forge credential grants failed (${grantLookupError}). You may call autofill_saved_password to trigger browser/OS saved-password autofill, or inspect the controller credential grant store.`
      : 'Login page detected with no active Forge credential grant for this origin. You may call autofill_saved_password to trigger browser/OS saved-password autofill, or check rh_access(operation="credential_list") / enroll via controller.credentials.';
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
    ...(grantLookupError ? { grantLookupError } : {}),
    credentialMaterialReturned: false,
  };
}
