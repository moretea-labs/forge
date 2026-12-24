import SwiftUI
import WebKit

/// Strict CSP & sanitization policy for sandboxed component/subsystem HTML views.
public enum ForgeSandboxedWebPolicy {
  public static let contentSecurityPolicy =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none';"

  private static let validTokenKeyRegex = try? NSRegularExpression(pattern: "^[a-z0-9-]+$")

  public static func sanitizeStyleTokens(_ styleTokens: [String: String]) -> [(
    key: String, value: String
  )] {
    styleTokens
      .sorted(by: { $0.key < $1.key })
      .compactMap { key, rawValue in
        let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleanValue = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanKey.isEmpty, !cleanValue.isEmpty else { return nil }
        if let regex = validTokenKeyRegex {
          let range = NSRange(cleanKey.startIndex..<cleanKey.endIndex, in: cleanKey)
          guard regex.firstMatch(in: cleanKey, range: range) != nil else { return nil }
        }
        let lowerVal = cleanValue.lowercased()
        guard !cleanValue.contains(";"),
          !cleanValue.contains("{"),
          !cleanValue.contains("}"),
          !cleanValue.contains("<"),
          !cleanValue.contains(">"),
          !lowerVal.contains("url("),
          !lowerVal.contains("expression(")
        else { return nil }
        return (cleanKey, cleanValue)
      }
  }

  public static func escapeHTML(_ text: String) -> String {
    text
      .replacingOccurrences(of: "&", with: "&amp;")
      .replacingOccurrences(of: "<", with: "&lt;")
      .replacingOccurrences(of: ">", with: "&gt;")
      .replacingOccurrences(of: "\"", with: "&quot;")
      .replacingOccurrences(of: "'", with: "&#39;")
  }

  public static func escapeJSONForInlineScript(_ json: String) -> String {
    json
      .replacingOccurrences(of: "&", with: "\\u0026")
      .replacingOccurrences(of: "<", with: "\\u003c")
      .replacingOccurrences(of: ">", with: "\\u003e")
      .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
      .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
  }

  public static func wrapHTMLDocument(
    body: String,
    styleTokens: [String: String] = [:],
    payloadJSON: String? = nil,
    isDark: Bool = true
  ) -> String {
    let cssVars = sanitizeStyleTokens(styleTokens)
      .map { "--forge-\($0.key): \($0.value);" }
      .joined(separator: " ")
    let scheme = isDark ? "dark" : "light"
    let textColor = isDark ? "#e5e7eb" : "#111827"
    let payloadScript: String
    if let payloadJSON {
      let safeJSON = escapeJSONForInlineScript(payloadJSON)
      payloadScript = """
        <script id="forge-payload" type="application/json">\(safeJSON)</script>
        <script>
          try { window.__FORGE_PAYLOAD__ = JSON.parse(document.getElementById('forge-payload').textContent || '{}'); }
          catch (_) { window.__FORGE_PAYLOAD__ = {}; }
        </script>
        """
    } else {
      payloadScript = ""
    }

    let bridgeScript = """
      <script>
        (function() {
          var nextId = 1;
          var pending = Object.create(null);
          window.__forgeResolve = function(requestId, ok, dataOrError) {
            var entry = pending[requestId];
            if (!entry) return;
            delete pending[requestId];
            if (entry.timer) clearTimeout(entry.timer);
            if (ok) entry.resolve(dataOrError);
            else entry.reject(new Error(typeof dataOrError === 'string' ? dataOrError : JSON.stringify(dataOrError)));
          };
          var eventListeners = Object.create(null);
          window.__forgeDispatchEvent = function(eventName, detail) {
            var list = eventListeners[eventName] || [];
            for (var i = 0; i < list.length; i++) {
              try { list[i](detail); } catch (_) {}
            }
          };
          function postHost(action, payload) {
            var handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.forgeExtension;
            if (!handler) return false;
            handler.postMessage({ action: String(action || ''), payload: payload === undefined ? {} : payload });
            return true;
          }
          function invokeHost(action, payload) {
            return new Promise(function(resolve, reject) {
              var handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.forgeExtension;
              if (!handler) {
                reject(new Error('FORGE_EXTENSION_BRIDGE_UNAVAILABLE'));
                return;
              }
              var requestId = 'req_' + (nextId++);
              var timer = setTimeout(function() {
                if (!pending[requestId]) return;
                delete pending[requestId];
                reject(new Error('FORGE_EXTENSION_INVOKE_TIMEOUT'));
              }, 30000);
              pending[requestId] = { resolve: resolve, reject: reject, timer: timer };
              handler.postMessage({ requestId: requestId, action: String(action || ''), payload: payload === undefined ? {} : payload });
            });
          }
          window.forge = {
            invoke: function(action, params) {
              return invokeHost(action, params);
            },
            syscall: function(capability, action, params) {
              return invokeHost('__forge_syscall', {
                capability: String(capability || ''),
                action: String(action || ''),
                params: params === undefined ? {} : params
              });
            },
            askBot: function(prompt, context) {
              return postHost('__forge_ask_bot', {
                prompt: String(prompt || ''),
                context: context === undefined ? null : context
              });
            },
            emitDecision: function(title, summary, options) {
              return postHost('__forge_emit_decision', {
                title: String(title || ''),
                summary: String(summary || ''),
                options: Array.isArray(options) ? options : []
              });
            },
            openSubsystem: function(id) {
              return postHost('__forge_open_subsystem', { id: String(id || '') });
            },
            onEvent: function(eventName, fn) {
              if (typeof fn !== 'function') return function() {};
              var key = String(eventName || '');
              if (!eventListeners[key]) eventListeners[key] = [];
              eventListeners[key].push(fn);
              return function() {
                eventListeners[key] = (eventListeners[key] || []).filter(function(item) { return item !== fn; });
              };
            }
          };
          window.addEventListener('error', function(ev) {
            var handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.forgeExtension;
            if (handler) {
              handler.postMessage({ action: '__forge_render_error', payload: String(ev && ev.message ? ev.message : 'Script error') });
            }
          });
        })();
      </script>
      """

    return """
      <!doctype html>
      <html>
      <head>
        <meta charset="utf-8" />
        <meta http-equiv="Content-Security-Policy" content="\(contentSecurityPolicy)" />
        <style>
          :root { color-scheme: \(scheme); \(cssVars) }
          body { margin: 0; padding: 12px; background: transparent; color: \(textColor); font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
        </style>
        \(payloadScript)
        \(bridgeScript)
      </head>
      <body>\(body)</body>
      </html>
      """
  }

