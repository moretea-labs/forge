import { parseBotExtensionToolName } from '../../../packages/protocols/client/extensions-contract';
import type { HttpConnectorFetch } from '../plugins/http-api-connector';
import type { CredentialChallengeState } from '../safe-tooling/brokered-connection-authorization';
import { invokeSubsystemActionAsync, type SubsystemExternalExecutionDeps } from './micro-app';
import { invokeUserPluginAction, type InvokeUserPluginActionResult } from './plugin-runtime';
import { getBotToolDescriptors, getUserPlugin } from './store';

export interface InvokeBotExtensionToolInput {
  toolName: string;
  controllerHome?: string;
  repoId?: string;
  requestId?: string;
  /** Positional or named parameters for subsystem actions. */
  params?: unknown[] | Record<string, unknown>;
  /** Optional HTTP connector inputs for plugin actions. */
  baseOrigin?: string;
  pathParams?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  body?: unknown;
  idempotencyKey?: string;
  requireReadOnly?: boolean;
  executionNodeId?: string;
  account?: string;
  humanApprovalConfirmed?: boolean;
  challengeState?: CredentialChallengeState;
  resolveSecret?: (credentialRef: string) => Promise<string> | string;
  fetchImpl?: HttpConnectorFetch;
  subsystemDeps?: SubsystemExternalExecutionDeps;
}

export interface InvokeBotExtensionToolResult {
  toolName: string;
  kind: 'subsystem' | 'plugin';
  extensionId: string;
  actionName: string;
  readOnly: boolean;
  data: unknown;
  brokered?: boolean;
  receipt?: InvokeUserPluginActionResult['receipt'];
  effectReceiptId?: string;
  replayed?: boolean;
}

export async function invokeBotExtensionTool(
  input: InvokeBotExtensionToolInput,
): Promise<InvokeBotExtensionToolResult> {
  const parsed = parseBotExtensionToolName(input.toolName);
  if (!parsed) {
    throw new Error(`BOT_EXTENSION_TOOL_NAME_INVALID: ${input.toolName}`);
  }
  const descriptors = getBotToolDescriptors(input.controllerHome);
  const descriptor = descriptors.find((item) => item.toolName === input.toolName.trim());
  if (!descriptor) {
    throw new Error(`BOT_EXTENSION_TOOL_UNAVAILABLE: ${input.toolName}`);
  }
  if (input.requireReadOnly && !descriptor.readOnly) {
    throw new Error(`BOT_EXTENSION_TOOL_NOT_READONLY: ${input.toolName}`);
  }

  if (parsed.kind === 'subsystem') {
    const data = await invokeSubsystemActionAsync(
      parsed.extensionId,
      parsed.actionName,
      input.params ?? [],
      input.controllerHome,
      {
        requireReadOnly: input.requireReadOnly,
        repoId: input.repoId,
        requestId: input.requestId,
        deps: input.subsystemDeps,
      },
    );
    return {
      toolName: descriptor.toolName,
      kind: 'subsystem',
      extensionId: parsed.extensionId,
      actionName: parsed.actionName,
      readOnly: descriptor.readOnly,
      data,
    };
  }

  const manifest = getUserPlugin(parsed.extensionId, input.controllerHome);
  const credRef = manifest?.credentialRef?.trim();
  const resolveSecret = credRef && input.resolveSecret ? () => input.resolveSecret!(credRef) : undefined;
  const invocation = await invokeUserPluginAction({
    id: parsed.extensionId,
    actionName: parsed.actionName,
    controllerHome: input.controllerHome,
    repoId: input.repoId,
    requestId: input.requestId,
    baseOrigin: input.baseOrigin,
    pathParams: input.pathParams,
    query: input.query,
    headers: input.headers,
    body: input.body,
    idempotencyKey: input.idempotencyKey,
    requireReadOnly: input.requireReadOnly,
    executionNodeId: input.executionNodeId,
    account: input.account,
    humanApprovalConfirmed: input.humanApprovalConfirmed,
    challengeState: input.challengeState,
    resolveSecret,
    fetchImpl: input.fetchImpl,
  });
  return {
    toolName: descriptor.toolName,
    kind: 'plugin',
    extensionId: parsed.extensionId,
    actionName: parsed.actionName,
    readOnly: descriptor.readOnly,
    data: invocation.data,
    brokered: invocation.brokered,
    ...(invocation.receipt ? { receipt: invocation.receipt } : {}),
    ...(invocation.effectReceiptId ? { effectReceiptId: invocation.effectReceiptId } : {}),
    ...(invocation.replayed ? { replayed: true } : {}),
  };
}
