import { afterEach, describe, expect, test } from 'bun:test';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { nativeReplacementUrlMatchesTarget } from '../../src/runtime/plugins/browser-adapter';
import {
  buildBrowserAuthHints,
  isDetectedAuthPageUrl,
  isSameSiteHttpsAuthRedirect,
} from '../../src/runtime/plugins/browser-auth-discovery';
import { inspectSavedPasswordTarget } from '../../src/runtime/plugins/browser-password-target-policy';
import {
  attachForgeLocalVaultNativeOwner,
  fillForgeVaultPasswordInComputer,
  lockAllForgeVaultComputerSessions,
} from '../../src/runtime/safe-tooling/forge-local-vault-computer';
import { createForgeLocalVaultNativeOwner } from '../../src/runtime/safe-tooling/forge-local-vault-native-owner';
import { authorizeCredentialUse } from '../../src/runtime/safe-tooling/managed-credential-authorization';

const dirs: string[] = [];
afterEach(() => {
  lockAllForgeVaultComputerSessions();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}

function writeEncryptedVaultRecord(
  vaultDir: string,
  key: Buffer,
  entry: { kind: 'password' | 'totp_seed' | 'api_token'; origin: string; account: string; secret: string },
): string {
  const id = randomUUID();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`forge-local-vault-v1:${id}`));
  const now = new Date().toISOString();
  const plaintext = Buffer.from(JSON.stringify({ ...entry, id, createdAt: now, updatedAt: now }), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const envelope = {
    schemaVersion: 1,
    id,
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
  };
  writeFileSync(join(vaultDir, `record-${id}.json`), JSON.stringify(envelope), { mode: 0o600 });
  return id;
}

