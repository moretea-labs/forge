import Foundation
import XCTest

@testable import ForgeBrowserHost

final class ForgeBrowserHostTests: XCTestCase {
  func testURLPolicyBlocksUnsafeSchemesAndNormalizesDomains() {
    XCTAssertNil(ForgeBrowserURLPolicy.normalizeAndValidate(""))
    XCTAssertNil(ForgeBrowserURLPolicy.normalizeAndValidate("file:///etc/passwd"))
    XCTAssertNil(ForgeBrowserURLPolicy.normalizeAndValidate("javascript:alert(1)"))
    XCTAssertNil(ForgeBrowserURLPolicy.normalizeAndValidate("data:text/html,hi"))

    XCTAssertEqual(
      ForgeBrowserURLPolicy.normalizeAndValidate("about:blank")?.absoluteString, "about:blank")
    XCTAssertEqual(
      ForgeBrowserURLPolicy.normalizeAndValidate("github.com")?.absoluteString, "https://github.com"
    )
    XCTAssertEqual(
      ForgeBrowserURLPolicy.normalizeAndValidate("localhost:3000")?.absoluteString,
      "http://localhost:3000")
    XCTAssertEqual(
      ForgeBrowserURLPolicy.normalizeAndValidate("https://example.com/path")?.absoluteString,
      "https://example.com/path")
  }

  func testProfileStoreGeneratesDeterministicIsolatedUUIDs() {
    let devA = ForgeBrowserProfileStore.deterministicUUID(for: "developer")
    let devB = ForgeBrowserProfileStore.deterministicUUID(for: "developer")
    let growth = ForgeBrowserProfileStore.deterministicUUID(for: "growth")
    XCTAssertEqual(devA, devB)
    XCTAssertNotEqual(devA, growth)
    XCTAssertEqual(ForgeBrowserProfileStore.normalizeProfileId("  Growth Ops! "), "growth-ops-")
    XCTAssertEqual(ForgeBrowserProfileStore.normalizeProfileId(nil), "default")
  }

  @MainActor
  func testStoreManagesBackgroundTabsAndHandoffLifecycle() throws {
    let store = ForgeBrowserStore(ephemeral: true)
    let tab1 = try store.openTab(urlString: "about:blank", background: false)
    let tab2 = try store.openTab(urlString: "about:blank", background: true)

    XCTAssertEqual(store.tabs.count, 2)
    XCTAssertEqual(store.selectedTabId, tab1.id, "Background tab must not steal active selection")
    XCTAssertEqual(tab2.controlState, .agentRunning)
    XCTAssertEqual(store.agentRunningCount, 1)

    let handoff = try store.requestHandoff(tabId: tab2.id, reason: "需要完成 2FA 验证")
    XCTAssertEqual(handoff.controlState, .awaitingHandoff)
    XCTAssertEqual(store.selectedTabId, tab2.id, "Handoff should bring tab into view for the user")
    XCTAssertEqual(store.pendingHandoffCount, 1)

    let resumed = try store.resolveHandoff(tabId: tab2.id)
    XCTAssertEqual(resumed.controlState, .agentRunning)
    XCTAssertEqual(store.pendingHandoffCount, 0)

    try store.closeTab(tab1.id)
    try store.closeTab(tab2.id)
    XCTAssertTrue(store.tabs.isEmpty)
  }

  func testRpcServerLoopbackAuthManifestAndTabOperations() async throws {
    let store = await MainActor.run { ForgeBrowserStore(ephemeral: true) }
    let manifestURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-browser-host-test-\(UUID().uuidString).json")
    let server = ForgeBrowserRpcServer(store: store, manifestURL: manifestURL)
    let manifest = try await server.start()
    defer { server.stop() }

    XCTAssertTrue(FileManager.default.fileExists(atPath: manifestURL.path))
    let attrs = try FileManager.default.attributesOfItem(atPath: manifestURL.path)
    XCTAssertEqual((attrs[.posixPermissions] as? NSNumber)?.intValue, 0o600)

    // 1. Unauthorized request must be rejected with 401.
    let healthURL = try XCTUnwrap(URL(string: manifest.healthEndpoint))
    let (_, unauthResp) = try await URLSession.shared.data(from: healthURL)
    XCTAssertEqual((unauthResp as? HTTPURLResponse)?.statusCode, 401)

    // 2. Authorized health check.
    var authHealthReq = URLRequest(url: healthURL)
    authHealthReq.setValue("Bearer \(manifest.token)", forHTTPHeaderField: "Authorization")
    let (healthData, healthResp) = try await URLSession.shared.data(for: authHealthReq)
    XCTAssertEqual((healthResp as? HTTPURLResponse)?.statusCode, 200)
    let healthJSON = try XCTUnwrap(
      try JSONSerialization.jsonObject(with: healthData) as? [String: Any])
    XCTAssertEqual(healthJSON["ok"] as? Bool, true)

    // 3. Open background tab, list tabs, request/resolve handoff, close tab via JSON-RPC.
    let rpcURL = try XCTUnwrap(URL(string: manifest.endpoint))
    let openResult = try await callRPC(
      url: rpcURL, token: manifest.token, method: "tab.open",
      params: [
        "url": "about:blank",
        "background": true,
        "profile": "developer",
      ])
    let tabId = try XCTUnwrap((openResult["result"] as? [String: Any])?["id"] as? String)
    XCTAssertEqual((openResult["result"] as? [String: Any])?["profile"] as? String, "developer")

    let profilesRes = try await callRPC(
      url: rpcURL, token: manifest.token, method: "profile.list", params: [:])
    let profiles = try XCTUnwrap(profilesRes["result"] as? [[String: Any]])
    XCTAssertGreaterThanOrEqual(profiles.count, 4)

    let listResult = try await callRPC(
      url: rpcURL, token: manifest.token, method: "tab.list", params: [:])
    let list = try XCTUnwrap(listResult["result"] as? [[String: Any]])
    XCTAssertEqual(list.count, 1)

    _ = try await callRPC(
      url: rpcURL, token: manifest.token, method: "handoff.request",
      params: [
        "tabId": tabId,
        "reason": "请扫码登录",
      ])
    let statusPending = try await callRPC(
      url: rpcURL, token: manifest.token, method: "handoff.status",
      params: [
        "tabId": tabId
      ])
    XCTAssertEqual((statusPending["result"] as? [String: Any])?["resolved"] as? Bool, false)

    _ = try await callRPC(
      url: rpcURL, token: manifest.token, method: "handoff.resolve",
      params: [
        "tabId": tabId
      ])
    let statusResolved = try await callRPC(
      url: rpcURL, token: manifest.token, method: "handoff.status",
      params: [
        "tabId": tabId
      ])
    XCTAssertEqual((statusResolved["result"] as? [String: Any])?["resolved"] as? Bool, true)

    let actionLogRes = try await callRPC(
      url: rpcURL, token: manifest.token, method: "tab.action_log", params: ["tabId": tabId])
    let actionLog = try XCTUnwrap(actionLogRes["result"] as? [[String: Any]])
    XCTAssertEqual(actionLog.last?["action"] as? String, "handoff")

    let clearRes = try await callRPC(
      url: rpcURL, token: manifest.token, method: "profile.clear_data",
      params: ["profile": "testing"])
    XCTAssertEqual((clearRes["result"] as? [String: Any])?["profile"] as? String, "testing")

    _ = try await callRPC(
      url: rpcURL, token: manifest.token, method: "tab.close", params: ["tabId": tabId])
    server.stop()
    XCTAssertFalse(FileManager.default.fileExists(atPath: manifestURL.path))
  }

