import AppKit
import Foundation
import SwiftUI
import WebKit
import os

public enum ForgeBrowserError: LocalizedError, Sendable {
  case invalidURL(String)
  case tabNotFound(String)
  case scriptFailed(String)
  case navigationTimeout(String)
  case unsupportedAction(String)
  case originMismatch(expected: String, actual: String)

  public var errorDescription: String? {
    switch self {
    case .invalidURL(let raw): return L10n.t("browser.error.invalidURL", raw)
    case .tabNotFound: return L10n.t("browser.error.tabNotFound")
    case .scriptFailed: return L10n.t("browser.error.scriptFailed")
    case .navigationTimeout(let url): return L10n.t("browser.error.navigationTimeout", url)
    case .unsupportedAction(let action): return L10n.t("browser.error.unsupportedAction", action)
    case .originMismatch(let expected, let actual):
      return L10n.t("browser.error.originMismatch", expected, actual)
    }
  }
}

private final class WeakBrowserScriptHandler: NSObject, WKScriptMessageHandler {
  weak var target: WKScriptMessageHandler?
  init(target: WKScriptMessageHandler) { self.target = target }
  func userContentController(
    _ userContentController: WKUserContentController,
    didReceive message: WKScriptMessage
  ) {
    target?.userContentController(userContentController, didReceive: message)
  }
}

