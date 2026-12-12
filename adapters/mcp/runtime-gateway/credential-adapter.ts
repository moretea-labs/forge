import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import {
  authorizeCredentialUse,
  credentialUseStatus,
  listManagedCredentialAuthorizations,
  refreshCredentialUse,
  revokeCredentialUse,
  type CredentialUseProvider,
} from '../../../src/runtime/safe-tooling/managed-credential-authorization';
import {
  listBrokeredCredentialConnections,
  normalizeCredentialOrigin,
} from '../../../src/runtime/safe-tooling/brokered-connection-authorization';
import { inspectForgeLocalVaultOwnerStatus } from '../../../src/runtime/safe-tooling/forge-local-vault-computer';
import { result } from './result-adapter';

function required(args: Record<string, unknown>, key: string, code: string): string {
  const value = typeof args[key] === 'string' ? String(args[key]).trim() : '';
  if (!value) throw new Error(code);
  return value;
}

export async function callCredentialAdapter(
  ctx: MultiRepositoryMcpToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult | undefined> {
  const requestedOperation = typeof args.operation === 'string' ? args.operation : '';
  const routedThroughAccess = name === 'rh_access' && requestedOperation.startsWith('credential_');
  if (name !== 'rh_credential' && !routedThroughAccess) return undefined;
  try {
    const operation = routedThroughAccess
      ? requestedOperation.slice('credential_'.length)
      : requestedOperation || 'status';
    const provider = typeof args.provider === 'string' ? args.provider : undefined;
    const account = typeof args.account === 'string' ? args.account : undefined;
    if (operation === 'list') {
      const endpointFilter =
        typeof args.endpoint === 'string' && args.endpoint.trim() ? args.endpoint.trim() : undefined;
      const includeInactive = args.include_inactive === true;
      const grants = listManagedCredentialAuthorizations({
        controllerHome: ctx.controllerHome,
        provider,
        endpoint: endpointFilter,
        account,
        includeInactive,
      });
      let originFilter: string | undefined;
      if (endpointFilter) {
        try {
          originFilter = normalizeCredentialOrigin(endpointFilter);
        } catch {
          originFilter = undefined;
        }
      }
      let brokeredConnections: ReturnType<typeof listBrokeredCredentialConnections> = [];
      try {
        brokeredConnections = listBrokeredCredentialConnections(ctx.controllerHome, {
          origin: originFilter,
          provider: provider?.trim() ? (provider.trim() as CredentialUseProvider) : undefined,
          account,
          includeInactive,
        });
      } catch {
        brokeredConnections = [];
      }
      return result({
        grants,
        grantCount: grants.length,
        brokeredConnections,
        brokeredConnectionCount: brokeredConnections.length,
        localVault: inspectForgeLocalVaultOwnerStatus(ctx.controllerHome),
        supportedProviders: ['api', 'browser_password_manager', 'forge_local_vault'],
        credentialMaterialReturned: false,
      });
    }
    const credentialRef = required(args, 'credential_ref', 'CREDENTIAL_REF_REQUIRED');
    if (operation === 'revoke') {
      return result(
        revokeCredentialUse({
          controllerHome: ctx.controllerHome,
          credentialRef,
          reason: typeof args.reason === 'string' ? args.reason : undefined,
        }),
      );
    }
    const endpoint = required(args, 'endpoint', 'CREDENTIAL_ENDPOINT_REQUIRED');
    if (operation === 'status') {
      return result(
        credentialUseStatus({
          controllerHome: ctx.controllerHome,
          credentialRef,
          endpoint,
          provider,
          account,
        }),
      );
    }
    if (operation === 'authorize') {
      const enrolled = authorizeCredentialUse({
        controllerHome: ctx.controllerHome,
        credentialRef,
        endpoint,
        principalId: ctx.principalId,
        provider,
        account,
        confirmAuthorization: args.confirm_authorization === true,
        expiresInMinutes: typeof args.expires_in_minutes === 'number' ? args.expires_in_minutes : undefined,
      });
      return result({
        authorized: true,
        reused: enrolled.reused,
        credentialRef,
        endpoint,
        provider: enrolled.grant.constraints?.provider,
        accountBound: typeof enrolled.grant.constraints?.account === 'string',
        grantId: enrolled.grant.grantId,
        expiresAt: enrolled.grant.expiresAt,
        credentialMaterialReturned: false,
      });
    }
    if (operation === 'refresh') {
      const refreshed = refreshCredentialUse({
        controllerHome: ctx.controllerHome,
        credentialRef,
        endpoint,
        principalId: ctx.principalId,
        provider,
        account,
        expiresInMinutes: typeof args.expires_in_minutes === 'number' ? args.expires_in_minutes : undefined,
      });
      return result({
        authorized: true,
        refreshed: true,
        previousGrantId: refreshed.previousGrantId,
        credentialRef,
        endpoint,
        provider: refreshed.grant.constraints?.provider,
        accountBound: typeof refreshed.grant.constraints?.account === 'string',
        grantId: refreshed.grant.grantId,
        expiresAt: refreshed.grant.expiresAt,
        credentialMaterialReturned: false,
      });
    }
    throw new Error(`CREDENTIAL_OPERATION_UNSUPPORTED: ${operation}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = /^([A-Z][A-Z0-9_]+)(?::|$)/.exec(message)?.[1] ?? 'CREDENTIAL_FAILED';
    return result({ error: { code, message } }, true);
  }
}
