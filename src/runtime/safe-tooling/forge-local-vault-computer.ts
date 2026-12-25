import { resolve } from 'node:path';
import { assertCredentialUseAuthorized } from './managed-credential-authorization';

const PROVIDER = 'forge_local_vault' as const;

type VaultGrantRequest = {
  credentialRef: string;
  endpoint: string;
  account: string;
  provider: typeof PROVIDER;
};

type VaultBrowserPage = {
  url(): string;
  evaluate<T>(fn: (...args: unknown[]) => unknown, input: unknown): Promise<T>;
  fill(selector: string, value: string): Promise<void>;
};

type VaultFillInput = {
  controllerHome: string;
  credentialRef: string;
  origin: string;
  account: string;
  selector: string;
  usernameSelector?: string;
  allowExplicitFrame?: boolean;
  replaceExisting?: boolean;
  page: VaultBrowserPage;
  browserProvider: string;
};

/**
 * Internal composition boundary: only a reviewed, release-owned native service
 * may be attached here, after its own local UI authentication. In particular,
 * neither a canonical site grant nor a JSON action is an unlock assertion.
 * No mutable external plugin module, secret-bearing tool, or caller-provided
 * code is loaded by the Browser action.
 */
export interface ForgeLocalVaultNativeOwner {
  isUnlocked(): boolean;
  lock(): void;
  unlock?(options?: { ttlMs?: number }): {
    unlocked: true;
    expiresAt: string;
    secretMaterialReturned: false;
  };
  status?(): {
    directoryPresent: boolean;
    unlocked: boolean;
    expiresAt?: string;
    secretMaterialReturned: false;
  };
  fillAuthorizedForm(input: {
    credentialRef: string;
    origin: string;
    account: string;
    selector: string;
    usernameSelector?: string;
    allowExplicitFrame?: boolean;
    replaceExisting?: boolean;
    page: VaultBrowserPage;
    verifyCanonicalGrant(request: VaultGrantRequest): VaultGrantRequest & { authorized: true };
  }): Promise<{
    fillDispatched: boolean;
    accountFieldFilled: boolean;
    passwordFieldFilled: boolean;
    formSubmitted: boolean;
  }>;
}

const nativeOwners = new Map<string, ForgeLocalVaultNativeOwner>();

export class ForgeLocalVaultBridgeError extends Error {
  constructor(readonly code: string) {
    super('Local Forge vault browser handoff rejected.');
  }
}
const deny = (code: string): never => {
  throw new ForgeLocalVaultBridgeError(code);
};

function parseStrictVaultPageOrigin(rawUrl: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username ||
    parsed.password ||
    !host ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.split('.').some((label) => !label)
  ) {
    return undefined;
  }
  return parsed.origin;
}

function pageMatchesAuthorizedOrigin(pageUrl: string, expectedOrigin: string): boolean {
  const expected = parseStrictVaultPageOrigin(expectedOrigin);
  if (!expected || expected !== expectedOrigin) return false;
  return parseStrictVaultPageOrigin(pageUrl) === expected;
}

/**
 * Composition-only API, deliberately not exported as a tool, plugin action,
 * CLI command, or remote endpoint. The native UI/composition must supply a
 * release-owned service; this function never unlocks or reads the keychain.
 */
export function attachForgeLocalVaultNativeOwner(
  controllerHome: string,
  owner: ForgeLocalVaultNativeOwner,
): () => void {
  const identity = resolve(controllerHome);
  const previous = nativeOwners.get(identity);
  if (previous && previous !== owner) previous.lock();
  nativeOwners.set(identity, owner);
  return () => {
    if (nativeOwners.get(identity) === owner) {
      nativeOwners.delete(identity);
      owner.lock();
    }
  };
}

function requireUnlockedOwner(controllerHome: string): ForgeLocalVaultNativeOwner {
  const owner = nativeOwners.get(resolve(controllerHome));
  if (!owner) return deny('FORGE_VAULT_LOCAL_OWNER_UNAVAILABLE');
  try {
    if (owner.isUnlocked() === true) return owner;
  } catch {
    /* An unavailable local service is never an unlock. */
  }
  return deny('FORGE_VAULT_LOCAL_UNLOCK_REQUIRED');
}

/** Safe preflight before opening, attaching, or inspecting a browser tab. */
export function assertForgeLocalVaultUnlocked(controllerHome: string): void {
  requireUnlockedOwner(controllerHome);
}

