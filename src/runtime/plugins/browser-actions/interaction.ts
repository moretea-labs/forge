import { AssistantPluginError } from '../errors';
import { browserExplicitPostActionWaitMs, browserNativeForegroundVerificationWaitMs } from '../browser-runtime';
import { openShadowSelectorParts, selectorRepairHint, selectorUnavailableInTime } from '../browser-dom-scripts';
import {
  DEFAULT_TIMEOUT_MS,
  positiveNumber,
  requiredString,
  stringValue,
  waitForSelectorState,
  type WaitForSelectorState,
} from '../browser-config-policy';
import type { BrowserActionContext, PageLike } from './types';

export async function handleInteractionAction(ctx: BrowserActionContext): Promise<Record<string, unknown> | undefined> {
  const { input, current } = ctx;
  const {
    delay,
    establishAuthoritativeNativeForeground,
    finalizeInteractiveAction,
    resolveActionTarget,
    resolveBrowserEvaluationScope,
    withPage,
  } = ctx.deps;
  switch (input.actionId) {
    case 'activate_page': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          if (connection.provider === 'macos-apple-events') {
            await establishAuthoritativeNativeForeground(
              input,
              page,
              connection,
              target,
              browserNativeForegroundVerificationWaitMs(input.args.post_action_wait_ms),
            );
          } else {
            if (!page.bringToFront) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_ACTIVATION_UNSUPPORTED',
                'The selected browser provider cannot bring the saved page to the foreground.',
                { retryable: false },
              );
            }
            await page.bringToFront();
            await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
          }
          return finalizeInteractiveAction(
            input.repoRoot,
            current,
            page,
            target,
            connection,
            'activate_page',
            'Activated the exact saved browser page in authoritative foreground state.',
            {},
          );
        },
      );
    }
    case 'click_text': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const text = requiredString(input.args.text, 'text');
      if (text.length > 200) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'text must be 200 characters or fewer.', {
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
          const scope = selection.frameHandle ?? page;
          const clicked = await scope.evaluate(
            (payload) => {
              const args = payload as { text: string };
              const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
              const roots: Array<Document | ShadowRoot> = [document];
              const candidates: HTMLElement[] = [];
              for (let index = 0; index < roots.length; index += 1) {
                const root = roots[index];
                candidates.push(...Array.from(root.querySelectorAll<HTMLElement>('button,[role=button],a,div,span')));
                for (const host of Array.from(root.querySelectorAll<HTMLElement>('*'))) {
                  if (host.shadowRoot) roots.push(host.shadowRoot);
                }
              }
              const matches = candidates
                .filter((element) => normalize(element.innerText || element.textContent || '') === args.text)
                .filter((element) => {
                  const style = getComputedStyle(element);
                  const rect = element.getBoundingClientRect();
                  return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
                })
                .sort((left, right) => {
                  const childDelta = left.children.length - right.children.length;
                  if (childDelta !== 0) return childDelta;
                  const leftRect = left.getBoundingClientRect();
                  const rightRect = right.getBoundingClientRect();
                  return leftRect.width * leftRect.height - rightRect.width * rightRect.height;
                });
              const element = matches[0];
              if (!element) throw new Error(`visible exact text not found: ${args.text}`);
              element.click();
              return {
                tag: element.tagName.toLowerCase(),
                className: element.className || '',
                text: normalize(element.innerText || element.textContent || ''),
              };
            },
            { text },
          );
          await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
          return finalizeInteractiveAction(
            input.repoRoot,
            current,
            page,
            target,
            connection,
            'click_text',
            `Clicked exact visible text ${text}.`,
            { text, clicked },
          );
        },
      );
    }
    case 'click':
    case 'double_click':
    case 'hover':
    case 'focus':
    case 'check':
    case 'uncheck': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const selector = requiredString(input.args.selector, 'selector');
      const timeoutMs = positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
      try {
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            const selection = resolveBrowserEvaluationScope(page, input.args, connection);
            const scope = selection.frameHandle ?? page;
            if (input.actionId === 'click' && openShadowSelectorParts(selector).length > 1) {
              const parts = openShadowSelectorParts(selector);
              await scope.evaluate(
                (payload) => {
                  const args = payload as { parts: string[] };
                  let root: Document | ShadowRoot = document;
                  for (let index = 0; index < args.parts.length - 1; index += 1) {
                    const host: Element | null = root.querySelector(args.parts[index]);
                    if (!host || !host.shadowRoot)
                      throw new Error(`Open shadow root not found for selector segment: ${args.parts[index]}`);
                    root = host.shadowRoot;
                  }
                  const element = root.querySelector(args.parts[args.parts.length - 1]) as HTMLElement | null;
                  if (!element || typeof element.click !== 'function')
                    throw new Error('Shadow selector did not resolve to a clickable element.');
                  element.click();
                  return true;
                },
                { parts },
              );
            } else if (input.actionId === 'click') {
              if (!scope.click) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_FRAME_SCOPE_UNAVAILABLE',
                  'The selected browser frame does not support click.',
                  { retryable: false },
                );
              }
              await scope.click(selector, { timeout: timeoutMs });
            } else if (input.actionId === 'double_click') {
              if (scope.dblclick) await scope.dblclick(selector, { timeout: timeoutMs });
              else if (scope.click)
                await scope.click(selector, { timeout: timeoutMs, clickCount: 2 } as Record<string, unknown>);
            } else if (input.actionId === 'hover') {
              if (scope.hover) await scope.hover(selector, { timeout: timeoutMs });
            } else if (input.actionId === 'focus') {
              if (scope.focus) await scope.focus(selector, { timeout: timeoutMs });
            } else if (input.actionId === 'check') {
              if (scope.check) await scope.check(selector, { timeout: timeoutMs });
              else if (scope.click) await scope.click(selector, { timeout: timeoutMs });
            } else if (input.actionId === 'uncheck') {
              if (scope.uncheck) await scope.uncheck(selector, { timeout: timeoutMs });
              else if (scope.click) await scope.click(selector, { timeout: timeoutMs });
            }
            await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
            const summary =
              input.actionId === 'click'
                ? `Clicked ${selector}.`
                : input.actionId === 'double_click'
                  ? `Double-clicked ${selector}.`
                  : input.actionId === 'hover'
                    ? `Hovered ${selector}.`
                    : input.actionId === 'focus'
                      ? `Focused ${selector}.`
                      : input.actionId === 'check'
                        ? `Checked ${selector}.`
                        : `Unchecked ${selector}.`;
            return finalizeInteractiveAction(
              input.repoRoot,
              current,
              page,
              target,
              connection,
              input.actionId,
              summary,
              { selector },
            );
          },
        );
      } catch (error) {
        // Typed provider failures such as BROWSER_AUTOMATION_MUTATION_OUTCOME_UNKNOWN
        // already carry the mutation-replay authority. Re-wrapping them as retryable
        // PLUGIN_ACTION_FAILED invited blind replay of an unknown-outcome mutation.
        if (error instanceof AssistantPluginError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new AssistantPluginError(
          selectorUnavailableInTime(message) ? 'PLUGIN_BROWSER_SELECTOR_UNAVAILABLE' : 'PLUGIN_ACTION_FAILED',
          message,
          {
            retryable: true,
            details: { selector, repairHint: selectorRepairHint(selector, message) },
          },
        );
      }
    }
    case 'type':
    case 'fill': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const selector = requiredString(input.args.selector, 'selector');
      const text = requiredString(input.args.text, 'text');
      const timeoutMs = positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          const selection = resolveBrowserEvaluationScope(page, input.args, connection);
          const scope = selection.frameHandle ?? page;
          if (input.actionId === 'fill' || !scope.type) {
            if (!scope.fill) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_FRAME_SCOPE_UNAVAILABLE',
                'The selected browser frame does not support fill.',
                { retryable: false },
              );
            }
            await scope.fill(selector, text, { timeout: timeoutMs });
          } else {
            await scope.type(selector, text, { timeout: timeoutMs });
          }
          await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
          return finalizeInteractiveAction(
            input.repoRoot,
            current,
            page,
            target,
            connection,
            input.actionId,
            `${input.actionId} ${selector} with ${text.length} characters.`,
            {
              selector,
              textLength: text.length,
            },
          );
        },
      );
    }
    case 'select_option': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      const selector = requiredString(input.args.selector, 'selector');
      const values = Array.isArray(input.args.values) ? input.args.values.map(String) : [];
      if (values.length === 0)
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'values is required.', { retryable: false });
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          if (!page.selectOption) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_SELECT_OPTION_UNAVAILABLE',
              'The active browser provider cannot select options safely.',
              { retryable: false },
            );
          }
          const selectedValues = await page.selectOption(selector, values, {
            timeout: positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
          });
          if (!Array.isArray(selectedValues) || selectedValues.length === 0) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_SELECT_OPTION_FAILED',
              'The browser provider did not retain any requested option selection.',
              { retryable: true, details: { selector, requestedCount: values.length } },
            );
          }
          await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
          return finalizeInteractiveAction(
            input.repoRoot,
            current,
            page,
            target,
            connection,
            'select_option',
            `Selected ${values.length} option(s) on ${selector}.`,
            { selector, values, selectedValues },
          );
        },
      );
    }
    case 'run_steps': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      // No implicit tab adoption or creation: a batch acts only on a saved,
      // exact session. Validate the entire sequence before any effect.
      if (!stringValue(input.args.session_id) || !target.existingSession) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_BATCH_SESSION_REQUIRED',
          'run_steps requires an existing exact Browser session_id.',
          { retryable: false },
        );
      }
      const rawSteps = input.args.steps;
      if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > 8) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'run_steps requires 1–8 bounded steps.', {
          retryable: false,
        });
      }
      type StepAction = 'fill' | 'click' | 'press' | 'wait_for_selector';
      const steps: Array<{
        action: StepAction;
        selector: string;
        text?: string;
        key?: string;
        state?: WaitForSelectorState;
        timeoutMs: number;
      }> = [];
      let totalTextLength = 0;
      for (const [index, raw] of rawSteps.entries()) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `Invalid browser step ${index}.`, {
            retryable: false,
          });
        }
        const step = raw as Record<string, unknown>;
        const action = step.action;
        const allowed: readonly string[] =
          action === 'fill'
            ? ['action', 'selector', 'text', 'timeout_ms']
            : action === 'press'
              ? ['action', 'selector', 'key', 'timeout_ms']
              : action === 'wait_for_selector'
                ? ['action', 'selector', 'state', 'timeout_ms']
                : ['action', 'selector', 'timeout_ms'];
        if (
          !['fill', 'click', 'press', 'wait_for_selector'].includes(String(action)) ||
          Object.keys(step).some((key) => !allowed.includes(key)) ||
          typeof step.selector !== 'string' ||
          !step.selector.trim() ||
          step.selector.length > 1000 ||
          (step.timeout_ms !== undefined &&
            (typeof step.timeout_ms !== 'number' ||
              !Number.isFinite(step.timeout_ms) ||
              step.timeout_ms < 100 ||
              step.timeout_ms > 8000)) ||
          (action === 'fill' && (typeof step.text !== 'string' || !step.text || step.text.length > 10000)) ||
          (action === 'press' && (typeof step.key !== 'string' || !step.key.trim() || step.key.length > 100)) ||
          (action === 'wait_for_selector' &&
            step.state !== undefined &&
            !['visible', 'hidden', 'attached', 'detached'].includes(String(step.state)))
        ) {
          throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `Invalid browser step ${index} arguments.`, {
            retryable: false,
          });
        }
        if (action === 'fill') totalTextLength += (step.text as string).length;
        if (totalTextLength > 20000) {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            'Browser batch text exceeds 20000 characters.',
            { retryable: false },
          );
        }
        steps.push({
          action: action as StepAction,
          selector: (step.selector as string).trim(),
          ...(action === 'fill' ? { text: step.text as string } : {}),
          ...(action === 'press' ? { key: (step.key as string).trim() } : {}),
          ...(action === 'wait_for_selector' ? { state: waitForSelectorState(step.state) } : {}),
          timeoutMs: typeof step.timeout_ms === 'number' ? step.timeout_ms : 5000,
        });
      }
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          const completed: Array<{ index: number; action: StepAction; selector: string; durationMs: number }> = [];
          let providerBatchCount = 0;
          let providerBatchStepCount = 0;
          let providerBatchDurationMs = 0;
          for (let index = 0; index < steps.length; ) {
            const step = steps[index]!;
            if (step.action !== 'wait_for_selector' && page.runMutationSteps) {
              const batch: Array<{
                index: number;
                action: 'fill' | 'click' | 'press';
                selector: string;
                text?: string;
                key?: string;
              }> = [];
              let nextIndex = index;
              while (nextIndex < steps.length && steps[nextIndex]!.action !== 'wait_for_selector') {
                const mutation = steps[nextIndex]!;
                batch.push({
                  index: nextIndex,
                  action: mutation.action as 'fill' | 'click' | 'press',
                  selector: mutation.selector,
                  ...(mutation.text !== undefined ? { text: mutation.text } : {}),
                  ...(mutation.key !== undefined ? { key: mutation.key } : {}),
                });
                nextIndex += 1;
              }
              if (batch.length > 1) {
                const startedAt = performance.now();
                let result: Awaited<ReturnType<NonNullable<PageLike['runMutationSteps']>>>;
                try {
                  result = await page.runMutationSteps(batch);
                } catch {
                  throw new AssistantPluginError(
                    'PLUGIN_BROWSER_MUTATION_OUTCOME_UNKNOWN',
                    `Browser mutation batch outcome is unknown from step ${index}; reconcile the exact session before any retry.`,
                    {
                      retryable: false,
                      effectOutcome: 'outcome_unknown',
                      details: {
                        actionId: 'run_steps',
                        batchStartIndex: index,
                        completedSteps: completed.length,
                        providerBatchSteps: batch.length,
                        batchOutcome: 'unknown',
                      },
                    },
                  );
                }
                providerBatchDurationMs += performance.now() - startedAt;
                providerBatchCount += 1;
                providerBatchStepCount += batch.length;
                completed.push(...result.completed);
                if (result.failure) {
                  throw new AssistantPluginError(
                    'PLUGIN_BROWSER_MUTATION_OUTCOME_UNKNOWN',
                    `Browser batch stopped at step ${result.failure.index}; reconcile the exact session before any retry.`,
                    {
                      retryable: false,
                      effectOutcome: 'outcome_unknown',
                      details: {
                        actionId: 'run_steps',
                        failedIndex: result.failure.index,
                        completedSteps: completed.length,
                        stepAction: result.failure.action,
                        providerBatchSteps: batch.length,
                        batchOutcome: 'step_failed',
                      },
                    },
                  );
                }
                if (result.completed.length !== batch.length) {
                  throw new AssistantPluginError(
                    'PLUGIN_BROWSER_MUTATION_OUTCOME_UNKNOWN',
                    `Browser mutation batch returned an incomplete result from step ${index}; reconcile the exact session before any retry.`,
                    {
                      retryable: false,
                      effectOutcome: 'outcome_unknown',
                      details: {
                        actionId: 'run_steps',
                        batchStartIndex: index,
                        completedSteps: completed.length,
                        providerBatchSteps: batch.length,
                        batchOutcome: 'incomplete',
                      },
                    },
                  );
                }
                index = nextIndex;
                continue;
              }
            }
            const startedAt = performance.now();
            try {
              if (step.action === 'fill') await page.fill(step.selector, step.text!, { timeout: step.timeoutMs });
              else if (step.action === 'click') await page.click(step.selector, { timeout: step.timeoutMs });
              else if (step.action === 'press') await page.press(step.selector, step.key!, { timeout: step.timeoutMs });
              else await page.waitForSelector(step.selector, { state: step.state, timeout: step.timeoutMs });
            } catch {
              // The failing step itself may have taken effect. Never continue,
              // replay this batch, or expose typed field contents in errors.
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_MUTATION_OUTCOME_UNKNOWN',
                `Browser batch stopped at step ${index}; reconcile the exact session before any retry.`,
                {
                  retryable: false,
                  effectOutcome: 'outcome_unknown',
                  details: {
                    actionId: 'run_steps',
                    failedIndex: index,
                    completedSteps: completed.length,
                    stepAction: step.action,
                  },
                },
              );
            }
            completed.push({
              index,
              action: step.action,
              selector: step.selector,
              durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
            });
            index += 1;
          }
          await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
          return finalizeInteractiveAction(
            input.repoRoot,
            current,
            page,
            target,
            connection,
            'run_steps',
            `Completed ${completed.length} bounded browser steps.`,
            {
              completedSteps: completed.length,
              steps: completed,
              ...(providerBatchCount > 0
                ? {
                    providerBatchCount,
                    providerBatchStepCount,
                    providerBatchDurationMs: Math.round(providerBatchDurationMs * 10) / 10,
                  }
                : {}),
            },
          );
        },
        { requireExistingResource: true },
      );
    }
    default:
      return undefined;
  }
}