  public static func isAllowedNavigationURL(_ url: URL?) -> Bool {
    guard let scheme = url?.scheme?.lowercased() else { return false }
    // Only allow about:blank inside the sandboxed host; block file://, http://, javascript:
    return scheme == "about"
  }

  /// Generates an inline JS snippet to update color scheme and sanitized `--forge-*` tokens in place.
  public static func themeUpdateScript(
    styleTokens: [String: String],
    previousStyleTokens: [String: String] = [:],
    isDark: Bool
  ) -> String {
    let scheme = isDark ? "dark" : "light"
    let textColor = isDark ? "#e5e7eb" : "#111827"
    let currentTokens = sanitizeStyleTokens(styleTokens)
    let currentKeys = Set(currentTokens.map(\.key))
    let removedKeys = sanitizeStyleTokens(previousStyleTokens)
      .map(\.key)
      .filter { !currentKeys.contains($0) }

    var statements: [String] = [
      "var root = document.documentElement;",
      "if (root && root.style) {",
      "root.style.colorScheme = '\(scheme)';",
    ]
    for key in removedKeys {
      statements.append("root.style.removeProperty('--forge-\(key)');")
    }
    for token in currentTokens {
      let encodedVal = encodeJSString(token.value)
      statements.append("root.style.setProperty('--forge-\(token.key)', \(encodedVal));")
    }
    statements.append("}")
    statements.append(
      "if (document.body && document.body.style) { document.body.style.color = '\(textColor)'; }"
    )
    return "(function() { \(statements.joined(separator: " ")) })();"
  }

  private static func encodeJSString(_ value: String) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: [value]),
      let wrapped = String(data: data, encoding: .utf8),
      wrapped.count >= 2
    else {
      return "\"\""
    }
    return escapeJSONForInlineScript(String(wrapped.dropFirst().dropLast()))
  }
}

public struct ForgeSandboxedWebHostView: NSViewRepresentable {
  public let htmlBody: String
  public let styleTokens: [String: String]
  public let payloadJSON: String?
  public let onAction: ((String, Any?) -> Void)?
  public let onInvoke: ((String, Any?) async throws -> Any?)?
  public let onRenderError: ((String) -> Void)?
  @Environment(\.colorScheme) private var colorScheme