describe('Browser auth discovery & same-site auth redirects (#288)', () => {
  test('detects auth pages and accepts same-site HTTPS auth redirects while rejecting cross-site redirects', () => {
    const appleContact = 'https://developer.apple.com/contact/';
    const appleSignIn = 'https://idmsa.apple.com/IDMSWebAuth/signin.html?path=%2Fcontact%2F&rv=0';
    expect(isDetectedAuthPageUrl(appleSignIn)).toBe(true);
    expect(isDetectedAuthPageUrl('https://developer.apple.com/documentation/')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect(appleContact, appleSignIn)).toBe(true);
    expect(nativeReplacementUrlMatchesTarget(appleContact, appleSignIn)).toBe(true);

    // Cross-site auth redirect must fail closed
    expect(isSameSiteHttpsAuthRedirect(appleContact, 'https://evil.example/signin')).toBe(false);
    expect(nativeReplacementUrlMatchesTarget(appleContact, 'https://evil.example/signin')).toBe(false);

    // Non-auth redirect on same site must remain rejected
    expect(isSameSiteHttpsAuthRedirect('https://chatgpt.com/c/exact', 'https://chatgpt.com/c/other')).toBe(false);
    expect(nativeReplacementUrlMatchesTarget('https://chatgpt.com/c/exact', 'https://chatgpt.com/c/other')).toBe(false);

    // Userinfo smuggling and malformed dot hostnames must fail closed
    expect(isDetectedAuthPageUrl('https://user@idmsa.apple.com/IDMSWebAuth/signin.html')).toBe(false);
    expect(isDetectedAuthPageUrl('https://idmsa.apple.com./IDMSWebAuth/signin.html')).toBe(false);
    expect(isDetectedAuthPageUrl('https://idmsa.apple..com/IDMSWebAuth/signin.html')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect(appleContact, 'https://user@idmsa.apple.com/IDMSWebAuth/signin.html')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect(appleContact, 'https://idmsa.apple.com./IDMSWebAuth/signin.html')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://developer.apple.com./contact/', appleSignIn)).toBe(false);
    expect(isSameSiteHttpsAuthRedirect(appleContact, 'https://idmsa.apple..com/IDMSWebAuth/signin.html')).toBe(false);

    // Multi-label public suffix & hosting-domain collisions must fail closed
    expect(isSameSiteHttpsAuthRedirect('https://bank-a.co.uk/dashboard', 'https://signin.evil.co.uk/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://app.github.io/home', 'https://evil.github.io/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://merchant.co.jp/account', 'https://auth.attacker.co.jp/signin')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://portal.com.cn/index', 'https://login.phish.com.cn/auth')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://co.uk/home', 'https://evil.co.uk/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://victim-bucket.s3.amazonaws.com/app', 'https://evil-bucket.s3.amazonaws.com/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://victim.s3.us-east-1.amazonaws.com/app', 'https://evil.s3.us-east-1.amazonaws.com/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://victim.s3.amazonaws.com/app', 'https://victim.s3.amazonaws.com/login')).toBe(true);
    expect(isSameSiteHttpsAuthRedirect('https://svc-a.service.gov.uk/portal', 'https://login.svc-b.service.gov.uk/signin')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://portal.svc-a.service.gov.uk/home', 'https://auth.svc-a.service.gov.uk/signin')).toBe(true);
    expect(isSameSiteHttpsAuthRedirect('https://app-a.workers.dev/home', 'https://phish.workers.dev/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://shop-a.myshopify.com/account', 'https://evil.myshopify.com/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://site-a.fly.dev/app', 'https://evil.fly.dev/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://app-a.firebaseapp.com/app', 'https://evil.firebaseapp.com/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://victim-app.us-east-1.elasticbeanstalk.com/app', 'https://evil-app.us-east-1.elasticbeanstalk.com/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://victim-app.us-east-1.elasticbeanstalk.com/app', 'https://victim-app.us-east-1.elasticbeanstalk.com/login')).toBe(true);
    expect(isSameSiteHttpsAuthRedirect('https://bucket-a.s3.cn-north-1.amazonaws.com.cn/app', 'https://bucket-b.s3.cn-north-1.amazonaws.com.cn/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://svc-a.a.run.app/portal', 'https://evil.a.run.app/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://svc-a.uc.r.appspot.com/home', 'https://evil.uc.r.appspot.com/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://vm-a.eastus.cloudapp.azure.com/app', 'https://evil.eastus.cloudapp.azure.com/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://acct-a.blob.core.windows.net/app', 'https://acct-b.blob.core.windows.net/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://tenant-a.azurestaticapps.net/app', 'https://tenant-b.azurestaticapps.net/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://app-a.ondigitalocean.app/home', 'https://evil.ondigitalocean.app/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://good.trycloudflare.com/app', 'https://evil.trycloudflare.com/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://good.trycloudflare.com/app', 'https://good.trycloudflare.com/login')).toBe(true);
    expect(isSameSiteHttpsAuthRedirect('https://good.ngrok-free.app/app', 'https://evil.ngrok-free.app/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://good.ngrok.io/app', 'https://evil.ngrok.io/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://good.ngrok.app/app', 'https://evil.ngrok.app/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://org-space-a.hf.space/app', 'https://org-space-b.hf.space/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://app-a.googleusercontent.com/app', 'https://evil.googleusercontent.com/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://bucket-a.oss-cn-hangzhou.aliyuncs.com/app', 'https://bucket-b.oss-cn-hangzhou.aliyuncs.com/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://bucket-a.obs.cn-north-4.myhuaweicloud.com/app', 'https://bucket-b.obs.cn-north-4.myhuaweicloud.com/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://good.loca.lt/app', 'https://evil.loca.lt/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://app-a.streamlit.app/app', 'https://app-b.streamlit.app/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://cdn-a.azureedge.net/app', 'https://cdn-b.azureedge.net/login')).toBe(false);

    // Legitimate same-site redirects under multi-label public suffixes remain allowed
    expect(isSameSiteHttpsAuthRedirect('https://developer.example.co.uk/contact/', 'https://idmsa.example.co.uk/signin')).toBe(true);
    expect(isSameSiteHttpsAuthRedirect('https://app.example.co.jp/home', 'https://accounts.example.co.jp/login')).toBe(true);

    // IPv4 literals sharing trailing octets must fail closed; exact host match remains allowed
    expect(isSameSiteHttpsAuthRedirect('https://192.168.0.1/app', 'https://10.0.0.1/login')).toBe(false);
    expect(isSameSiteHttpsAuthRedirect('https://127.0.0.1/app', 'https://127.0.0.1/login')).toBe(true);

    // Indonesian-locale id. subdomains must not false-positive as auth pages unless path matches or host is a known IdP
    expect(isDetectedAuthPageUrl('https://id.wikipedia.org/wiki/Halaman_Utama')).toBe(false);
    expect(isDetectedAuthPageUrl('https://id.pinterest.com/')).toBe(false);
    expect(isDetectedAuthPageUrl('https://id.techcrunch.com/2026/12/27/article/')).toBe(false);
    expect(isDetectedAuthPageUrl('https://id.wikipedia.org/wiki/Special:UserLogin')).toBe(false);
    expect(isDetectedAuthPageUrl('https://id.wikipedia.org/login')).toBe(true);
    expect(isDetectedAuthPageUrl('https://id.apple.com/')).toBe(true);
    expect(isDetectedAuthPageUrl('https://id.atlassian.com/')).toBe(true);

    // Auth pages with common server/static extensions must be detected without widening non-auth paths
    expect(isDetectedAuthPageUrl('https://example.com/signin.html')).toBe(true);
    expect(isDetectedAuthPageUrl('https://example.com/login.php')).toBe(true);
    expect(isDetectedAuthPageUrl('https://example.com/Account/Login.aspx')).toBe(true);
    expect(isDetectedAuthPageUrl('https://example.com/users/sign_in.html?next=%2F')).toBe(true);
    expect(isDetectedAuthPageUrl('https://example.com/auth.jsp')).toBe(true);
    expect(isDetectedAuthPageUrl('https://example.com/author/jane')).toBe(false);
    expect(isDetectedAuthPageUrl('https://example.com/login-help')).toBe(false);
    expect(isDetectedAuthPageUrl('https://example.com/signin.png')).toBe(false);
  });

  test('buildBrowserAuthHints stays silent on non-auth pages and surfaces secret-free recommendations on login pages', () => {
    const controllerHome = tempDir('forge-auth-hints-');
    const origin = 'https://idmsa.apple.com';
    const signInUrl = `${origin}/IDMSWebAuth/signin.html?path=%2Fcontact%2F`;

    // Ordinary non-auth page with no grants -> undefined
    expect(
      buildBrowserAuthHints({
        controllerHome,
        url: 'https://developer.apple.com/documentation/',
        browserProvider: 'macos-apple-events',
      }),
    ).toBeUndefined();

    // Auth page with no grants
    const noGrantHint = buildBrowserAuthHints({
      controllerHome,
      url: signInUrl,
      browserProvider: 'macos-apple-events',
    });
    expect(noGrantHint).toBeDefined();
    expect(noGrantHint?.detectedAuthPage).toBe(true);
    expect(noGrantHint?.recommendedAction).toBe('enroll_or_authorize_credential');
    expect(noGrantHint?.matchingGrants).toHaveLength(0);
    expect(noGrantHint?.credentialMaterialReturned).toBe(false);

    // Add browser_password_manager grant
    authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred_apple_saved',
      endpoint: origin,
      provider: 'browser_password_manager',
      account: 'dev@example.test',
      confirmAuthorization: true,
    });
    const savedHint = buildBrowserAuthHints({
      controllerHome,
      url: signInUrl,
      browserProvider: 'macos-apple-events',
    });
    expect(savedHint?.recommendedAction).toBe('autofill_saved_password');
    expect(savedHint?.matchingGrants).toHaveLength(1);
    expect(savedHint?.matchingGrants[0]?.credentialRef).toBe('cred_apple_saved');

    // Add forge_local_vault grant while vault is locked -> unlock_local_vault_or_use_saved_password
    authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred_apple_vault',
      endpoint: origin,
      provider: 'forge_local_vault',
      account: 'dev@example.test',
      confirmAuthorization: true,
    });
    const lockedVaultHint = buildBrowserAuthHints({
      controllerHome,
      url: signInUrl,
      browserProvider: 'playwright',
    });
    expect(lockedVaultHint?.recommendedAction).toBe('unlock_local_vault_or_use_saved_password');
    expect(lockedVaultHint?.localVault.unlocked).toBe(false);

    // Attach & unlock local vault
    const vaultDir = tempDir('forge-auth-hints-vault-');
    const masterKey = randomBytes(32);
    const owner = createForgeLocalVaultNativeOwner({
      vaultDirectory: vaultDir,
      keyProvider: () => Buffer.from(masterKey),
    });
    const detach = attachForgeLocalVaultNativeOwner(controllerHome, owner);
    owner.unlock();

    // On Playwright -> ready for autofill_forge_vault_password
    const readyHint = buildBrowserAuthHints({
      controllerHome,
      url: signInUrl,
      browserProvider: 'playwright',
    });
    expect(readyHint?.recommendedAction).toBe('autofill_forge_vault_password');
    expect(readyHint?.localVault).toEqual({ nativeOwnerAttached: true, unlocked: true });

    // On macos-apple-events -> vault cannot traverse Apple Events
    const nativeHint = buildBrowserAuthHints({
      controllerHome,
      url: signInUrl,
      browserProvider: 'macos-apple-events',
    });
    expect(nativeHint?.recommendedAction).toBe('unlock_local_vault_or_use_saved_password');
    expect(nativeHint?.localVault).toEqual({ nativeOwnerAttached: true, unlocked: true });
    expect(nativeHint?.guidance).toContain('is unlocked');
    expect(nativeHint?.guidance).toContain('macos-apple-events');
    expect(nativeHint?.guidance).not.toContain('not attached/unlocked');
    detach();
  });

  test('buildBrowserAuthHints guides forge-client-webview handoff and keeps submit confirmation gated', () => {
    const controllerHome = tempDir('forge-auth-hints-cwv-');
    const origin = 'https://idmsa.apple.com';
    const signInUrl = `${origin}/IDMSWebAuth/signin.html?path=%2Fcontact%2F`;

    // No grant on forge-client-webview -> recommend request_human_handoff
    const noGrant = buildBrowserAuthHints({
      controllerHome,
      url: signInUrl,
      browserProvider: 'forge-client-webview',
    });
    expect(noGrant?.recommendedAction).toBe('request_human_handoff');
    expect(noGrant?.handoffRecommended).toBe(true);
    expect(noGrant?.requiresHumanSubmitConfirmation).toBe(true);

    // Locked vault grant -> handoffRecommended stays true
    authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred_cwv_vault',
      endpoint: origin,
      provider: 'forge_local_vault',
      account: 'dev@example.test',
      confirmAuthorization: true,
    });
    const locked = buildBrowserAuthHints({
      controllerHome,
      url: signInUrl,
      browserProvider: 'forge-client-webview',
    });
    expect(locked?.recommendedAction).toBe('unlock_local_vault_or_use_saved_password');
    expect(locked?.handoffRecommended).toBe(true);
    expect(locked?.requiresHumanSubmitConfirmation).toBe(true);

    // Unlocked vault grant -> Playwright fallback autofill, human submit confirmation still required
    const vaultDir = tempDir('forge-auth-hints-cwv-vault-');
    const masterKey = randomBytes(32);
    const owner = createForgeLocalVaultNativeOwner({
      vaultDirectory: vaultDir,
      keyProvider: () => Buffer.from(masterKey),
    });
    const detach = attachForgeLocalVaultNativeOwner(controllerHome, owner);
    owner.unlock();
    const unlocked = buildBrowserAuthHints({
      controllerHome,
      url: signInUrl,
      browserProvider: 'forge-client-webview',
    });
    expect(unlocked?.recommendedAction).toBe('autofill_forge_vault_password');
    expect(unlocked?.handoffRecommended).toBe(false);
    expect(unlocked?.requiresHumanSubmitConfirmation).toBe(true);
    expect(unlocked?.guidance).toContain('Playwright fallback');
    detach();

    // Locked vault + active browser_password_manager grant on forge-client-webview -> no false handoff recommendation
    authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred_cwv_saved',
      endpoint: origin,
      provider: 'browser_password_manager',
      account: 'dev@example.test',
      confirmAuthorization: true,
    });
    const lockedWithSaved = buildBrowserAuthHints({
      controllerHome,
      url: signInUrl,
      browserProvider: 'forge-client-webview',
    });
    expect(lockedWithSaved?.recommendedAction).toBe('unlock_local_vault_or_use_saved_password');
    expect(lockedWithSaved?.handoffRecommended).toBe(false);
    expect(lockedWithSaved?.guidance).toContain('autofill_saved_password');
    expect(lockedWithSaved?.guidance).toContain('browser_password_manager');
    expect(lockedWithSaved?.guidance).toContain('Playwright fallback');
  });

  test('logs and surfaces grantLookupError when credential grant store cannot be read', () => {
    const controllerHome = tempDir('forge-auth-hints-corrupt-');
    const grantsDir = join(controllerHome, 'system', 'authorization-grants');
    mkdirSync(grantsDir, { recursive: true });
    writeFileSync(join(grantsDir, 'grants.json'), '{not-valid-json', 'utf8');

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(' '));
    };
    try {
      const authPage = buildBrowserAuthHints({
        controllerHome,
        url: 'https://id.example.test/signin',
        browserProvider: 'forge-client-webview',
      });
      expect(authPage?.detectedAuthPage).toBe(true);
      expect(authPage?.matchingGrants).toEqual([]);
      expect(authPage?.recommendedAction).toBe('request_human_handoff');
      expect(authPage?.grantLookupError).toBeTruthy();
      expect(authPage?.guidance).toContain('checking active Forge credential grants failed');

      const nonAuthPage = buildBrowserAuthHints({
        controllerHome,
        url: 'https://app.example.test/dashboard',
        browserProvider: 'playwright',
      });
      expect(nonAuthPage?.detectedAuthPage).toBe(false);
      expect(nonAuthPage?.matchingGrants).toEqual([]);
      expect(nonAuthPage?.grantLookupError).toBeTruthy();
      expect(nonAuthPage?.guidance).toContain('Could not check active Forge credential grants');
      expect(nonAuthPage?.guidance).not.toContain('Login page detected');
    } finally {
      console.warn = origWarn;
    }

    expect(warnings.length).toBe(2);
    expect(warnings[0]).toContain('[browser-auth-discovery] Failed to list credential grants');
    expect(warnings[1]).toContain('https://app.example.test');
  });
});

