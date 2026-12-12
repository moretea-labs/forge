/**
 * Browser DOM extraction scripts, shadow-root selector builders, viewport/frame
 * coordinate grounding translation, and post-action DOM verification helpers.
 *
 * Extracted from plugins/browser-adapter.ts so deterministic DOM script and
 * geometry logic stays decoupled from Playwright/CDP/native session orchestration.
 */
import { AssistantPluginError } from './errors';

export function truncateText(value: string, maxChars: number): Record<string, unknown> {
  const clean = value
    .replace(/[\t\r ]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return {
    text: clean.slice(0, maxChars),
    truncated: clean.length > maxChars,
    charCount: clean.length,
  };
}

export function openShadowSelectorParts(selector: string): string[] {
  return selector
    .split(/\s*>>>\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function openShadowSelectorExpression(selector: string, all = false): string {
  const parts = openShadowSelectorParts(selector);
  if (parts.length <= 1) {
    return all
      ? `Array.from(document.querySelectorAll(${JSON.stringify(selector)}))`
      : `document.querySelector(${JSON.stringify(selector)})`;
  }
  return `(() => {
    const parts = ${JSON.stringify(parts)};
    let root = document;
    for (let index = 0; index < parts.length - 1; index += 1) {
      const host = root.querySelector(parts[index]);
      if (!host || !host.shadowRoot) return ${all ? '[]' : 'null'};
      root = host.shadowRoot;
    }
    return ${all ? 'Array.from(root.querySelectorAll(parts[parts.length - 1]))' : 'root.querySelector(parts[parts.length - 1])'};
  })()`;
}

export function scriptText(selector?: string): string {
  if (!selector) {
    return 'document.body ? document.body.innerText : (document.documentElement ? document.documentElement.textContent : "")';
  }
  return `(() => { const el = ${openShadowSelectorExpression(selector)}; return el ? (el.innerText || el.textContent || '') : ''; })()`;
}

const STABLE_SELECTOR_HELPERS = `
    const forgeUnique = (selector) => {
      try { return document.querySelectorAll(selector).length === 1; } catch { return false; }
    };
    const forgeAttributeSelector = (el, attribute) => {
      const value = el.getAttribute(attribute);
      if (!value) return '';
      const tag = el.tagName.toLowerCase();
      const attr = '[' + attribute + '=' + JSON.stringify(value) + ']';
      if (forgeUnique(attr)) return attr;
      const tagged = tag + attr;
      return forgeUnique(tagged) ? tagged : '';
    };
    const forgeDirectSelector = (el) => {
      for (const attribute of ['data-testid', 'data-test', 'data-qa', 'data-thread-id', 'data-legacy-thread-id', 'data-legacy-message-id']) {
        const candidate = forgeAttributeSelector(el, attribute);
        if (candidate) return candidate;
      }
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role');
      const ariaLabel = el.getAttribute('aria-label');
      if (role && ariaLabel) {
        const candidate = tag + '[role=' + JSON.stringify(role) + '][aria-label=' + JSON.stringify(ariaLabel) + ']';
        if (forgeUnique(candidate)) return candidate;
      }
      const name = forgeAttributeSelector(el, 'name');
      if (name) return name;
      if (el.id && !/^:/.test(el.id) && !/^elptr_/.test(el.id)) {
        const candidate = '#' + CSS.escape(el.id);
        if (forgeUnique(candidate)) return candidate;
      }
      if (ariaLabel) {
        const candidate = tag + '[aria-label=' + JSON.stringify(ariaLabel) + ']';
        if (forgeUnique(candidate)) return candidate;
      }
      return '';
    };
    const forgeDescendantSelector = (el) => {
      const descendants = Array.from(el.querySelectorAll('[data-testid],[data-test],[data-qa],[data-thread-id],[data-legacy-thread-id],[data-legacy-message-id]')).slice(0, 12);
      for (const descendant of descendants) {
        const inner = forgeDirectSelector(descendant);
        if (!inner) continue;
        const role = el.getAttribute('role');
        const base = el.tagName.toLowerCase() + (role ? '[role=' + JSON.stringify(role) + ']' : '');
        const candidate = base + ':has(' + inner + ')';
        if (forgeUnique(candidate)) return candidate;
      }
      return '';
    };
    const forgeStructuralSelector = (el) => {
      let current = el;
      const tail = [];
      for (let depth = 0; current && current.nodeType === 1 && depth < 8; depth += 1) {
        const direct = forgeDirectSelector(current);
        if (direct) {
          const candidate = tail.length ? direct + ' > ' + tail.join(' > ') : direct;
          if (forgeUnique(candidate)) return candidate;
        }
        const tag = current.tagName.toLowerCase();
        let siblingIndex = 1;
        let sibling = current.previousElementSibling;
        while (sibling) {
          if (sibling.tagName === current.tagName) siblingIndex += 1;
          sibling = sibling.previousElementSibling;
        }
        tail.unshift(tag + ':nth-of-type(' + siblingIndex + ')');
        const candidate = tail.join(' > ');
        if (forgeUnique(candidate)) return candidate;
        current = current.parentElement;
      }
      return tail.join(' > ');
    };
    const forgeSelectorHint = (el) => forgeDirectSelector(el) || forgeDescendantSelector(el) || forgeStructuralSelector(el);
`;

export const EXTRACTION_SCRIPTS = {
  query: (selector: string, limit: number, fromEnd = false) => `(() => {
    ${STABLE_SELECTOR_HELPERS}
    const allNodes = ${openShadowSelectorExpression(selector, true)};
    const nodes = ${fromEnd ? `allNodes.slice(-${limit})` : `allNodes.slice(0, ${limit})`};
    return nodes.map((el) => {
      const role = el.getAttribute('role');
      const text = (el.innerText || el.textContent || '').trim().slice(0, 120);
      return { tag: el.tagName.toLowerCase(), text, href: el.getAttribute('href'), name: el.getAttribute('name'), id: el.id || undefined, role, selectorHint: forgeSelectorHint(el) };
    });
  })()`,
  attribute: (selector: string, attribute: string) => `(() => {
    const el = ${openShadowSelectorExpression(selector)};
    return el ? el.getAttribute(${JSON.stringify(attribute)}) : null;
  })()`,
  html: (selector?: string) =>
    selector
      ? `(() => { const el = ${openShadowSelectorExpression(selector)}; return el ? el.outerHTML : ''; })()`
      : 'document.documentElement ? document.documentElement.outerHTML : ""',
  links: (limit: number) => `(() => {
    ${STABLE_SELECTOR_HELPERS}
    return Array.from(document.querySelectorAll('a[href]')).slice(0, ${limit}).map((a) => ({
      href: a.href, text: (a.innerText || a.textContent || '').trim().slice(0, 120), selectorHint: forgeSelectorHint(a)
    }));
  })()`,
  tables: (
    limit: number,
  ) => `(() => Array.from(document.querySelectorAll('table')).slice(0, ${limit}).map((table, tableIndex) => ({
    index: tableIndex,
    headers: Array.from(table.querySelectorAll('th')).map((th) => (th.innerText || '').trim().slice(0, 80)),
    rows: Array.from(table.querySelectorAll('tr')).slice(0, 50).map((tr) => Array.from(tr.querySelectorAll('td,th')).map((cell) => (cell.innerText || '').trim().slice(0, 80)))
  })))()`,
  forms: (limit: number) => `(() => {
    ${STABLE_SELECTOR_HELPERS}
    return Array.from(document.querySelectorAll('form')).slice(0, ${limit}).map((form, index) => ({
      index,
      action: form.getAttribute('action') || '',
      method: (form.getAttribute('method') || 'get').toLowerCase(),
      fields: Array.from(form.querySelectorAll('input,select,textarea,button')).slice(0, 40).map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || undefined,
        name: el.getAttribute('name') || undefined,
        id: el.id || undefined,
        selectorHint: forgeSelectorHint(el)
      }))
    }));
  })()`,
  interactive: (limit: number) => `(() => {
    ${STABLE_SELECTOR_HELPERS}
    const viewport = {
      width: Number(window.innerWidth || document.documentElement?.clientWidth || 0),
      height: Number(window.innerHeight || document.documentElement?.clientHeight || 0),
      scrollX: Number(window.scrollX || window.pageXOffset || 0),
      scrollY: Number(window.scrollY || window.pageYOffset || 0),
      devicePixelRatio: Number(window.devicePixelRatio || 1),
    };
    const elements = Array.from(document.querySelectorAll('a,button,input,select,textarea,[contenteditable="true"],[role="button"],[role="link"],[role="textbox"]')).slice(0, ${limit}).map((el) => {
      const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('value') || el.textContent || '').trim().slice(0, 100);
      const rect = el.getBoundingClientRect();
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : undefined;
      const width = Number(rect.width || 0);
      const height = Number(rect.height || 0);
      const left = Number(rect.left || 0);
      const top = Number(rect.top || 0);
      const right = Number(rect.right || (left + width));
      const bottom = Number(rect.bottom || (top + height));
      const visible = width > 0 && height > 0 && style?.display !== 'none' && style?.visibility !== 'hidden' && Number(style?.opacity ?? 1) !== 0;
      const inViewport = visible && right > 0 && bottom > 0 && left < viewport.width && top < viewport.height;
      const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
      const editable = !disabled && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable || el.getAttribute('role') === 'textbox');
      // Read-only UI quality evidence belongs to this existing DOM snapshot, not a
      // second browser provider or an automatic aesthetic pass/fail authority.
      const pixel = (raw) => {
        const value = Number.parseFloat(raw);
        return Number.isFinite(value) ? value : null;
      };
      const padding = {
        left: pixel(style?.paddingLeft) ?? 0, right: pixel(style?.paddingRight) ?? 0,
        top: pixel(style?.paddingTop) ?? 0, bottom: pixel(style?.paddingBottom) ?? 0,
      };
      const borderX = (pixel(style?.borderLeftWidth) ?? 0) + (pixel(style?.borderRightWidth) ?? 0);
      const label = el.labels && el.labels.length ? el.labels[0] : null;
      const labelBounds = label?.getBoundingClientRect();
      const labelCenterDeltaY = labelBounds
        ? Number(labelBounds.top + labelBounds.height / 2 - (top + height / 2))
        : null;
      const horizontalOverflow = Number(el.scrollWidth || 0) > Number(el.clientWidth || 0) + 1;
      const verticalOverflow = Number(el.scrollHeight || 0) > Number(el.clientHeight || 0) + 1;
      const isSelect = el.tagName === 'SELECT';
      let select;
      const review = [];
      if (isSelect) {
        const caretRightInset = pixel(style?.getPropertyValue('--select-arrow-offset'));
        const caretSize = pixel(style?.getPropertyValue('--select-arrow-size'));
        const extraTextClearance = caretRightInset !== null && caretSize !== null
          ? padding.right - caretRightInset - caretSize : null;
        const selectedText = String(el.selectedOptions?.[0]?.textContent || '').trim();
        let measuredTextWidth = null;
        if (selectedText && style?.font) {
          try {
            const canvas = document.createElement('canvas');
            const context = canvas.getContext('2d');
            if (context) {
              context.font = style.font;
              measuredTextWidth = Number(context.measureText(selectedText).width);
            }
          } catch { /* No measurable text: preserve unknown, never assume fit. */ }
        }
        const textRoom = Math.max(0, width - padding.left - padding.right - borderX);
        const selectedTextFits = measuredTextWidth === null ? null : measuredTextWidth <= textRoom + 1;
        select = {
          appearance: style?.appearance || null,
          caretRightInset, caretSize, extraTextClearance,
          selectedTextWidth: measuredTextWidth, textRoom, selectedTextFits,
        };
        if (visible) {
          if (select.appearance !== 'none' || caretRightInset === null || caretSize === null) {
            review.push('select-caret-unmeasured');
          } else {
            if (caretRightInset < 12) review.push('select-caret-edge-inset');
            if (extraTextClearance < 8) review.push('select-caret-text-clearance');
          }
          if (selectedTextFits === false) review.push('selected-text-clipped');
        }
      }
      const parentStyle = el.parentElement && typeof getComputedStyle === 'function'
        ? getComputedStyle(el.parentElement) : null;
      const parentLayout = parentStyle ? {
        display: parentStyle.display || null, alignItems: parentStyle.alignItems || null,
        justifyContent: parentStyle.justifyContent || null,
        rowGap: pixel(parentStyle.rowGap), columnGap: pixel(parentStyle.columnGap),
      } : null;
      const layout = { padding, horizontalOverflow, verticalOverflow, labelCenterDeltaY, parentLayout, select, review };
      return {
        tag: el.tagName.toLowerCase(),
        text,
        type: el.getAttribute('type') || undefined,
        href: el.getAttribute('href') || undefined,
        role: el.getAttribute('role') || undefined,
        ariaLabel: el.getAttribute('aria-label') || undefined,
        selectorHint: forgeSelectorHint(el),
        bounds: { x: left, y: top, width, height, right, bottom },
        center: { x: left + width / 2, y: top + height / 2 },
        visible,
        inViewport,
        disabled,
        editable,
        layout,
      };
    });
    return { geometryVersion: 1, viewport, elements };
  })()`,
};

// The existing browser snapshot is the sole DOM layout observation path.
export function browserInteractiveSnapshotScript(limit: number): string {
  return EXTRACTION_SCRIPTS.interactive(limit);
}

export function selectorUnavailableInTime(errorMessage: string): boolean {
  return /timeout|timed out|waiting for selector|selector.*not found|not found.*selector/i.test(errorMessage);
}

export function selectorRepairHint(selector: string, errorMessage: string): string {
  if (/strict mode violation|resolved to \d+ elements/i.test(errorMessage)) {
    return `Selector "${selector}" matched multiple elements. Prefer a unique #id, [data-testid], or more specific path.`;
  }
  if (selectorUnavailableInTime(errorMessage)) {
    return `Selector "${selector}" was not found in time. Use snapshot_interactive or query_all to discover stable selectors, then retry.`;
  }
  return `Check selector "${selector}" against the current page structure.`;
}

export const VIEWPORT_METRICS_SCRIPT = `(() => ({
  viewportMetricsVersion: 1,
  viewport: {
    width: Number(window.innerWidth || document.documentElement?.clientWidth || 0),
    height: Number(window.innerHeight || document.documentElement?.clientHeight || 0),
    scrollX: Number(window.scrollX || window.pageXOffset || 0),
    scrollY: Number(window.scrollY || window.pageYOffset || 0),
    devicePixelRatio: Number(window.devicePixelRatio || 1),
  }
}))()`;

export function translateFrameGroundingElements(
  elements: unknown[],
  offset: { x: number; y: number },
  viewport: unknown,
): unknown[] {
  const viewportRecord =
    viewport && typeof viewport === 'object' && !Array.isArray(viewport) ? (viewport as Record<string, unknown>) : {};
  const viewportWidth =
    typeof viewportRecord.width === 'number' && Number.isFinite(viewportRecord.width)
      ? viewportRecord.width
      : undefined;
  const viewportHeight =
    typeof viewportRecord.height === 'number' && Number.isFinite(viewportRecord.height)
      ? viewportRecord.height
      : undefined;
  if (viewportWidth === undefined || viewportHeight === undefined) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_FRAME_GEOMETRY_UNAVAILABLE',
      'Top-level viewport dimensions are not finite for frame grounding.',
      { retryable: true },
    );
  }
  return elements.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const record = entry as Record<string, unknown>;
    const bounds =
      record.bounds && typeof record.bounds === 'object' && !Array.isArray(record.bounds)
        ? (record.bounds as Record<string, unknown>)
        : {};
    const center =
      record.center && typeof record.center === 'object' && !Array.isArray(record.center)
        ? (record.center as Record<string, unknown>)
        : {};
    const required = (value: unknown, field: string): number => {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_FRAME_GEOMETRY_UNAVAILABLE',
          `Frame grounding field ${field} is not finite.`,
          { retryable: true },
        );
      }
      return value;
    };
    const x = required(bounds.x, 'bounds.x');
    const y = required(bounds.y, 'bounds.y');
    const width = required(bounds.width, 'bounds.width');
    const height = required(bounds.height, 'bounds.height');
    const right = required(bounds.right, 'bounds.right');
    const bottom = required(bounds.bottom, 'bounds.bottom');
    const centerX = required(center.x, 'center.x');
    const centerY = required(center.y, 'center.y');
    const translatedX = x + offset.x;
    const translatedY = y + offset.y;
    const translatedRight = right + offset.x;
    const translatedBottom = bottom + offset.y;
    const frameLocalInViewport = record.inViewport === true;
    const topLevelInViewport =
      translatedRight > 0 && translatedBottom > 0 && translatedX < viewportWidth && translatedY < viewportHeight;
    return {
      ...record,
      bounds: {
        x: translatedX,
        y: translatedY,
        width,
        height,
        right: translatedRight,
        bottom: translatedBottom,
      },
      center: { x: centerX + offset.x, y: centerY + offset.y },
      frameLocalInViewport,
      topLevelInViewport,
      inViewport: frameLocalInViewport && topLevelInViewport,
    };
  });
}

