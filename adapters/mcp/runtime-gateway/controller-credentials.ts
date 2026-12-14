import { createHash } from 'node:crypto';
import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import {
  ForgeLocalVaultBridgeError,
  inspectForgeLocalVaultOwnerStatus,
  lockAttachedForgeLocalVault,
  unlockAttachedForgeLocalVault,
} from '../../../src/runtime/safe-tooling/forge-local-vault-computer';
import {
  deleteForgeLocalVaultEntry,
  enrollVaultCredentialFromClipboard,
  importVaultCredentialFromAppleKeychain,
  listForgeLocalVaultEntries,
  upsertForgeLocalVaultEntry,
  type UpsertVaultEntryResult,
  type VaultStorageOptions,
} from '../../../src/runtime/safe-tooling/forge-local-vault-enrollment';
import {
  importVaultCredentialsFromBrowser,
  importVaultCredentialsFromCsv,
  type SupportedBrowserKind,
} from '../../../src/runtime/safe-tooling/forge-local-vault-importers';
import {
  ForgeLocalVaultOwnerError,
  type VaultEntryKind,
} from '../../../src/runtime/safe-tooling/forge-local-vault-native-owner';
import { authorizeCredentialUse } from '../../../src/runtime/safe-tooling/managed-credential-authorization';
import { result } from './result-adapter';

function deriveCredentialRef(origin: string, account: string, explicitRef?: unknown): string {
  if (typeof explicitRef === 'string' && explicitRef.trim()) return explicitRef.trim();
  const digest = createHash('sha256').update(`${origin}|${account}`).digest('hex').slice(0, 16);
  return `vault_${digest}`;
}

