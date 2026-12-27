import AppKit
import Foundation
import WebKit

public enum ForgeBrowserViewportPreset: String, Sendable {
  case desktop
  case tablet
  case mobile

  public var size: CGSize {
    switch self {
    case .desktop: return CGSize(width: 1280, height: 800)
    case .tablet: return CGSize(width: 820, height: 1180)
    case .mobile: return CGSize(width: 390, height: 844)
    }
  }

  public var userAgent: String? {
    switch self {
    case .desktop:
      return nil
    case .tablet:
      return
        "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
    case .mobile:
      return
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
    }
  }
}

extension ForgeBrowserStore {
  public func findInPage(
    tabId: String,
    query: String,
    backwards: Bool = false,
    caseSensitive: Bool = false
  ) async throws -> Bool {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return false }
    let config = WKFindConfiguration()
    config.backwards = backwards
    config.caseSensitive = caseSensitive
    config.wraps = true
    let result = try await session.webView.find(trimmed, configuration: config)
    if result.matchFound { return true }
    if session.webView.window == nil {
      let payload =
        String(data: try JSONSerialization.data(withJSONObject: [trimmed]), encoding: .utf8) ?? "[]"
      let cs = caseSensitive ? "true" : "false"
      let script =
        "const q = (\(payload))[0]; const text = String((document.body && document.body.textContent) || ''); return \(cs) ? text.includes(q) : text.toLowerCase().includes(q.toLowerCase());"
      let raw = try await evaluateScript(tabId: tabId, script: script)
      return (raw as? Bool) ?? false
    }
    return false
  }

  public func setViewport(
    tabId: String,
    preset: String? = nil,
    width: Double? = nil,
    height: Double? = nil,
    userAgent: String? = nil,
    zoom: Double? = nil
  ) throws -> [String: Any] {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    let presetEnum = preset.flatMap { ForgeBrowserViewportPreset(rawValue: $0.lowercased()) }
    let fallbackWidth = Double(presetEnum?.size.width ?? session.webView.frame.width)
    let fallbackHeight = Double(presetEnum?.size.height ?? session.webView.frame.height)
    let rawWidth = (width?.isFinite == true ? width : nil) ?? (fallbackWidth.isFinite ? fallbackWidth : 1280)
    let rawHeight = (height?.isFinite == true ? height : nil) ?? (fallbackHeight.isFinite ? fallbackHeight : 800)
    let targetWidth = min(max(rawWidth, 320), 3840)
    let targetHeight = min(max(rawHeight, 320), 2400)

    session.webView.frame = NSRect(x: 0, y: 0, width: targetWidth, height: targetHeight)
    if let userAgent {
      session.webView.customUserAgent = userAgent.isEmpty ? nil : userAgent
    } else if let presetEnum {
      session.webView.customUserAgent = presetEnum.userAgent
    }
    if let zoom, zoom.isFinite {
      session.webView.pageZoom = min(max(zoom, 0.25), 3.0)
    }

    return [
      "ok": true,
      "tabId": tabId,
      "width": Int(targetWidth),
      "height": Int(targetHeight),
      "zoom": Double(session.webView.pageZoom),
      "userAgent": session.webView.customUserAgent ?? "",
    ]
  }

  public func exportPDF(
    tabId: String,
    filename: String? = nil,
    asBase64: Bool = false
  ) async throws -> [String: Any] {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    let pdfData = try await session.webView.pdf(configuration: WKPDFConfiguration())
    if asBase64 {
      return [
        "ok": true,
        "tabId": tabId,
        "mimeType": "application/pdf",
        "bytesWritten": pdfData.count,
        "dataBase64": pdfData.base64EncodedString(),
      ]
    }
    let rawName =
      (filename?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
      ? filename!
      : ((session.snapshot.title.isEmpty ? "page" : session.snapshot.title) + ".pdf")
    var safeName = ForgeBrowserDownloadManager.sanitizeFilename(rawName, fallbackId: tabId)
    if !safeName.lowercased().hasSuffix(".pdf") { safeName += ".pdf" }

    let profile = ForgeBrowserProfileStore.normalizeProfileId(session.snapshot.profile)
    let dir = downloadManager.baseDirectory.appendingPathComponent(profile, isDirectory: true)
    let dest = dir.appendingPathComponent(safeName)
    let savedPath = try await Task.detached(priority: .utility) { () throws -> String in
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      var candidate = dest
      let stem = candidate.deletingPathExtension().lastPathComponent
      var idx = 2
      while FileManager.default.fileExists(atPath: candidate.path) {
        candidate = dir.appendingPathComponent("\(stem)-\(idx).pdf")
        idx += 1
      }
      try pdfData.write(to: candidate, options: .atomic)
      return candidate.path
    }.value

    return [
      "ok": true,
      "tabId": tabId,
      "mimeType": "application/pdf",
      "bytesWritten": pdfData.count,
      "localPath": savedPath,
    ]
  }

  public func adjustZoom(tabId: String, delta: Double? = nil, reset: Bool = false) throws -> Double
  {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    if reset {
      session.webView.pageZoom = 1.0
    } else if let delta, delta.isFinite {
      session.webView.pageZoom = min(max(session.webView.pageZoom + delta, 0.5), 3.0)
    }
    return Double(session.webView.pageZoom)
  }

  public func takeElementScreenshotBase64(tabId: String, selector: String) async throws -> String {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    let payload =
      String(data: try JSONSerialization.data(withJSONObject: [selector]), encoding: .utf8) ?? "[]"
    let script =
      "const sel = (\(payload))[0]; const el = document.querySelector(sel); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height };"
    guard let rectDict = try await evaluateScript(tabId: tabId, script: script) as? [String: Any],
      let x = (rectDict["x"] as? Double) ?? (rectDict["x"] as? Int).map(Double.init),
      let y = (rectDict["y"] as? Double) ?? (rectDict["y"] as? Int).map(Double.init),
      let w = (rectDict["w"] as? Double) ?? (rectDict["w"] as? Int).map(Double.init),
      let h = (rectDict["h"] as? Double) ?? (rectDict["h"] as? Int).map(Double.init),
      w >= 1, h >= 1
    else {
      throw ForgeBrowserError.scriptFailed(
        "Element not found or empty bounds for screenshot: \(selector)")
    }
    let elementRect = CGRect(x: x, y: y, width: w, height: h)
    let visibleRect = elementRect.intersection(session.webView.bounds)
    guard !visibleRect.isNull, visibleRect.width >= 1, visibleRect.height >= 1 else {
      throw ForgeBrowserError.scriptFailed(
        "Element is outside viewport bounds for screenshot: \(selector)")
    }
    let config = WKSnapshotConfiguration()
    config.rect = visibleRect
    let image = try await session.webView.takeSnapshot(configuration: config)
    guard let tiff = image.tiffRepresentation else {
      throw ForgeBrowserError.scriptFailed("Failed to encode element PNG snapshot")
    }
    return try await Task.detached(priority: .userInitiated) {
      guard let rep = NSBitmapImageRep(data: tiff),
        let png = rep.representation(using: .png, properties: [:])
      else {
        throw ForgeBrowserError.scriptFailed("Failed to encode element PNG snapshot")
      }
      return png.base64EncodedString()
    }.value
  }

  public func dialogs(tabId: String) throws -> [ForgeBrowserDialogRecord] {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    return session.dialogLog
  }

  public func setDialogHandler(tabId: String, accept: Bool, promptText: String?) throws {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    session.nextDialogAccept = accept
    session.nextDialogPromptText = promptText
  }

  public func scroll(
    tabId: String,
    selector: String? = nil,
    x: Double? = nil,
    y: Double? = nil,
    position: String? = nil
  ) async throws -> [String: Any] {
    guard sessions[tabId] != nil else { throw ForgeBrowserError.tabNotFound(tabId) }
    let payloadObj: [String: Any] = [
      "selector": selector ?? "",
      "x": (x?.isFinite == true ? x : nil) ?? NSNull(),
      "y": (y?.isFinite == true ? y : nil) ?? NSNull(),
      "position": (position ?? "").lowercased(),
    ]
    guard JSONSerialization.isValidJSONObject(payloadObj) else {
      throw ForgeBrowserError.scriptFailed("Scroll payload is not valid JSON")
    }
    let payload =
      String(data: try JSONSerialization.data(withJSONObject: payloadObj), encoding: .utf8) ?? "{}"
    let script = """
      const opts = \(payload);
      if (opts.selector) {
        const el = document.querySelector(opts.selector);
        if (!el) return { scrolled: false, error: 'Element not found' };
        el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
      } else if (opts.position === 'top') {
        window.scrollTo(0, 0);
      } else if (opts.position === 'bottom') {
        window.scrollTo(0, document.documentElement.scrollHeight || document.body.scrollHeight || 0);
      } else if (opts.x !== null || opts.y !== null) {
        window.scrollBy(Number(opts.x || 0), Number(opts.y || 0));
      }
      return { scrolled: true, scrollX: window.scrollX || 0, scrollY: window.scrollY || 0 };
      """
    let value = try await evaluateScript(tabId: tabId, script: script)
    return (value as? [String: Any]) ?? ["scrolled": true]
  }

  public func waitForURL(
    tabId: String,
    contains substring: String,
    timeoutMs: Int = 10_000
  ) async throws -> [String: Any] {
    guard sessions[tabId] != nil else { throw ForgeBrowserError.tabNotFound(tabId) }
    let needle = substring.trimmingCharacters(in: .whitespacesAndNewlines)
    let deadline = Date().addingTimeInterval(Double(max(200, min(timeoutMs, 60_000))) / 1000.0)
    while Date() < deadline {
      guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
      let current = session.webView.url?.absoluteString ?? session.snapshot.url
      if needle.isEmpty || current.contains(needle) {
        return ["matched": true, "url": current]
      }
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    let current = sessions[tabId]?.webView.url?.absoluteString ?? ""
    throw ForgeBrowserError.scriptFailed(
      "Timed out waiting for URL containing '\(needle)' (current: \(current))")
  }

  public func waitForFunction(
    tabId: String,
    script: String,
    timeoutMs: Int = 10_000
  ) async throws -> [String: Any] {
    guard sessions[tabId] != nil else { throw ForgeBrowserError.tabNotFound(tabId) }
    let trimmed = script.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw ForgeBrowserError.unsupportedAction("Empty script for waitForFunction")
    }
    let wrapped = trimmed.contains("return ") ? trimmed : "return Boolean(\(trimmed));"
    let deadline = Date().addingTimeInterval(Double(max(200, min(timeoutMs, 60_000))) / 1000.0)
    var lastErrorMessage: String?
    while Date() < deadline {
      do {
        let value = try await evaluateScript(tabId: tabId, script: wrapped)
        if let b = value as? Bool, b {
          return ["satisfied": true, "value": true]
        }
        if let n = value as? NSNumber, n.boolValue {
          return ["satisfied": true, "value": n]
        }
        if let s = value as? String, !s.isEmpty {
          return ["satisfied": true, "value": s]
        }
      } catch let error as ForgeBrowserError {
        if case .tabNotFound = error {
          throw error
        }
        if case .scriptFailed(let detail) = error {
          lastErrorMessage = detail
        } else {
          lastErrorMessage = String(describing: error)
        }
      } catch {
        lastErrorMessage = error.localizedDescription
      }
      try await Task.sleep(nanoseconds: 120_000_000)
    }
    if let lastErrorMessage, !lastErrorMessage.isEmpty {
      throw ForgeBrowserError.scriptFailed(
        "Timed out waiting for predicate function (last error: \(lastErrorMessage))")
    }
    throw ForgeBrowserError.scriptFailed("Timed out waiting for predicate function")
  }

  public func injectStyle(tabId: String, css: String) async throws -> [String: Any] {
    guard sessions[tabId] != nil else { throw ForgeBrowserError.tabNotFound(tabId) }
    let payload =
      String(data: try JSONSerialization.data(withJSONObject: [css]), encoding: .utf8) ?? "[]"
    let script = """
      const cssText = (\(payload))[0] || "";
      const style = document.createElement("style");
      style.setAttribute("data-forge-injected", "1");
      style.textContent = cssText;
      (document.head || document.documentElement).appendChild(style);
      return { injected: true, bytes: cssText.length };
      """
    let val = try await evaluateScript(tabId: tabId, script: script)
    return (val as? [String: Any]) ?? ["injected": true]
  }

  public func extractReadableArticle(tabId: String, maxChars: Int = 12_000) async throws -> [String:
    Any]
  {
    guard sessions[tabId] != nil else { throw ForgeBrowserError.tabNotFound(tabId) }
    let cap = max(500, min(maxChars, 50_000))
    let script = """
      const root = document.querySelector("article") || document.querySelector("main") || document.body;
      if (!root) return { title: document.title || "", url: location.href, text: "", wordCount: 0 };
      const clone = root.cloneNode(true);
      clone.querySelectorAll("script,style,noscript,nav,footer,aside,[role=navigation],[aria-hidden=true]").forEach((el) => el.remove());
      const raw = (clone.innerText || clone.textContent || "").replace(/\\n{3,}/g, "\\n\\n").trim();
      const clipped = raw.slice(0, \(cap));
      const words = clipped ? clipped.split(/\\s+/).filter(Boolean).length : 0;
      const headings = Array.from(clone.querySelectorAll("h1,h2,h3")).slice(0, 20).map((h) => (h.textContent || "").trim()).filter(Boolean);
      return { title: document.title || "", url: location.href, headings, text: clipped, wordCount: words };
      """
    let val = try await evaluateScript(tabId: tabId, script: script)
    return (val as? [String: Any]) ?? ["title": "", "url": "", "text": "", "wordCount": 0]
  }

}
