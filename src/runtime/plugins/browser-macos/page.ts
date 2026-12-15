import { existsSync, readFileSync, statSync } from 'fs';
import { basename, extname } from 'path';
import type {
  BrowserAutomationBrokerAction,
  BrowserAutomationSemanticTargetProof,
  BrowserAutomationTrustedInput,
} from '../browser-automation-service';
import { AssistantPluginError } from '../errors';
import {
  activateScript,
  executeJavaScriptScript,
  metadataScript,
  navigateScript,
  parseMetadata,
  reloadScript,
  targetMetadataScript,
} from './applescript';
import {
  clickSource,
  fillSource,
  keyEventSource,
  nativeDomLoadStateSatisfied,
  selectorSource,
  serializeEvaluation,
} from './dom-scripts';
import {
  activateMacOsBrowserOwnedTab,
  captureBrowserAutomation,
  readResolvedMacOsBrowserOwnedTabMetadata,
  resolveCurrentMacOsBrowserTabRef,
  runBrowserAutomationText,
  sendBrowserTrustedInput,
} from './runtime';
import {
  browserDefinition,
  DEFAULT_NATIVE_TIMEOUT_MS,
  MAX_NATIVE_BROWSER_FILE_ATTACH_BYTES,
  macOsBrowserJavaScriptAutomationDisabled,
  NATIVE_JS_EVENT_TIMEOUT_MS,
  type MacOsBrowserAttachment,
  type MacOsBrowserCreateTabEvidence,
  type MacOsBrowserDefinition,
  type MacOsBrowserMetadata,
  type MacOsBrowserTabRef,
} from './types';

export class MacOsAppleEventsPage {
  private metadata: MacOsBrowserMetadata;
  private readonly browser: MacOsBrowserDefinition;
  private timeoutMs: number;
  private targetRef?: MacOsBrowserTabRef;
  private domIdentityFromCurrentAction = false;
  private verifiedActivationIdentityFromCurrentAction = false;
  private readonly createTabEvidence?: MacOsBrowserCreateTabEvidence;

  constructor(
    attachment: MacOsBrowserAttachment,
    timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
    targetRef?: MacOsBrowserTabRef,
    createTabEvidence?: MacOsBrowserCreateTabEvidence,
  ) {
    this.metadata = {
      ...attachment.metadata,
      ...(targetRef ? { windowId: targetRef.windowId, tabId: targetRef.tabId } : {}),
    };
    this.browser = browserDefinition(attachment.metadata.product);
    this.timeoutMs = timeoutMs;
    this.targetRef = targetRef;
    this.createTabEvidence = createTabEvidence
      ? {
          ...createTabEvidence,
          ref: { ...createTabEvidence.ref },
          ...(createTabEvidence.navigation ? { navigation: { ...createTabEvidence.navigation } } : {}),
        }
      : undefined;
  }