export async function fillForgeVaultPasswordInComputer(input: VaultFillInput): Promise<Record<string, unknown>> {
  if (input.browserProvider !== 'playwright' && input.browserProvider !== 'macos-apple-events') {
    return deny('FORGE_VAULT_NATIVE_BROWSER_UNSAFE');
  }
  if (process.platform !== 'darwin') return deny('FORGE_VAULT_DEVICE_PLATFORM_UNSUPPORTED');

  // Check canonical, exact origin/account/provider authority independently
  // from the device unlock. A site grant may never unlock the native service.
  const canonicalGrant = () => {
    try {
      const grant = assertCredentialUseAuthorized({
        controllerHome: input.controllerHome,
        credentialRef: input.credentialRef,
        endpoint: input.origin,
        provider: PROVIDER,
        account: input.account,
      });
      if (
        grant.constraints?.account !== input.account ||
        grant.constraints?.endpoint !== input.origin ||
        grant.constraints?.provider !== PROVIDER
      ) {
        return deny('FORGE_VAULT_CREDENTIAL_NOT_AUTHORIZED');
      }
    } catch {
      return deny('FORGE_VAULT_CREDENTIAL_NOT_AUTHORIZED');
    }
  };
  canonicalGrant();
  const owner = requireUnlockedOwner(input.controllerHome);
  if (!pageMatchesAuthorizedOrigin(input.page.url(), input.origin)) {
    return deny('FORGE_VAULT_BROWSER_ORIGIN_MISMATCH');
  }

  try {
    const result = await owner.fillAuthorizedForm({
      credentialRef: input.credentialRef,
      origin: input.origin,
      account: input.account,
      selector: input.selector,
      ...(input.usernameSelector ? { usernameSelector: input.usernameSelector } : {}),
      ...(input.allowExplicitFrame === true ? { allowExplicitFrame: true } : {}),
      ...(input.replaceExisting === true ? { replaceExisting: true } : {}),
      page: input.page,
      verifyCanonicalGrant: (request) => {
        if (
          request.credentialRef !== input.credentialRef ||
          request.endpoint !== input.origin ||
          request.account !== input.account ||
          request.provider !== PROVIDER
        ) {
          return deny('FORGE_VAULT_CREDENTIAL_NOT_AUTHORIZED');
        }
        canonicalGrant();
        if (requireUnlockedOwner(input.controllerHome) !== owner) {
          return deny('FORGE_VAULT_LOCAL_OWNER_UNAVAILABLE');
        }
        if (!pageMatchesAuthorizedOrigin(input.page.url(), input.origin)) {
          return deny('FORGE_VAULT_BROWSER_ORIGIN_MISMATCH');
        }
        return {
          authorized: true,
          credentialRef: input.credentialRef,
          endpoint: input.origin,
          account: input.account,
          provider: PROVIDER,
        };
      },
    });
    if (
      result.fillDispatched !== true ||
      result.passwordFieldFilled !== true ||
      result.formSubmitted !== false ||
      typeof result.accountFieldFilled !== 'boolean'
    ) {
      return deny('FORGE_VAULT_FILL_REJECTED_OR_UNKNOWN');
    }
    // Explicit allowlist: do not spread provider receipts or arbitrary values.
    return {
      fillDispatched: true,
      accountFieldFilled: result.accountFieldFilled,
      passwordFieldFilled: true,
      formSubmitted: false,
      loginVerified: false,
      source: 'forge-local-vault',
      credentialMaterialReturned: false,
    };
  } catch {
    // A provider error may contain secret material. Never serialize it.
    return deny('FORGE_VAULT_FILL_REJECTED_OR_UNKNOWN');
  }
}

/** Trusted runtime shutdown/logout boundary; not an externally callable action. */
export function lockAllForgeVaultComputerSessions(): void {
  const owners = Array.from(nativeOwners.values());
  nativeOwners.clear();
  for (const owner of owners) {
    try {
      owner.lock();
    } catch {
      /* Continue revoking all owners. */
    }
  }
}

export interface ForgeLocalVaultOwnerStatus {
  nativeOwnerAttached: boolean;
  unlocked: boolean;
  expiresAt?: string;
  secretMaterialReturned: false;
}

/** Non-secret diagnostic status for credential_list; never unlocks or touches Keychain. */
export function inspectForgeLocalVaultOwnerStatus(controllerHome: string): ForgeLocalVaultOwnerStatus {
  const owner = nativeOwners.get(resolve(controllerHome));
  if (!owner) {
    return { nativeOwnerAttached: false, unlocked: false, secretMaterialReturned: false };
  }
  let unlocked = false;
  let expiresAt: string | undefined;
  try {
    unlocked = owner.isUnlocked() === true;
    if (unlocked && typeof owner.status === 'function') {
      const detailed = owner.status();
      if (detailed.unlocked && typeof detailed.expiresAt === 'string') {
        expiresAt = detailed.expiresAt;
      }
    }
  } catch {
    unlocked = false;
    expiresAt = undefined;
  }
  return {
    nativeOwnerAttached: true,
    unlocked,
    ...(expiresAt ? { expiresAt } : {}),
    secretMaterialReturned: false,
  };
}

/**
 * Explicit local vault unlock via the attached release-owned native owner.
 * Reads the macOS Keychain master key with a bounded session TTL and returns
 * zero secret material. Website grants never invoke this function.
 */
export function unlockAttachedForgeLocalVault(
  controllerHome: string,
  options?: { ttlMs?: number },
): { unlocked: true; expiresAt: string; secretMaterialReturned: false } {
  const owner = nativeOwners.get(resolve(controllerHome));
  if (!owner || typeof owner.unlock !== 'function') {
    return deny('FORGE_VAULT_LOCAL_OWNER_UNAVAILABLE');
  }
  const receipt = owner.unlock(options);
  if (receipt.unlocked !== true || typeof receipt.expiresAt !== 'string') {
    return deny('FORGE_VAULT_LOCAL_UNLOCK_FAILED');
  }
  return {
    unlocked: true,
    expiresAt: receipt.expiresAt,
    secretMaterialReturned: false,
  };
}

/** Explicitly locks the attached local vault owner for this controllerHome. */
export function lockAttachedForgeLocalVault(controllerHome: string): {
  nativeOwnerAttached: boolean;
  unlocked: false;
  secretMaterialReturned: false;
} {
  const owner = nativeOwners.get(resolve(controllerHome));
  if (!owner) {
    return { nativeOwnerAttached: false, unlocked: false, secretMaterialReturned: false };
  }
  owner.lock();
  return { nativeOwnerAttached: true, unlocked: false, secretMaterialReturned: false };
}