  func callRPC(url: URL, token: String, method: String, params: [String: Any]) async throws
    -> [String: Any]
  {
    var req = URLRequest(url: url)
    req.httpMethod = "POST"
    req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try JSONSerialization.data(withJSONObject: [
      "jsonrpc": "2.0",
      "id": UUID().uuidString,
      "method": method,
      "params": params,
    ])
    let (data, resp) = try await URLSession.shared.data(for: req)
    XCTAssertEqual((resp as? HTTPURLResponse)?.statusCode, 200)
    return try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
  }

  func testRpcServerDecodesChunkedTransferEncodingRequests() async throws {
    let store = await MainActor.run { ForgeBrowserStore(ephemeral: true) }
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "forge-browser-chunked-\(UUID().uuidString)")
    let manifestURL = tempDir.appendingPathComponent("client-browser-host.json")
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let server = ForgeBrowserRpcServer(store: store, manifestURL: manifestURL)
    let manifest = try await server.start()
    defer { server.stop() }

    let url = try XCTUnwrap(URL(string: manifest.endpoint))
    let port = try XCTUnwrap(url.port)
    let body = #"{"jsonrpc":"2.0","id":"chunk_1","method":"profile.list","params":{}}"#
    let bodyData = Data(body.utf8)
    let part1 = bodyData.prefix(20)
    let part2 = bodyData.dropFirst(20)
    let chunkedPayload =
      "POST /rpc HTTP/1.1\r\n"
      + "Host: 127.0.0.1:\(port)\r\n"
      + "Authorization: Bearer \(manifest.token)\r\n"
      + "Content-Type: application/json\r\n"
      + "Transfer-Encoding: chunked\r\n\r\n"
      + String(format: "%x\r\n", part1.count) + String(decoding: part1, as: UTF8.self) + "\r\n"
      + String(format: "%x\r\n", part2.count) + String(decoding: part2, as: UTF8.self) + "\r\n"
      + "0\r\n\r\n"

