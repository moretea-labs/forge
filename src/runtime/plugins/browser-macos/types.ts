import { homedir } from 'os';
import type { BrowserAutomationBrokerAction } from '../browser-automation-service';
import type { BrowserNativeAttachAttempt, BrowserNativeProduct } from '../../../../packages/protocols/browser/index';

export const RECORD_SEPARATOR = String.fromCharCode(30);
export const DEFAULT_NATIVE_TIMEOUT_MS = 5_000;
// ChatGPT-class pages routinely keep the renderer busy for many seconds after a
// fill dispatches React state updates, so a `execute_javascript` Apple Event can
// legitimately need more than the action's small default before its reply
// arrives. The sidecar bounds any request to its own 30 s cap.
export const NATIVE_JS_EVENT_TIMEOUT_MS = 20_000;
export const MAX_NATIVE_OUTPUT_BYTES = 1_048_576;
export const MAX_NATIVE_BROWSER_FILE_ATTACH_BYTES = 16 * 1024 * 1024;

export type MacOsBrowserProduct = BrowserNativeProduct;

export interface MacOsBrowserAutomationTiming {
  action: BrowserAutomationBrokerAction['action'];
  product?: MacOsBrowserProduct;
  windowId?: string;
  tabId?: string;
  dispatchKind: 'broker' | 'test_hook' | 'not_dispatched';
  processPreconditionMs: number;
  brokerRoundTripMs?: number;
  testHookRoundTripMs?: number;
  totalMs: number;
  outcome: 'succeeded' | 'failed';
  errorCode?: string;
}

export interface MacOsBrowserDefinition {
  product: MacOsBrowserProduct;
  appName: string;
  bundleId: string;
  processName: string;
  appPaths: string[];
}

export interface MacOsBrowserTabRef {
  windowId: string;
  tabId: string;
}

export interface MacOsBrowserCreateTabNavigationProvenance {
  provenanceVersion: 1;
  requestedUrl: string;
  assignmentAccepted: true;
  acceptedBy?: string;
  observedUrlAfterAssignment?: string;
}

export interface MacOsBrowserCreateTabEvidence {
  ref: MacOsBrowserTabRef;
  refSource: 'structured' | 'legacy_value';
  navigation?: MacOsBrowserCreateTabNavigationProvenance;
}

export interface MacOsBrowserMetadata {
  product: MacOsBrowserProduct;
  appName: string;
  bundleId: string;
  frontmost: boolean;
  url: string;
  title: string;
  bounds: { x: number; y: number; width: number; height: number };
  windowId?: string;
  tabId?: string;
  active?: boolean;
  loading?: boolean;
}

export interface MacOsBrowserTabInventoryEntry {
  windowId: string;
  tabId: string;
  url: string;
  title: string;
  active: boolean;
  /** True when this tab is active in the frontmost browser window. */
  frontmost?: boolean;
}

export interface MacOsBrowserTabInventory {
  product: MacOsBrowserProduct;
  tabs: MacOsBrowserTabInventoryEntry[];
  truncated: boolean;
}

export type MacOsBrowserAttachAttempt = BrowserNativeAttachAttempt;

export interface MacOsBrowserAttachment {
  metadata: MacOsBrowserMetadata;
  attempts: MacOsBrowserAttachAttempt[];
}

export interface MacOsBrowserAttachObservation {
  checkedAt: string;
  ready: boolean;
  selectedProduct?: MacOsBrowserProduct;
  attempts: MacOsBrowserAttachAttempt[];
}

export function macOsBrowserJavaScriptAutomationDisabled(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /Executing JavaScript through AppleScript is turned off|allow JavaScript from Apple Events/i.test(message);
}

export interface MacOsBrowserRuntimeHooks {
  platform: NodeJS.Platform;
  appExists(path: string): boolean;
  processRunning(processName: string, timeoutMs: number): Promise<boolean>;
  // Test-only escape hatches. Production intentionally leaves these undefined so
  // Apple Events and screen capture are attributed to the stable helper process.
  runAppleScript?: (script: string, args: string[], timeoutMs: number) => Promise<string>;
  tabInventory?: (product: MacOsBrowserProduct, timeoutMs: number) => Promise<MacOsBrowserTabInventory>;
  captureRegion?: (
    region: { x: number; y: number; width: number; height: number },
    path: string,
    timeoutMs: number,
  ) => Promise<Buffer>;
  trustedInput?: (
    request: Extract<BrowserAutomationBrokerAction, { action: 'trusted_input' }>,
    timeoutMs: number,
  ) => Promise<void>;
  browserAutomationBroker?: (
    request: BrowserAutomationBrokerAction,
    timeoutMs: number,
  ) => Promise<Record<string, unknown>>;
  // Test-only phase observer. It never receives script contents, page values, or credentials.
  onAutomationTiming?: (timing: MacOsBrowserAutomationTiming) => void;
}

export interface MacOsBrowserTabInventoryOptions {
  /**
   * Correct stale active/frontmost bits through one extra foreground metadata
   * read. Exact-target callers that only need stable windowId/tabId/url identity
   * can disable this optional probe so a blocked foreground Apple Events read
   * cannot starve the inventory itself.
   */
  correctFrontmost?: boolean;
}

export function macOsBrowserPageHandleStale(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /FORGE_BROWSER_TAB_NOT_FOUND|BROWSER_AUTOMATION_TAB_NOT_FOUND|target tab.*not found|can[’']t get tab .*invalid index.*-1719/i.test(
    message,
  );
}

export const BROWSERS: Record<MacOsBrowserProduct, MacOsBrowserDefinition> = {
  chrome: {
    product: 'chrome',
    appName: 'Google Chrome',
    bundleId: 'com.google.Chrome',
    processName: 'Google Chrome',
    appPaths: ['/Applications/Google Chrome.app', `${homedir()}/Applications/Google Chrome.app`],
  },
  vivaldi: {
    product: 'vivaldi',
    appName: 'Vivaldi',
    bundleId: 'com.vivaldi.Vivaldi',
    processName: 'Vivaldi',
    appPaths: ['/Applications/Vivaldi.app', `${homedir()}/Applications/Vivaldi.app`],
  },
};

export function browserDefinition(product: MacOsBrowserProduct): MacOsBrowserDefinition {
  return BROWSERS[product];
}