  private async runAutomation(
    request: BrowserAutomationBrokerAction,
    script: string | ((resolvedRef?: MacOsBrowserTabRef) => string),
    args: string[] = [],
    timeoutMs = this.timeoutMs,
  ): Promise<string> {
    const deadline = performance.now() + timeoutMs;
    try {
      let effectiveRequest = request;
      let resolvedRef: MacOsBrowserTabRef | undefined;
      if ('ref' in request && request.ref) {
        // Chrome's PID-bound native provider validates the exact tab ID for
        // every DOM JavaScript event (including a tab moved across windows).
        // Do not run a second, full-Chrome inventory in the Controller first.
        // Activation and physical input retain their explicit preflight gates.
        resolvedRef =
          this.browser.product === 'chrome' &&
          (request.action === 'execute_javascript' || request.action === 'read_text')
            ? request.ref
            : await resolveCurrentMacOsBrowserTabRef(this.browser.product, request.ref, timeoutMs);
        this.targetRef = resolvedRef;
        effectiveRequest = { ...request, ref: resolvedRef } as BrowserAutomationBrokerAction;
      }
      // Preflight and remote dispatch share the caller's action budget.
      // If exact-tab validation consumed it, never dispatch a mutation whose
      // eventual outcome would be unknown after the caller already timed out.
      const remainingMs = Math.ceil(deadline - performance.now());
      if (remainingMs <= 0) {
        throw new AssistantPluginError(
          'BROWSER_AUTOMATION_TIMEOUT',
          'BROWSER_AUTOMATION_TIMEOUT: Native target preflight exhausted the action budget before dispatch.',
          { retryable: true, effectOutcome: 'failed' },
        );
      }
      const effectiveScript = typeof script === 'function' ? script(resolvedRef ?? this.targetRef) : script;
      return await runBrowserAutomationText(effectiveRequest, effectiveScript, args, remainingMs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Preserve the provider's *typed* process-identity refusal. In particular,
      // do not turn ambiguous Chrome app roots into a retryable generic error:
      // retries must never guess another user's running browser instance.
      const nativeCode = error instanceof AssistantPluginError ? error.code : undefined;
      const nativeFailure =
        nativeCode === 'BROWSER_AUTOMATION_PROCESS_TARGET_AMBIGUOUS' ||
        nativeCode === 'BROWSER_AUTOMATION_PROCESS_IDENTITY_LOST' ||
        nativeCode === 'BROWSER_AUTOMATION_PROCESS_PROBE_UNAVAILABLE' ||
        nativeCode === 'BROWSER_AUTOMATION_NATIVE_EVENT_FAILED' ||
        nativeCode === 'BROWSER_AUTOMATION_MUTATION_OUTCOME_UNKNOWN'
          ? nativeCode
          : undefined;
      const nonRetryable = nativeFailure && nativeFailure !== 'BROWSER_AUTOMATION_PROCESS_PROBE_UNAVAILABLE';
      // An Apple Event can mutate the page even if its callback fails.
      // Preserve uncertainty and never retry such a mutation blindly.
      const outcomeUnknown =
        nativeFailure === 'BROWSER_AUTOMATION_MUTATION_OUTCOME_UNKNOWN' ||
        (error instanceof AssistantPluginError && error.effectOutcome === 'outcome_unknown');
      const brokerFailure =
        nativeFailure ?? /\b(BROWSER_AUTOMATION_TIMEOUT|BROWSER_AUTOMATION_SERIALIZATION_BUSY)\b/.exec(message)?.[1];
      throw new AssistantPluginError(
        brokerFailure ?? 'PLUGIN_BROWSER_NATIVE_OPERATION_FAILED',
        `${this.browser.appName} Apple Events operation failed: ${message}`,
        {
          retryable: !nonRetryable && !outcomeUnknown,
          effectOutcome: outcomeUnknown ? 'outcome_unknown' : 'failed',
          details: {
            browserProduct: this.browser.product,
            bundleId: this.browser.bundleId,
            ...(error instanceof AssistantPluginError && error.details ? { causeDetails: error.details } : {}),
            ...(message.includes('OSStatus error -1712') ? { appleEventTimedOut: true } : {}),
          },
        },
      );
    }
  }

  private async refreshMetadata(): Promise<MacOsBrowserMetadata> {
    // The process-bound Chrome provider already validates the exact tab ID
    // while reading metadata. Reuse that same fail-closed path instead of
    // enumerating every tab just before asking for the same target.
    // Physical input and activation retain their separate preflight gates.
    if (this.browser.product === 'chrome' && this.targetRef) {
      return await this.refreshResolvedMetadata();
    }
    this.metadata = parseMetadata(
      this.browser.product,
      await this.runAutomation(
        { action: 'metadata', product: this.browser.product, ...(this.targetRef ? { ref: this.targetRef } : {}) },
        (resolvedRef) => (resolvedRef ? targetMetadataScript(this.browser, resolvedRef) : metadataScript(this.browser)),
      ),
    );
    if (this.targetRef && this.metadata.windowId && this.metadata.tabId) {
      this.targetRef = { windowId: this.metadata.windowId, tabId: this.metadata.tabId };
    }
    return this.metadata;
  }

  private async refreshResolvedMetadata(): Promise<MacOsBrowserMetadata> {
    const ref = this.targetRef;
    if (!ref) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_NATIVE_OWNERSHIP_MISSING',
        'Native metadata requires an exact saved browser tab.',
        { retryable: false },
      );
    }
    const metadata = await readResolvedMacOsBrowserOwnedTabMetadata(this.browser.product, ref, this.timeoutMs);
    if (metadata.tabId !== ref.tabId) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_NATIVE_TAB_IDENTITY_UNPROVEN',
        'Native post-input metadata did not match the authorized tab.',
        {
          retryable: false,
          details: { browserProduct: this.browser.product, requestedTabId: ref.tabId, observedTabId: metadata.tabId },
        },
      );
    }
    this.metadata = metadata;
    if (metadata.windowId && metadata.tabId) {
      this.targetRef = { windowId: metadata.windowId, tabId: metadata.tabId };
    }
    return metadata;
  }

  private javascriptPermissionError(): AssistantPluginError {
    return new AssistantPluginError(
      'PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED',
      `${this.browser.appName} rejected JavaScript from Apple Events for the browser instance addressed by macOS automation. This does not prove that the user's visible Chrome instance has this setting disabled. Verify the exact Chrome process/profile and View > Developer > Allow JavaScript from Apple Events before changing settings.`,
      {
        retryable: false,
        details: {
          browserProduct: this.browser.product,
          bundleId: this.browser.bundleId,
          processIdentity: 'unverified',
          ...(this.targetRef ? { windowId: this.targetRef.windowId, tabId: this.targetRef.tabId } : {}),
        },
      },
    );
  }

  private async executeJavaScriptRaw(source: string, timeoutMs = this.timeoutMs): Promise<string> {
    const eventTimeoutMs = Math.max(timeoutMs, NATIVE_JS_EVENT_TIMEOUT_MS);
    try {
      return await this.runAutomation(
        {
          action: 'execute_javascript',
          product: this.browser.product,
          ...(this.targetRef ? { ref: this.targetRef } : {}),
          source,
        },
        (resolvedRef) => executeJavaScriptScript(this.browser, resolvedRef),
        [source],
        eventTimeoutMs,
      );
    } catch (error) {
      if (macOsBrowserJavaScriptAutomationDisabled(error)) throw this.javascriptPermissionError();
      throw error;
    }
  }

  tabRef(): MacOsBrowserTabRef | undefined {
    return this.targetRef ? { ...this.targetRef } : undefined;
  }

  creationEvidence(): MacOsBrowserCreateTabEvidence | undefined {
    return this.createTabEvidence
      ? {
          ...this.createTabEvidence,
          ref: { ...this.createTabEvidence.ref },
          ...(this.createTabEvidence.navigation ? { navigation: { ...this.createTabEvidence.navigation } } : {}),
        }
      : undefined;
  }

  updateTimeout(timeoutMs: number): void {
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) this.timeoutMs = Math.trunc(timeoutMs);
  }

  async refreshMetadataForIdentityCheck(): Promise<void> {
    await this.refreshMetadata();
  }

  attachmentSnapshot(): MacOsBrowserAttachment {
    return {
      metadata: { ...this.metadata, bounds: { ...this.metadata.bounds } },
      attempts: [
        {
          product: this.browser.product,
          appName: this.browser.appName,
          bundleId: this.browser.bundleId,
          status: 'selected',
          frontmost: this.metadata.frontmost,
        },
      ],
    };
  }

  async goto(url: string, options: Record<string, unknown> = {}): Promise<unknown> {
    const timeout = typeof options.timeout === 'number' ? Math.trunc(options.timeout) : this.timeoutMs;
    await this.runAutomation(
      { action: 'navigate', product: this.browser.product, ...(this.targetRef ? { ref: this.targetRef } : {}), url },
      (resolvedRef) => navigateScript(this.browser, resolvedRef),
      [url],
      timeout,
    );
    await this.waitForLoadState(String(options.waitUntil ?? 'domcontentloaded'), { timeout });
    await this.refreshMetadata();
    return undefined;
  }

  async reload(options: Record<string, unknown> = {}): Promise<unknown> {
    const timeout = typeof options.timeout === 'number' ? Math.trunc(options.timeout) : this.timeoutMs;
    await this.runAutomation(
      { action: 'reload', product: this.browser.product, ...(this.targetRef ? { ref: this.targetRef } : {}) },
      (resolvedRef) => reloadScript(this.browser, resolvedRef),
      [],
      timeout,
    );
    await this.waitForLoadState(String(options.waitUntil ?? 'domcontentloaded'), { timeout });
    await this.refreshMetadata();
    return undefined;
  }

  async goBack(options: Record<string, unknown> = {}): Promise<unknown> {
    await this.evaluate('history.back()');
    await this.waitForLoadState(String(options.waitUntil ?? 'domcontentloaded'), options);
    await this.refreshMetadata();
    return undefined;
  }

  async title(): Promise<string> {
    if (this.targetRef) {
      try {
        const title = await this.evaluate<string>('document.title || ""');
        this.metadata = { ...this.metadata, title };
        return title;
      } catch {
        // Chrome can expose a valid background tab while refusing AppleScript title/name coercion.
        // A missing tab still fails through the metadata fallback below.
      }
    }
    return (await this.refreshMetadata()).title;
  }

  url(): string {
    return this.metadata.url;
  }

  beginAction(): void {
    this.domIdentityFromCurrentAction = false;
    this.verifiedActivationIdentityFromCurrentAction = false;
  }

  async identity(
    options: { preferObservedDom?: boolean; preferVerifiedActivation?: boolean } = {},
  ): Promise<{ url: string; title: string }> {
    // This result belongs to the exact native tab activation just completed.
    // Never reuse it for click/fill/navigation or a later action: those must
    // re-read page identity because the mutation may change the URL.
    // Exact Chrome metadata intentionally omits the title. It can prove
    // foreground authority but cannot replace a complete page identity read.
    if (
      options.preferVerifiedActivation &&
      this.verifiedActivationIdentityFromCurrentAction &&
      this.metadata.url &&
      this.metadata.title
    ) {
      this.verifiedActivationIdentityFromCurrentAction = false;
      return { url: this.metadata.url, title: this.metadata.title };
    }
    this.verifiedActivationIdentityFromCurrentAction = false;
    if (options.preferObservedDom && this.domIdentityFromCurrentAction && this.metadata.url) {
      this.domIdentityFromCurrentAction = false;
      return { url: this.metadata.url, title: this.metadata.title };
    }
    this.domIdentityFromCurrentAction = false;
    try {
      const identity = await this.evaluate<{ url: string; title: string }>(
        '({ url: String(document.location.href || ""), title: String(document.title || "") })',
      );
      if (identity && typeof identity.url === 'string' && identity.url) {
        const normalized = { url: identity.url, title: typeof identity.title === 'string' ? identity.title : '' };
        this.metadata = { ...this.metadata, ...normalized };
        return normalized;
      }
    } catch (error) {
      if (
        !macOsBrowserJavaScriptAutomationDisabled(error) &&
        !(error instanceof AssistantPluginError && error.code === 'PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED')
      )
        throw error;
    }
    const metadata = await this.refreshMetadata();
    return { url: metadata.url, title: metadata.title };
  }

  async content(): Promise<string> {
    return await this.evaluate<string>('document.documentElement ? document.documentElement.outerHTML : ""');
  }

  async readText(selector?: string): Promise<string> {
    this.domIdentityFromCurrentAction = false;
    if (!this.targetRef) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_NATIVE_OWNERSHIP_MISSING',
        'Reading native page text requires an exact bound tab.',
        { retryable: false },
      );
    }
    try {
      const raw = await this.runAutomation(
        { action: 'read_text', product: this.browser.product, ref: this.targetRef, ...(selector ? { selector } : {}) },
        (resolvedRef) => executeJavaScriptScript(this.browser, resolvedRef),
      );
      return this.parseEvaluationResult<string>(raw);
    } catch (error) {
      if (macOsBrowserJavaScriptAutomationDisabled(error)) throw this.javascriptPermissionError();
      throw error;
    }
  }

  async evaluate<T>(expression: string | ((...args: unknown[]) => unknown), arg?: unknown): Promise<T> {
    this.domIdentityFromCurrentAction = false;
    const raw = await this.executeJavaScriptRaw(serializeEvaluation(expression, arg));
    return this.parseEvaluationResult<T>(raw);
  }

  private parseEvaluationResult<T>(raw: string): T {
    let parsed: { ok?: boolean; value?: unknown; error?: string; page?: { url?: unknown; title?: unknown } };
    try {
      parsed = JSON.parse(raw) as {
        ok?: boolean;
        value?: unknown;
        error?: string;
        page?: { url?: unknown; title?: unknown };
      };
    } catch {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_NATIVE_PROTOCOL_ERROR',
        `${this.browser.appName} returned an invalid JavaScript result.`,
        {
          retryable: true,
        },
      );
    }
    if (!parsed.ok) throw new Error(parsed.error || 'Browser JavaScript evaluation failed.');
    if (parsed.page && typeof parsed.page.url === 'string' && parsed.page.url) {
      this.metadata = {
        ...this.metadata,
        url: parsed.page.url,
        title: typeof parsed.page.title === 'string' ? parsed.page.title : this.metadata.title,
      };
      this.domIdentityFromCurrentAction = true;
    }
    if (
      parsed.value &&
      typeof parsed.value === 'object' &&
      (parsed.value as { __forgeUndefined?: unknown }).__forgeUndefined === true
    ) {
      return undefined as T;
    }
    return parsed.value as T;
  }

  async setInputFiles(selector: string, files: string | string[]): Promise<void> {
    const filePaths = Array.isArray(files) ? files : [files];
    if (filePaths.length === 0 || filePaths.length > 32) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Native browser file input accepts 1-32 local files.',
        { retryable: false },
      );
    }

    // Validate the entire batch before sending bytes or changing input.files.
    const attachments = filePaths.map((filePath) => {
      if (!filePath || !existsSync(filePath)) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Local file does not exist.', {
          retryable: false,
        });
      }
      const metadata = statSync(filePath);
      if (!metadata.isFile()) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'Native browser can attach only regular files.',
          { retryable: false },
        );
      }
      const fileName = basename(filePath);
      const extension = extname(fileName).toLowerCase();
      const mimeType =
        extension === '.pdf'
          ? 'application/pdf'
          : extension === '.zip'
            ? 'application/zip'
            : extension === '.png'
              ? 'image/png'
              : extension === '.jpg' || extension === '.jpeg'
                ? 'image/jpeg'
                : extension === '.mp4'
                  ? 'video/mp4'
                  : extension === '.mov'
                    ? 'video/quicktime'
                    : 'application/octet-stream';
      return { filePath, fileName, size: metadata.size, mimeType };
    });
    const totalBytes = attachments.reduce((sum, attachment) => sum + attachment.size, 0);
    if (totalBytes > MAX_NATIVE_BROWSER_FILE_ATTACH_BYTES) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_NATIVE_FILE_TOO_LARGE',
        'Native browser upload is bounded to 16 MiB per batch; select a smaller batch instead of queuing unbounded Apple Events.',
        { retryable: false, details: { totalBytes, limitBytes: MAX_NATIVE_BROWSER_FILE_ATTACH_BYTES } },
      );
    }

    // A read-only DOM preflight must pass before staging starts. In particular,
    // multi-file uploads cannot reset a previous file selection on preflight failure.
    await this.evaluate(`(() => { // __forgeFileInputPreflight
      const matches = document.querySelectorAll(${JSON.stringify(selector)});
      if (matches.length !== 1) throw new Error('File input selector must resolve to exactly one element.');
      const element = matches[0];
      if (!(element instanceof HTMLInputElement) || element.type !== 'file') throw new Error('Selector must resolve to an input[type=file].');
      if (element.disabled) throw new Error('Target file input is disabled.');
      if (${attachments.length > 1} && !element.multiple) throw new Error('Target input does not allow multiple files.');
      return true;
    })()`);

    const batchKey = `__forgeStagedFiles_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const bufferKey = `__forgeEncodedFile_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const expected = attachments.map(({ fileName, size }) => ({ name: fileName, size }));
    const chunkChars = 192 * 1024;
    try {
      for (const attachment of attachments) {
        // Stage one file at a time. No DOM selection or change event occurs
        // until the complete batch has arrived and its sizes have been checked.
        const encoded = readFileSync(attachment.filePath).toString('base64');
        await this.evaluate(`(() => { globalThis[${JSON.stringify(bufferKey)}] = ''; return true; })()`);
        for (let offset = 0; offset < encoded.length; offset += chunkChars) {
          const chunk = encoded.slice(offset, offset + chunkChars);
          await this.evaluate(
            `(() => { globalThis[${JSON.stringify(bufferKey)}] += ${JSON.stringify(chunk)}; return true; })()`,
          );
        }
        const staged = await this.evaluate<{ name?: string; size?: number }>(`(() => { // __forgeFileInputStaged
          const encoded = String(globalThis[${JSON.stringify(bufferKey)}] || '');
          const binary = atob(encoded);
          const data = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) data[i] = binary.charCodeAt(i);
          const file = new File([data], ${JSON.stringify(attachment.fileName)}, { type: ${JSON.stringify(attachment.mimeType)} });
          const staged = globalThis[${JSON.stringify(batchKey)}] || [];
          staged.push(file);
          globalThis[${JSON.stringify(batchKey)}] = staged;
          delete globalThis[${JSON.stringify(bufferKey)}];
          return { name: file.name, size: file.size };
        })()`);
        if (staged?.name !== attachment.fileName || staged?.size !== attachment.size) {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_NATIVE_FILE_ATTACH_FAILED',
            'Browser did not stage the expected local file.',
            { retryable: false },
          );
        }
      }

      // One commit to input.files and one event pair, after all File objects
      // are staged and verified. Failed transfer never partially selects files.
      const selected = await this.evaluate<Array<{ name?: string; size?: number }>>(`(() => { // __forgeFileInputCommit
        const matches = document.querySelectorAll(${JSON.stringify(selector)});
        if (matches.length !== 1) throw new Error('File input selector changed during transfer.');
        const element = matches[0];
        if (!(element instanceof HTMLInputElement) || element.type !== 'file' || element.disabled) {
          throw new Error('File input became unavailable during transfer.');
        }
        if (${attachments.length > 1} && !element.multiple) throw new Error('File input no longer supports multiple files.');
        const staged = globalThis[${JSON.stringify(batchKey)}];
        const expected = ${JSON.stringify(expected)};
        if (!Array.isArray(staged) || staged.length !== expected.length ||
            !staged.every((file, i) => file instanceof File && file.name === expected[i].name && file.size === expected[i].size)) {
          throw new Error('Staged file batch does not match the requested selection.');
        }
        const transfer = new DataTransfer();
        staged.forEach((file) => transfer.items.add(file));
        element.files = transfer.files;
        const selected = Array.from(element.files || []).map((file) => ({ name: file.name, size: file.size }));
        if (selected.length !== expected.length ||
            !selected.every((file, i) => file.name === expected[i].name && file.size === expected[i].size)) {
          throw new Error('Browser did not retain the requested file selection.');
        }
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        return selected;
      })()`);
      if (
        selected.length !== expected.length ||
        !expected.every((item, index) => selected[index]?.name === item.name && selected[index]?.size === item.size)
      ) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_NATIVE_FILE_ATTACH_FAILED',
          'Native browser did not retain the requested local files on the target input.',
          { retryable: false },
        );
      }
    } finally {
      // Unknown effect outcomes must be reconciled by observation, never by replay.
      await this.evaluate(`(() => {
        try { delete globalThis[${JSON.stringify(bufferKey)}]; delete globalThis[${JSON.stringify(batchKey)}]; } catch {}
        return true;
      })()`).catch(() => undefined);
    }
  }

  async foregroundState(): Promise<{ frontmost: boolean; active: boolean }> {
    const metadata = await this.refreshMetadata();
    return { frontmost: metadata.frontmost, active: metadata.active === true };
  }

  async trustedInput(input: BrowserAutomationTrustedInput): Promise<void> {
    if (!this.targetRef) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_TRUSTED_INPUT_UNAVAILABLE',
        'Native trusted input requires an exact saved browser tab.',
        { retryable: false },
      );
    }
    this.targetRef = await resolveCurrentMacOsBrowserTabRef(this.browser.product, this.targetRef, this.timeoutMs);
    await sendBrowserTrustedInput(
      { action: 'trusted_input', product: this.browser.product, ref: this.targetRef, input },
      this.timeoutMs,
    );
    await this.refreshResolvedMetadata();
  }

  /**
   * Supervisor-only semantic text boundary. Browser owns exact tab + DOM focus;
   * Computer receives only a one-shot semantic target proof and remains the OS
   * mutation transport. Generic Browser trusted text keeps its compatibility
   * semantics and does not implicitly become ChatGPT-specific.
   */
  async trustedSemanticTextInput(text: string): Promise<void> {
    if (!this.targetRef) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_TRUSTED_INPUT_UNAVAILABLE',
        'Semantic trusted text requires an exact saved browser tab.',
        { retryable: false },
      );
    }
    this.targetRef = await resolveCurrentMacOsBrowserTabRef(this.browser.product, this.targetRef, this.timeoutMs);
    const metadata = await readResolvedMacOsBrowserOwnedTabMetadata(
      this.browser.product,
      this.targetRef,
      this.timeoutMs,
    );
    if (!metadata.frontmost || metadata.active !== true) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_FOREGROUND_REQUIRED',
        'Semantic trusted text requires the exact saved browser tab to be frontmost and active.',
        {
          retryable: true,
          details: {
            browserProduct: this.browser.product,
            windowId: this.targetRef.windowId,
            tabId: this.targetRef.tabId,
          },
        },
      );
    }
    const semanticTarget = await this.evaluate<BrowserAutomationSemanticTargetProof & { valid?: boolean }>(`(() => {
      const element = document.activeElement;
      if (!(element instanceof HTMLElement)) return { valid: false };
      const tag = element.tagName.toLowerCase();
      const inputType = element instanceof HTMLInputElement ? String(element.type || 'text').toLowerCase() : '';
      const textInput = element instanceof HTMLTextAreaElement
        || element.isContentEditable
        || (element instanceof HTMLInputElement && !['button','checkbox','color','file','hidden','image','radio','range','reset','submit'].includes(inputType));
      const accessibleName = String(element.getAttribute('aria-label') || element.getAttribute('placeholder') || element.getAttribute('title') || element.getAttribute('name') || '').trim();
      const domRole = String(element.getAttribute('role') || (textInput ? 'textbox' : '')).trim();
      const multiline = element instanceof HTMLTextAreaElement || element.isContentEditable || element.getAttribute('aria-multiline') === 'true';
      return { valid: textInput && document.activeElement === element && Boolean(domRole) && Boolean(accessibleName), domRole, accessibleName, editable: true, focused: true, multiline };
    })()`);
    if (
      semanticTarget.valid !== true ||
      semanticTarget.editable !== true ||
      semanticTarget.focused !== true ||
      !semanticTarget.domRole ||
      !semanticTarget.accessibleName
    ) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_TRUSTED_INPUT_SEMANTIC_TARGET_UNPROVEN',
        'Browser could not prove one focused editable DOM target with an accessible identity before trusted text mutation.',
        {
          retryable: true,
          details: {
            browserProduct: this.browser.product,
            windowId: this.targetRef.windowId,
            tabId: this.targetRef.tabId,
          },
        },
      );
    }
    const { valid: _valid, ...proof } = semanticTarget;
    await sendBrowserTrustedInput(
      {
        action: 'trusted_input',
        product: this.browser.product,
        ref: this.targetRef,
        input: { kind: 'text', text },
        semanticTarget: proof,
      },
      this.timeoutMs,
    );
    await this.refreshResolvedMetadata();
  }

  async screenshot(options: Record<string, unknown>): Promise<Buffer> {
    const path = typeof options.path === 'string' ? options.path : undefined;
    if (!path) throw new Error('Native browser screenshot requires an output path.');
    const metadata = await this.refreshMetadata();
    if (this.targetRef && (!metadata.frontmost || metadata.active !== true)) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_FOREGROUND_REQUIRED',
        'Native screenshot refused to activate a background plugin-owned tab. Bring the tab to the foreground explicitly before capturing it.',
        {
          retryable: true,
          details: {
            browserProduct: this.browser.product,
            windowId: this.targetRef.windowId,
            tabId: this.targetRef.tabId,
          },
        },
      );
    }
    return await captureBrowserAutomation(metadata.bounds, path, this.timeoutMs, {
      product: this.browser.product,
      ref: this.targetRef,
    });
  }

  async click(selector: string): Promise<void> {
    await this.evaluate(clickSource(selector));
  }

  async dblclick(selector: string): Promise<void> {
    await this.evaluate(
      selectorSource(
        selector,
        `element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window })); return true;`,
      ),
    );
  }

  async hover(selector: string): Promise<void> {
    await this.evaluate(
      selectorSource(
        selector,
        `for (const type of ['mouseover', 'mouseenter', 'mousemove']) element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window })); return true;`,
      ),
    );
  }

  async focus(selector: string): Promise<void> {
    await this.evaluate(
      selectorSource(
        selector,
        'if (typeof element.focus !== "function") throw new Error("Element is not focusable."); element.focus(); return true;',
      ),
    );
  }

  async fill(selector: string, value: string): Promise<void> {
    await this.evaluate(fillSource(selector, value));
  }

  async type(selector: string, text: string): Promise<void> {
    await this.evaluate(
      selectorSource(
        selector,
        `
      if ('value' in element) {
        element.focus();
        const value = String(element.value || '');
        const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        if (setter) setter.call(element, value + ${JSON.stringify(text)}); else element.value = value + ${JSON.stringify(text)};
        element.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }
      if (!element.isContentEditable) throw new Error('Element does not accept text input.');
      element.focus();
      const selection = window.getSelection();
      if (!selection) throw new Error('Contenteditable selection unavailable.');
      const range = document.createRange();
      range.selectNodeContents(element); range.collapse(false);
      selection.removeAllRanges(); selection.addRange(range);
      if (!document.execCommand('insertText', false, ${JSON.stringify(text)})) throw new Error('Contenteditable insertion rejected.');
      return true;
    `,
      ),
    );
  }

  async press(selector: string, key: string): Promise<void> {
    await this.evaluate(keyEventSource(selector, key));
  }

  async runMutationSteps(
    steps: Array<{ index: number; action: 'fill' | 'click' | 'press'; selector: string; text?: string; key?: string }>,
  ): Promise<{
    completed: Array<{ index: number; action: 'fill' | 'click' | 'press'; selector: string; durationMs: number }>;
    failure?: { index: number; action: 'fill' | 'click' | 'press'; selector: string };
  }> {
    const operations = steps
      .map((step) => {
        const source =
          step.action === 'fill'
            ? fillSource(step.selector, step.text ?? '')
            : step.action === 'click'
              ? clickSource(step.selector)
              : keyEventSource(step.selector, step.key ?? '');
        return `{
        const startedAt = performance.now();
        try {
          ${source};
          completed.push({ index: ${step.index}, action: ${JSON.stringify(step.action)}, selector: ${JSON.stringify(step.selector)}, durationMs: Math.round((performance.now() - startedAt) * 10) / 10 });
        } catch (error) {
          return { completed, failure: { index: ${step.index}, action: ${JSON.stringify(step.action)}, selector: ${JSON.stringify(step.selector)} } };
        }
      }`;
      })
      .join('\n');
    return await this.evaluate(`(() => {
      const completed = [];
      ${operations}
      return { completed };
    })()`);
  }

  async selectOption(selector: string, values: string | string[]): Promise<unknown> {
    const normalized = Array.isArray(values) ? values : [values];
    return await this.evaluate(
      selectorSource(
        selector,
        `
      if (!(element instanceof HTMLSelectElement)) throw new Error('Element is not a select.');
      const selected = new Set(${JSON.stringify(normalized)});
      let matched = 0;
      for (const option of element.options) {
        const shouldSelect = selected.has(option.value) || selected.has(option.label);
        option.selected = shouldSelect;
        if (shouldSelect) matched += 1;
      }
      if (matched === 0) throw new Error('Requested select option was not found.');
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      const actual = Array.from(element.selectedOptions);
      if (!actual.some((option) => selected.has(option.value) || selected.has(option.label))) {
        throw new Error('Requested select option did not persist.');
      }
      return actual.map((option) => option.value);
    `,
      ),
    );
  }

  async check(selector: string): Promise<void> {
    await this.setChecked(selector, true);
  }

  async uncheck(selector: string): Promise<void> {
    await this.setChecked(selector, false);
  }

  private async setChecked(selector: string, checked: boolean): Promise<void> {
    await this.evaluate(
      selectorSource(
        selector,
        `
      if (!('checked' in element) || typeof element.click !== 'function') {
        throw new Error('Element is not checkable.');
      }
      if (element.checked !== ${checked}) element.click();
      if (element.checked !== ${checked}) {
        throw new Error('Requested checked state did not persist.');
      }
      return true;
    `,
      ),
    );
  }

  async waitForSelector(selector: string, options: Record<string, unknown> = {}): Promise<unknown> {
    const timeout = typeof options.timeout === 'number' ? Math.trunc(options.timeout) : this.timeoutMs;
    const state = String(options.state ?? 'visible');
    const deadline = Date.now() + timeout;
    while (Date.now() <= deadline) {
      const observed = await this.evaluate<{ attached: boolean; visible: boolean }>(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!element) return { attached: false, visible: false };
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return { attached: true, visible: style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0 };
      })()`);
      const matched =
        state === 'attached'
          ? observed.attached
          : state === 'detached'
            ? !observed.attached
            : state === 'hidden'
              ? !observed.attached || !observed.visible
              : observed.visible;
      if (matched) return observed;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timeout waiting for selector ${selector} in state ${state}.`);
  }

  async waitForLoadState(state = 'domcontentloaded', options: Record<string, unknown> = {}): Promise<void> {
    const timeout = typeof options.timeout === 'number' ? Math.trunc(options.timeout) : this.timeoutMs;
    const requireHttpUrl = options.requireHttpUrl === true;
    const deadline = Date.now() + timeout;
    while (Date.now() <= deadline) {
      if (this.targetRef) {
        try {
          const metadata = await this.refreshMetadata();
          // Browser actions only admit HTTP(S) targets. Native Chrome/Vivaldi can
          // expose several internal URLs (new-tab, error/interstitial, extension
          // bootstrap pages) while navigation is still settling. Treat every
          // non-HTTP(S) metadata URL as transitional here; the adapter still
          // applies the strict final HTTP(S) URL validator before persisting a
          // session, so this does not widen the accepted navigation surface.
          const transitionalUrl = !/^https?:\/\//i.test(metadata.url ?? '');
          if (transitionalUrl) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            continue;
          }
          if (metadata.loading === false) return;
        } catch {
          // Fall through to DOM readiness when native loading metadata is unavailable.
        }
      }
      try {
        const domState = await this.evaluate<{ readyState: string; url: string }>(
          '({ readyState: String(document.readyState || ""), url: String(document.location.href || "") })',
        );
        if (nativeDomLoadStateSatisfied(state, domState.readyState, domState.url, requireHttpUrl)) return;
      } catch (error) {
        if (error instanceof AssistantPluginError && error.code === 'PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED') {
          const metadata = await this.refreshMetadata();
          if (/^https?:\/\//i.test(metadata.url ?? '')) return;
        }
        // Navigation can transiently invalidate the current JavaScript execution context.
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_LOAD_STATE_TIMEOUT',
      `Timed out waiting for native browser load state ${state}.`,
      { retryable: true, details: { state, timeoutMs: timeout, requireHttpUrl } },
    );
  }

  locator(_selector: string): { screenshot: (options?: Record<string, unknown>) => Promise<Buffer> } {
    return { screenshot: async (options = {}) => this.screenshot(options) };
  }

  on(_event: string, _handler: (...args: unknown[]) => void): void {
    // Apple Events does not expose Playwright console/network event streams.
  }

  async bringToFront(): Promise<void | { frontmost: boolean; active: boolean }> {
    if (this.targetRef) {
      this.metadata = await activateMacOsBrowserOwnedTab(this.browser.product, this.targetRef, this.timeoutMs);
      if (this.metadata.windowId && this.metadata.tabId) {
        this.targetRef = { windowId: this.metadata.windowId, tabId: this.metadata.tabId };
      }
      // The activation read the exact tab's authoritative postcondition and
      // URL/title. Reuse that identity only if the caller is finalizing this
      // activate_page action, never across later mutations or actions.
      this.verifiedActivationIdentityFromCurrentAction =
        this.metadata.frontmost === true && this.metadata.active === true && Boolean(this.metadata.url);
      return { frontmost: this.metadata.frontmost, active: this.metadata.active === true };
    }
    await this.runAutomation({ action: 'activate', product: this.browser.product }, activateScript(this.browser));
  }

  keyboard = {
    press: async (key: string): Promise<void> => {
      await this.evaluate(keyEventSource(undefined, key));
    },
  };
}
