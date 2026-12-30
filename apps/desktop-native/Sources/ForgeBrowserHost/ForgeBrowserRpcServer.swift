import Foundation
import Network
import Security
import os

/// Local loopback HTTP JSON-RPC 2.0 server exposing `ForgeBrowserStore` to Forge Runtime.
/// Strictly binds to `127.0.0.1` with a per-launch 256-bit Bearer token written to `0600` manifest.
public final class ForgeBrowserRpcServer: @unchecked Sendable {
  public static let supportedCapabilities: [String] = [
    "dom.read",
    "dom.interact",
    "browser.screenshot",
    "browser.transaction",
    "browser.persistent_handle",
    "client.settings",
  ]

  public static let defaultRequestReadTimeoutSeconds: TimeInterval = 15

  private nonisolated static let logger = Logger(
    subsystem: "com.forge.desktop", category: "ForgeBrowserRpcServer")

  private let store: ForgeBrowserStore
  private let manifestURL: URL
  private let requestReadTimeoutSeconds: TimeInterval
  private let queue = DispatchQueue(label: "com.forge.browser.rpc", qos: .userInitiated)
  private var listener: NWListener?
  public private(set) var port: UInt16 = 0
  public let token: String
  public var customRpcHandler: (@Sendable (_ method: String, _ params: [String: Any]) async throws -> Any?)?

  public init(
    store: ForgeBrowserStore,
    manifestURL: URL? = nil,
    requestReadTimeoutSeconds: TimeInterval = ForgeBrowserRpcServer.defaultRequestReadTimeoutSeconds
  ) {
    self.store = store
    self.manifestURL = manifestURL ?? Self.defaultManifestURL()
    self.requestReadTimeoutSeconds = max(0.05, requestReadTimeoutSeconds)
    self.token = Self.generateToken()
  }

  public static func defaultManifestURL() -> URL {
    let home = FileManager.default.homeDirectoryForCurrentUser
    return
      home
      .appendingPathComponent(".forge", isDirectory: true)
      .appendingPathComponent("runtime", isDirectory: true)
      .appendingPathComponent("client-browser-host.json")
  }

  public func start() async throws -> ForgeBrowserHostManifest {
    let params = NWParameters.tcp
    params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
    let nwListener = try NWListener(using: params)
    self.listener = nwListener

    final class ResumeBox: @unchecked Sendable {
      private let lock = NSLock()
      private var settled = false
      func tryClaim() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if settled { return false }
        settled = true
        return true
      }
    }

    let boundPort: UInt16 = try await withCheckedThrowingContinuation { cont in
      let box = ResumeBox()
      nwListener.stateUpdateHandler = { state in
        switch state {
        case .ready:
          guard box.tryClaim() else { return }
          cont.resume(returning: nwListener.port?.rawValue ?? 0)
        case .failed(let error):
          guard box.tryClaim() else { return }
          cont.resume(throwing: error)
        case .cancelled:
          guard box.tryClaim() else { return }
          cont.resume(throwing: CancellationError())
        default:
          break
        }
      }
      nwListener.newConnectionHandler = { [weak self] connection in
        self?.handleConnection(connection)
      }
      nwListener.start(queue: queue)
    }

