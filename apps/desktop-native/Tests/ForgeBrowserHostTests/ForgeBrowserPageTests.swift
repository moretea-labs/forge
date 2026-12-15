import Foundation
import XCTest

@testable import ForgeBrowserHost

extension ForgeBrowserHostTests {
  func testRpcPageFindViewportAndPDFExport() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let store = await MainActor.run { ForgeBrowserStore(ephemeral: true, downloadDirectory: dir) }
    let server = ForgeBrowserRpcServer(
      store: store, manifestURL: dir.appendingPathComponent("host.json"))
    let manifest = try await server.start()
    defer { server.stop() }

    func callRPC(_ method: String, _ params: [String: Any]) async throws -> [String: Any] {
      var req = URLRequest(url: URL(string: manifest.endpoint)!)
      req.httpMethod = "POST"
      req.setValue("Bearer \(manifest.token)", forHTTPHeaderField: "Authorization")
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.httpBody = try JSONSerialization.data(withJSONObject: [
        "jsonrpc": "2.0",
        "id": UUID().uuidString,
        "method": method,
        "params": params,
      ])
      let (data, resp) = try await URLSession.shared.data(for: req)
      XCTAssertEqual((resp as? HTTPURLResponse)?.statusCode, 200)
      return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    let opened = try await callRPC(
      "tab.open", ["url": "about:blank", "background": true, "profile": "testing"])
    let tabId = try XCTUnwrap((opened["result"] as? [String: Any])?["id"] as? String)
    _ = try await callRPC("page.wait_for_load", ["tabId": tabId, "timeoutMs": 5000])
    _ = try await callRPC(
      "page.eval",
      [
        "tabId": tabId,
        "script":
          #"document.body.innerHTML = '<div id="card" style="width:200px;height:100px;background:#222;color:#fff">Forge Native Browser PDF Test</div>'; return true;"#,
      ])

    // 1. Viewport emulation (mobile preset)
    let vp = try await callRPC(
      "page.set_viewport", ["tabId": tabId, "preset": "mobile", "zoom": 1.25])
    let vpRes = try XCTUnwrap(vp["result"] as? [String: Any])
    XCTAssertEqual(vpRes["width"] as? Int, 390)
    XCTAssertEqual(vpRes["height"] as? Int, 844)
    XCTAssertTrue((vpRes["userAgent"] as? String ?? "").contains("iPhone"))

    // 2. Native find-in-page
    let found = try await callRPC("page.find", ["tabId": tabId, "query": "Native Browser"])
    XCTAssertEqual((found["result"] as? [String: Any])?["matchFound"] as? Bool, true)
    let missed = try await callRPC("page.find", ["tabId": tabId, "query": "NonExistentTokenXYZ"])
    XCTAssertEqual((missed["result"] as? [String: Any])?["matchFound"] as? Bool, false)

    // 3. Native PDF export (base64)
    let pdf = try await callRPC("page.pdf", ["tabId": tabId, "asBase64": true])
    let pdfRes = try XCTUnwrap(pdf["result"] as? [String: Any])
    let b64 = try XCTUnwrap(pdfRes["dataBase64"] as? String)
    let pdfData = try XCTUnwrap(Data(base64Encoded: b64))
    XCTAssertTrue(String(decoding: pdfData.prefix(5), as: UTF8.self) == "%PDF-")

    // 4. Element-scoped screenshot
    let shot = try await callRPC("page.screenshot", ["tabId": tabId, "selector": "#card"])
    let shotB64 = try XCTUnwrap((shot["result"] as? [String: Any])?["dataBase64"] as? String)
    let shotData = try XCTUnwrap(Data(base64Encoded: shotB64))
    XCTAssertEqual(Array(shotData.prefix(4)), [0x89, 0x50, 0x4E, 0x47])
  }

  func testRpcJavaScriptDialogsAndUnhandledRejectionDiagnostics() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let store = await MainActor.run { ForgeBrowserStore(ephemeral: true) }
    let server = ForgeBrowserRpcServer(
      store: store, manifestURL: dir.appendingPathComponent("host.json"))
    let manifest = try await server.start()
    defer { server.stop() }