  public init(
    htmlBody: String,
    styleTokens: [String: String] = [:],
    payloadJSON: String? = nil,
    onAction: ((String, Any?) -> Void)? = nil,
    onInvoke: ((String, Any?) async throws -> Any?)? = nil,
    onRenderError: ((String) -> Void)? = nil
  ) {
    self.htmlBody = htmlBody
    self.styleTokens = styleTokens
    self.payloadJSON = payloadJSON
    self.onAction = onAction
    self.onInvoke = onInvoke
    self.onRenderError = onRenderError
  }

  public func makeCoordinator() -> Coordinator {
    Coordinator(onAction: onAction, onInvoke: onInvoke, onRenderError: onRenderError)
  }

  public func makeNSView(context: Context) -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    let userContent = WKUserContentController()
    userContent.add(context.coordinator, name: "forgeExtension")
    config.userContentController = userContent

    let webView = WKWebView(frame: .zero, configuration: config)
    webView.navigationDelegate = context.coordinator
    webView.uiDelegate = context.coordinator
    webView.allowsBackForwardNavigationGestures = false
    webView.setValue(false, forKey: "drawsBackground")
    context.coordinator.webView = webView
    return webView
  }

  public func updateNSView(_ webView: WKWebView, context: Context) {
    context.coordinator.onAction = onAction
    context.coordinator.onInvoke = onInvoke
    context.coordinator.onRenderError = onRenderError
    context.coordinator.webView = webView

    let isDark = colorScheme == .dark
    if context.coordinator.matchesInputs(
      htmlBody: htmlBody,
      styleTokens: styleTokens,
      payloadJSON: payloadJSON,
      isDark: isDark
    ) {
      return
    }
    let previousStyleTokens = context.coordinator.lastStyleTokens ?? [:]
    let canApplyThemeInPlace = context.coordinator.canUpdateThemeInPlace(
      htmlBody: htmlBody,
      payloadJSON: payloadJSON
    )
    context.coordinator.recordInputs(
      htmlBody: htmlBody,
      styleTokens: styleTokens,
      payloadJSON: payloadJSON,
      isDark: isDark
    )
    let html = ForgeSandboxedWebPolicy.wrapHTMLDocument(
      body: htmlBody,
      styleTokens: styleTokens,
      payloadJSON: payloadJSON,
      isDark: isDark
    )
    if context.coordinator.lastLoadedHTML != html {
      context.coordinator.lastLoadedHTML = html
      if canApplyThemeInPlace {
        let script = ForgeSandboxedWebPolicy.themeUpdateScript(
          styleTokens: styleTokens,
          previousStyleTokens: previousStyleTokens,
          isDark: isDark
        )
        webView.evaluateJavaScript(script, completionHandler: nil)
      } else {
        context.coordinator.cancelAllInvokeTasks()
        webView.loadHTMLString(html, baseURL: nil)
      }
    }
  }

  public static func dismantleNSView(_ nsView: WKWebView, coordinator: Coordinator) {
    coordinator.cancelAllInvokeTasks()
    nsView.configuration.userContentController.removeScriptMessageHandler(forName: "forgeExtension")
    nsView.navigationDelegate = nil
    nsView.uiDelegate = nil
    coordinator.webView = nil
  }

  public final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate,
    WKScriptMessageHandler
  {
    var lastLoadedHTML: String?
    private var lastHTMLBody: String?
    var lastStyleTokens: [String: String]?
    private var lastPayloadJSON: String?
    private var lastIsDark: Bool?
    private var activeInvokeTasks: [String: Task<Void, Never>] = [:]

    func matchesInputs(
      htmlBody: String, styleTokens: [String: String], payloadJSON: String?, isDark: Bool
    ) -> Bool {
      lastHTMLBody == htmlBody && lastStyleTokens == styleTokens
        && lastPayloadJSON == payloadJSON && lastIsDark == isDark
    }

    func canUpdateThemeInPlace(htmlBody: String, payloadJSON: String?) -> Bool {
      lastLoadedHTML != nil && lastHTMLBody == htmlBody && lastPayloadJSON == payloadJSON
    }

    func recordInputs(
      htmlBody: String, styleTokens: [String: String], payloadJSON: String?, isDark: Bool
    ) {
      lastHTMLBody = htmlBody
      lastStyleTokens = styleTokens
      lastPayloadJSON = payloadJSON
      lastIsDark = isDark
    }

    func cancelAllInvokeTasks() {
      let tasks = activeInvokeTasks.values
      activeInvokeTasks.removeAll()
      for task in tasks {
        task.cancel()
      }
    }
    weak var webView: WKWebView?
    var onAction: ((String, Any?) -> Void)?
    var onInvoke: ((String, Any?) async throws -> Any?)?
    var onRenderError: ((String) -> Void)?

    init(
      onAction: ((String, Any?) -> Void)?,
      onInvoke: ((String, Any?) async throws -> Any?)?,
      onRenderError: ((String) -> Void)?
    ) {
      self.onAction = onAction
      self.onInvoke = onInvoke
      self.onRenderError = onRenderError
    }

    public func webView(
      _ webView: WKWebView,
      decidePolicyFor navigationAction: WKNavigationAction,
      decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
      if ForgeSandboxedWebPolicy.isAllowedNavigationURL(navigationAction.request.url) {
        decisionHandler(.allow)
      } else {
        decisionHandler(.cancel)
      }
    }

    public func webView(
      _ webView: WKWebView,
      createWebViewWith configuration: WKWebViewConfiguration,
      for navigationAction: WKNavigationAction,
      windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
      // Block popup windows inside the sandboxed host.
      nil
    }

    public func webView(
      _ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error
    ) {
      onRenderError?(ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }

    public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
      cancelAllInvokeTasks()
      let reloadHTML = lastLoadedHTML
      lastLoadedHTML = nil
      lastHTMLBody = nil
      lastStyleTokens = nil
      lastPayloadJSON = nil
      lastIsDark = nil
      onRenderError?("WebContent process terminated")
      if let reloadHTML {
        webView.loadHTMLString(reloadHTML, baseURL: nil)
      } else {
        webView.reload()
      }
    }

    public func userContentController(
      _ userContentController: WKUserContentController,
      didReceive message: WKScriptMessage
    ) {
      guard message.name == "forgeExtension",
        let dict = message.body as? [String: Any],
        let action = dict["action"] as? String
      else { return }

      if action == "__forge_render_error" {
        onRenderError?(dict["payload"] as? String ?? "Unknown script error")
        return
      }

      let payload = dict["payload"]
      if let requestId = dict["requestId"] as? String, let onInvoke {
        activeInvokeTasks[requestId]?.cancel()
        let task = Task { @MainActor [weak self] in
          defer {
            self?.activeInvokeTasks.removeValue(forKey: requestId)
          }
          guard let self, !Task.isCancelled else { return }
          do {
            let result = try await onInvoke(action, payload)
            guard !Task.isCancelled else { return }
            self.dispatchResponse(requestId: requestId, ok: true, value: result ?? NSNull())
          } catch {
            guard !Task.isCancelled else { return }
            self.dispatchResponse(
              requestId: requestId, ok: false, value: ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
          }
        }
        activeInvokeTasks[requestId] = task
        return
      }

      onAction?(action, payload)
    }

    @MainActor
    private func dispatchResponse(requestId: String, ok: Bool, value: Any) {
      guard let webView else { return }
      let reqJSON = Self.encodeJSArgument(requestId) ?? "\"\""
      let valJSON = Self.encodeJSArgument(value) ?? "null"
      let script =
        "window.__forgeResolve && window.__forgeResolve(\(reqJSON), \(ok ? "true" : "false"), \(valJSON));"
      webView.evaluateJavaScript(script, completionHandler: nil)
    }

    private static func encodeJSArgument(_ value: Any) -> String? {
      if JSONSerialization.isValidJSONObject(value),
        let data = try? JSONSerialization.data(withJSONObject: value),
        let str = String(data: data, encoding: .utf8)
      {
        return ForgeSandboxedWebPolicy.escapeJSONForInlineScript(str)
      }
      if JSONSerialization.isValidJSONObject([value]),
        let data = try? JSONSerialization.data(withJSONObject: [value]),
        let wrapped = String(data: data, encoding: .utf8),
        wrapped.count >= 2
      {
        let inner = String(wrapped.dropFirst().dropLast())
        return ForgeSandboxedWebPolicy.escapeJSONForInlineScript(inner)
      }
      return nil
    }
  }
}
