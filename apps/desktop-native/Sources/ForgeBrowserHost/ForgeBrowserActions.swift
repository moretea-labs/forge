import Foundation

/// Pure JS script builders for DOM interaction, visual AI highlight overlays, waiting, and structured queries.
enum ForgeBrowserActions {
  static func jsonLiteral(_ value: String) throws -> String {
    let data = try JSONSerialization.data(withJSONObject: [value])
    let arrayStr = String(data: data, encoding: .utf8) ?? "[\"\"]"
    return String(arrayStr.dropFirst().dropLast())
  }

  /// Injects a sleek, non-intrusive visual highlight ring + badge over the element Forge is acting on
  /// and returns its normalized viewport rect (`0...1`) for native SwiftUI overlay feedback.
  static let highlightHelperJS = """
    function __forgeHighlight(el, label) {
      try {
        if (!el || !el.getBoundingClientRect) return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 && r.height <= 0) return null;
        const vw = Math.max(window.innerWidth || 1, 1);
        const vh = Math.max(window.innerHeight || 1, 1);
        const norm = {
          x: Math.max(0, Math.min(1, r.left / vw)),
          y: Math.max(0, Math.min(1, r.top / vh)),
          width: Math.max(0, Math.min(1, r.width / vw)),
          height: Math.max(0, Math.min(1, r.height / vh))
        };
        const box = document.createElement('div');
        box.setAttribute('data-forge-highlight', '1');
        box.style.cssText = [
          'position:fixed',
          'left:' + Math.max(0, r.left - 3) + 'px',
          'top:' + Math.max(0, r.top - 3) + 'px',
          'width:' + (r.width + 6) + 'px',
          'height:' + (r.height + 6) + 'px',
          'border:2px solid #22c55e',
          'border-radius:6px',
          'box-shadow:0 0 0 3px rgba(34,197,94,0.22)',
          'pointer-events:none',
          'z-index:2147483647',
          'transition:opacity 0.28s ease'
        ].join(';');
        const tag = document.createElement('div');
        tag.textContent = 'Forge · ' + String(label || 'act');
        tag.style.cssText = [
          'position:absolute',
          'top:' + (r.top < 24 ? '4px' : '-20px'),
          'left:0',
          'background:#16a34a',
          'color:#fff',
          'font:600 10px -apple-system,BlinkMacSystemFont,sans-serif',
          'padding:2px 6px',
          'border-radius:4px',
          'white-space:nowrap'
        ].join(';');
        box.appendChild(tag);
        document.documentElement.appendChild(box);
        setTimeout(() => { box.style.opacity = '0'; }, 850);
        setTimeout(() => { box.remove(); }, 1180);
        return norm;
      } catch (_) {
        return null;
      }
    }
    """