    self.port = boundPort
    await MainActor.run { self.store.rpcPort = boundPort }
    let manifest = ForgeBrowserHostManifest(
      protocolVersion: 1,
      pid: ProcessInfo.processInfo.processIdentifier,
      endpoint: "http://127.0.0.1:\(boundPort)/rpc",
      healthEndpoint: "http://127.0.0.1:\(boundPort)/health",
      token: token,
      startedAt: ForgeBrowserISO8601.nowString(),
      capabilities: Self.supportedCapabilities
    )
    try writeManifest(manifest)
    return manifest
  }

  public func stop() {
    listener?.cancel()
    listener = nil
    port = 0
    let targetStore = store
    Task { @MainActor in targetStore.rpcPort = nil }
    do {
      try FileManager.default.removeItem(at: manifestURL)
    } catch let error as NSError {
      let isMissing =
        (error.domain == NSCocoaErrorDomain && error.code == NSFileNoSuchFileError)
        || (error.domain == NSPOSIXErrorDomain && error.code == Int(ENOENT))
      if !isMissing {
        Self.logger.error(
          "ForgeBrowserRpcServer failed to remove manifest \(self.manifestURL.path, privacy: .public): \(error.localizedDescription, privacy: .public)"
        )
      }
    }
  }

  private func writeManifest(_ manifest: ForgeBrowserHostManifest) throws {
    let dir = manifestURL.deletingLastPathComponent()
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let data = try JSONEncoder().encode(manifest)
    try data.write(to: manifestURL, options: .atomic)
    try FileManager.default.setAttributes(
      [.posixPermissions: 0o600], ofItemAtPath: manifestURL.path)
  }

  private func handleConnection(_ connection: NWConnection) {
    let timeoutItem = DispatchWorkItem { [weak connection] in
      connection?.cancel()
    }
    connection.start(queue: queue)
    queue.asyncAfter(deadline: .now() + requestReadTimeoutSeconds, execute: timeoutItem)
    receiveHTTPRequest(connection: connection, buffer: Data(), timeoutItem: timeoutItem)
  }

  private func receiveHTTPRequest(
    connection: NWConnection,
    buffer: Data,
    timeoutItem: DispatchWorkItem
  ) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 1_048_576) {
      [weak self] chunk, _, isComplete, error in
      guard let self else {
        timeoutItem.cancel()
        connection.cancel()
        return
      }
      if error != nil {
        timeoutItem.cancel()
        connection.cancel()
        return
      }
      var nextBuffer = buffer
      if let chunk { nextBuffer.append(chunk) }

      if let parsed = Self.parseHTTPRequest(nextBuffer) {
        timeoutItem.cancel()
        Task {
          let response = await self.routeHTTP(parsed)
          self.sendHTTPResponse(connection: connection, response: response)
        }
      } else if isComplete {
        timeoutItem.cancel()
        connection.cancel()
      } else if nextBuffer.count > 4_194_304 {
        timeoutItem.cancel()
        self.sendHTTPResponse(
          connection: connection, response: (413, ["error": "Payload Too Large"]))
      } else {
        self.receiveHTTPRequest(connection: connection, buffer: nextBuffer, timeoutItem: timeoutItem)
      }
    }
  }

  struct ParsedHTTPRequest {
    let method: String
    let path: String
    let headers: [String: String]
    let body: Data
  }

  static func parseHTTPRequest(_ data: Data) -> ParsedHTTPRequest? {
    let separator = Data([0x0D, 0x0A, 0x0D, 0x0A])
    guard let headerRange = data.range(of: separator) else { return nil }
    let headerData = data.subdata(in: data.startIndex..<headerRange.lowerBound)
    guard let headerText = String(data: headerData, encoding: .utf8) else { return nil }
    let lines = headerText.components(separatedBy: "\r\n")
    guard let requestLine = lines.first else { return nil }
    let parts = requestLine.split(separator: " ")
    guard parts.count >= 2 else { return nil }
    let method = String(parts[0]).uppercased()
    let path = String(parts[1])

    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      if let colon = line.firstIndex(of: ":") {
        let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
        let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        headers[key] = val
      }
    }
    let bodyStart = headerRange.upperBound
    if headers["transfer-encoding"]?.lowercased().contains("chunked") == true {
      guard let body = decodeChunkedBody(data.subdata(in: bodyStart..<data.endIndex)) else {
        return nil
      }
      return ParsedHTTPRequest(method: method, path: path, headers: headers, body: body)
    }
    let contentLength = Int(headers["content-length"] ?? "0") ?? 0
    guard contentLength >= 0, contentLength <= 4_194_304, data.count - bodyStart >= contentLength
    else { return nil }
    let body = data.subdata(in: bodyStart..<(bodyStart + contentLength))
    return ParsedHTTPRequest(method: method, path: path, headers: headers, body: body)
  }

  private static func decodeChunkedBody(_ raw: Data) -> Data? {
    let crlf = Data([0x0D, 0x0A])
    var cursor = raw.startIndex
    var result = Data()
    while true {
      guard let lineEnd = raw.range(of: crlf, in: cursor..<raw.endIndex) else { return nil }
      guard
        let sizeLine = String(data: raw.subdata(in: cursor..<lineEnd.lowerBound), encoding: .utf8)
      else {
        return nil
      }
      let hexPart =
        sizeLine.split(separator: ";", maxSplits: 1).first?.trimmingCharacters(in: .whitespaces)
        ?? ""
      let maxBodyBytes = 4_194_304
      guard let chunkSize = Int(hexPart, radix: 16), chunkSize >= 0, chunkSize <= maxBodyBytes else {
        return nil
      }
      cursor = lineEnd.upperBound
      if chunkSize == 0 {
        // Require final CRLF (or trailers ending in CRLFCRLF)
        guard raw.endIndex - cursor >= 2 else { return nil }
        return result
      }
      guard raw.endIndex - cursor >= chunkSize + 2,
        result.count <= maxBodyBytes - chunkSize
      else { return nil }
      result.append(raw.subdata(in: cursor..<(cursor + chunkSize)))
      cursor += chunkSize + 2
    }
  }

  private func routeHTTP(_ req: ParsedHTTPRequest) async -> (Int, [String: Any]) {
    let expectedAuth = "Bearer \(token)"
    guard let auth = req.headers["authorization"], Self.constantTimeEqual(auth, expectedAuth) else {
      return (401, ["ok": false, "error": "UNAUTHORIZED"])
    }

    if req.method == "GET" && req.path == "/health" {
      let tabCount = await MainActor.run { store.tabs.count }
      return (
        200,
        [
          "ok": true,
          "protocolVersion": 1,
          "pid": ProcessInfo.processInfo.processIdentifier,
          "tabCount": tabCount,
          "capabilities": Self.supportedCapabilities,
        ]
      )
    }

    guard req.method == "POST" && req.path == "/rpc" else {
      return (404, ["ok": false, "error": "NOT_FOUND"])
    }

    guard let payload = try? JSONSerialization.jsonObject(with: req.body) as? [String: Any],
      let method = payload["method"] as? String
    else {
      return (400, ["ok": false, "error": "INVALID_JSON_RPC"])
    }

    let requestId = payload["id"] ?? NSNull()
    let params = (payload["params"] as? [String: Any]) ?? [:]
    do {
      let result = try await dispatchRPC(method: method, params: params)
      return (200, ["jsonrpc": "2.0", "id": requestId, "result": result])
    } catch {
      return (
        200,
        [
          "jsonrpc": "2.0",
          "id": requestId,
          "error": ["code": -32000, "message": error.localizedDescription],
        ]
      )
    }
  }

  private func dispatchRPC(method: String, params: [String: Any]) async throws -> Any {
    switch method {
    case "host.health":
      let count = await MainActor.run { store.tabs.count }
      return ["ok": true, "tabCount": count, "capabilities": Self.supportedCapabilities]
    case "tab.list":
      let list = await MainActor.run { store.tabs }
      return try encodeToJSONObject(list)
    case "profile.list":
      return ForgeBrowserProfileStore.builtInProfiles.map { ["id": $0.id, "label": $0.label] }
    case "profile.clear_data":
      let profile = params["profile"] as? String
      let cleared = await store.clearProfileData(profile)
      return ["ok": true, "profile": cleared]
    case "tab.action_log":
      let tabId = try requireString(params, "tabId")
      let entries = await MainActor.run { store.actionLog(tabId: tabId) }
      return try encodeToJSONObject(entries)
    case "tab.set_control_state":
      let tabId = try requireString(params, "tabId")
      let rawState = try requireString(params, "state")
      guard let state = ForgeBrowserControlState(rawValue: rawState) else {
        throw ForgeBrowserError.unsupportedAction("controlState:\(rawState)")
      }
      let tab = try await MainActor.run { try store.setControlState(tabId: tabId, state: state) }
      return try encodeToJSONObject(tab)
    case "tab.set_auth_hints":
      let tabId = try requireString(params, "tabId")
      let authHints: ForgeBrowserAuthHints?
      if let rawHints = params["authHints"] as? [String: Any] {
        authHints = ForgeBrowserAuthHints.from(dictionary: rawHints)
      } else {
        authHints = nil
      }
      let tab = try await MainActor.run {
        try store.setAuthHints(tabId: tabId, authHints: authHints)
      }
      return try encodeToJSONObject(tab)
    case "tab.open":
      let url = params["url"] as? String ?? "about:blank"
      let background = params["background"] as? Bool ?? true
      let profile = params["profile"] as? String
      let tab = try await MainActor.run {
        try store.openTab(urlString: url, background: background, profile: profile)
      }
      return try encodeToJSONObject(tab)
    case "tab.close":
      let tabId = try requireString(params, "tabId")
      try await MainActor.run { try store.closeTab(tabId) }
      return ["ok": true, "tabId": tabId]
    case "tab.activate":
      let tabId = try requireString(params, "tabId")
      let tab = try await MainActor.run { try store.activateTab(tabId: tabId) }
      return try encodeToJSONObject(tab)
    case "tab.duplicate":
      let tabId = try requireString(params, "tabId")
      let tab = try await MainActor.run { try store.duplicateTab(tabId: tabId) }
      return try encodeToJSONObject(tab)
    case "tab.reopen_closed":
      let tab = try await MainActor.run { try store.reopenLastClosedTab() }
      if let tab {
        return ["ok": true, "reopened": true, "tab": try encodeToJSONObject(tab)]
      }
      return ["ok": true, "reopened": false]
    case "cookie.list":
      let profile = params["profile"] as? String
      let domain = params["domain"] as? String
      let result = await store.listCookies(profile: profile, domain: domain)
      return [
        "ok": true,
        "profile": result.profileId,
        "cookies": try encodeToJSONObject(result.cookies),
      ]
    case "cookie.set":
      let profile = params["profile"] as? String
      let name = try requireString(params, "name")
      let value = params["value"] as? String ?? ""
      let domain = try requireString(params, "domain")
      let path = params["path"] as? String ?? "/"
      let isSecure = params["secure"] as? Bool ?? false
      let isHTTPOnly = params["httpOnly"] as? Bool ?? false
      let expiresDate = (params["expiresAt"] as? String).flatMap {
        ForgeBrowserISO8601.date(from: $0)
      }
      let result = try await store.setCookie(
        profile: profile,
        name: name,
        value: value,
        domain: domain,
        path: path,
        isSecure: isSecure,
        isHTTPOnly: isHTTPOnly,
        expiresAt: expiresDate
      )
      return [
        "ok": true,
        "profile": result.profileId,
        "cookie": try encodeToJSONObject(result.cookie),
      ]
    case "cookie.delete":
      let profile = params["profile"] as? String
      let name = try requireString(params, "name")
      let domain = params["domain"] as? String
      let path = params["path"] as? String
      let result = await store.deleteCookie(
        profile: profile, name: name, domain: domain, path: path)
      return [
        "ok": true,
        "profile": result.profileId,
        "deleted": result.deleted,
      ]
    case "page.storage_get":
      let tabId = try requireString(params, "tabId")
      let kind = (params["kind"] as? String) == "session" ? "session" : "local"
      let key = params["key"] as? String
      return try await store.storageGet(tabId: tabId, kind: kind, key: key)
    case "page.storage_set":
      let tabId = try requireString(params, "tabId")
      let kind = (params["kind"] as? String) == "session" ? "session" : "local"
      let key = try requireString(params, "key")
      let value = params["value"] as? String
      let remove = params["remove"] as? Bool ?? false
      return try await store.storageSet(
        tabId: tabId, kind: kind, key: key, value: value, remove: remove)
    case "page.navigate":
      let tabId = try requireString(params, "tabId")
      let url = try requireString(params, "url")
      let waitUntil = (params["waitUntil"] as? String) != nil
      let timeoutMs = params["timeoutMs"] as? Int ?? 15_000
      await MainActor.run {
        store.recordAction(tabId: tabId, action: "navigate", target: url, markAgentControlled: true)
      }
      do {
        let tab = try await store.navigate(
          tabId: tabId, urlString: url, waitUntilLoad: waitUntil, timeoutMs: timeoutMs)
        return try encodeToJSONObject(tab)
      } catch {
        await MainActor.run {
          store.recordAction(tabId: tabId, action: "navigate", target: url, ok: false)
        }
        throw error
      }
    case "page.reload":
      let tabId = try requireString(params, "tabId")
      let tab = try await MainActor.run { try store.reload(tabId: tabId) }
      return try encodeToJSONObject(tab)
    case "page.go_back":
      let tabId = try requireString(params, "tabId")
      let tab = try await MainActor.run { try store.goBack(tabId: tabId) }
      return try encodeToJSONObject(tab)
    case "page.wait_for_load":
      let tabId = try requireString(params, "tabId")
      let timeoutMs = params["timeoutMs"] as? Int ?? 15_000
      let tab = try await store.waitForLoad(tabId: tabId, timeoutMs: timeoutMs)
      return try encodeToJSONObject(tab)
    case "page.eval":
      let tabId = try requireString(params, "tabId")
      let script = try requireString(params, "script")
      let value = try await store.evaluateScript(tabId: tabId, script: script)
      return ["value": value]
    case "page.interact":
      let tabId = try requireString(params, "tabId")
      let action = try requireString(params, "action")
      let selector = params["selector"] as? String ?? ""
      let value = params["value"] as? String
      await MainActor.run {
        store.recordAction(
          tabId: tabId, action: action, target: selector, markAgentControlled: true)
      }
      do {
        return try await store.interact(
          tabId: tabId, action: action, selector: selector, value: value)
      } catch {
        await MainActor.run {
          store.recordAction(tabId: tabId, action: action, target: selector, ok: false)
        }
        throw error
      }
    case "page.query":
      let tabId = try requireString(params, "tabId")
      let mode = try requireString(params, "mode")
      let selector = try requireString(params, "selector")
      let attribute = params["attribute"] as? String
      let limit = params["limit"] as? Int ?? 50
      return try await store.query(
        tabId: tabId, mode: mode, selector: selector, attribute: attribute, limit: limit)
    case "page.wait_for_selector":
      let tabId = try requireString(params, "tabId")
      let selector = try requireString(params, "selector")
      let timeoutMs = params["timeoutMs"] as? Int ?? 10_000
      let requireVisible = params["requireVisible"] as? Bool ?? false
      return try await store.waitForSelector(
        tabId: tabId, selector: selector, timeoutMs: timeoutMs, requireVisible: requireVisible)
    case "page.screenshot":
      let tabId = try requireString(params, "tabId")
      let selector = (params["selector"] as? String)?.trimmingCharacters(
        in: .whitespacesAndNewlines)
      let base64: String
      if let selector, !selector.isEmpty {
        base64 = try await store.takeElementScreenshotBase64(tabId: tabId, selector: selector)
      } else {
        base64 = try await store.takeScreenshotBase64(tabId: tabId)
      }
      return ["mimeType": "image/png", "dataBase64": base64]
    case "page.find":
      let tabId = try requireString(params, "tabId")
      let query = try requireString(params, "query")
      let backwards = params["backwards"] as? Bool ?? false
      let caseSensitive = params["caseSensitive"] as? Bool ?? false
      let matched = try await store.findInPage(
        tabId: tabId, query: query, backwards: backwards, caseSensitive: caseSensitive)
      return ["ok": true, "tabId": tabId, "matchFound": matched]
    case "page.set_viewport":
      let tabId = try requireString(params, "tabId")
      let preset = params["preset"] as? String
      let width = params["width"] as? Double ?? (params["width"] as? Int).map(Double.init)
      let height = params["height"] as? Double ?? (params["height"] as? Int).map(Double.init)
      let userAgent = params["userAgent"] as? String
      let zoom = params["zoom"] as? Double ?? (params["zoom"] as? Int).map(Double.init)
      return try await MainActor.run {
        try store.setViewport(
          tabId: tabId, preset: preset, width: width, height: height, userAgent: userAgent,
          zoom: zoom)
      }
    case "page.pdf":
      let tabId = try requireString(params, "tabId")
      let filename = params["filename"] as? String
      let asBase64 = params["asBase64"] as? Bool ?? false
      return try await store.exportPDF(tabId: tabId, filename: filename, asBase64: asBase64)
    case "page.diagnostics":
      let tabId = try requireString(params, "tabId")
      let entries = try await MainActor.run { try store.diagnostics(tabId: tabId) }
      return try encodeToJSONObject(entries)
    case "page.dialogs":
      let tabId = try requireString(params, "tabId")
      let entries = try await MainActor.run { try store.dialogs(tabId: tabId) }
      return ["ok": true, "dialogs": try encodeToJSONObject(entries)]
    case "page.set_dialog_handler":
      let tabId = try requireString(params, "tabId")
      let accept = params["accept"] as? Bool ?? true
      let promptText = params["promptText"] as? String
      try await MainActor.run {
        try store.setDialogHandler(tabId: tabId, accept: accept, promptText: promptText)
      }
      return ["ok": true, "tabId": tabId, "accept": accept]
    case "handoff.request":
      let tabId = try requireString(params, "tabId")
      let reason = params["reason"] as? String ?? L10n.t("browser.rpc.manualAuthRequired")
      let hasAuthHintsParam = params.keys.contains("authHints")
      let parsedHints = (params["authHints"] as? [String: Any]).flatMap {
        ForgeBrowserAuthHints.from(dictionary: $0)
      }
      let tab = try await MainActor.run {
        if hasAuthHintsParam {
          _ = try store.setAuthHints(tabId: tabId, authHints: parsedHints)
        }
        store.recordAction(tabId: tabId, action: "handoff", target: reason)
        return try store.requestHandoff(tabId: tabId, reason: reason)
      }
      return try encodeToJSONObject(tab)
    case "handoff.status":
      let tabId = try requireString(params, "tabId")
      let tab = await MainActor.run { store.tabs.first(where: { $0.id == tabId }) }
      guard let tab else { throw ForgeBrowserError.tabNotFound(tabId) }
      return [
        "tabId": tab.id,
        "controlState": tab.controlState.rawValue,
        "resolved": tab.controlState != .awaitingHandoff,
        "reason": (tab.handoffReason as Any?) ?? NSNull(),
      ]
    case "handoff.resolve":
      let tabId = try requireString(params, "tabId")
      let tab = try await MainActor.run { try store.resolveHandoff(tabId: tabId) }
      return try encodeToJSONObject(tab)
    case "download.list":
      let tabId = params["tabId"] as? String
      let profile = params["profile"] as? String
      let list = await MainActor.run { store.downloadManager.list(tabId: tabId, profile: profile) }
      return ["ok": true, "downloads": try encodeToJSONObject(list)]
    case "download.wait":
      let tabId = params["tabId"] as? String
      let timeoutMs = params["timeoutMs"] as? Int ?? 30_000
      let since = (params["since"] as? String).flatMap { ForgeBrowserISO8601.date(from: $0) }
      let record = try await store.downloadManager.waitForDownload(
        tabId: tabId, since: since, timeoutMs: timeoutMs)
      return ["ok": true, "download": try encodeToJSONObject(record)]
    case "download.clear":
      await MainActor.run { store.downloadManager.clearHistory() }
      return ["ok": true]
    case "bookmark.list":
      let list = await MainActor.run { store.bookmarkStore.bookmarks }
      return ["ok": true, "bookmarks": try encodeToJSONObject(list)]
    case "bookmark.add":
      let url = try requireString(params, "url")
      let title = params["title"] as? String ?? ""
      let profile = params["profile"] as? String ?? "default"
      let item = try await MainActor.run {
        try store.bookmarkStore.add(title: title, urlString: url, profile: profile)
      }
      return ["ok": true, "bookmark": try encodeToJSONObject(item)]
    case "bookmark.remove":
      let id = try requireString(params, "id")
      let removed = await MainActor.run { store.bookmarkStore.remove(id: id) }
      return ["ok": true, "removed": removed]
    case "history.list":
      let query = params["query"] as? String
      let limit = params["limit"] as? Int ?? 50
      let list = await MainActor.run { store.historyStore.search(query: query, limit: limit) }
      return ["ok": true, "entries": try encodeToJSONObject(list)]
    case "history.clear":
      await MainActor.run { store.historyStore.clear() }
      return ["ok": true]
    case "page.scroll":
      let tabId = try requireString(params, "tabId")
      let selector = params["selector"] as? String
      let x = (params["x"] as? Double) ?? (params["x"] as? Int).map(Double.init)
      let y = (params["y"] as? Double) ?? (params["y"] as? Int).map(Double.init)
      let position = params["position"] as? String
      return try await store.scroll(
        tabId: tabId, selector: selector, x: x, y: y, position: position)
    case "page.wait_for_url":
      let tabId = try requireString(params, "tabId")
      let contains = (params["contains"] as? String) ?? (params["url"] as? String) ?? ""
      let timeoutMs = params["timeoutMs"] as? Int ?? 10_000
      return try await store.waitForURL(tabId: tabId, contains: contains, timeoutMs: timeoutMs)
    case "page.wait_for_function":
      let tabId = try requireString(params, "tabId")
      let script = try requireString(params, "script")
      let timeoutMs = params["timeoutMs"] as? Int ?? 10_000
      return try await store.waitForFunction(tabId: tabId, script: script, timeoutMs: timeoutMs)
    case "page.add_style":
      let tabId = try requireString(params, "tabId")
      let css = try requireString(params, "css")
      return try await store.injectStyle(tabId: tabId, css: css)
    case "page.reader_extract":
      let tabId = try requireString(params, "tabId")
      let maxChars = params["maxChars"] as? Int ?? 12_000
      return try await store.extractReadableArticle(tabId: tabId, maxChars: maxChars)
    default:
      if let handler = customRpcHandler, let customResult = try await handler(method, params) {
        return customResult
      }
      throw ForgeBrowserError.unsupportedAction(method)
    }
  }

  private func requireString(_ dict: [String: Any], _ key: String) throws -> String {
    guard let value = dict[key] as? String, !value.isEmpty else {
      throw ForgeBrowserError.unsupportedAction("Missing required parameter: \(key)")
    }
    return value
  }

  private func encodeToJSONObject<T: Encodable>(_ value: T) throws -> Any {
    let data = try JSONEncoder().encode(value)
    return try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
  }

  static func encodeHTTPResponse(status: Int, payload: [String: Any]) -> (status: Int, body: Data) {
    if JSONSerialization.isValidJSONObject(payload) {
      do {
        let encoded = try JSONSerialization.data(withJSONObject: payload)
        return (status, encoded)
      } catch {
        logger.error(
          "ForgeBrowserRpcServer failed to serialize HTTP response JSON (status=\(status)): \(error.localizedDescription, privacy: .public)"
        )
      }
    } else {
      logger.error(
        "ForgeBrowserRpcServer received non-JSON-serializable HTTP response payload (status=\(status))"
      )
    }
    return (500, Data(#"{"ok":false,"error":"INVALID_JSON_RESPONSE"}"#.utf8))
  }

  private func sendHTTPResponse(connection: NWConnection, response: (Int, [String: Any])) {
    let (status, bodyData) = Self.encodeHTTPResponse(status: response.0, payload: response.1)
    let statusText: String
    switch status {
    case 200: statusText = "OK"
    case 400: statusText = "Bad Request"
    case 401: statusText = "Unauthorized"
    case 404: statusText = "Not Found"
    case 413: statusText = "Payload Too Large"
    default: statusText = "Internal Server Error"
    }
    let header =
      "HTTP/1.1 \(status) \(statusText)\r\n" + "Content-Type: application/json; charset=utf-8\r\n"
      + "Content-Length: \(bodyData.count)\r\n" + "Connection: close\r\n\r\n"
    var frame = Data(header.utf8)
    frame.append(bodyData)
    connection.send(
      content: frame,
      completion: .contentProcessed { _ in
        connection.cancel()
      })
  }

  static func constantTimeEqual(_ lhs: String, _ rhs: String) -> Bool {
    let a = Array(lhs.utf8)
    let b = Array(rhs.utf8)
    guard a.count == b.count else { return false }
    var diff: UInt8 = 0
    for i in 0..<a.count { diff |= a[i] ^ b[i] }
    return diff == 0
  }

  private static func generateToken() -> String {
    var bytes = [UInt8](repeating: 0, count: 32)
    _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    return bytes.map { String(format: "%02x", $0) }.joined()
  }
}