    func callRPC(_ method: String, _ params: [String: Any]) async throws -> [String: Any] {
      var req = URLRequest(url: URL(string: manifest.endpoint)!)
      req.httpMethod = "POST"
      req.setValue("Bearer \(manifest.token)", forHTTPHeaderField: "Authorization")
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.httpBody = try JSONSerialization.data(withJSONObject: [
        "jsonrpc": "2.0",
        "id": UUID().uuidString,
        "method": method,
        "params": params,
      ])
      let (data, resp) = try await URLSession.shared.data(for: req)
      XCTAssertEqual((resp as? HTTPURLResponse)?.statusCode, 200)
      return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    let opened = try await callRPC(
      "tab.open", ["url": "about:blank", "background": true, "profile": "testing"])
    let tabId = try XCTUnwrap((opened["result"] as? [String: Any])?["id"] as? String)
    _ = try await callRPC("page.wait_for_load", ["tabId": tabId, "timeoutMs": 5000])

    // 1. Configure reject on confirm
    _ = try await callRPC("page.set_dialog_handler", ["tabId": tabId, "accept": false])
    let cRes = try await callRPC(
      "page.eval", ["tabId": tabId, "script": "return confirm('Delete item?');"])
    XCTAssertEqual((cRes["result"] as? [String: Any])?["value"] as? Bool, false)

    // 2. Configure accept + text on prompt
    _ = try await callRPC(
      "page.set_dialog_handler", ["tabId": tabId, "accept": true, "promptText": "4242"])
    let pRes = try await callRPC(
      "page.eval", ["tabId": tabId, "script": "return prompt('Enter code:');"])
    XCTAssertEqual((pRes["result"] as? [String: Any])?["value"] as? String, "4242")

    // 3. Alert
    _ = try await callRPC("page.eval", ["tabId": tabId, "script": "alert('Done'); return true;"])

    let dlgRes = try await callRPC("page.dialogs", ["tabId": tabId])
    let dialogs = try XCTUnwrap(
      (dlgRes["result"] as? [String: Any])?["dialogs"] as? [[String: Any]])
    XCTAssertEqual(dialogs.count, 3)
    XCTAssertEqual(dialogs[0]["kind"] as? String, "confirm")
    XCTAssertEqual(dialogs[0]["accepted"] as? Bool, false)
    XCTAssertEqual(dialogs[1]["kind"] as? String, "prompt")
    XCTAssertEqual(dialogs[1]["responseText"] as? String, "4242")
    XCTAssertEqual(dialogs[2]["kind"] as? String, "alert")

    // 4. Unhandled promise rejection captured in diagnostics
    _ = try await callRPC(
      "page.eval",
      ["tabId": tabId, "script": "Promise.reject(new Error('boom_phase13')); return true;"])
    try? await Task.sleep(nanoseconds: 150_000_000)
    let diagRes = try await callRPC("page.diagnostics", ["tabId": tabId])
    let diags = try XCTUnwrap(diagRes["result"] as? [[String: Any]])
    XCTAssertTrue(
      diags.contains(where: { ($0["message"] as? String ?? "").contains("boom_phase13") }))
  }

  func testRpcScrollWaitForURLAndWaitForFunction() async throws {
    let store = await MainActor.run { ForgeBrowserStore(ephemeral: true) }
    let manifestURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-browser-scroll-wait-\(UUID().uuidString).json")
    let server = ForgeBrowserRpcServer(store: store, manifestURL: manifestURL)
    defer {
      server.stop()
      try? FileManager.default.removeItem(at: manifestURL)
    }
    _ = try await server.start()

    let data = try Data(contentsOf: manifestURL)
    let manifest = try JSONDecoder().decode(ForgeBrowserHostManifest.self, from: data)
    let rpcURL = URL(string: manifest.endpoint)!

    let openResp = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "tab.open",
      params: ["url": "about:blank", "background": true]
    )
    let tabId = ((openResp["result"] as? [String: Any])?["id"] as? String) ?? ""
    XCTAssertFalse(tabId.isEmpty)

