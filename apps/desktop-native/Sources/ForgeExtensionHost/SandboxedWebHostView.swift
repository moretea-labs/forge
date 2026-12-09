import SwiftUI
import WebKit

/// Strict CSP policy for sandboxed component/subsystem HTML views.
public enum ForgeSandboxedWebPolicy {
  public static let contentSecurityPolicy =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none';"

  public static func wrapHTMLDocument(body: String, styleTokens: [String: String] = [:]) -> String {
    let cssVars = styleTokens
      .sorted(by: { $0.key < $1.key })
      .map { "--forge-\($0.key): \($0.value);" }
      .joined(separator: " ")
    return """
      <!doctype html>
      <html>
      <head>
        <meta charset="utf-8" />
        <meta http-equiv="Content-Security-Policy" content="\(contentSecurityPolicy)" />
        <style>
          :root { color-scheme: dark; \(cssVars) }
          body { margin: 0; padding: 12px; background: transparent; color: #e5e7eb; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
        </style>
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
}

public struct ForgeSandboxedWebHostView: NSViewRepresentable {
  public let htmlBody: String
  public let styleTokens: [String: String]
  public let onAction: ((String, Any?) -> Void)?

  public init(
    htmlBody: String,
    styleTokens: [String: String] = [:],
    onAction: ((String, Any?) -> Void)? = nil
  ) {
    self.htmlBody = htmlBody
    self.styleTokens = styleTokens
    self.onAction = onAction
  }

  public func makeCoordinator() -> Coordinator {
    Coordinator(onAction: onAction)
  }

  public func makeNSView(context: Context) -> WKWebView {
    let config = WKWebViewConfiguration()
    let userContent = WKUserContentController()
    userContent.add(context.coordinator, name: "forgeExtension")
    config.userContentController = userContent

    let webView = WKWebView(frame: .zero, configuration: config)
    webView.navigationDelegate = context.coordinator
    webView.setValue(false, forKey: "drawsBackground")
    return webView
  }

  public func updateNSView(_ webView: WKWebView, context: Context) {
    let html = ForgeSandboxedWebPolicy.wrapHTMLDocument(body: htmlBody, styleTokens: styleTokens)
    if context.coordinator.lastLoadedHTML != html {
      context.coordinator.lastLoadedHTML = html
      webView.loadHTMLString(html, baseURL: nil)
    }
  }

  public final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    var lastLoadedHTML: String?
    let onAction: ((String, Any?) -> Void)?

    init(onAction: ((String, Any?) -> Void)?) {
      self.onAction = onAction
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

    public func userContentController(
      _ userContentController: WKUserContentController,
      didReceive message: WKScriptMessage
    ) {
      guard message.name == "forgeExtension",
        let dict = message.body as? [String: Any],
        let action = dict["action"] as? String
      else { return }
      onAction?(action, dict["payload"])
    }
  }
}
