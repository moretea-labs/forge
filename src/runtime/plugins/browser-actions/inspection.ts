import { relative } from 'path';
import { AssistantPluginError } from '../errors';
import {
  EXTRACTION_SCRIPTS,
  VIEWPORT_METRICS_SCRIPT,
  translateFrameGroundingElements,
  truncateText,
  verifyStateObservationScript,
} from '../browser-dom-scripts';
import {
  DEFAULT_MAX_TEXT_CHARS,
  normalizedUrl,
  positiveNumber,
  requiredString,
  stringList,
  stringValue,
} from '../browser-config-policy';
import type { BrowserActionContext, BrowserFrameSelection } from './types';

export async function handleInspectionAction(ctx: BrowserActionContext): Promise<Record<string, unknown> | undefined> {
  const { input, current } = ctx;
  const {
    browserResultProvider,
    executeBrowserPluginAction,
    extractText,
    resolveActionTarget,
    resolveBrowserEvaluationScope,
    resolveFrameViewportOffset,
    screenshotFilePath,
    withPage,
  } = ctx.deps;
  switch (input.actionId) {
    case 'get_text': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          const selection = resolveBrowserEvaluationScope(page, input.args, connection);
          return {
            provider: browserResultProvider(connection.provider),
            sessionId: target.sessionId,
            url: target.url,
            ...(await extractText(
              selection.scope,
              stringValue(input.args.selector),
              positiveNumber(input.args.max_chars, DEFAULT_MAX_TEXT_CHARS),
            )),
            ...(selection.frame ? { frame: selection.frame } : {}),
            browserConnection: connection,
          };
        },
        { persistSession: true },
      );
    }
    case 'get_html': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          const selection = resolveBrowserEvaluationScope(page, input.args, connection);
          const raw = await selection.scope.evaluate<string>(EXTRACTION_SCRIPTS.html(stringValue(input.args.selector)));
          return {
            provider: browserResultProvider(connection.provider),
            sessionId: target.sessionId,
            url: target.url,
            ...(selection.frame ? { frame: selection.frame } : {}),
            browserConnection: connection,
            ...truncateText(raw, positiveNumber(input.args.max_chars, DEFAULT_MAX_TEXT_CHARS)),
          };
        },
        { persistSession: true },
      );
    }
    case 'query_selector':
    case 'query_all': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const selector = requiredString(input.args.selector, 'selector');
      const limit = Math.min(positiveNumber(input.args.limit, 25), 100);
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          const selection = resolveBrowserEvaluationScope(page, input.args, connection);
          const matches = await selection.scope.evaluate<Array<Record<string, unknown>>>(
            EXTRACTION_SCRIPTS.query(
              selector,
              input.actionId === 'query_selector' ? 1 : limit,
              input.actionId === 'query_all' && input.args.from_end === true,
            ),
          );
          return {
            provider: browserResultProvider(connection.provider),
            sessionId: target.sessionId,
            url: target.url,
            selector,
            ...(selection.frame ? { frame: selection.frame } : {}),
            browserConnection: connection,
            ...(input.actionId === 'query_selector'
              ? { match: matches[0] ?? null, found: matches.length > 0 }
              : { matches, count: matches.length }),
          };
        },
        { persistSession: true },
      );
    }
    case 'get_attribute': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const selector = requiredString(input.args.selector, 'selector');
      const attribute = requiredString(input.args.attribute, 'attribute');
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          const selection = resolveBrowserEvaluationScope(page, input.args, connection);
          return {
            provider: browserResultProvider(connection.provider),
            sessionId: target.sessionId,
            url: target.url,
            selector,
            attribute,
            ...(selection.frame ? { frame: selection.frame } : {}),
            browserConnection: connection,
            value: await selection.scope.evaluate<string | null>(EXTRACTION_SCRIPTS.attribute(selector, attribute)),
          };
        },
        { persistSession: true },
      );
    }
    case 'list_frames': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const limit = Math.min(positiveNumber(input.args.limit, 50), 100);
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          if (connection.provider === 'macos-apple-events' || !page.frames) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_FRAME_SCOPE_UNAVAILABLE',
              'Frame discovery requires a Playwright/CDP-controlled page; native Apple Events sessions fail closed.',
              {
                retryable: false,
                details: { provider: connection.provider },
              },
            );
          }
          const allFrames = page.frames();
          const frames = allFrames.slice(0, limit).map((frame) => ({ url: frame.url(), name: frame.name() }));
          return {
            provider: browserResultProvider(connection.provider),
            sessionId: target.sessionId,
            url: target.url,
            frames,
            count: allFrames.length,
            truncated: allFrames.length > frames.length,
            browserConnection: connection,
          };
        },
        { persistSession: true },
      );
    }
    case 'reconcile_effect': {
      const effectRequestId = requiredString(input.args.effect_request_id, 'effect_request_id');
      requiredString(input.args.session_id, 'session_id');
      const observationArgs = (prefix: 'applied' | 'not_applied'): Record<string, unknown> => ({
        session_id: input.args.session_id,
        ...(input.args.url !== undefined ? { url: input.args.url } : {}),
        ...(input.args.max_chars !== undefined ? { max_chars: input.args.max_chars } : {}),
        ...(input.args.frame_url !== undefined ? { frame_url: input.args.frame_url } : {}),
        ...(input.args.frame_name !== undefined ? { frame_name: input.args.frame_name } : {}),
        ...(input.args.frame_index !== undefined ? { frame_index: input.args.frame_index } : {}),
        ...(input.args[`${prefix}_url_contains_any`] !== undefined
          ? { url_contains_any: input.args[`${prefix}_url_contains_any`] }
          : {}),
        ...(input.args[`${prefix}_url_contains_none`] !== undefined
          ? { url_contains_none: input.args[`${prefix}_url_contains_none`] }
          : {}),
        ...(input.args[`${prefix}_text_contains_any`] !== undefined
          ? { text_contains_any: input.args[`${prefix}_text_contains_any`] }
          : {}),
        ...(input.args[`${prefix}_text_contains_none`] !== undefined
          ? { text_contains_none: input.args[`${prefix}_text_contains_none`] }
          : {}),
        ...(input.args[`${prefix}_selector`] !== undefined ? { selector: input.args[`${prefix}_selector`] } : {}),
      });
      const hasCriteria = (args: Record<string, unknown>) =>
        Object.keys(args).some(
          (key) => !['session_id', 'url', 'max_chars', 'frame_url', 'frame_name', 'frame_index'].includes(key),
        );
      const appliedArgs = observationArgs('applied');
      if (!hasCriteria(appliedArgs))
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'reconcile_effect requires at least one applied_* observation criterion.',
          { retryable: false },
        );
      const applied = await executeBrowserPluginAction({ ...input, actionId: 'verify_state', args: appliedArgs });
      if (applied.matched === true)
        return { effectRequestId, outcome: 'applied', output: applied, observation: applied };
      const notAppliedArgs = observationArgs('not_applied');
      if (hasCriteria(notAppliedArgs)) {
        const notApplied = await executeBrowserPluginAction({
          ...input,
          actionId: 'verify_state',
          args: notAppliedArgs,
        });
        if (notApplied.matched === true) return { effectRequestId, outcome: 'not_applied', observation: notApplied };
        return { effectRequestId, outcome: 'unknown', observation: { applied, notApplied } };
      }
      return { effectRequestId, outcome: 'unknown', observation: { applied } };
    }
    case 'verify_state': {
      requiredString(input.args.session_id, 'session_id');
      const target = resolveActionTarget(input.repoRoot, input.args);
      const expectedUrlRaw = stringValue(input.args.expected_url);
      const expectedUrl = expectedUrlRaw ? normalizedUrl(expectedUrlRaw) : undefined;
      const urlContains = stringValue(input.args.url_contains);
      const urlContainsAny = stringList(input.args.url_contains_any);
      const urlContainsNone = stringList(input.args.url_contains_none);
      const selector = stringValue(input.args.selector);
      const requireVisible = input.args.require_visible === true;
      const textContains = stringValue(input.args.text_contains);
      const textContainsAny = stringList(input.args.text_contains_any);
      const textContainsNone = stringList(input.args.text_contains_none);
      if (
        !expectedUrl &&
        !urlContains &&
        !urlContainsAny &&
        !urlContainsNone &&
        !selector &&
        !textContains &&
        !textContainsAny &&
        !textContainsNone
      ) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'verify_state requires at least one URL, selector, or text criterion.',
          { retryable: false },
        );
      }
      if (requireVisible && !selector) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'require_visible requires selector.', {
          retryable: false,
        });
      }
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          const selection = resolveBrowserEvaluationScope(page, input.args, connection);
          const observedUrl = selection.frame?.url ?? page.url();
          const checks: Array<Record<string, unknown>> = [];
          if (expectedUrl)
            checks.push({
              criterion: 'url_exact',
              expected: expectedUrl,
              observed: observedUrl,
              matched: observedUrl === expectedUrl,
            });
          if (urlContains)
            checks.push({
              criterion: 'url_contains',
              expected: urlContains,
              observed: observedUrl,
              matched: observedUrl.includes(urlContains),
            });
          if (urlContainsAny)
            checks.push({
              criterion: 'url_contains_any',
              expected: urlContainsAny,
              observed: observedUrl,
              matched: urlContainsAny.some((value) => observedUrl.includes(value)),
            });
          if (urlContainsNone)
            checks.push({
              criterion: 'url_contains_none',
              expected: urlContainsNone,
              observed: observedUrl,
              matched: urlContainsNone.every((value) => !observedUrl.includes(value)),
            });
          let observation:
            | {
                verificationVersion?: unknown;
                selectorExists?: unknown;
                visible?: unknown;
                textContains?: unknown;
                textSample?: unknown;
                textLength?: unknown;
                truncated?: unknown;
              }
            | undefined;
          if (selector || textContains || textContainsAny || textContainsNone) {
            observation = await selection.scope.evaluate(
              verifyStateObservationScript(
                selector,
                textContains,
                Math.min(positiveNumber(input.args.max_chars, 12_000), 100_000),
              ),
            );
            if (observation?.verificationVersion !== 1) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_VERIFY_STATE_UNAVAILABLE',
                'Browser state observation returned an unsupported result.',
                { retryable: true },
              );
            }
          }
          if (selector) {
            checks.push({
              criterion: 'selector_exists',
              expected: true,
              observed: observation?.selectorExists === true,
              matched: observation?.selectorExists === true,
              selector,
            });
            if (requireVisible) {
              checks.push({
                criterion: 'selector_visible',
                expected: true,
                observed: observation?.visible === true,
                matched: observation?.visible === true,
                selector,
              });
            }
          }
          if (textContains) {
            checks.push({
              criterion: 'text_contains',
              expected: textContains,
              observed: observation?.textSample,
              matched: observation?.textContains === true,
              textLength: observation?.textLength,
              truncated: observation?.truncated,
              ...(selector ? { selector } : {}),
            });
          }
          const textSample = typeof observation?.textSample === 'string' ? observation.textSample : '';
          if (textContainsAny)
            checks.push({
              criterion: 'text_contains_any',
              expected: textContainsAny,
              observed: textSample,
              matched: textContainsAny.some((value) => textSample.includes(value)),
              textLength: observation?.textLength,
              truncated: observation?.truncated,
            });
          if (textContainsNone)
            checks.push({
              criterion: 'text_contains_none',
              expected: textContainsNone,
              observed: textSample,
              matched: textContainsNone.every((value) => !textSample.includes(value)),
              textLength: observation?.textLength,
              truncated: observation?.truncated,
            });
          return {
            provider: browserResultProvider(connection.provider),
            sessionId: target.sessionId,
            url: target.url,
            observedUrl,
            ...(selection.frame ? { frame: selection.frame } : {}),
            matched: checks.every((check) => check.matched === true),
            checks,
            browserConnection: connection,
          };
        },
        { requireExistingResource: true },
      );
    }
    case 'screenshot': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const file = screenshotFilePath(input.repoRoot, 'screenshot', target.sessionId, target.url);
      const selector = stringValue(input.args.selector);
      const screenshot = await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          let bytes: number;
          if (selector && page.locator) {
            bytes = (await page.locator(selector).screenshot({ path: file })).length;
          } else {
            bytes = (await page.screenshot({ path: file, fullPage: input.args.full_page === true })).length;
          }
          return {
            url: normalizedUrl(page.url()),
            title: await page.title(),
            path: file,
            relativePath: relative(input.repoRoot, file),
            bytes,
            fullPage: input.args.full_page === true,
            selector,
            browserConnection: connection,
          };
        },
      );
      return { provider: browserResultProvider(screenshot.browserConnection.provider), screenshot };
    }
    case 'extract_links':
    case 'extract_tables':
    case 'extract_forms':
    case 'snapshot_interactive': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const limit = Math.min(positiveNumber(input.args.limit, 50), 200);
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          const script =
            input.actionId === 'extract_links'
              ? EXTRACTION_SCRIPTS.links(limit)
              : input.actionId === 'extract_tables'
                ? EXTRACTION_SCRIPTS.tables(limit)
                : input.actionId === 'extract_forms'
                  ? EXTRACTION_SCRIPTS.forms(limit)
                  : EXTRACTION_SCRIPTS.interactive(limit);
          const selection =
            input.actionId === 'snapshot_interactive'
              ? resolveBrowserEvaluationScope(page, input.args, connection)
              : ({ scope: page } as BrowserFrameSelection);
          const evaluated = await selection.scope.evaluate<unknown>(script);
          const grounded =
            input.actionId === 'snapshot_interactive' &&
            evaluated &&
            typeof evaluated === 'object' &&
            !Array.isArray(evaluated)
              ? (evaluated as { geometryVersion?: unknown; viewport?: unknown; elements?: unknown })
              : undefined;
          let data = grounded && Array.isArray(grounded.elements) ? grounded.elements : evaluated;
          let viewport = grounded?.viewport;
          let frameViewport: unknown;
          let frameOffset: { x: number; y: number; width: number; height: number } | undefined;
          if (grounded?.geometryVersion === 1 && selection.frame && Array.isArray(grounded.elements)) {
            frameOffset = await resolveFrameViewportOffset(page, selection);
            if (!frameOffset) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_FRAME_GEOMETRY_UNAVAILABLE',
                'Frame geometry offset was not available.',
                { retryable: true },
              );
            }
            const topMetrics = await page.evaluate<{ viewportMetricsVersion?: unknown; viewport?: unknown }>(
              VIEWPORT_METRICS_SCRIPT,
            );
            if (topMetrics?.viewportMetricsVersion !== 1 || !topMetrics.viewport) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_FRAME_GEOMETRY_UNAVAILABLE',
                'Top-level viewport metrics were not available for frame grounding.',
                { retryable: true },
              );
            }
            frameViewport = grounded.viewport;
            viewport = topMetrics.viewport;
            data = translateFrameGroundingElements(grounded.elements, frameOffset, topMetrics.viewport);
          }
          return {
            provider: browserResultProvider(connection.provider),
            sessionId: target.sessionId,
            url: target.url,
            actionId: input.actionId,
            data,
            ...(selection.frame ? { frame: selection.frame } : {}),
            ...(grounded?.geometryVersion === 1 ? { geometryVersion: 1, viewport } : {}),
            ...(selection.frame && frameOffset
              ? { coordinateSpace: 'main_viewport_css', frameViewport, frameOffset }
              : {}),
            browserConnection: connection,
          };
        },
        { persistSession: true },
      );
    }
    case 'get_console_errors':
    case 'get_failed_requests': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (_page, diagnostics, connection) => {
          if (connection.provider === 'macos-apple-events') {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_DIAGNOSTICS_UNAVAILABLE',
              'Console and failed-request diagnostics require a Playwright/CDP-controlled page; native Apple Events sessions do not expose browser diagnostic events.',
              {
                retryable: false,
                details: { provider: connection.provider, actionId: input.actionId, sessionId: target.sessionId },
              },
            );
          }
          return {
            provider: browserResultProvider(connection.provider),
            sessionId: target.sessionId,
            url: target.url,
            navigation: diagnostics.navigation,
            browserConnection: connection,
            ...(input.actionId === 'get_console_errors'
              ? { consoleErrors: diagnostics.consoleErrors.slice(0, 50) }
              : { failedRequests: diagnostics.failedRequests.slice(0, 50) }),
          };
        },
        { persistSession: true },
      );
    }
    default:
      return undefined;
  }
}
