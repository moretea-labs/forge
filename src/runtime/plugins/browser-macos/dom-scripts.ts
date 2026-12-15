export function serializeEvaluation(expression: string | ((...args: unknown[]) => unknown), arg?: unknown): string {
  const source =
    typeof expression === 'string'
      ? expression
      : `(${expression.toString()})(${arg === undefined ? 'undefined' : JSON.stringify(arg)})`;
  return `(() => {
    try {
      const value = (${source});
      const page = { url: String(document.location.href || ''), title: String(document.title || '') };
      return JSON.stringify({ ok: true, value: value === undefined ? { __forgeUndefined: true } : value, page });
    } catch (error) {
      return JSON.stringify({ ok: false, error: String(error && (error.stack || error.message) || error) });
    }
  })()`;
}

export function selectorSource(selector: string, body: string): string {
  return `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw new Error(${JSON.stringify(`Selector not found: ${selector}`)});
    ${body}
  })()`;
}

export function clickSource(selector: string): string {
  return selectorSource(
    selector,
    `
    if (element instanceof HTMLOptionElement) {
      const selectElement = element.closest('select');
      if (!(selectElement instanceof HTMLSelectElement)) throw new Error('Option is not attached to a select.');
      if (element.disabled || selectElement.disabled) throw new Error('Option is disabled.');
      if (!selectElement.multiple) {
        const valueSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
        if (valueSetter) valueSetter.call(selectElement, element.value);
        else selectElement.value = element.value;
      } else {
        element.selected = true;
      }
      selectElement.dispatchEvent(new Event('input', { bubbles: true }));
      selectElement.dispatchEvent(new Event('change', { bubbles: true }));
      if (!Array.from(selectElement.selectedOptions).includes(element)) throw new Error('Option selection did not persist.');
      return true;
    }
    if (typeof element.click !== "function") throw new Error("Element is not clickable.");
    const rect = typeof element.getBoundingClientRect === 'function' ? element.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    const clientX = Number(rect.left || 0) + Number(rect.width || 0) / 2;
    const clientY = Number(rect.top || 0) + Number(rect.height || 0) / 2;
    const mouseInit = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, buttons: 1, clientX, clientY };
    if (typeof PointerEvent === 'function') {
      element.dispatchEvent(new PointerEvent('pointerdown', { ...mouseInit, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    }
    element.dispatchEvent(new MouseEvent('mousedown', mouseInit));
    if (typeof element.focus === 'function') element.focus();
    if (typeof PointerEvent === 'function') {
      element.dispatchEvent(new PointerEvent('pointerup', { ...mouseInit, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    }
    element.dispatchEvent(new MouseEvent('mouseup', { ...mouseInit, buttons: 0 }));
    element.click();
    return true;
  `,
  );
}

export function fillSource(selector: string, value: string): string {
  return selectorSource(
    selector,
    `
    if ('value' in element) {
      const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      if (setter) setter.call(element, ${JSON.stringify(value)}); else element.value = ${JSON.stringify(value)};
    } else if (element.isContentEditable) {
      element.focus();
      const selection = window.getSelection();
      if (!selection) throw new Error('Contenteditable selection unavailable.');
      const range = document.createRange();
      range.selectNodeContents(element); selection.removeAllRanges(); selection.addRange(range);
      if (!document.execCommand('insertText', false, ${JSON.stringify(value)})) throw new Error('Contenteditable insertion rejected.');
      return true;
    } else throw new Error('Element does not accept text input.');
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  `,
  );
}

export function keyEventSource(selector: string | undefined, keySpec: string): string {
  const parts = keySpec.split('+').filter(Boolean);
  const key = parts.at(-1) ?? keySpec;
  const modifiers = new Set(parts.slice(0, -1).map((entry) => entry.toLowerCase()));
  const target = selector
    ? `document.querySelector(${JSON.stringify(selector)})`
    : 'document.activeElement || document.body';
  return `(() => {
    const element = ${target};
    if (!element) throw new Error(${JSON.stringify(selector ? `Selector not found: ${selector}` : 'No active element.')});
    if (typeof element.focus === 'function') element.focus();
    const init = {
      key: ${JSON.stringify(key)},
      code: ${JSON.stringify(key.length === 1 ? `Key${key.toUpperCase()}` : key)},
      bubbles: true,
      cancelable: true,
      metaKey: ${modifiers.has('meta') || modifiers.has('cmd') || modifiers.has('command')},
      ctrlKey: ${modifiers.has('control') || modifiers.has('ctrl')},
      altKey: ${modifiers.has('alt') || modifiers.has('option')},
      shiftKey: ${modifiers.has('shift')}
    };
    element.dispatchEvent(new KeyboardEvent('keydown', init));
    element.dispatchEvent(new KeyboardEvent('keypress', init));
    if (${JSON.stringify(key)} === 'Enter') {
      const form = element.form || (typeof element.closest === 'function' ? element.closest('form') : null);
      if (form && typeof form.requestSubmit === 'function') form.requestSubmit();
      else if (typeof element.click === 'function' && /^(BUTTON|A)$/.test(element.tagName || '')) element.click();
    }
    element.dispatchEvent(new KeyboardEvent('keyup', init));
    return true;
  })()`;
}

export function nativeDomLoadStateSatisfied(
  state: string,
  readyState: string,
  currentUrl: string,
  requireHttpUrl: boolean,
): boolean {
  if (requireHttpUrl && !/^https?:\/\//i.test(currentUrl ?? '')) return false;
  return state === 'load' || state === 'networkidle'
    ? readyState === 'complete'
    : readyState === 'interactive' || readyState === 'complete';
}