@MainActor
final class ForgeBrowserTabSession: NSObject, WKNavigationDelegate, WKUIDelegate,
  WKScriptMessageHandler
{
  private struct LoadWaiter {
    let id: UUID
    let continuation: CheckedContinuation<Void, Error>
    let timeoutTask: Task<Void, Never>
  }

  let id: String
  let webView: WKWebView
  var snapshot: ForgeBrowserTabSnapshot
  var diagnostics: [ForgeBrowserDiagnosticEntry] = []
  var dialogLog: [ForgeBrowserDialogRecord] = []
  var nextDialogAccept: Bool = true
  var nextDialogPromptText: String? = nil
  private var loadWaiters: [LoadWaiter] = []
  private weak var store: ForgeBrowserStore?

  init(
    id: String,
    profile: String,
    initialURL: URL,
    background: Bool,
    dataStore: WKWebsiteDataStore,
    store: ForgeBrowserStore,
    popupConfiguration: WKWebViewConfiguration? = nil
  ) {
    self.id = id
    self.store = store
    let now = ForgeBrowserISO8601.nowString()
    self.snapshot = ForgeBrowserTabSnapshot(
      id: id,
      profile: profile,
      url: initialURL.absoluteString,
      title: initialURL.host ?? "New Tab",
      isLoading: initialURL.absoluteString != "about:blank",
      background: background,
      controlState: background ? .agentRunning : .idle,
      createdAt: now,
      updatedAt: now
    )

    let config = popupConfiguration ?? WKWebViewConfiguration()
    if popupConfiguration == nil {
      config.websiteDataStore = dataStore
    }
    let controller = config.userContentController
    let hookSource = """
      (function() {
        if (window.__forgeDiagInstalled) return;
        window.__forgeDiagInstalled = true;
        function emit(kind, message, url, status) {
          try {
            var h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.forgeBrowserDiag;
            if (h) h.postMessage({ kind: kind, message: String(message || ''), url: url || location.href, status: status || 0 });
          } catch (_) {}
        }
        var origErr = console.error;
        console.error = function() {
          try {
            var msg = Array.prototype.slice.call(arguments).map(function(a) {
              return typeof a === 'string' ? a : JSON.stringify(a);
            }).join(' ');
            emit('console_error', msg, location.href, 0);
          } catch (_) {}
          if (origErr) origErr.apply(console, arguments);
        };
        window.addEventListener('error', function(ev) {
          emit('console_error', ev.message || 'Unhandled error', ev.filename || location.href, 0);
        });
        window.addEventListener('unhandledrejection', function(ev) {
          var reason = ev && ev.reason;
          var msg = reason && reason.message ? reason.message : String(reason || 'Unhandled promise rejection');
          emit('console_error', msg, location.href, 0);
        });
        if (window.XMLHttpRequest && XMLHttpRequest.prototype) {
          var origOpen = XMLHttpRequest.prototype.open;
          var origSend = XMLHttpRequest.prototype.send;
          XMLHttpRequest.prototype.open = function(method, url) {
            this.__forgeUrl = typeof url === 'string' ? url : String(url || '');
            return origOpen.apply(this, arguments);
          };
          XMLHttpRequest.prototype.send = function() {
            var xhr = this;
            xhr.addEventListener('load', function() {
              if (xhr.status >= 400) {
                emit('failed_request', 'XHR HTTP ' + xhr.status, xhr.responseURL || xhr.__forgeUrl || location.href, xhr.status);
              }
            });
            xhr.addEventListener('error', function() {
              emit('failed_request', 'XHR network error', xhr.__forgeUrl || location.href, 0);
            });
            return origSend.apply(this, arguments);
          };
        }
        var origFetch = window.fetch;
        if (origFetch) {
          window.fetch = function(input, init) {
            var reqUrl = typeof input === 'string' ? input : (input && input.url ? input.url : '');
            return origFetch.apply(this, arguments).then(function(res) {
              if (!res.ok) emit('failed_request', 'HTTP ' + res.status, res.url || reqUrl, res.status);
              return res;
            }, function(err) {
              emit('failed_request', String(err && err.message || err), reqUrl, 0);
              throw err;
            });
          };
        }
      })();
      """
    if popupConfiguration == nil {
      controller.addUserScript(
        WKUserScript(source: hookSource, injectionTime: .atDocumentStart, forMainFrameOnly: false)
      )
      config.userContentController = controller
    }
    // Give background tabs a realistic desktop viewport even before attaching to a window.
    self.webView = WKWebView(
      frame: NSRect(x: 0, y: 0, width: 1280, height: 800), configuration: config)
    super.init()
    controller.removeScriptMessageHandler(forName: "forgeBrowserDiag")
    controller.add(WeakBrowserScriptHandler(target: self), name: "forgeBrowserDiag")
    webView.navigationDelegate = self
    webView.uiDelegate = self
    if popupConfiguration == nil {
      if initialURL.absoluteString == "about:blank" {
        webView.loadHTMLString(
          "<html><head><title>Blank</title></head><body></body></html>", baseURL: nil)
      } else {
        webView.load(URLRequest(url: initialURL))
      }
    }
  }

  func cleanup() {
    webView.stopLoading()
    webView.configuration.userContentController.removeScriptMessageHandler(
      forName: "forgeBrowserDiag")
    webView.navigationDelegate = nil
    webView.uiDelegate = nil
    resumeLoadWaiters(with: .failure(CancellationError()))
  }

  func syncMetadata(isLoadingOverride: Bool? = nil) {
    let nextURL = webView.url?.absoluteString ?? snapshot.url
    snapshot.url = nextURL
    if let existingHints = snapshot.authHints {
      let currentOrigin = ForgeBrowserAuthHints.originString(for: nextURL)
      if currentOrigin != existingHints.origin {
        snapshot.authHints = nil
      }
    }
    if let t = webView.title, !t.isEmpty {
      snapshot.title = t
    }
    snapshot.isLoading = isLoadingOverride ?? webView.isLoading
    snapshot.canGoBack = webView.canGoBack
    snapshot.canGoForward = webView.canGoForward
    snapshot.updatedAt = ForgeBrowserISO8601.nowString()
    store?.publishTabUpdate(snapshot)
  }

  func waitForLoad(timeoutMs: Int) async throws {
    if !webView.isLoading { return }
    try Task.checkCancellation()
    let waiterId = UUID()
    let currentUrl = snapshot.url
    let timeoutNs = UInt64(min(max(timeoutMs, 200), 600_000)) * 1_000_000
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
        if Task.isCancelled {
          cont.resume(throwing: CancellationError())
          return
        }
        let timeoutTask = Task { @MainActor [weak self] in
          try? await Task.sleep(nanoseconds: timeoutNs)
          guard !Task.isCancelled else { return }
          self?.resumeLoadWaiter(
            id: waiterId, with: .failure(ForgeBrowserError.navigationTimeout(currentUrl)))
        }
        loadWaiters.append(LoadWaiter(id: waiterId, continuation: cont, timeoutTask: timeoutTask))
      }
    } onCancel: {
      Task { @MainActor [weak self] in
        self?.resumeLoadWaiter(id: waiterId, with: .failure(CancellationError()))
      }
    }
  }

  private func resumeLoadWaiter(id: UUID, with result: Result<Void, Error>) {
    guard let idx = loadWaiters.firstIndex(where: { $0.id == id }) else { return }
    let waiter = loadWaiters.remove(at: idx)
    waiter.timeoutTask.cancel()
    waiter.continuation.resume(with: result)
  }

  private func resumeLoadWaiters(with result: Result<Void, Error>) {
    let waiters = loadWaiters
    loadWaiters.removeAll()
    for waiter in waiters {
      waiter.timeoutTask.cancel()
      waiter.continuation.resume(with: result)
    }
  }

  func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
    snapshot.isLoading = true
    syncMetadata()
  }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    syncMetadata()
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    snapshot.isLoading = false
    syncMetadata()
    if !snapshot.background {
      store?.historyStore.record(
        url: snapshot.url, title: snapshot.title, profile: snapshot.profile)
    }
    resumeLoadWaiters(with: .success(()))
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    snapshot.isLoading = false
    syncMetadata()
    resumeLoadWaiters(with: .failure(error))
  }

  func webView(
    _ webView: WKWebView,
    didFailProvisionalNavigation navigation: WKNavigation!,
    withError error: Error
  ) {
    snapshot.isLoading = false
    syncMetadata()
    resumeLoadWaiters(with: .failure(error))
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    snapshot.isLoading = false
    let entry = ForgeBrowserDiagnosticEntry(
      kind: "webcontent_terminated",
      message: "WebContent process terminated unexpectedly",
      url: snapshot.url,
      status: nil,
      timestamp: ForgeBrowserISO8601.nowString()
    )
    diagnostics.append(entry)
    if diagnostics.count > 100 {
      diagnostics.removeFirst(diagnostics.count - 100)
    }
    syncMetadata(isLoadingOverride: false)
    resumeLoadWaiters(
      with: .failure(ForgeBrowserError.scriptFailed("WebContent process terminated")))
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.cancel)
      return
    }
    let scheme = url.scheme?.lowercased() ?? ""
    if navigationAction.shouldPerformDownload
      && (scheme == "http" || scheme == "https" || scheme == "blob" || scheme == "data")
    {
      decisionHandler(.download)
      return
    }
    if url.absoluteString == "about:blank"
      || ForgeBrowserURLPolicy.normalizeAndValidate(url.absoluteString) != nil
    {
      decisionHandler(.allow)
    } else {
      decisionHandler(.cancel)
    }
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationResponse: WKNavigationResponse,
    decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
  ) {
    if !navigationResponse.canShowMIMEType {
      decisionHandler(.download)
    } else {
      decisionHandler(.allow)
    }
  }

  func webView(
    _ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload
  ) {
    store?.downloadManager.attach(download, tabId: id, profile: snapshot.profile)
    store?.recordAction(
      tabId: id, action: "download",
      target: navigationAction.request.url?.lastPathComponent ?? "file")
  }

  func webView(
    _ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload
  ) {
    store?.downloadManager.attach(download, tabId: id, profile: snapshot.profile)
    store?.recordAction(
      tabId: id, action: "download", target: navigationResponse.response.suggestedFilename ?? "file"
    )
  }

  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    let url = navigationAction.request.url
    if let url, url.absoluteString != "about:blank",
      ForgeBrowserURLPolicy.normalizeAndValidate(url.absoluteString) == nil
    {
      return nil
    }
    return store?.openPopupTab(
      configuration: configuration,
      profile: snapshot.profile,
      initialURL: url ?? URL(string: "about:blank")!,
      background: snapshot.background
    )
  }

  private nonisolated static let tabLogger = Logger(
    subsystem: "com.forge.desktop", category: "ForgeBrowserTabController")

  func webViewDidClose(_ webView: WKWebView) {
    do {
      try store?.closeTab(id)
    } catch ForgeBrowserError.tabNotFound {
      return
    } catch {
      Self.tabLogger.error(
        "ForgeBrowserTabController webViewDidClose failed for tab \(self.id, privacy: .public): \(error.localizedDescription, privacy: .public)"
      )
    }
  }

  private func recordDialog(
    kind: String, message: String, defaultText: String? = nil, accepted: Bool,
    responseText: String? = nil
  ) {
    dialogLog.append(
      ForgeBrowserDialogRecord(
        kind: kind,
        message: String(message.prefix(500)),
        defaultText: defaultText,
        accepted: accepted,
        responseText: responseText
      ))
    if dialogLog.count > 30 { dialogLog.removeFirst(dialogLog.count - 30) }
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping () -> Void
  ) {
    if snapshot.background || snapshot.controlState == .agentRunning || webView.window == nil {
      recordDialog(kind: "alert", message: message, accepted: true)
      completionHandler()
      return
    }
    let alert = NSAlert()
    alert.messageText = snapshot.title.isEmpty ? L10n.t("browser.tab.webAlert") : snapshot.title
    alert.informativeText = message
    alert.addButton(withTitle: L10n.t("browser.tab.ok"))
    alert.runModal()
    recordDialog(kind: "alert", message: message, accepted: true)
    completionHandler()
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping (Bool) -> Void
  ) {
    if snapshot.background || snapshot.controlState == .agentRunning || webView.window == nil {
      let accepted = nextDialogAccept
      recordDialog(kind: "confirm", message: message, accepted: accepted)
      completionHandler(accepted)
      return
    }
    let alert = NSAlert()
    alert.messageText = snapshot.title.isEmpty ? L10n.t("browser.tab.confirmAction") : snapshot.title
    alert.informativeText = message
    alert.addButton(withTitle: L10n.t("browser.tab.confirm"))
    alert.addButton(withTitle: L10n.t("browser.tab.cancel"))
    let accepted = alert.runModal() == .alertFirstButtonReturn
    recordDialog(kind: "confirm", message: message, accepted: accepted)
    completionHandler(accepted)
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptTextInputPanelWithPrompt prompt: String,
    defaultText: String?,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping (String?) -> Void
  ) {
    if snapshot.background || snapshot.controlState == .agentRunning || webView.window == nil {
      let accepted = nextDialogAccept
      let reply = accepted ? (nextDialogPromptText ?? defaultText ?? "") : nil
      recordDialog(
        kind: "prompt", message: prompt, defaultText: defaultText, accepted: accepted,
        responseText: reply)
      completionHandler(reply)
      return
    }
    let alert = NSAlert()
    alert.messageText = snapshot.title.isEmpty ? L10n.t("browser.tab.webPrompt") : snapshot.title
    alert.informativeText = prompt
    let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
    field.stringValue = defaultText ?? ""
    alert.accessoryView = field
    alert.addButton(withTitle: L10n.t("browser.tab.confirm"))
    alert.addButton(withTitle: L10n.t("browser.tab.cancel"))
    let accepted = alert.runModal() == .alertFirstButtonReturn
    let reply = accepted ? field.stringValue : nil
    recordDialog(
      kind: "prompt", message: prompt, defaultText: defaultText, accepted: accepted,
      responseText: reply)
    completionHandler(reply)
  }

  func userContentController(
    _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
  ) {
    guard message.name == "forgeBrowserDiag",
      let body = message.body as? [String: Any],
      let kind = body["kind"] as? String
    else { return }
    let entry = ForgeBrowserDiagnosticEntry(
      kind: kind,
      message: body["message"] as? String ?? "",
      url: body["url"] as? String,
      status: body["status"] as? Int,
      timestamp: ForgeBrowserISO8601.nowString()
    )
    diagnostics.append(entry)
    if diagnostics.count > 100 {
      diagnostics.removeFirst(diagnostics.count - 100)
    }
  }
}