function maybeAuthorizeEntries(
  ctx: MultiRepositoryMcpToolContext,
  entries: UpsertVaultEntryResult[],
  input: Record<string, unknown>,
): Array<{ origin: string; account: string; credentialRef: string; grantId: string; expiresAt: string }> {
  if (input.authorize === false) return [];
  const expiresInMinutes =
    typeof input.expires_in_minutes === 'number' && Number.isFinite(input.expires_in_minutes)
      ? input.expires_in_minutes
      : undefined;
  const seen = new Set<string>();
  const grants: Array<{ origin: string; account: string; credentialRef: string; grantId: string; expiresAt: string }> =
    [];
  for (const entry of entries) {
    const dedupKey = `${entry.origin}|${entry.account}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const credentialRef = deriveCredentialRef(
      entry.origin,
      entry.account,
      entries.length === 1 ? input.credential_ref : undefined,
    );
    const enrolled = authorizeCredentialUse({
      controllerHome: ctx.controllerHome,
      credentialRef,
      endpoint: entry.origin,
      principalId: ctx.principalId,
      provider: 'forge_local_vault',
      account: entry.account,
      confirmAuthorization: true,
      expiresInMinutes,
    });
    grants.push({
      origin: entry.origin,
      account: entry.account,
      credentialRef,
      grantId: enrolled.grant.grantId,
      expiresAt: enrolled.grant.expiresAt,
    });
  }
  return grants;
}

function asKind(value: unknown, fallback: VaultEntryKind = 'password'): VaultEntryKind {
  if (value === 'password' || value === 'totp_seed' || value === 'api_token') return value;
  return fallback;
}

function asBrowser(value: unknown): SupportedBrowserKind {
  if (
    value === 'chrome' ||
    value === 'vivaldi' ||
    value === 'edge' ||
    value === 'brave' ||
    value === 'arc' ||
    value === 'auto'
  ) {
    return value;
  }
  return 'auto';
}

export function executeControllerCredentialsAction(
  ctx: MultiRepositoryMcpToolContext,
  action: string,
  input: Record<string, unknown>,
  storageOptions?: VaultStorageOptions,
): CallToolResult {
  try {
    if (action === 'status') {
      const localVault = inspectForgeLocalVaultOwnerStatus(ctx.controllerHome);
      let entryCount: number | null = null;
      let keychainStatus: 'ready' | 'not_initialized' | 'locked' | 'unavailable' = 'ready';
      try {
        entryCount = listForgeLocalVaultEntries(undefined, storageOptions).length;
      } catch (error) {
        if (error instanceof ForgeLocalVaultOwnerError) {
          if (error.code === 'VAULT_NOT_INITIALIZED') {
            keychainStatus = 'not_initialized';
            entryCount = 0;
          } else if (error.code === 'VAULT_KEYCHAIN_LOCKED') {
            keychainStatus = 'locked';
          } else {
            keychainStatus = 'unavailable';
          }
        } else {
          keychainStatus = 'unavailable';
        }
      }
      return result({
        localVault,
        entryCount,
        keychainStatus,
        supportedEnrollmentSources: ['direct', 'clipboard', 'apple_keychain', 'browser_sqlite', 'csv_file'],
        credentialMaterialReturned: false,
      });
    }

    if (action === 'list_entries') {
      const entries = listForgeLocalVaultEntries(
        {
          origin: typeof input.origin === 'string' && input.origin.trim() ? input.origin.trim() : undefined,
          account: typeof input.account === 'string' && input.account.trim() ? input.account.trim() : undefined,
          kind:
            input.kind === 'password' || input.kind === 'totp_seed' || input.kind === 'api_token'
              ? input.kind
              : undefined,
        },
        storageOptions,
      );
      return result({
        entries,
        entryCount: entries.length,
        credentialMaterialReturned: false,
      });
    }

    if (action === 'unlock') {
      const ttlMinutes =
        typeof input.ttl_minutes === 'number' && Number.isFinite(input.ttl_minutes) ? input.ttl_minutes : undefined;
      const unlocked = unlockAttachedForgeLocalVault(
        ctx.controllerHome,
        ttlMinutes !== undefined ? { ttlMs: Math.round(ttlMinutes * 60_000) } : undefined,
      );
      return result({
        unlocked: true,
        expiresAt: unlocked.expiresAt,
        credentialMaterialReturned: false,
      });
    }

    if (action === 'lock') {
      const locked = lockAttachedForgeLocalVault(ctx.controllerHome);
      return result({
        nativeOwnerAttached: locked.nativeOwnerAttached,
        unlocked: false,
        credentialMaterialReturned: false,
      });
    }

    if (action === 'delete_entry') {
      const deleted = deleteForgeLocalVaultEntry(
        {
          id: typeof input.id === 'string' ? input.id : undefined,
          origin: typeof input.origin === 'string' ? input.origin : undefined,
          account: typeof input.account === 'string' ? input.account : undefined,
          kind:
            input.kind === 'password' || input.kind === 'totp_seed' || input.kind === 'api_token'
              ? input.kind
              : undefined,
        },
        storageOptions,
      );
      return result({ ...deleted, credentialMaterialReturned: false });
    }

    if (action === 'enroll') {
      const source = typeof input.source === 'string' ? input.source.trim() : 'direct';

      if (source === 'direct') {
        const enrolled = upsertForgeLocalVaultEntry(
          {
            origin: String(input.origin ?? ''),
            account: String(input.account ?? ''),
            kind: asKind(input.kind, 'password'),
            secret: String(input.value ?? ''),
          },
          storageOptions,
        );
        const grants = maybeAuthorizeEntries(ctx, [enrolled], input);
        return result({
          source: 'direct',
          entry: enrolled,
          grants,
          credentialMaterialReturned: false,
        });
      }

      if (source === 'clipboard') {
        const enrolled = enrollVaultCredentialFromClipboard(
          {
            origin: String(input.origin ?? ''),
            account: String(input.account ?? ''),
            kind: asKind(input.kind, 'password'),
            clearClipboard: input.clear_clipboard !== false,
          },
          storageOptions,
        );
        const grants = maybeAuthorizeEntries(ctx, [enrolled], input);
        return result({
          source: 'clipboard',
          entry: enrolled,
          clipboardCleared: enrolled.clipboardCleared,
          grants,
          credentialMaterialReturned: false,
        });
      }

      if (source === 'apple_keychain') {
        const enrolled = importVaultCredentialFromAppleKeychain(
          {
            origin: String(input.origin ?? ''),
            account: typeof input.account === 'string' ? input.account : undefined,
            kind:
              input.kind === 'password' || input.kind === 'totp_seed' || input.kind === 'api_token'
                ? input.kind
                : undefined,
            keychainKind:
              input.keychain_kind === 'internet' || input.keychain_kind === 'generic' ? input.keychain_kind : undefined,
            service: typeof input.service === 'string' ? input.service : undefined,
            server: typeof input.server === 'string' ? input.server : undefined,
          },
          storageOptions,
        );
        const grants = maybeAuthorizeEntries(ctx, [enrolled], input);
        return result({
          source: 'apple_keychain',
          keychainKind: enrolled.keychainKind,
          entry: enrolled,
          grants,
          credentialMaterialReturned: false,
        });
      }

      if (source === 'browser_sqlite') {
        const imported = importVaultCredentialsFromBrowser(
          {
            origin: String(input.origin ?? ''),
            account: typeof input.account === 'string' ? input.account : undefined,
            browser: asBrowser(input.browser),
            profileName: typeof input.profile_name === 'string' ? input.profile_name : undefined,
            loginDataPath: typeof input.login_data_path === 'string' ? input.login_data_path : undefined,
          },
          storageOptions,
        );
        const grants = maybeAuthorizeEntries(ctx, imported.imported, input);
        return result({
          source: 'browser_sqlite',
          browser: imported.browser,
          imported: imported.imported,
          importedCount: imported.importedCount,
          grants,
          credentialMaterialReturned: false,
        });
      }

      if (source === 'csv_file') {
        const summary = importVaultCredentialsFromCsv(
          {
            csvPath: String(input.csv_path ?? ''),
            originFilter: typeof input.origin === 'string' && input.origin.trim() ? input.origin.trim() : undefined,
            deleteSourceFile: input.delete_source_file !== false,
          },
          storageOptions,
        );
        const grants = maybeAuthorizeEntries(ctx, summary.imported, input);
        return result({
          source: 'csv_file',
          imported: summary.imported,
          importedCount: summary.importedCount,
          skippedCount: summary.skippedCount,
          deletedSourceFile: summary.deletedSourceFile,
          grants,
          credentialMaterialReturned: false,
        });
      }

      return result(
        {
          error: {
            code: 'CREDENTIAL_ENROLL_SOURCE_UNSUPPORTED',
            message: `Unsupported enrollment source: ${source || '<empty>'}`,
          },
        },
        true,
      );
    }

    return result(
      {
        error: {
          code: 'CORE_CAPABILITY_ACTION_UNSUPPORTED',
          message: `Unsupported controller.credentials action: ${action || '<empty>'}`,
        },
      },
      true,
    );
  } catch (error) {
    if (error instanceof ForgeLocalVaultOwnerError || error instanceof ForgeLocalVaultBridgeError) {
      return result(
        {
          error: {
            code: error.code,
            message: `Local vault operation rejected (${error.code}).`,
          },
        },
        true,
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    const code = /^([A-Z][A-Z0-9_]+)(?::|$)/.exec(message)?.[1] ?? 'CREDENTIAL_ENROLL_FAILED';
    return result({ error: { code, message } }, true);
  }
}
