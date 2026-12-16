import { AssistantPluginError } from './errors';
import type { AssistantPluginActionExecutionInput } from './types';
import {
  validateBrowserTransaction,
  type BrowserActionReplaySafety,
  type BrowserForegroundRequirement,
  type BrowserProviderCapability,
  type BrowserTargetIdentity,
  type BrowserTransaction,
} from '../../../packages/plugin-runtime/browser/runtime-contract';
import {
  BrowserProviderRegistry,
  BrowserProviderSelectionError,
  type BrowserRuntimeProvider,
} from '../../../packages/plugin-runtime/browser/provider-registry';

export const ALL_BROWSER_PROVIDER_CAPABILITIES = [
  'dom.read',
  'dom.interact',
  'browser.internal_resources',
  'browser.screenshot',
  'browser.trusted_input',
  'browser.foreground',
  'browser.transaction',
  'browser.persistent_handle',
] as const satisfies readonly BrowserProviderCapability[];

export const DEFAULT_NATIVE_FOREGROUND_VERIFICATION_WAIT_MS = 750;

/**
 * Normal Browser semantic actions already await the provider primitive and return
 * bounded post-action evidence. A caller may request an additional compatibility
 * settle delay explicitly, but omission never creates a hidden fixed sleep.
 */
export function browserExplicitPostActionWaitMs(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

/**
 * Native foreground activation is different from ordinary semantic mutation: it
 * must observe system foreground authority after an Apple Events/Computer action.
 * Keep its provider-specific verification budget unless the caller explicitly
 * supplies a non-negative compatibility value.
 */
export function browserNativeForegroundVerificationWaitMs(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : DEFAULT_NATIVE_FOREGROUND_VERIFICATION_WAIT_MS;
}

const READ_ACTIONS = new Set([
  'list_sessions',
  'list_native_tabs',
  'reconcile_sessions',
  'get_handoff_status',
  'get_text',
  'get_html',
  'query_selector',
  'query_all',
  'get_attribute',
  'list_frames',
  'verify_state',
  'reconcile_effect',
  'extract_links',
  'extract_tables',
  'extract_forms',
  'snapshot_interactive',
  'get_console_errors',
  'get_failed_requests',
  'wait_for_load_state',
  'wait_for_selector',
  'await_file_transfer',
]);
const SCREENSHOT_ACTIONS = new Set(['screenshot']);
const INTERNAL_RESOURCE_READ_ACTIONS = new Set(['list_unpacked_extensions']);
const INTERNAL_RESOURCE_MUTATION_ACTIONS = new Set(['install_unpacked_extension']);
const TRUSTED_INPUT_ACTIONS = new Set([
  'trusted_input',
  'solve_captcha',
  'activate_page',
  'autofill_saved_password',
  'autofill_forge_vault_password',
]);
const DOM_INTERACTION_ACTIONS = new Set([
  'create_session',
  'open_page',
  'navigate',
  'reload',
  'go_back',
  'click',
  'click_text',
  'double_click',
  'hover',
  'focus',
  'type',
  'fill',
  'select_option',
  'check',
  'uncheck',
  'press',
  'run_steps',
  'keyboard_shortcut',
  'dispatch_event',
  'attach_local_file',
  'close_page',
]);
const IDEMPOTENT_ACTIONS = new Set([
  'configure',
  'close_session',
  'clear_session',
  'request_human_handoff',
  'resolve_handoff',
]);

interface BrowserRuntimeActionPolicy {
  requiredCapabilities: readonly BrowserProviderCapability[];
  foreground: BrowserForegroundRequirement;
  replaySafety: BrowserActionReplaySafety;
}

const registries = new Map<
  string,
  BrowserProviderRegistry<AssistantPluginActionExecutionInput, Record<string, unknown>>
>();

function registryFor(
  runtimeKey: string,
): BrowserProviderRegistry<AssistantPluginActionExecutionInput, Record<string, unknown>> {
  let registry = registries.get(runtimeKey);
  if (!registry) {
    registry = new BrowserProviderRegistry();
    registries.set(runtimeKey, registry);
  }
  return registry;
}

export function invalidateBrowserRuntime(runtimeKey: string, reason: string): void {
  registries.get(runtimeKey)?.invalidateAll(reason);
}

export function browserRuntimeActionPolicy(actionId: string): BrowserRuntimeActionPolicy {
  if (SCREENSHOT_ACTIONS.has(actionId)) {
    return {
      requiredCapabilities: ['browser.screenshot', 'browser.transaction'],
      foreground: 'none',
      replaySafety: 'read_only',
    };
  }
  if (INTERNAL_RESOURCE_READ_ACTIONS.has(actionId)) {
    return {
      requiredCapabilities: ['browser.internal_resources', 'browser.transaction'],
      foreground: 'none',
      replaySafety: 'read_only',
    };
  }
  if (INTERNAL_RESOURCE_MUTATION_ACTIONS.has(actionId)) {
    return {
      requiredCapabilities: ['browser.internal_resources', 'browser.transaction'],
      foreground: 'none',
      replaySafety: 'non_idempotent',
    };
  }
  if (TRUSTED_INPUT_ACTIONS.has(actionId)) {
    return {
      requiredCapabilities: ['browser.trusted_input', 'browser.foreground', 'browser.transaction'],
      foreground: 'explicit_required',
      replaySafety: 'non_idempotent',
    };
  }
  if (READ_ACTIONS.has(actionId)) {
    return { requiredCapabilities: ['dom.read', 'browser.transaction'], foreground: 'none', replaySafety: 'read_only' };
  }
  if (DOM_INTERACTION_ACTIONS.has(actionId)) {
    return {
      requiredCapabilities: ['dom.interact', 'browser.transaction'],
      foreground: 'none',
      replaySafety: 'non_idempotent',
    };
  }
  return {
    requiredCapabilities: ['browser.transaction'],
    foreground: 'none',
    replaySafety: IDEMPOTENT_ACTIONS.has(actionId) ? 'idempotent' : 'non_idempotent',
  };
}

/**
 * Post-dispatch replay is a semantic BrowserRuntime decision. Only read-only
 * actions fenced to an already-existing resource may be replayed after a
 * transient provider failure; mutations retain unknown-outcome semantics.
 */
export function browserActionCanReplayAfterDispatch(actionId: string, requireExistingResource = true): boolean {
  return requireExistingResource && browserRuntimeActionPolicy(actionId).replaySafety === 'read_only';
}

function stringArgument(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stableTargetFor(input: AssistantPluginActionExecutionInput, providerId: string): BrowserTargetIdentity {
  if (INTERNAL_RESOURCE_READ_ACTIONS.has(input.actionId) || INTERNAL_RESOURCE_MUTATION_ACTIONS.has(input.actionId)) {
    return {
      providerId,
      resourceKind: 'browser_internal_resource',
      resourceId: 'unpacked-extensions',
      ownership: 'provider_owned',
    };
  }
  const sessionId = stringArgument(input.args, 'session_id');
  const nativeProduct = stringArgument(input.args, 'native_browser_product');
  const nativeWindowId = stringArgument(input.args, 'native_window_id');
  const nativeTabId = stringArgument(input.args, 'native_tab_id');
  if (nativeWindowId && nativeTabId) {
    return {
      providerId,
      resourceKind: 'tab',
      resourceId: `window:${nativeWindowId}/tab:${nativeTabId}`,
      ...(nativeProduct ? { browserProduct: nativeProduct } : {}),
      ownership: 'user_owned',
    };
  }
  if (sessionId) {
    return {
      providerId,
      resourceKind: 'page',
      resourceId: `session:${sessionId}`,
      ownership: 'provider_owned',
    };
  }
  return {
    providerId,
    resourceKind: 'page',
    resourceId: `request:${input.requestId}:${input.actionId}`,
    ownership: 'plugin_owned',
  };
}

function transactionFor(
  input: AssistantPluginActionExecutionInput,
  providerId: string,
  policy: BrowserRuntimeActionPolicy,
): BrowserTransaction {
  return {
    transactionId: input.requestId,
    target: stableTargetFor(input, providerId),
    requiredCapabilities: policy.requiredCapabilities,
    foreground: policy.foreground,
    replaySafety: policy.replaySafety,
    action: {
      kind:
        INTERNAL_RESOURCE_READ_ACTIONS.has(input.actionId) || INTERNAL_RESOURCE_MUTATION_ACTIONS.has(input.actionId)
          ? 'internal_resource'
          : policy.replaySafety === 'read_only'
            ? 'read'
            : policy.foreground === 'explicit_required'
              ? 'trusted_input'
              : 'dom',
      operation: input.actionId,
      arguments: input.args,
    },
    ...(policy.replaySafety === 'read_only'
      ? {}
      : {
          postconditions: [
            { kind: 'provider_assertion', assertion: 'semantic_action_result', expected: true },
          ] as const,
        }),
    timeoutMs:
      typeof input.args.timeout_ms === 'number' && Number.isFinite(input.args.timeout_ms)
        ? Math.max(1, Math.trunc(input.args.timeout_ms))
        : 60_000,
  };
}

export async function executeBrowserRuntimeAction(options: {
  runtimeKey: string;
  input: AssistantPluginActionExecutionInput;
  providers: readonly BrowserRuntimeProvider<AssistantPluginActionExecutionInput, Record<string, unknown>>[];
}): Promise<Record<string, unknown>> {
  if (options.providers.length !== 1) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_PROVIDER_CARDINALITY_INVALID',
      'One Browser action must bind exactly one provider before dispatch.',
      { retryable: false },
    );
  }
  const registry = registryFor(options.runtimeKey);
  registry.register(options.providers[0]!);
  const policy = browserRuntimeActionPolicy(options.input.actionId);
  let selection;
  try {
    selection = await registry.select({
      input: options.input,
      requiredCapabilities: policy.requiredCapabilities,
      foreground: policy.foreground,
    });
  } catch (error) {
    if (error instanceof BrowserProviderSelectionError) {
      throw new AssistantPluginError(error.code, error.message, { retryable: error.retryable });
    }
    throw error;
  }
  const transaction = transactionFor(options.input, selection.provider.providerId, policy);
  const validationErrors = validateBrowserTransaction(transaction);
  if (validationErrors.length > 0) {
    throw new AssistantPluginError('PLUGIN_BROWSER_TRANSACTION_INVALID', validationErrors[0]!, {
      retryable: false,
      details: { transactionId: transaction.transactionId, errors: validationErrors },
    });
  }
  // Provider failures are returned to the caller. Never silently switch target/provider.
  return await selection.provider.execute(options.input);
}