describe('Explicit frame-scoped & two-step login autofill (#288)', () => {
  test('inspectSavedPasswordTarget refuses iframes by default and allows only when allowExplicitFrame=true', () => {
    class TestInput {
      type = 'password';
      value = '';
      disabled = false;
      readOnly = false;
      hidden = false;
      isConnected = true;
      parentElement = null;
      contains(node: unknown) {
        return node === this;
      }
      hasAttribute() {
        return false;
      }
      getAttribute() {
        return null;
      }
      getBoundingClientRect() {
        return { left: 20, top: 30, width: 200, height: 32 };
      }
    }
    const run = (allowExplicitFrame?: boolean) => {
      const input = new TestInput();
      return runInNewContext('(' + inspectSavedPasswordTarget.toString() + ')(arg)', {
        arg: {
          selector: '#password_text_field',
          kind: 'password',
          ...(allowExplicitFrame !== undefined ? { allowExplicitFrame } : {}),
        },
        HTMLInputElement: TestInput,
        window: { self: {}, top: {}, innerWidth: 800, innerHeight: 600 },
        document: {
          querySelectorAll: () => [input],
          elementFromPoint: () => input,
        },
        getComputedStyle: () => ({
          display: 'block',
          visibility: 'visible',
          opacity: '1',
          pointerEvents: 'auto',
        }),
      }) as ReturnType<typeof inspectSavedPasswordTarget>;
    };

    expect(run().actionable).toBe(false);
    expect(run(false).actionable).toBe(false);
    expect(run(true)).toMatchObject({ count: 1, kindValid: true, actionable: true, filled: false });
  });

  test('fillForgeVaultPasswordInComputer supports two-step login (no usernameSelector) inside an explicit iframe', async () => {
    if (process.platform !== 'darwin') return;
    const controllerHome = tempDir('forge-two-step-ctrl-');
    const vaultDir = tempDir('forge-two-step-vault-');
    const masterKey = randomBytes(32);
    const origin = 'https://idmsa.apple.com';
    const account = 'dev@moretea.test';
    const secretPassword = 'synthetic-two-step-password-987';
    writeEncryptedVaultRecord(vaultDir, masterKey, {
      kind: 'password',
      origin,
      account,
      secret: secretPassword,
    });

    const owner = createForgeLocalVaultNativeOwner({
      vaultDirectory: vaultDir,
      keyProvider: () => Buffer.from(masterKey),
    });
    const detach = attachForgeLocalVaultNativeOwner(controllerHome, owner);
    owner.unlock();

    authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred_apple_two_step',
      endpoint: origin,
      provider: 'forge_local_vault',
      account,
      confirmAuthorization: true,
    });

    const values: Record<string, string> = { '#password_text_field': '' };
    const seenAllowFrameFlags: boolean[] = [];
    const mockFramePage = {
      url: () => `${origin}/appleauth/auth/authorize/signin`,
      async evaluate<T>(_fn: (...args: unknown[]) => unknown, input: unknown): Promise<T> {
        const params = input as {
          selector: string;
          kind: 'account' | 'password' | 'otp';
          allowExplicitFrame?: boolean;
        };
        seenAllowFrameFlags.push(params.allowExplicitFrame === true);
        const value = values[params.selector] ?? '';
        const exists = Object.hasOwn(values, params.selector);
        return {
          count: exists ? 1 : 0,
          kindValid: exists && params.kind === 'password',
          actionable: exists && params.allowExplicitFrame === true,
          filled: value.length > 0,
          matches: false,
        } as T;
      },
      async fill(selector: string, value: string): Promise<void> {
        values[selector] = value;
      },
    };

    const receipt = await fillForgeVaultPasswordInComputer({
      controllerHome,
      credentialRef: 'cred_apple_two_step',
      origin,
      account,
      selector: '#password_text_field',
      allowExplicitFrame: true,
      page: mockFramePage,
      browserProvider: 'playwright',
    });

    expect(receipt).toEqual({
      fillDispatched: true,
      accountFieldFilled: false,
      passwordFieldFilled: true,
      formSubmitted: false,
      loginVerified: false,
      source: 'forge-local-vault',
      credentialMaterialReturned: false,
    });
    expect(values['#password_text_field']).toBe(secretPassword);
    expect(seenAllowFrameFlags.every(Boolean)).toBe(true);
    expect(JSON.stringify(receipt)).not.toContain(secretPassword);
    detach();
  });
});
