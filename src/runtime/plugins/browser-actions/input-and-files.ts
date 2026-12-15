import { existsSync, mkdirSync, rmSync } from 'fs';
import { basename, relative } from 'path';
import { AssistantPluginError } from '../errors';
import { browserExplicitPostActionWaitMs } from '../browser-runtime';
import { browserStateDir } from '../browser-session-store';
import { VIEWPORT_METRICS_SCRIPT, trustedInputGuardScript } from '../browser-dom-scripts';
import {
  DEFAULT_TIMEOUT_MS,
  positiveNumber,
  requiredFiniteNumber,
  requiredString,
  stringList,
  stringValue,
  waitForSelectorState,
} from '../browser-config-policy';
import type { BrowserActionContext, BrowserDownloadLike } from './types';

export async function handleInputAndFilesAction(
  ctx: BrowserActionContext,
): Promise<Record<string, unknown> | undefined> {
  const { input, current } = ctx;
  const {
    delay,
    finalizeInteractiveAction,
    isBlockedExecutableArtifactName,
    resolveActionTarget,
    resolveBrowserAttachmentPaths,
    resolveBrowserEvaluationScope,
    resolveFrameViewportOffset,
    safeDownloadArtifactName,
    uniqueDownloadArtifactPath,
    withPage,
  } = ctx.deps;
  switch (input.actionId) {
    case 'press': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const selector = requiredString(input.args.selector, 'selector');
      const key = requiredString(input.args.key, 'key');
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          await page.press(selector, key, {
            timeout: positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
          });
          await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
          return finalizeInteractiveAction(
            input.repoRoot,
            current,
            page,
            target,
            connection,
            'press',
            `Pressed ${key} on ${selector}.`,
            {
              selector,
              key,
            },
          );
        },
      );
    }
    case 'keyboard_shortcut': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const key = requiredString(input.args.key, 'key');
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          if (page.keyboard?.press) await page.keyboard.press(key);
          else
            await page.press('body', key, {
              timeout: positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
            });
          await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
          return finalizeInteractiveAction(
            input.repoRoot,
            current,
            page,
            target,
            connection,
            'keyboard_shortcut',
            `Pressed shortcut ${key}.`,
            { key },
          );
        },
      );
    }
    case 'trusted_input': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const kind = requiredString(input.args.kind, 'kind');
      if (!['click', 'move', 'wheel', 'drag', 'key', 'text'].includes(kind)) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'kind must be click, move, wheel, drag, key, or text.',
          { retryable: false },
        );
      }
      const guardSelector = stringValue(input.args.guard_selector);
      const hasFrameScope = Boolean(stringValue(input.args.frame_url) || stringValue(input.args.frame_name));
      if (hasFrameScope && !guardSelector) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'trusted_input frame scope requires guard_selector; trusted input coordinates are always main-viewport CSS pixels.',
          { retryable: false },
        );
      }
      if (guardSelector && kind !== 'click' && kind !== 'drag') {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'guard_selector is supported only for trusted_input click or drag.',
          { retryable: false },
        );
      }
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          const nativeTrustedInput = connection.provider === 'macos-apple-events';
          if (nativeTrustedInput && !page.trustedInput) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_TRUSTED_INPUT_UNAVAILABLE',
              'Native browser provider does not expose the stable macOS trusted-input broker.',
              { retryable: false, details: { provider: connection.provider, sessionId: target.sessionId } },
            );
          }
          if (!nativeTrustedInput && (!page.mouse || !page.keyboard)) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_TRUSTED_INPUT_UNAVAILABLE',
              'Trusted browser input requires Playwright mouse/keyboard primitives or the stable native macOS trusted-input broker.',
              { retryable: false, details: { provider: connection.provider, sessionId: target.sessionId } },
            );
          }
          const button = input.args.button === 'middle' || input.args.button === 'right' ? input.args.button : 'left';
          let guard: Record<string, unknown> | undefined;
          if (guardSelector) {
            const point =
              kind === 'click'
                ? { x: requiredFiniteNumber(input.args.x, 'x', 0), y: requiredFiniteNumber(input.args.y, 'y', 0) }
                : {
                    x: requiredFiniteNumber(input.args.from_x, 'from_x', 0),
                    y: requiredFiniteNumber(input.args.from_y, 'from_y', 0),
                  };
            const selection = resolveBrowserEvaluationScope(page, input.args, connection);
            const observed = await selection.scope.evaluate<{
              trustedInputGuardVersion?: unknown;
              found?: unknown;
              visible?: unknown;
              selectorError?: unknown;
              bounds?: {
                x?: unknown;
                y?: unknown;
                width?: unknown;
                height?: unknown;
                right?: unknown;
                bottom?: unknown;
              };
            }>(trustedInputGuardScript(guardSelector));
            if (
              observed?.trustedInputGuardVersion !== 1 ||
              observed.found !== true ||
              observed.visible !== true ||
              !observed.bounds
            ) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_TRUSTED_INPUT_GUARD_MISMATCH',
                'Trusted input guard selector is missing or not visibly actionable.',
                {
                  retryable: true,
                  details: {
                    selector: guardSelector,
                    frame: selection.frame,
                    found: observed?.found,
                    visible: observed?.visible,
                    selectorError: observed?.selectorError,
                  },
                },
              );
            }
            const finite = (value: unknown, field: string): number => {
              if (typeof value !== 'number' || !Number.isFinite(value)) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_TRUSTED_INPUT_GUARD_MISMATCH',
                  `Trusted input guard ${field} is not finite.`,
                  { retryable: true },
                );
              }
              return value;
            };
            let bounds = {
              x: finite(observed.bounds.x, 'bounds.x'),
              y: finite(observed.bounds.y, 'bounds.y'),
              width: finite(observed.bounds.width, 'bounds.width'),
              height: finite(observed.bounds.height, 'bounds.height'),
              right: finite(observed.bounds.right, 'bounds.right'),
              bottom: finite(observed.bounds.bottom, 'bounds.bottom'),
            };
            if (selection.frame) {
              const offset = await resolveFrameViewportOffset(page, selection);
              if (!offset)
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_TRUSTED_INPUT_GUARD_MISMATCH',
                  'Trusted input frame offset is unavailable.',
                  { retryable: true },
                );
              bounds = {
                ...bounds,
                x: bounds.x + offset.x,
                y: bounds.y + offset.y,
                right: bounds.right + offset.x,
                bottom: bounds.bottom + offset.y,
              };
            }
            const metrics = await page.evaluate<{
              viewportMetricsVersion?: unknown;
              viewport?: { width?: unknown; height?: unknown };
            }>(VIEWPORT_METRICS_SCRIPT);
            const viewportWidth =
              metrics?.viewportMetricsVersion === 1 &&
              typeof metrics.viewport?.width === 'number' &&
              Number.isFinite(metrics.viewport.width)
                ? metrics.viewport.width
                : undefined;
            const viewportHeight =
              metrics?.viewportMetricsVersion === 1 &&
              typeof metrics.viewport?.height === 'number' &&
              Number.isFinite(metrics.viewport.height)
                ? metrics.viewport.height
                : undefined;
            if (viewportWidth === undefined || viewportHeight === undefined) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_TRUSTED_INPUT_GUARD_MISMATCH',
                'Trusted input guard could not verify the top-level viewport.',
                { retryable: true },
              );
            }
            const targetInViewport =
              bounds.right > 0 && bounds.bottom > 0 && bounds.x < viewportWidth && bounds.y < viewportHeight;
            const pointInViewport = point.x >= 0 && point.y >= 0 && point.x < viewportWidth && point.y < viewportHeight;
            const pointInsideTarget =
              point.x >= bounds.x && point.x <= bounds.right && point.y >= bounds.y && point.y <= bounds.bottom;
            if (!targetInViewport || !pointInViewport || !pointInsideTarget) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_TRUSTED_INPUT_GUARD_MISMATCH',
                'Trusted input coordinates no longer match the guarded selector geometry.',
                {
                  retryable: true,
                  details: {
                    selector: guardSelector,
                    frame: selection.frame,
                    point,
                    bounds,
                    targetInViewport,
                    pointInViewport,
                    pointInsideTarget,
                  },
                },
              );
            }
            guard = {
              selector: guardSelector,
              ...(selection.frame ? { frame: selection.frame } : {}),
              point,
              bounds,
              targetInViewport: true,
              pointInViewport: true,
              pointInsideTarget: true,
            };
          }
          let trustedRequest: Record<string, unknown>;
          if (kind === 'click') {
            const x = requiredFiniteNumber(input.args.x, 'x', 0);
            const y = requiredFiniteNumber(input.args.y, 'y', 0);
            const clickCount = Math.min(Math.max(positiveNumber(input.args.click_count, 1), 1), 3);
            trustedRequest = { kind, x, y, button, clickCount };
            if (!nativeTrustedInput) await page.mouse!.click(x, y, { button, clickCount });
          } else if (kind === 'move') {
            const x = requiredFiniteNumber(input.args.x, 'x', 0);
            const y = requiredFiniteNumber(input.args.y, 'y', 0);
            const steps = Math.min(Math.max(positiveNumber(input.args.steps, 1), 1), 100);
            trustedRequest = { kind, x, y, steps };
            if (!nativeTrustedInput) await page.mouse!.move(x, y, { steps });
          } else if (kind === 'wheel') {
            const deltaX = requiredFiniteNumber(input.args.delta_x, 'delta_x');
            const deltaY = requiredFiniteNumber(input.args.delta_y, 'delta_y');
            trustedRequest = { kind, deltaX, deltaY };
            if (!nativeTrustedInput) await page.mouse!.wheel(deltaX, deltaY);
          } else if (kind === 'drag') {
            const fromX = requiredFiniteNumber(input.args.from_x, 'from_x', 0);
            const fromY = requiredFiniteNumber(input.args.from_y, 'from_y', 0);
            const toX = requiredFiniteNumber(input.args.to_x, 'to_x', 0);
            const toY = requiredFiniteNumber(input.args.to_y, 'to_y', 0);
            const steps = Math.min(Math.max(positiveNumber(input.args.steps, 10), 1), 100);
            trustedRequest = { kind, fromX, fromY, toX, toY, button, steps };
            if (!nativeTrustedInput) {
              await page.mouse!.move(fromX, fromY);
              await page.mouse!.down({ button });
              try {
                await page.mouse!.move(toX, toY, { steps });
              } finally {
                await page.mouse!.up({ button });
              }
            }
          } else if (kind === 'key') {
            const key = requiredString(input.args.key, 'key');
            trustedRequest = { kind, key };
            if (!nativeTrustedInput) await page.keyboard!.press(key);
          } else {
            const text = typeof input.args.text === 'string' ? input.args.text : undefined;
            if (text === undefined || text.length > 10_000) {
              throw new AssistantPluginError(
                'PLUGIN_ACTION_ARGUMENT_INVALID',
                'text is required and must be at most 10000 characters.',
                { retryable: false },
              );
            }
            trustedRequest = { kind, text };
            if (!nativeTrustedInput) {
              if (!page.keyboard!.insertText) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_TRUSTED_INPUT_UNAVAILABLE',
                  'This Playwright page does not expose trusted text insertion.',
                  { retryable: false },
                );
              }
              await page.keyboard!.insertText(text);
            }
          }
          if (nativeTrustedInput) await page.trustedInput!(trustedRequest);
          await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
          return finalizeInteractiveAction(
            input.repoRoot,
            current,
            page,
            target,
            connection,
            'trusted_input',
            `Sent trusted browser input (${kind}).`,
            { kind, ...(guard ? { guard } : {}) },
          );
        },
      );
    }
    case 'dispatch_event': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const selector = requiredString(input.args.selector, 'selector');
      const event = requiredString(input.args.event, 'event');
      if (!/^[A-Za-z][A-Za-z0-9:_-]{0,63}$/.test(event)) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'event must be a simple DOM event name (letters, digits, colon, underscore, or hyphen; max 64 chars).',
          { retryable: false },
        );
      }
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          const dispatched = await page.evaluate(
            (payload) => {
              const args = payload as { selector: string; event: string };
              const element = document.querySelector(args.selector);
              if (!element) throw new Error(`element not found: ${args.selector}`);
              const domEvent = new CustomEvent(args.event, { bubbles: true, composed: true, cancelable: true });
              const accepted = element.dispatchEvent(domEvent);
              return { accepted, defaultPrevented: domEvent.defaultPrevented };
            },
            { selector, event },
          );
          await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
          return finalizeInteractiveAction(
            input.repoRoot,
            current,
            page,
            target,
            connection,
            'dispatch_event',
            `Dispatched ${event} on ${selector}.`,
            {
              selector,
              event,
              dispatched,
            },
          );
        },
      );
    }
    case 'wait_for_selector': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const selector = requiredString(input.args.selector, 'selector');
      const state = waitForSelectorState(input.args.state);
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          await page.waitForSelector(selector, {
            state,
            timeout: positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
          });
          return finalizeInteractiveAction(
            input.repoRoot,
            current,
            page,
            target,
            connection,
            'wait_for_selector',
            `Observed ${selector} in state ${state}.`,
            {
              selector,
              state,
            },
          );
        },
      );
    }
    case 'attach_local_file': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const selector = requiredString(input.args.selector, 'selector');
      const single = stringValue(input.args.file_path);
      const many = stringList(input.args.file_paths);
      if (single && many) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'Use either file_path or file_paths, not both.',
          { retryable: false },
        );
      }
      const requested = many ?? (single ? [single] : []);
      if (requested.length === 0 || requested.length > 32) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'attach_local_file requires file_path or 1-32 file_paths.',
          { retryable: false },
        );
      }
      const resolved = resolveBrowserAttachmentPaths(input, requested, stringValue(input.args.target_key));
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          await page.evaluate(
            (payload) => {
              const args = payload as { selector: string; count: number };
              const el = document.querySelector(args.selector) as HTMLInputElement | null;
              if (!(el instanceof HTMLInputElement) || el.type !== 'file')
                throw new Error(`file input not found: ${args.selector}`);
              if (args.count > 1 && !el.multiple)
                throw new Error(`file input does not allow multiple files: ${args.selector}`);
            },
            { selector, count: resolved.length },
          );
          if (typeof page.setInputFiles !== 'function') {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_FILE_ATTACH_UNSUPPORTED',
              'The selected browser provider does not support local file attachment.',
              { retryable: false },
            );
          }
          await page.setInputFiles(selector, resolved.length === 1 ? resolved[0] : resolved);
          await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
          const fileNames = resolved.map((path) => basename(path));
          return finalizeInteractiveAction(
            input.repoRoot,
            current,
            page,
            target,
            connection,
            'attach_local_file',
            `Attached ${resolved.length} local file(s) to ${selector}.`,
            {
              selector,
              fileCount: resolved.length,
              fileNames,
              ...(resolved.length === 1 ? { fileName: fileNames[0] } : {}),
            },
          );
        },
      );
    }
    case 'await_file_transfer': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const selector = requiredString(input.args.selector, 'selector');
      const requestedName = stringValue(input.args.suggested_name);
      const downloadDir = browserStateDir(input.repoRoot, 'downloads');
      mkdirSync(downloadDir, { recursive: true });
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          if (connection.provider === 'macos-apple-events') {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_NATIVE_ACTION_UNSUPPORTED',
              'Native Apple Events attachment does not support download capture. Use CDP or a managed browser context.',
              { retryable: false },
            );
          }
          if (!page.waitForEvent) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_DOWNLOAD_UNAVAILABLE',
              'The selected Playwright page does not expose download events; refusing to fabricate a download artifact.',
              { retryable: false, details: { provider: connection.provider } },
            );
          }
          const timeout = positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
          let download: BrowserDownloadLike;
          try {
            [download] = await Promise.all([
              page.waitForEvent('download', { timeout }),
              page.click(selector, { timeout }),
            ]);
          } catch (error) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_DOWNLOAD_FAILED',
              'Browser download did not start successfully after the authorized click.',
              {
                retryable: true,
                details: { selector, cause: error instanceof Error ? error.message : String(error) },
              },
            );
          }
          const browserSuggestedName = download.suggestedFilename();
          if (isBlockedExecutableArtifactName(browserSuggestedName) || isBlockedExecutableArtifactName(requestedName)) {
            await download.delete?.().catch(() => undefined);
            throw new AssistantPluginError(
              'PLUGIN_POLICY_BLOCKED',
              'Downloaded executable files are not retained or auto-opened and were discarded.',
              {
                retryable: false,
                details: { suggestedFilename: browserSuggestedName },
              },
            );
          }
          if (download.failure) {
            const failure = await download.failure();
            if (failure) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_DOWNLOAD_FAILED',
                'Browser reported that the download failed.',
                { retryable: true, details: { selector, cause: failure } },
              );
            }
          }
          const safeName = safeDownloadArtifactName(requestedName, browserSuggestedName);
          const dest = uniqueDownloadArtifactPath(downloadDir, safeName);
          try {
            await download.saveAs(dest);
          } catch (error) {
            rmSync(dest, { force: true });
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_DOWNLOAD_FAILED',
              'Browser download could not be saved into Forge artifact storage.',
              {
                retryable: true,
                details: { selector, cause: error instanceof Error ? error.message : String(error) },
              },
            );
          }
          if (!existsSync(dest)) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_DOWNLOAD_FAILED',
              'Browser download save completed without producing an artifact; refusing false success.',
              { retryable: true, details: { selector } },
            );
          }
          await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
          return finalizeInteractiveAction(
            input.repoRoot,
            current,
            page,
            target,
            connection,
            'await_file_transfer',
            `Captured download artifact for ${selector}.`,
            {
              selector,
              download: {
                path: dest,
                relativePath: relative(input.repoRoot, dest),
                fileName: basename(dest),
                browserSuggestedName,
                autoOpened: false,
              },
            },
          );
        },
      );
    }
    default:
      return undefined;
  }
}