export function trustedInputGuardScript(selector: string): string {
  const encodedSelector = JSON.stringify(selector);
  return `(() => {
    let element;
    try { element = document.querySelector(${encodedSelector}); }
    catch (error) { return { trustedInputGuardVersion: 1, found: false, selectorError: String(error) }; }
    if (!element) return { trustedInputGuardVersion: 1, found: false };
    const rect = element.getBoundingClientRect();
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(element) : undefined;
    const visible = Number(rect.width || 0) > 0
      && Number(rect.height || 0) > 0
      && style?.display !== 'none'
      && style?.visibility !== 'hidden'
      && Number(style?.opacity ?? 1) !== 0;
    return {
      trustedInputGuardVersion: 1,
      found: true,
      visible,
      bounds: {
        x: Number(rect.left || 0), y: Number(rect.top || 0),
        width: Number(rect.width || 0), height: Number(rect.height || 0),
        right: Number(rect.right || 0), bottom: Number(rect.bottom || 0),
      },
    };
  })()`;
}

export function verifyStateObservationScript(
  selector: string | undefined,
  textContains: string | undefined,
  maxChars: number,
): string {
  const payload = JSON.stringify({ selector: selector ?? null, textContains: textContains ?? null, maxChars });
  return `(() => {
    const args = ${payload};
    const element = args.selector ? document.querySelector(args.selector) : null;
    const textTarget = element || document.body || document.documentElement;
    const rawText = String(textTarget?.innerText || textTarget?.textContent || '');
    let visible;
    if (args.selector) {
      if (!element) visible = false;
      else {
        const rect = element.getBoundingClientRect();
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(element) : undefined;
        visible = Number(rect.width || 0) > 0
          && Number(rect.height || 0) > 0
          && style?.display !== 'none'
          && style?.visibility !== 'hidden'
          && Number(style?.opacity ?? 1) !== 0;
      }
    }
    return {
      verificationVersion: 1,
      selectorExists: args.selector ? Boolean(element) : undefined,
      visible,
      textContains: args.textContains === null ? undefined : rawText.includes(args.textContains),
      textSample: rawText.slice(0, args.maxChars),
      textLength: rawText.length,
      truncated: rawText.length > args.maxChars,
    };
  })()`;
}