    _ = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "page.wait_for_load",
      params: ["tabId": tabId, "timeoutMs": 5000]
    )

    _ = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "page.eval",
      params: [
        "tabId": tabId,
        "script": """
        document.body.innerHTML = '<div style="height:2400px"><div id="target" style="margin-top:1200px">Target</div></div>';
        setTimeout(() => { window.__forgeReady = 'ok'; }, 60);
        return true;
        """,
      ]
    )

    let scrollResp = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "page.scroll",
      params: ["tabId": tabId, "position": "bottom"]
    )
    let scrollRes = scrollResp["result"] as? [String: Any]
    XCTAssertEqual(scrollRes?["scrolled"] as? Bool, true)

    let urlResp = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "page.wait_for_url",
      params: ["tabId": tabId, "contains": "about:blank", "timeoutMs": 3000]
    )
    let urlRes = urlResp["result"] as? [String: Any]
    XCTAssertEqual(urlRes?["matched"] as? Bool, true)

    let fnResp = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "page.wait_for_function",
      params: ["tabId": tabId, "script": "window.__forgeReady === 'ok'", "timeoutMs": 3000]
    )
    let fnRes = fnResp["result"] as? [String: Any]
    XCTAssertEqual(fnRes?["satisfied"] as? Bool, true)
  }

  func testDuplicateTabAndReopenClosedTabStack() async throws {
    let store = await MainActor.run { ForgeBrowserStore(ephemeral: true) }
    let manifestURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-browser-reopen-\(UUID().uuidString).json")
    let server = ForgeBrowserRpcServer(store: store, manifestURL: manifestURL)
    defer {
      server.stop()
      try? FileManager.default.removeItem(at: manifestURL)
    }
    _ = try await server.start()

    let data = try Data(contentsOf: manifestURL)
    let manifest = try JSONDecoder().decode(ForgeBrowserHostManifest.self, from: data)
    let rpcURL = URL(string: manifest.endpoint)!

    let openResp = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "tab.open",
      params: ["url": "https://example.com/oauth", "background": false, "profile": "work"]
    )
    let tabId = ((openResp["result"] as? [String: Any])?["id"] as? String) ?? ""
    XCTAssertFalse(tabId.isEmpty)

    let dupResp = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "tab.duplicate",
      params: ["tabId": tabId]
    )
    let dupTab = dupResp["result"] as? [String: Any]
    let dupId = (dupTab?["id"] as? String) ?? ""
    XCTAssertFalse(dupId.isEmpty)
    XCTAssertNotEqual(dupId, tabId)
    XCTAssertEqual(dupTab?["profile"] as? String, "work")

    _ = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "tab.close",
      params: ["tabId": dupId]
    )

    let reopenResp = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "tab.reopen_closed",
      params: [:]
    )
    let reopenRes = reopenResp["result"] as? [String: Any]
    XCTAssertEqual(reopenRes?["reopened"] as? Bool, true)
    let restoredTab = reopenRes?["tab"] as? [String: Any]
    XCTAssertEqual(restoredTab?["profile"] as? String, "work")
    XCTAssertTrue(((restoredTab?["url"] as? String) ?? "").contains("example.com/oauth"))
  }

  func testHistoryStoreRecordsDeduplicatesSearchesAndClearsViaRpc() async throws {
    let store = await MainActor.run { ForgeBrowserStore(ephemeral: true) }
    await MainActor.run {
      store.historyStore.record(
        url: "https://github.com/openai", title: "GitHub", profile: "default")
      store.historyStore.record(
        url: "https://developer.apple.com", title: "Apple Developer", profile: "work")
      store.historyStore.record(
        url: "https://github.com/openai", title: "GitHub Org", profile: "default")
      store.historyStore.record(url: "about:blank", title: "Blank", profile: "default")
    }

    let manifestURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-browser-history-\(UUID().uuidString).json")
    let server = ForgeBrowserRpcServer(store: store, manifestURL: manifestURL)
    defer {
      server.stop()
      try? FileManager.default.removeItem(at: manifestURL)
    }
    _ = try await server.start()

    let data = try Data(contentsOf: manifestURL)
    let manifest = try JSONDecoder().decode(ForgeBrowserHostManifest.self, from: data)
    let rpcURL = URL(string: manifest.endpoint)!

    let listResp = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "history.list",
      params: ["query": "github"]
    )
    let listRes = listResp["result"] as? [String: Any]
    let entries = listRes?["entries"] as? [[String: Any]] ?? []
    XCTAssertEqual(entries.count, 1)
    XCTAssertEqual(entries.first?["title"] as? String, "GitHub Org")
    XCTAssertEqual(entries.first?["visitCount"] as? Int, 2)

    _ = try await callRPC(url: rpcURL, token: manifest.token, method: "history.clear", params: [:])
    let afterClear = try await callRPC(
      url: rpcURL, token: manifest.token, method: "history.list", params: [:])
    let afterEntries =
      (afterClear["result"] as? [String: Any])?["entries"] as? [[String: Any]] ?? []
    XCTAssertTrue(afterEntries.isEmpty)
  }

  func testOmniboxResolvesURLsSearchQueriesAndBlocksUnsafeSchemes() {
    XCTAssertEqual(
      ForgeBrowserURLPolicy.resolveOmniboxInput("github.com")?.absoluteString,
      "https://github.com"
    )
    XCTAssertEqual(
      ForgeBrowserURLPolicy.resolveOmniboxInput("localhost:3000")?.absoluteString,
      "http://localhost:3000"
    )
    let search = ForgeBrowserURLPolicy.resolveOmniboxInput("swiftui wkwebview guide")
    XCTAssertEqual(search?.host, "www.google.com")
    XCTAssertTrue(search?.absoluteString.contains("swiftui") == true)
    let singleWord = ForgeBrowserURLPolicy.resolveOmniboxInput("weather")
    XCTAssertEqual(singleWord?.host, "www.google.com")
    XCTAssertNil(ForgeBrowserURLPolicy.resolveOmniboxInput("javascript:alert(1)"))
    XCTAssertNil(ForgeBrowserURLPolicy.resolveOmniboxInput("file:///etc/passwd"))
  }

  func testRpcAddStyleAndReaderArticleExtraction() async throws {
    let store = await MainActor.run { ForgeBrowserStore(ephemeral: true) }
    let manifestURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-browser-reader-\(UUID().uuidString).json")
    let server = ForgeBrowserRpcServer(store: store, manifestURL: manifestURL)
    defer {
      server.stop()
      try? FileManager.default.removeItem(at: manifestURL)
    }
    _ = try await server.start()

    let data = try Data(contentsOf: manifestURL)
    let manifest = try JSONDecoder().decode(ForgeBrowserHostManifest.self, from: data)
    let rpcURL = URL(string: manifest.endpoint)!

    let openResp = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "tab.open",
      params: ["url": "about:blank", "background": true]
    )
    let tabId = ((openResp["result"] as? [String: Any])?["id"] as? String) ?? ""
    _ = try await callRPC(
      url: rpcURL, token: manifest.token, method: "page.wait_for_load",
      params: ["tabId": tabId, "timeoutMs": 5000])
    _ = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "page.eval",
      params: [
        "tabId": tabId,
        "script":
          "document.body.innerHTML = '<nav>Menu Noise</nav><article><h1>Forge Guide</h1><p>Core article content here.</p></article><footer>Copyright</footer>'; return true;",
      ]
    )

    let cssResp = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "page.add_style",
      params: ["tabId": tabId, "css": "article { color: rgb(10, 20, 30); }"]
    )
    XCTAssertEqual((cssResp["result"] as? [String: Any])?["injected"] as? Bool, true)

    let readerResp = try await callRPC(
      url: rpcURL,
      token: manifest.token,
      method: "page.reader_extract",
      params: ["tabId": tabId, "maxChars": 4000]
    )
    let readerRes = readerResp["result"] as? [String: Any]
    let text = (readerRes?["text"] as? String) ?? ""
    XCTAssertTrue(text.contains("Core article content here."))
    XCTAssertFalse(text.contains("Menu Noise"))
    XCTAssertFalse(text.contains("Copyright"))
  }

}