    let sock = socket(AF_INET, SOCK_STREAM, 0)
    XCTAssertGreaterThanOrEqual(sock, 0)
    defer { close(sock) }
    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = in_port_t(UInt16(port).bigEndian)
    inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr)
    let connectResult = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        connect(sock, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    XCTAssertEqual(connectResult, 0)

    let reqBytes = Array(chunkedPayload.utf8)
    _ = reqBytes.withUnsafeBytes { send(sock, $0.baseAddress, $0.count, 0) }

    var responseData = Data()
    var buf = [UInt8](repeating: 0, count: 4096)
    while true {
      let n = recv(sock, &buf, buf.count, 0)
      if n <= 0 { break }
      responseData.append(buf, count: n)
    }
    let responseText = String(decoding: responseData, as: UTF8.self)
    XCTAssertTrue(responseText.hasPrefix("HTTP/1.1 200 OK"), "Unexpected response: \(responseText)")
    XCTAssertTrue(responseText.contains("\"developer\""))
  }

  func testRpcCookieAndActivateLifecycle() async throws {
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

    // Open a background tab then activate it
    let opened = try await callRPC(
      "tab.open", ["url": "about:blank", "background": true, "profile": "testing"])
    let tabId = try XCTUnwrap((opened["result"] as? [String: Any])?["id"] as? String)
    let activated = try await callRPC("tab.activate", ["tabId": tabId])
    XCTAssertEqual((activated["result"] as? [String: Any])?["background"] as? Bool, false)

    // Set HttpOnly cookie via native WKHTTPCookieStore, list it, then delete it
    let setRes = try await callRPC(
      "cookie.set",
      [
        "profile": "testing",
        "name": "forge_session",
        "value": "tok_phase7",
        "domain": "example.com",
        "path": "/",
        "secure": true,
        "httpOnly": true,
      ])
    let setResult = try XCTUnwrap(setRes["result"] as? [String: Any])
    XCTAssertEqual(setResult["ok"] as? Bool, true)
    XCTAssertEqual((setResult["cookie"] as? [String: Any])?["isHTTPOnly"] as? Bool, true)

    let listRes = try await callRPC("cookie.list", ["profile": "testing", "domain": "example.com"])
    let cookies = try XCTUnwrap(
      (listRes["result"] as? [String: Any])?["cookies"] as? [[String: Any]])
    XCTAssertTrue(
      cookies.contains(where: {
        ($0["name"] as? String) == "forge_session" && ($0["value"] as? String) == "tok_phase7"
      }))

    let delRes = try await callRPC(
      "cookie.delete", ["profile": "testing", "name": "forge_session", "domain": "example.com"])
    XCTAssertEqual((delRes["result"] as? [String: Any])?["deleted"] as? Int, 1)

    let listAfter = try await callRPC(
      "cookie.list", ["profile": "testing", "domain": "example.com"])
    let cookiesAfter = try XCTUnwrap(
      (listAfter["result"] as? [String: Any])?["cookies"] as? [[String: Any]])
    XCTAssertFalse(cookiesAfter.contains(where: { ($0["name"] as? String) == "forge_session" }))
  }

  func testDownloadManagerSanitizesFilenamesAndRpcListsDownloads() async throws {
    XCTAssertEqual(
      ForgeBrowserDownloadManager.sanitizeFilename("../../etc/passwd", fallbackId: "12345678"),
      "passwd")
    XCTAssertEqual(
      ForgeBrowserDownloadManager.sanitizeFilename("report.csv", fallbackId: "12345678"),
      "report.csv")
    XCTAssertTrue(
      ForgeBrowserDownloadManager.sanitizeFilename("..", fallbackId: "abcdef12").hasPrefix(
        "download-"))

    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let store = await MainActor.run { ForgeBrowserStore(ephemeral: true, downloadDirectory: dir) }
    let server = ForgeBrowserRpcServer(
      store: store, manifestURL: dir.appendingPathComponent("host.json"))
    let manifest = try await server.start()
    defer { server.stop() }

    var req = URLRequest(url: URL(string: manifest.endpoint)!)
    req.httpMethod = "POST"
    req.setValue("Bearer \(manifest.token)", forHTTPHeaderField: "Authorization")
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try JSONSerialization.data(withJSONObject: [
      "jsonrpc": "2.0",
      "id": "dl_list_1",
      "method": "download.list",
      "params": [:],
    ])
    let (data, resp) = try await URLSession.shared.data(for: req)
    XCTAssertEqual((resp as? HTTPURLResponse)?.statusCode, 200)
    let json = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    let result = try XCTUnwrap(json["result"] as? [String: Any])
    XCTAssertEqual(result["ok"] as? Bool, true)
    XCTAssertEqual((result["downloads"] as? [Any])?.count, 0)
  }

  func testRpcBookmarksAddListAndRemove() async throws {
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

    let added = try await callRPC(
      "bookmark.add",
      ["title": "Forge Docs", "url": "https://example.com/docs", "profile": "developer"])
    let bm = try XCTUnwrap((added["result"] as? [String: Any])?["bookmark"] as? [String: Any])
    let bmId = try XCTUnwrap(bm["id"] as? String)
    XCTAssertEqual(bm["title"] as? String, "Forge Docs")

    let listed = try await callRPC("bookmark.list", [:])
    let items = try XCTUnwrap(
      (listed["result"] as? [String: Any])?["bookmarks"] as? [[String: Any]])
    XCTAssertTrue(items.contains(where: { ($0["id"] as? String) == bmId }))

    let removed = try await callRPC("bookmark.remove", ["id": bmId])
    XCTAssertEqual((removed["result"] as? [String: Any])?["removed"] as? Bool, true)
  }

  func testSessionPersistenceRoundTripRestoresForegroundTabsAndSkipsBackgroundTabs() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let sessionURL = dir.appendingPathComponent("session.json")

    await MainActor.run {
      let store1 = ForgeBrowserStore(ephemeral: false, sessionFileURL: sessionURL)
      store1.activeProfile = "developer"
      _ = try? store1.openTab(
        urlString: "https://example.com", background: false, profile: "developer")
      _ = try? store1.openTab(urlString: "https://github.com", background: true, profile: "testing")
      _ = try? store1.openTab(urlString: "about:blank", background: false, profile: "developer")
      store1.scheduleSessionPersist(debounceMs: 0)
    }

    let deadline = Date().addingTimeInterval(3.0)
    while Date() < deadline, !FileManager.default.fileExists(atPath: sessionURL.path) {
      try? await Task.sleep(nanoseconds: 25_000_000)
    }

    let restoredCount = await MainActor.run { () -> Int in
      let store2 = ForgeBrowserStore(ephemeral: false, sessionFileURL: sessionURL)
      let count = store2.restoreSessionIfNeeded()
      XCTAssertEqual(store2.activeProfile, "developer")
      XCTAssertEqual(store2.tabs.count, 1)
      XCTAssertEqual(store2.tabs.first?.url, "https://example.com")
      return count
    }
    XCTAssertEqual(restoredCount, 1)
  }

  @MainActor
  func testTabSessionRecordsDiagnosticAndClearsLoadingOnWebContentTermination() throws {
    let store = ForgeBrowserStore(ephemeral: true)
    let tab = try store.openTab(urlString: "about:blank", background: false)
    let session = try XCTUnwrap(store.sessions[tab.id])
    session.snapshot.isLoading = true
    session.webViewWebContentProcessDidTerminate(session.webView)

    XCTAssertFalse(session.snapshot.isLoading)
    XCTAssertEqual(session.diagnostics.last?.kind, "webcontent_terminated")
  }

  func testRpcServerRejectsNegativeAndOversizedContentLengthSafely() {
    let negative = Data("POST /rpc HTTP/1.1\r\nContent-Length: -1\r\n\r\n{}".utf8)
    XCTAssertNil(ForgeBrowserRpcServer.parseHTTPRequest(negative))
    let huge = Data("POST /rpc HTTP/1.1\r\nContent-Length: 99999999\r\n\r\n{}".utf8)
    XCTAssertNil(ForgeBrowserRpcServer.parseHTTPRequest(huge))
  }

  func testRpcServerRejectsOverflowingChunkedSizeSafely() {
    let overflow = Data(
      "POST /rpc HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n7ffffffffffffffe\r\n".utf8)
    XCTAssertNil(ForgeBrowserRpcServer.parseHTTPRequest(overflow))
    let oversized = Data(
      "POST /rpc HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n400001\r\n".utf8)
    XCTAssertNil(ForgeBrowserRpcServer.parseHTTPRequest(oversized))
  }

  func testRpcServerConstantTimeEqual() {
    XCTAssertTrue(ForgeBrowserRpcServer.constantTimeEqual("Bearer abc123", "Bearer abc123"))
    XCTAssertTrue(ForgeBrowserRpcServer.constantTimeEqual("", ""))
    XCTAssertFalse(ForgeBrowserRpcServer.constantTimeEqual("Bearer abc123", "Bearer abc124"))
    XCTAssertFalse(ForgeBrowserRpcServer.constantTimeEqual("Bearer abc", "Bearer abc123"))
    XCTAssertFalse(ForgeBrowserRpcServer.constantTimeEqual("Bearer 🔑", "Bearer 🔐"))
    XCTAssertTrue(ForgeBrowserRpcServer.constantTimeEqual("Bearer 🔑", "Bearer 🔑"))
  }

  @MainActor
  func testProfileStoreDomainMatchesEnforcesDotBoundary() {
    XCTAssertTrue(ForgeBrowserProfileStore.domainMatches(cookieDomain: "example.com", filter: "example.com"))
    XCTAssertTrue(ForgeBrowserProfileStore.domainMatches(cookieDomain: ".example.com", filter: "example.com"))
    XCTAssertTrue(ForgeBrowserProfileStore.domainMatches(cookieDomain: "sub.example.com", filter: "example.com"))
    XCTAssertTrue(ForgeBrowserProfileStore.domainMatches(cookieDomain: ".example.com", filter: "app.example.com"))
    XCTAssertFalse(ForgeBrowserProfileStore.domainMatches(cookieDomain: "example.com", filter: "notexample.com"))
    XCTAssertFalse(ForgeBrowserProfileStore.domainMatches(cookieDomain: ".example.com", filter: "evil-example.com"))
    XCTAssertFalse(ForgeBrowserProfileStore.domainMatches(cookieDomain: "notexample.com", filter: "example.com"))
  }

  func testURLPolicyNormalizesLocalhostCaseInsensitivelyWithHostBoundary() {
    XCTAssertEqual(
      ForgeBrowserURLPolicy.normalizeAndValidate("LOCALHOST:3000")?.absoluteString,
      "http://LOCALHOST:3000")
    XCTAssertEqual(
      ForgeBrowserURLPolicy.normalizeAndValidate("127.0.0.1:8080/api")?.absoluteString,
      "http://127.0.0.1:8080/api")
    XCTAssertEqual(
      ForgeBrowserURLPolicy.normalizeAndValidate("localhost.evil.com")?.absoluteString,
      "https://localhost.evil.com")
  }

  func testActionsFillSupportsContentEditableWithoutIllegalInvocation() throws {
    let script = try ForgeBrowserActions.interactScript(
      action: "fill", selector: "[contenteditable=true]", value: "hello")
    XCTAssertTrue(script.contains("el.isContentEditable"))
    XCTAssertTrue(script.contains("el.tagName === 'INPUT' ? HTMLInputElement.prototype : null"))
  }

  @MainActor
  func testSessionStoreScheduleSaveSerializesRapidWritesToLatestSnapshot() async throws {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-session-order-\(UUID().uuidString)", isDirectory: true)
    let fileURL = tempDir.appendingPathComponent("session.json")
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let store = ForgeBrowserSessionStore(ephemeral: false, fileURL: fileURL)
    let first = ForgeBrowserPersistedSession(
      activeProfile: "default",
      selectedIndex: 0,
      tabs: [ForgeBrowserPersistedTab(url: "https://first.example", profile: "default", title: "First")]
    )
    let latest = ForgeBrowserPersistedSession(
      activeProfile: "default",
      selectedIndex: 0,
      tabs: [ForgeBrowserPersistedTab(url: "https://latest.example", profile: "default", title: "Latest")]
    )
    store.scheduleSave(first, debounceMs: 0)
    store.scheduleSave(latest, debounceMs: 0)

    let deadline = Date().addingTimeInterval(3.0)
    var reloaded: ForgeBrowserPersistedSession?
    while Date() < deadline {
      reloaded = ForgeBrowserSessionStore(ephemeral: false, fileURL: fileURL).loadOnce()
      if reloaded != nil { break }
      try await Task.sleep(nanoseconds: 25_000_000)
    }
    try await Task.sleep(nanoseconds: 100_000_000)
    reloaded = ForgeBrowserSessionStore(ephemeral: false, fileURL: fileURL).loadOnce()
    XCTAssertEqual(reloaded?.tabs.first?.url, "https://latest.example")
  }

  @MainActor
  func testSetViewportAndAdjustZoomIgnoreNonFiniteInputs() throws {
    let store = ForgeBrowserStore(ephemeral: true)
    let tab = try store.openTab(urlString: "about:blank", background: false, profile: "default")
    let initialZoom = try store.adjustZoom(tabId: tab.id, reset: true)
    XCTAssertEqual(initialZoom, 1.0, accuracy: 0.001)

    let vp = try store.setViewport(
      tabId: tab.id,
      preset: "desktop",
      width: .nan,
      height: .infinity,
      zoom: .nan
    )
    XCTAssertEqual(vp["width"] as? Int, 1280)
    XCTAssertEqual(vp["height"] as? Int, 800)
    XCTAssertEqual(vp["zoom"] as? Double ?? -1, 1.0, accuracy: 0.001)

    let zoomAfterNaN = try store.adjustZoom(tabId: tab.id, delta: .nan)
    XCTAssertEqual(zoomAfterNaN, 1.0, accuracy: 0.001)
    let zoomAfterInf = try store.adjustZoom(tabId: tab.id, delta: .infinity)
    XCTAssertEqual(zoomAfterInf, 1.0, accuracy: 0.001)
  }
  func testRpcServerClosesStalledConnectionAfterReadTimeout() async throws {
    let store = await MainActor.run { ForgeBrowserStore(ephemeral: true) }
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-rpc-timeout-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let manifestURL = tempDir.appendingPathComponent("manifest.json")
    let server = ForgeBrowserRpcServer(
      store: store,
      manifestURL: manifestURL,
      requestReadTimeoutSeconds: 0.25
    )
    _ = try await server.start()
    defer { server.stop() }

    let fd = socket(AF_INET, SOCK_STREAM, 0)
    XCTAssertGreaterThanOrEqual(fd, 0)
    defer { close(fd) }

    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = server.port.bigEndian
    addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

    let connectResult = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    XCTAssertEqual(connectResult, 0)

    // Send incomplete HTTP headers and stall; server must close the socket after timeout.
    let partial = Array("GET /health HTTP/1.1\r\nHost: 127.0.0.1".utf8)
    _ = partial.withUnsafeBytes { send(fd, $0.baseAddress, $0.count, 0) }

    var tv = timeval(tv_sec: 2, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

    var buf = [UInt8](repeating: 0, count: 64)
    let n = recv(fd, &buf, buf.count, 0)
    XCTAssertLessThanOrEqual(n, 0, "Expected stalled RPC connection to be closed by read timeout")
  }

  @MainActor
  func testControlStateActionSummaryAndHandoffLifecycle() throws {
    let store = ForgeBrowserStore(ephemeral: true)
    let tab = try store.openTab(urlString: "about:blank", background: false, profile: "default")

    XCTAssertEqual(tab.controlState, .idle)
    XCTAssertNil(tab.lastActionSummary)
    XCTAssertNil(tab.handoffReason)

    let running = try store.setControlState(tabId: tab.id, state: .agentRunning)
    XCTAssertEqual(running.controlState, .agentRunning)

    let longTarget = String(repeating: "x", count: 90)
    store.recordAction(tabId: tab.id, action: "click", target: longTarget)
    let afterAction = try XCTUnwrap(store.tabs.first(where: { $0.id == tab.id }))
    XCTAssertEqual(afterAction.lastActionSummary, "click " + String(repeating: "x", count: 64))

    let handoff = try store.requestHandoff(tabId: tab.id, reason: "需要人工完成验证码")
    XCTAssertEqual(handoff.controlState, .awaitingHandoff)
    XCTAssertEqual(handoff.handoffReason, "需要人工完成验证码")
    XCTAssertFalse(handoff.background)

    let resumed = try store.resolveHandoff(tabId: tab.id)
    XCTAssertEqual(resumed.controlState, .agentRunning)
    XCTAssertNil(resumed.handoffReason)
    XCTAssertEqual(resumed.lastActionSummary, "click " + String(repeating: "x", count: 64))

    let idle = try store.setControlState(tabId: tab.id, state: .idle)
    XCTAssertEqual(idle.controlState, .idle)
    XCTAssertNil(idle.handoffReason)
    XCTAssertNil(idle.lastActionSummary)
  }

  @MainActor
  func testRecordActionTransitionsIdleToAgentRunningWithoutOverridingHandoff() throws {
    let store = ForgeBrowserStore(ephemeral: true)
    let tab = try store.openTab(urlString: "about:blank", background: false, profile: "default")
    XCTAssertEqual(tab.controlState, .idle)

    // Default UI/download action must not flip an idle tab into agentRunning.
    store.recordAction(tabId: tab.id, action: "download", target: "report.pdf")
    let afterDownload = try XCTUnwrap(store.tabs.first(where: { $0.id == tab.id }))
    XCTAssertEqual(afterDownload.controlState, .idle)
    XCTAssertEqual(afterDownload.lastActionSummary, "download report.pdf")

    // Agent RPC action must activate agentRunning on an idle foreground tab.
    store.recordAction(
      tabId: tab.id, action: "click", target: "#submit", markAgentControlled: true)
    let afterAgent = try XCTUnwrap(store.tabs.first(where: { $0.id == tab.id }))
    XCTAssertEqual(afterAgent.controlState, .agentRunning)
    XCTAssertEqual(afterAgent.lastActionSummary, "click #submit")

    // Failed action records an explicit failure prefix.
    store.recordAction(tabId: tab.id, action: "click", target: "#missing", ok: false)
    let afterFail = try XCTUnwrap(store.tabs.first(where: { $0.id == tab.id }))
    XCTAssertEqual(afterFail.lastActionSummary, "failed: click #missing")
    XCTAssertEqual(store.actionLog(tabId: tab.id).last?.ok, false)

    // Human takeover lock must never be overridden by recordAction.
    _ = try store.requestHandoff(tabId: tab.id, reason: "2FA required")
    store.recordAction(tabId: tab.id, action: "click", target: "#next", markAgentControlled: true)
    let duringHandoff = try XCTUnwrap(store.tabs.first(where: { $0.id == tab.id }))
    XCTAssertEqual(duringHandoff.controlState, .awaitingHandoff)
    XCTAssertEqual(duringHandoff.handoffReason, "2FA required")
  }

  func testHighlightHelperClampsTagNearTopAndScrollHighlightsSelector() throws {
    XCTAssertTrue(
      ForgeBrowserActions.highlightHelperJS.contains("r.top < 24 ? '4px' : '-20px'"),
      "Intent badge must clamp inside viewport when target element is near top edge"
    )
    let scrollScript = try ForgeBrowserActions.interactScript(
      action: "scroll", selector: "#target", value: "down")
    XCTAssertTrue(scrollScript.contains("__forgeHighlight(el, 'scroll')"))
  }

  func testRpcSetControlStateTransitionsAndRejectsInvalidState() async throws {
    let store = await MainActor.run { ForgeBrowserStore(ephemeral: true) }
    let tab = try await MainActor.run {
      try store.openTab(urlString: "about:blank", background: false, profile: "default")
    }
    let manifestURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-browser-ctrl-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: manifestURL) }

    let server = ForgeBrowserRpcServer(store: store, manifestURL: manifestURL)
    let manifest = try await server.start()
    defer { server.stop() }
    let rpcURL = try XCTUnwrap(URL(string: manifest.endpoint))

    await MainActor.run {
      store.recordAction(tabId: tab.id, action: "navigate", target: "https://example.com")
    }
    let runningResp = try await callRPC(
      url: rpcURL, token: manifest.token, method: "tab.set_control_state",
      params: ["tabId": tab.id, "state": "agent_running"])
    let runningResult = try XCTUnwrap(runningResp["result"] as? [String: Any])
    XCTAssertEqual(runningResult["controlState"] as? String, "agent_running")

    let idleResp = try await callRPC(
      url: rpcURL, token: manifest.token, method: "tab.set_control_state",
      params: ["tabId": tab.id, "state": "idle"])
    let idleResult = try XCTUnwrap(idleResp["result"] as? [String: Any])
    XCTAssertEqual(idleResult["controlState"] as? String, "idle")
    XCTAssertTrue(idleResult["lastActionSummary"] is NSNull || idleResult["lastActionSummary"] == nil)

    let badResp = try await callRPC(
      url: rpcURL, token: manifest.token, method: "tab.set_control_state",
      params: ["tabId": tab.id, "state": "bogus"])
    XCTAssertNotNil(badResp["error"])
  }

  func testRpcSetAuthHintsAndHandoffClearNonSecret() async throws {
    let store = await MainActor.run { ForgeBrowserStore(ephemeral: true) }
    let tab = try await MainActor.run {
      let opened = try store.openTab(urlString: "about:blank", background: false, profile: "default")
      let session = try XCTUnwrap(store.sessions[opened.id])
      session.webView.loadHTMLString(
        "<html><body>Sign in</body></html>",
        baseURL: URL(string: "https://idmsa.apple.com/signin")!
      )
      session.snapshot.url = "https://idmsa.apple.com/signin"
      return opened
    }
    try await MainActor.run {
      let session = try XCTUnwrap(store.sessions[tab.id])
      session.syncMetadata()
    }
    let manifestURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-browser-auth-hints-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: manifestURL) }

    let server = ForgeBrowserRpcServer(store: store, manifestURL: manifestURL)
    let manifest = try await server.start()
    defer { server.stop() }
    let rpcURL = try XCTUnwrap(URL(string: manifest.endpoint))

    let setResp = try await callRPC(
      url: rpcURL, token: manifest.token, method: "tab.set_auth_hints",
      params: [
        "tabId": tab.id,
        "authHints": [
          "detectedAuthPage": true,
          "origin": "https://idmsa.apple.com",
          "browserProvider": "forge-client-webview",
          "localVault": ["nativeOwnerAttached": true, "unlocked": false],
          "matchingGrants": [
            [
              "provider": "forge_local_vault",
              "accountBound": true,
              "account": "dev@example.com",
              "expiresAt": "2027-01-01T00:00:00Z",
              "credentialRef": "should-never-be-stored",
            ]
          ],
          "recommendedAction": "request_human_handoff",
          "requiresHumanSubmitConfirmation": true,
          "handoffRecommended": true,
          "guidance": "Complete login in drawer.",
        ],
      ])
    let setResult = try XCTUnwrap(setResp["result"] as? [String: Any])
    let storedHints = try XCTUnwrap(setResult["authHints"] as? [String: Any])
    XCTAssertEqual(storedHints["origin"] as? String, "https://idmsa.apple.com")
    XCTAssertEqual(storedHints["detectedAuthPage"] as? Bool, true)
    XCTAssertEqual(storedHints["requiresHumanSubmitConfirmation"] as? Bool, true)
    XCTAssertEqual(storedHints["localVaultUnlocked"] as? Bool, false)
    let grants = try XCTUnwrap(storedHints["matchingGrants"] as? [[String: Any]])
    XCTAssertEqual(grants.count, 1)
    XCTAssertNil(grants[0]["credentialRef"], "Non-secret projection must never store credentialRef")

    let httpRejected = try await callRPC(
      url: rpcURL, token: manifest.token, method: "tab.set_auth_hints",
      params: [
        "tabId": tab.id,
        "authHints": [
          "detectedAuthPage": true,
          "origin": "http://insecure.example.com",
          "browserProvider": "forge-client-webview",
          "recommendedAction": "request_human_handoff",
        ],
      ])
    let rejectedResult = try XCTUnwrap(httpRejected["result"] as? [String: Any])
    XCTAssertTrue(rejectedResult["authHints"] is NSNull || rejectedResult["authHints"] == nil)

    // Re-set then verify resolveHandoff clears authHints.
    _ = try await callRPC(
      url: rpcURL, token: manifest.token, method: "handoff.request",
      params: [
        "tabId": tab.id,
        "reason": "Manual login",
        "authHints": [
          "detectedAuthPage": true,
          "origin": "https://idmsa.apple.com",
          "browserProvider": "forge-client-webview",
          "recommendedAction": "request_human_handoff",
          "requiresHumanSubmitConfirmation": true,
          "handoffRecommended": true,
        ],
      ])
    let resolvedResp = try await callRPC(
      url: rpcURL, token: manifest.token, method: "handoff.resolve",
      params: ["tabId": tab.id])
    let resolvedResult = try XCTUnwrap(resolvedResp["result"] as? [String: Any])
    XCTAssertTrue(resolvedResult["authHints"] is NSNull || resolvedResult["authHints"] == nil)

    // Re-set then verify handoff.request with omitted authHints preserves existing hints.
    _ = try await callRPC(
      url: rpcURL, token: manifest.token, method: "tab.set_auth_hints",
      params: [
        "tabId": tab.id,
        "authHints": [
          "detectedAuthPage": true,
          "origin": "https://idmsa.apple.com",
          "browserProvider": "forge-client-webview",
          "recommendedAction": "request_human_handoff",
        ],
      ])
    let omittedHandoffResp = try await callRPC(
      url: rpcURL, token: manifest.token, method: "handoff.request",
      params: ["tabId": tab.id, "reason": "Manual check"])
    let omittedResult = try XCTUnwrap(omittedHandoffResp["result"] as? [String: Any])
    let preservedHints = try XCTUnwrap(omittedResult["authHints"] as? [String: Any])
    XCTAssertEqual(preservedHints["origin"] as? String, "https://idmsa.apple.com")
    XCTAssertEqual(preservedHints["detectedAuthPage"] as? Bool, true)

    // Re-set then verify handoff.request with invalid authHints clears stale hints.
    _ = try await callRPC(
      url: rpcURL, token: manifest.token, method: "tab.set_auth_hints",
      params: [
        "tabId": tab.id,
        "authHints": [
          "detectedAuthPage": true,
          "origin": "https://idmsa.apple.com",
          "browserProvider": "forge-client-webview",
          "recommendedAction": "request_human_handoff",
        ],
      ])
    let invalidHandoffResp = try await callRPC(
      url: rpcURL, token: manifest.token, method: "handoff.request",
      params: [
        "tabId": tab.id,
        "reason": "Manual check",
        "authHints": [
          "detectedAuthPage": true,
          "origin": "http://insecure.example.com",
          "browserProvider": "forge-client-webview",
          "recommendedAction": "request_human_handoff",
        ],
      ])
    let invalidResult = try XCTUnwrap(invalidHandoffResp["result"] as? [String: Any])
    XCTAssertTrue(invalidResult["authHints"] is NSNull || invalidResult["authHints"] == nil)
  }

  @MainActor
  func testDidCommitClearsCrossOriginAuthHints() throws {
    let store = ForgeBrowserStore(ephemeral: true)
    let tab = try store.openTab(urlString: "about:blank", background: false, profile: "default")
    let hints = try XCTUnwrap(
      ForgeBrowserAuthHints.from(dictionary: [
        "detectedAuthPage": true,
        "origin": "https://idmsa.apple.com",
        "browserProvider": "forge-client-webview",
        "recommendedAction": "request_human_handoff",
      ])
    )
    let session = try XCTUnwrap(store.sessions[tab.id])
    session.snapshot.authHints = hints
    session.webView(session.webView, didCommit: nil)
    XCTAssertNil(session.snapshot.authHints)
  }

  @MainActor
  func testDownloadManagerResolveDestinationSurfacesDirectoryCreationError() throws {
    let tempRoot = FileManager.default.temporaryDirectory.appendingPathComponent(
      "forge-dl-test-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempRoot) }

    // Happy path: creates profile directory and deduplicates existing filename.
    let validBase = tempRoot.appendingPathComponent("downloads", isDirectory: true)
    let validManager = ForgeBrowserDownloadManager(baseDirectory: validBase)
    let firstURL = try validManager.resolveDestinationURL(profile: "developer", filename: "report.pdf")
    XCTAssertTrue(FileManager.default.fileExists(atPath: firstURL.deletingLastPathComponent().path))
    XCTAssertEqual(firstURL.lastPathComponent, "report.pdf")
    try Data("x".utf8).write(to: firstURL)
    let secondURL = try validManager.resolveDestinationURL(profile: "developer", filename: "report.pdf")
    XCTAssertEqual(secondURL.lastPathComponent, "report-2.pdf")

    // Error path: baseDirectory collides with a regular file, so createDirectory throws.
    let blockingFile = tempRoot.appendingPathComponent("not-a-directory")
    try Data("blocker".utf8).write(to: blockingFile)
    let failingManager = ForgeBrowserDownloadManager(baseDirectory: blockingFile)
    XCTAssertThrowsError(
      try failingManager.resolveDestinationURL(profile: "default", filename: "file.zip")
    )
  }

  @MainActor
  func testRestoreSessionPreservesSelectedTabWhenEarlierTabFails() throws {
    let tempRoot = FileManager.default.temporaryDirectory.appendingPathComponent(
      "forge-session-restore-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempRoot) }

    let sessionURL = tempRoot.appendingPathComponent("session.json")
    let saved = ForgeBrowserPersistedSession(
      activeProfile: "default",
      selectedIndex: 1,
      tabs: [
        ForgeBrowserPersistedTab(url: "javascript:alert(1)", profile: "default", title: "Bad"),
        ForgeBrowserPersistedTab(url: "https://example.com/first-valid", profile: "default", title: "First"),
        ForgeBrowserPersistedTab(url: "https://example.com/second-valid", profile: "default", title: "Second"),
      ]
    )
    try ForgeBrowserSessionStore.saveSession(saved, to: sessionURL)

    let browserStore = ForgeBrowserStore(ephemeral: false, sessionFileURL: sessionURL)
    let restoredCount = browserStore.restoreSessionIfNeeded()
    XCTAssertEqual(restoredCount, 2)
    XCTAssertEqual(browserStore.tabs.count, 2)
    XCTAssertEqual(browserStore.selectedTabId, browserStore.tabs[0].id)
    XCTAssertEqual(browserStore.tabs[0].url, "https://example.com/first-valid")
  }

  @MainActor
  func testWaitForFunctionSurfacesLastScriptErrorOnTimeout() async throws {
    let browserStore = ForgeBrowserStore(ephemeral: true)
    let tab = try browserStore.openTab(urlString: "about:blank")
    do {
      _ = try await browserStore.waitForFunction(
        tabId: tab.id,
        script: "throw new Error('boom-predicate');",
        timeoutMs: 300
      )
      XCTFail("Expected waitForFunction to throw on failing predicate")
    } catch let error as ForgeBrowserError {
      guard case .scriptFailed(let message) = error else {
        return XCTFail("Expected scriptFailed, got \(error)")
      }
      XCTAssertTrue(message.contains("Timed out waiting for predicate function"), message)
      XCTAssertTrue(message.contains("last error:"), message)
      XCTAssertTrue(message.contains("JavaScript exception"), message)
    }
  }

  @MainActor
  func testWaitForFunctionFastFailsWhenTabClosesMidWait() async throws {
    let browserStore = ForgeBrowserStore(ephemeral: true)
    let tab = try browserStore.openTab(urlString: "about:blank")
    let closer = Task { @MainActor in
      try? await Task.sleep(nanoseconds: 100_000_000)
      try? browserStore.closeTab(tab.id)
    }
    let start = Date()
    do {
      _ = try await browserStore.waitForFunction(
        tabId: tab.id,
        script: "return false;",
        timeoutMs: 5_000
      )
      closer.cancel()
      XCTFail("Expected waitForFunction to fast-fail with tabNotFound")
    } catch let error as ForgeBrowserError {
      closer.cancel()
      guard case .tabNotFound(let missingId) = error else {
        return XCTFail("Expected tabNotFound, got \(error)")
      }
      XCTAssertEqual(missingId, tab.id)
      XCTAssertLessThan(Date().timeIntervalSince(start), 2.5)
    }
  }

  func testRpcServerEncodeHTTPResponseReturns500OnInvalidJSONPayload() throws {
    let okResponse = ForgeBrowserRpcServer.encodeHTTPResponse(
      status: 200,
      payload: ["ok": true, "value": 42]
    )
    XCTAssertEqual(okResponse.status, 200)
    let okObject = try JSONSerialization.jsonObject(with: okResponse.body) as? [String: Any]
    XCTAssertEqual(okObject?["ok"] as? Bool, true)

    let invalidResponse = ForgeBrowserRpcServer.encodeHTTPResponse(
      status: 200,
      payload: ["ok": true, "bad": Double.nan]
    )
    XCTAssertEqual(invalidResponse.status, 500)
    let errObject = try JSONSerialization.jsonObject(with: invalidResponse.body) as? [String: Any]
    XCTAssertEqual(errObject?["ok"] as? Bool, false)
    XCTAssertEqual(errObject?["error"] as? String, "INVALID_JSON_RESPONSE")
  }

  @MainActor
  func testRpcServerStopSucceedsWhenManifestAlreadyRemoved() {
    let browserStore = ForgeBrowserStore(ephemeral: true)
    let missingManifestURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-browser-missing-manifest-\(UUID().uuidString).json")
    let server = ForgeBrowserRpcServer(store: browserStore, manifestURL: missingManifestURL)
    server.stop()
    XCTAssertNil(browserStore.rpcPort)
  }

  @MainActor
  func testMultiTabHandoffQueueOrderingNextWrapAndResumeReceipt() throws {
    let store = ForgeBrowserStore(ephemeral: true)
    let tab1 = try store.openTab(urlString: "about:blank", background: false)
    let tab2 = try store.openTab(urlString: "about:blank", background: true)
    let tab3 = try store.openTab(urlString: "about:blank", background: true)

    _ = try store.requestHandoff(tabId: tab1.id, reason: "OAuth 1")
    _ = try store.requestHandoff(tabId: tab3.id, reason: "2FA 3")

    XCTAssertEqual(store.pendingHandoffTabs.map(\.id), [tab1.id, tab3.id])
    XCTAssertEqual(store.pendingHandoffPosition(for: tab1.id)?.index, 1)
    XCTAssertEqual(store.pendingHandoffPosition(for: tab1.id)?.total, 2)
    XCTAssertEqual(store.pendingHandoffPosition(for: tab3.id)?.index, 2)
    XCTAssertNil(store.pendingHandoffPosition(for: tab2.id))

    XCTAssertEqual(store.nextPendingHandoffTab(after: tab1.id)?.id, tab3.id)
    XCTAssertEqual(store.nextPendingHandoffTab(after: tab3.id)?.id, tab1.id)
    XCTAssertEqual(store.selectNextPendingHandoffTab(after: tab1.id)?.id, tab3.id)
    XCTAssertEqual(store.selectedTabId, tab3.id)

    // Controller offline -> handedBackAwaitingController
    let receiptOffline = try store.resolveHandoffWithReceipt(tabId: tab3.id)
    XCTAssertEqual(receiptOffline.resumeState, .handedBackAwaitingController)
    XCTAssertEqual(receiptOffline.remainingPendingCount, 1)
    XCTAssertEqual(receiptOffline.nextPendingTab?.id, tab1.id)

    // Controller attached -> resuming
    store.rpcPort = 18765
    let receiptOnline = try store.resolveHandoffWithReceipt(tabId: tab1.id)
    XCTAssertEqual(receiptOnline.resumeState, .resuming)
    XCTAssertEqual(receiptOnline.remainingPendingCount, 0)
    XCTAssertNil(receiptOnline.nextPendingTab)

    try store.closeTab(tab1.id)
    try store.closeTab(tab2.id)
    try store.closeTab(tab3.id)
  }

  @MainActor
  func testFillAccountInputInjectsIntoVisibleEmailField() async throws {
    let store = ForgeBrowserStore(ephemeral: true)
    let tab = try store.openTab(urlString: "about:blank", background: false)
    _ = try await store.waitForLoad(tabId: tab.id, timeoutMs: 5_000)
    _ = try await store.evaluateScript(
      tabId: tab.id,
      script: """
        document.body.innerHTML = '<form><input id="email" type="email" style="width:120px;height:24px" /></form>';
        true;
        """
    )
    let filled = try await store.fillAccountInput(tabId: tab.id, account: "alice@example.com")
    XCTAssertTrue(filled)
    let value = try await store.evaluateScript(
      tabId: tab.id,
      script: "return document.getElementById('email').value;"
    ) as? String
    XCTAssertEqual(value, "alice@example.com")
    try store.closeTab(tab.id)
  }
}