  static func interactScript(action: String, selector: String, value: String?) throws -> String {
    let selJSON = try jsonLiteral(selector)
    let valJSON = try jsonLiteral(value ?? "")
    let actJSON = try jsonLiteral(action)
    let body: String
    switch action {
    case "click":
      body = """
        const el = document.querySelector(\(selJSON));
        if (!el) throw new Error('ELEMENT_NOT_FOUND');
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const __rect = __forgeHighlight(el, \(actJSON));
        el.click();
        return { ok: true, tag: el.tagName, rect: __rect };
        """
    case "double_click":
      body = """
        const el = document.querySelector(\(selJSON));
        if (!el) throw new Error('ELEMENT_NOT_FOUND');
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const __rect = __forgeHighlight(el, \(actJSON));
        el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
        return { ok: true, tag: el.tagName, rect: __rect };
        """
    case "hover":
      body = """
        const el = document.querySelector(\(selJSON));
        if (!el) throw new Error('ELEMENT_NOT_FOUND');
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const __rect = __forgeHighlight(el, \(actJSON));
        el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        return { ok: true, tag: el.tagName, rect: __rect };
        """
    case "focus":
      body = """
        const el = document.querySelector(\(selJSON));
        if (!el) throw new Error('ELEMENT_NOT_FOUND');
        const __rect = __forgeHighlight(el, \(actJSON));
        el.focus();
        return { ok: true, tag: el.tagName, rect: __rect };
        """
    case "fill", "type":
      body = """
        const el = document.querySelector(\(selJSON));
        if (!el) throw new Error('ELEMENT_NOT_FOUND');
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const __rect = __forgeHighlight(el, \(actJSON));
        el.focus();
        if (el.isContentEditable) {
          el.textContent = \(valJSON);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, tag: el.tagName, length: String(el.textContent || '').length, rect: __rect };
        }
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
          : (el.tagName === 'INPUT' ? HTMLInputElement.prototype : null);
        const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
        if (setter) setter.call(el, \(valJSON)); else el.value = \(valJSON);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag: el.tagName, length: String(el.value || '').length, rect: __rect };
        """
    case "check", "uncheck":
      let checked = action == "check" ? "true" : "false"
      body = """
        const el = document.querySelector(\(selJSON));
        if (!el) throw new Error('ELEMENT_NOT_FOUND');
        __forgeHighlight(el, \(actJSON));
        el.checked = \(checked);
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, checked: Boolean(el.checked) };
        """
    case "select_option":
      body = """
        const el = document.querySelector(\(selJSON));
        if (!el) throw new Error('ELEMENT_NOT_FOUND');
        __forgeHighlight(el, \(actJSON));
        el.value = \(valJSON);
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, value: el.value };
        """
    case "press":
      body = """
        const el = \(selJSON) ? document.querySelector(\(selJSON)) : (document.activeElement || document.body);
        if (!el) throw new Error('ELEMENT_NOT_FOUND');
        const key = \(valJSON) || 'Enter';
        __forgeHighlight(el, 'press ' + key);
        el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        el.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true }));
        if (key === 'Enter' && el.form && typeof el.form.requestSubmit === 'function') {
          el.form.requestSubmit();
        }
        return { ok: true, key };
        """
    case "click_text":
      body = """
        const needle = String(\(valJSON) || \(selJSON) || '').trim().toLowerCase();
        if (!needle) throw new Error('MISSING_TEXT');
        const candidates = Array.from(document.querySelectorAll('a,button,[role=button],[role=link],input[type=submit],summary,label'));
        const match = candidates.find((el) => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const text = String(el.innerText || el.value || el.getAttribute('aria-label') || '').trim().toLowerCase();
          return text.includes(needle);
        });
        if (!match) throw new Error('TEXT_NOT_FOUND');
        match.scrollIntoView({ block: 'center', behavior: 'instant' });
        const __rect = __forgeHighlight(match, 'click');
        match.click();
        return { ok: true, tag: match.tagName, text: String(match.innerText || match.value || '').trim().slice(0, 120), rect: __rect };
        """
    case "scroll":
      body = """
        const dir = String(\(valJSON) || 'down').toLowerCase();
        if (\(selJSON)) {
          const el = document.querySelector(\(selJSON));
          if (!el) throw new Error('ELEMENT_NOT_FOUND');
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const __rect = __forgeHighlight(el, 'scroll');
          return { ok: true, scrollY: window.scrollY, rect: __rect };
        }
        if (dir === 'top') window.scrollTo(0, 0);
        else if (dir === 'bottom') window.scrollTo(0, document.body.scrollHeight);
        else if (dir === 'up') window.scrollBy(0, -Math.round(window.innerHeight * 0.8));
        else window.scrollBy(0, Math.round(window.innerHeight * 0.8));
        return { ok: true, scrollY: window.scrollY, scrollHeight: document.body.scrollHeight };
        """
    default:
      throw ForgeBrowserError.unsupportedAction(action)
    }
    return highlightHelperJS + "\n" + body
  }

  static func queryScript(mode: String, selector: String, attribute: String?, limit: Int) throws
    -> String
  {
    let selJSON = try jsonLiteral(selector)
    let attrJSON = try jsonLiteral(attribute ?? "")
    switch mode {
    case "query_selector":
      return """
        const el = document.querySelector(\(selJSON));
        if (!el) return { found: false };
        const r = el.getBoundingClientRect();
        return { found: true, tag: el.tagName, text: String(el.innerText || '').trim().slice(0, 500), visible: r.width > 0 && r.height > 0 };
        """
    case "query_all":
      return """
        const els = Array.from(document.querySelectorAll(\(selJSON))).slice(0, \(max(1, min(limit, 200))));
        return { count: els.length, items: els.map((el, i) => ({ index: i, tag: el.tagName, text: String(el.innerText || '').trim().slice(0, 240) })) };
        """
    case "get_attribute":
      return """
        const el = document.querySelector(\(selJSON));
        if (!el) return { found: false, value: null };
        return { found: true, value: el.getAttribute(\(attrJSON)) };
        """
    default:
      throw ForgeBrowserError.unsupportedAction(mode)
    }
  }
}
