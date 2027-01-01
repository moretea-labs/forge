import Foundation

struct ExternalMcpBearerTokenFileRef: Codable, Equatable {
  var path: String
  var jsonKey: String?
}

struct ExternalMcpServerItem: Identifiable, Decodable, Equatable {
  let id: String
  var title: String
  var description: String?
  var enabled: Bool
  var transport: String
  var url: String?
  var bearerTokenEnvVar: String?
  var bearerTokenFile: ExternalMcpBearerTokenFileRef?
  var headers: [String: String]?
  var oauthSupported: Bool?
  var command: String?
  var args: [String]?
  var envKeys: [String]?
  var requireHumanConfirmationForMutations: Bool

  init(
    id: String,
    title: String,
    description: String? = nil,
    enabled: Bool = true,
    transport: String = "http",
    url: String? = nil,
    bearerTokenEnvVar: String? = nil,
    bearerTokenFile: ExternalMcpBearerTokenFileRef? = nil,
    headers: [String: String]? = nil,
    oauthSupported: Bool? = nil,
    command: String? = nil,
    args: [String]? = nil,
    envKeys: [String]? = nil,
    requireHumanConfirmationForMutations: Bool = true
  ) {
    self.id = id
    self.title = title
    self.description = description
    self.enabled = enabled
    self.transport = transport
    self.url = url
    self.bearerTokenEnvVar = bearerTokenEnvVar
    self.bearerTokenFile = bearerTokenFile
    self.headers = headers
    self.oauthSupported = oauthSupported
    self.command = command
    self.args = args
    self.envKeys = envKeys
    self.requireHumanConfirmationForMutations = requireHumanConfirmationForMutations
  }

  var transportLabel: String {
    transport.lowercased() == "stdio" ? "stdio" : "HTTP"
  }

  var endpointSummary: String {
    if transport.lowercased() == "stdio" {
      let cmd = command?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let joinedArgs = Self.formatShellArgs(args ?? [])
      return [cmd, joinedArgs].filter { !$0.isEmpty }.joined(separator: " ")
    }
    return url?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  }

  func upsertPayload() -> [String: Any] {
    var payload: [String: Any] = [
      "id": id.trimmingCharacters(in: .whitespacesAndNewlines),
      "title": title.trimmingCharacters(in: .whitespacesAndNewlines),
      "enabled": enabled,
      "transport": transport.lowercased() == "stdio" ? "stdio" : "http",
      "requireHumanConfirmationForMutations": requireHumanConfirmationForMutations,
    ]
    if let description, !description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      payload["description"] = description.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if transport.lowercased() == "stdio" {
      if let command, !command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        payload["command"] = command.trimmingCharacters(in: .whitespacesAndNewlines)
      }
      if let args, !args.isEmpty {
        payload["args"] = args
      }
      if let envKeys, !envKeys.isEmpty {
        payload["envKeys"] = envKeys
      }
    } else {
      if let url, !url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        payload["url"] = url.trimmingCharacters(in: .whitespacesAndNewlines)
      }
      if let bearerTokenEnvVar,
        !bearerTokenEnvVar.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      {
        payload["bearerTokenEnvVar"] = bearerTokenEnvVar.trimmingCharacters(
          in: .whitespacesAndNewlines)
      }
      if let bearerTokenFile {
        let trimmedPath = bearerTokenFile.path.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedPath.isEmpty {
          var filePayload: [String: Any] = ["path": trimmedPath]
          if let jsonKey = bearerTokenFile.jsonKey?.trimmingCharacters(in: .whitespacesAndNewlines),
            !jsonKey.isEmpty
          {
            filePayload["jsonKey"] = jsonKey
          }
          payload["bearerTokenFile"] = filePayload
        }
      }
      if let headers, !headers.isEmpty {
        payload["headers"] = headers
      }
      if let oauthSupported {
        payload["oauthSupported"] = oauthSupported
      }
    }
    return payload
  }

  /// Parses shell-style argument text supporting single/double quotes and backslash escapes.
  static func parseShellArgs(_ raw: String) -> [String] {
    var result: [String] = []
    var current = ""
    var inToken = false
    var quote: Character? = nil
    var escaped = false

    for ch in raw {
      if escaped {
        current.append(ch)
        inToken = true
        escaped = false
        continue
      }
      if quote == "'" {
        if ch == "'" {
          quote = nil
        } else {
          current.append(ch)
        }
        continue
      }
      if quote == "\"" {
        if ch == "\\" {
          escaped = true
        } else if ch == "\"" {
          quote = nil
        } else {
          current.append(ch)
        }
        continue
      }
      if ch == "\\" {
        escaped = true
        inToken = true
      } else if ch == "'" || ch == "\"" {
        quote = ch
        inToken = true
      } else if ch.isWhitespace {
        if inToken {
          result.append(current)
          current = ""
          inToken = false
        }
      } else {
        current.append(ch)
        inToken = true
      }
    }
    if escaped {
      current.append("\\")
    }
    if inToken {
      result.append(current)
    }
    return result
  }

  /// Parses comma-, semicolon-, or whitespace-separated env var names, deduplicating in order.
  static func parseEnvKeys(_ raw: String) -> [String] {
    var seen = Set<String>()
    var result: [String] = []
    let separators = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ",;"))
    for token in raw.components(separatedBy: separators) {
      let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
      result.append(trimmed)
    }
    return result
  }

  static func formatEnvKeys(_ keys: [String]) -> String {
    keys.joined(separator: ", ")
  }

  /// Serializes argv tokens so paths with spaces or quotes round-trip losslessly via `parseShellArgs`.
  static func formatShellArgs(_ args: [String]) -> String {
    args.map { token in
      guard !token.isEmpty else { return "\"\"" }
      let needsQuoting = token.contains(where: {
        $0.isWhitespace || $0 == "\"" || $0 == "'" || $0 == "\\"
      })
      guard needsQuoting else { return token }
      let escaped =
        token
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "\"", with: "\\\"")
      return "\"" + escaped + "\""
    }
    .joined(separator: " ")
  }

  func matchesSearch(_ query: String, probe: ExternalMcpProbeResult? = nil) -> Bool {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return true }
    if title.localizedCaseInsensitiveContains(q)
      || id.localizedCaseInsensitiveContains(q)
      || endpointSummary.localizedCaseInsensitiveContains(q)
      || transportLabel.localizedCaseInsensitiveContains(q)
    {
      return true
    }
    if let description, description.localizedCaseInsensitiveContains(q) {
      return true
    }
    if let probe {
      if probe.message.localizedCaseInsensitiveContains(q) { return true }
      if let detail = probe.detail, detail.localizedCaseInsensitiveContains(q) { return true }
    }
    return false
  }

  func matchesStatusFilter(
    _ filter: PluginCatalogStatusFilter,
    probe: ExternalMcpProbeResult? = nil
  ) -> Bool {
    switch filter {
    case .all:
      return true
    case .enabled:
      return enabled
    case .disabled:
      return !enabled
    case .attention:
      return probe?.ok == false
    }
  }
}

struct ExternalMcpProbeResult: Equatable {
  let ok: Bool
  let status: String?
  let toolCount: Int?
  let latencyMs: Int?
  let httpStatus: Int?
  let oauthChallenge: Bool
  let missingEnvKeys: [String]
  let detail: String?
  let message: String

  init(
    ok: Bool,
    status: String? = nil,
    toolCount: Int? = nil,
    latencyMs: Int? = nil,
    httpStatus: Int? = nil,
    oauthChallenge: Bool = false,
    missingEnvKeys: [String] = [],
    detail: String? = nil,
    message: String
  ) {
    self.ok = ok
    self.status = status
    self.toolCount = toolCount
    self.latencyMs = latencyMs
    self.httpStatus = httpStatus
    self.oauthChallenge = oauthChallenge
    self.missingEnvKeys = missingEnvKeys
    self.detail = detail
    self.message = message
  }

  static func decode(from raw: [String: Any]) -> ExternalMcpProbeResult {
    let ok = (raw["ok"] as? Bool) ?? (raw["reachable"] as? Bool) ?? false
    let status = (raw["status"] as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty
    let count = (raw["toolCount"] as? Int) ?? (raw["tools"] as? [Any])?.count
    let latencyMs: Int? =
      (raw["latencyMs"] as? Int)
      ?? (raw["latencyMs"] as? Double).map { Int($0.rounded()) }
    let httpStatus = (raw["httpStatus"] as? Int) ?? (raw["httpStatus"] as? NSNumber)?.intValue
    let oauthChallenge = (raw["oauthChallenge"] as? Bool) ?? false
    let missingEnvKeys = (raw["missingEnvKeys"] as? [String]) ?? []
    let detail = (raw["detail"] as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty

    if ok {
      var label = count.map { L10n.t("mcp.probe.okWithCount", "\($0)") } ?? L10n.t("mcp.probe.ok")
      if let latencyMs, latencyMs > 0 {
        label += " · \(latencyMs)ms"
      }
      return ExternalMcpProbeResult(
        ok: true,
        status: status ?? "ready",
        toolCount: count,
        latencyMs: latencyMs,
        httpStatus: httpStatus,
        oauthChallenge: oauthChallenge,
        missingEnvKeys: missingEnvKeys,
        detail: detail,
        message: label
      )
    }

    let nestedErrMsg = ((raw["error"] as? [String: Any])?["message"] as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty
    let topMsg = (raw["message"] as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty
    let statusFallback: String? = {
      switch status?.lowercased() {
      case "disabled": return L10n.t("mcp.probe.status.disabled")
      case "auth_required": return L10n.t("mcp.probe.status.authRequired")
      case "command_missing": return L10n.t("mcp.probe.status.commandMissing")
      case "credential_missing": return L10n.t("mcp.probe.status.credentialMissing")
      case "unreachable": return L10n.t("mcp.probe.status.unreachable")
      case "timeout": return L10n.t("mcp.probe.status.timeout")
      case "error": return L10n.t("mcp.probe.status.error")
      default: return nil
      }
    }()

    var resolvedMsg =
      detail ?? nestedErrMsg ?? topMsg ?? statusFallback ?? L10n.t("mcp.probe.failed")
    if !missingEnvKeys.isEmpty {
      let keysJoined = missingEnvKeys.joined(separator: ", ")
      if !resolvedMsg.contains(keysJoined) {
        resolvedMsg += " (\(keysJoined))"
      }
    }
    return ExternalMcpProbeResult(
      ok: false,
      status: status,
      toolCount: count,
      latencyMs: latencyMs,
      httpStatus: httpStatus,
      oauthChallenge: oauthChallenge,
      missingEnvKeys: missingEnvKeys,
      detail: detail ?? nestedErrMsg ?? topMsg,
      message: resolvedMsg
    )
  }

  var localizedStatusLabel: String {
    switch status?.lowercased() {
    case "ready": return L10n.t("mcp.probe.status.ready")
    case "disabled": return L10n.t("mcp.probe.status.disabled")
    case "auth_required": return L10n.t("mcp.probe.status.authRequired")
    case "command_missing": return L10n.t("mcp.probe.status.commandMissing")
    case "credential_missing": return L10n.t("mcp.probe.status.credentialMissing")
    case "unreachable": return L10n.t("mcp.probe.status.unreachable")
    case "timeout": return L10n.t("mcp.probe.status.timeout")
    case "error": return L10n.t("mcp.probe.status.error")
    default: return ok ? L10n.t("mcp.probe.ok") : L10n.t("mcp.probe.failed")
    }
  }
}

struct ExternalMcpToolSummary: Identifiable, Decodable, Equatable {
  var id: String { name }
  let name: String
  let description: String?
  let readOnlyHint: Bool?
  let destructiveHint: Bool?
}

struct ExternalMcpToolsListOutcome: Equatable {
  let ok: Bool
  let totalCount: Int
  let tools: [ExternalMcpToolSummary]
  let errorMessage: String?

  static func decode(from raw: [String: Any]) -> ExternalMcpToolsListOutcome {
    if let errDict = raw["error"] as? [String: Any],
      let msg = (errDict["message"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        .nilIfEmpty
    {
      return ExternalMcpToolsListOutcome(ok: false, totalCount: 0, tools: [], errorMessage: msg)
    }
    if let ok = raw["ok"] as? Bool, !ok {
      let msg =
        (raw["detail"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        ?? (raw["message"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        ?? L10n.t("mcp.probe.failed")
      return ExternalMcpToolsListOutcome(ok: false, totalCount: 0, tools: [], errorMessage: msg)
    }
    do {
      let data = try JSONSerialization.data(withJSONObject: raw)
      struct ToolsResponse: Decodable {
        let totalCount: Int?
        let tools: [ExternalMcpToolSummary]?
      }
      let decoded = try JSONDecoder().decode(ToolsResponse.self, from: data)
      let tools = decoded.tools ?? []
      return ExternalMcpToolsListOutcome(
        ok: true,
        totalCount: decoded.totalCount ?? tools.count,
        tools: tools,
        errorMessage: nil
      )
    } catch {
      return ExternalMcpToolsListOutcome(
        ok: false,
        totalCount: 0,
        tools: [],
        errorMessage: ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription)
          .message
      )
    }
  }
}

extension String {
  fileprivate var nilIfEmpty: String? {
    isEmpty ? nil : self
  }
}

@MainActor
extension NativeWorkspace {
  func loadExternalMcpServers() async {
    guard !extensionsStore.externalMcpLoading else { return }
    extensionsStore.externalMcpLoading = true
    extensionsStore.externalMcpError = nil
    defer { extensionsStore.externalMcpLoading = false }
    do {
      let raw = try await ForgeBridge.request("ext_mcp_read", ["action": "list_mcp_servers"])
      let data = try JSONSerialization.data(withJSONObject: raw)
      struct ListResponse: Decodable {
        let servers: [ExternalMcpServerItem]?
      }
      let decoded = try JSONDecoder().decode(ListResponse.self, from: data)
      let servers = decoded.servers ?? []
      extensionsStore.externalMcpServers = servers
      let validIds = Set(servers.map(\.id))
      extensionsStore.externalMcpProbeResults = extensionsStore.externalMcpProbeResults.filter {
        validIds.contains($0.key)
      }
    } catch {
      extensionsStore.externalMcpError =
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }

  func upsertExternalMcpServer(_ item: ExternalMcpServerItem) async -> String? {
    extensionsStore.externalMcpError = nil
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "upsert_mcp_server",
          "server": item.upsertPayload(),
        ]
      )
      extensionsStore.externalMcpProbeResults.removeValue(forKey: item.id)
      await loadExternalMcpServers()
      return nil
    } catch {
      let msg = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      extensionsStore.externalMcpError = msg
      return msg
    }
  }

  func setExternalMcpServerEnabled(id: String, enabled: Bool) async -> String? {
    extensionsStore.externalMcpError = nil
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "set_mcp_server_enabled",
          "id": id,
          "enabled": enabled,
        ]
      )
      extensionsStore.externalMcpProbeResults.removeValue(forKey: id)
      await loadExternalMcpServers()
      return nil
    } catch {
      let msg = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      extensionsStore.externalMcpError = msg
      return msg
    }
  }

  func removeExternalMcpServer(id: String) async -> String? {
    extensionsStore.externalMcpError = nil
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "remove_mcp_server",
          "id": id,
        ]
      )
      extensionsStore.externalMcpProbeResults.removeValue(forKey: id)
      extensionsStore.externalMcpProbingIds.remove(id)
      await loadExternalMcpServers()
      return nil
    } catch {
      let msg = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      extensionsStore.externalMcpError = msg
      return msg
    }
  }

  @discardableResult
  func probeExternalMcpServer(id: String) async -> ExternalMcpProbeResult {
    extensionsStore.externalMcpProbingIds.insert(id)
    defer { extensionsStore.externalMcpProbingIds.remove(id) }
    do {
      let raw = try await ForgeBridge.request(
        "ext_mcp_read",
        ["action": "probe_mcp_server", "id": id, "timeoutMs": 15_000]
      )
      let outcome = ExternalMcpProbeResult.decode(from: raw)
      extensionsStore.externalMcpProbeResults[id] = outcome
      return outcome
    } catch {
      let msg = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      let outcome = ExternalMcpProbeResult(ok: false, status: "error", detail: msg, message: msg)
      extensionsStore.externalMcpProbeResults[id] = outcome
      return outcome
    }
  }

  func listExternalMcpTools(
    id: String,
    filter: String? = nil,
    limit: Int? = nil
  ) async -> ExternalMcpToolsListOutcome {
    var payload: [String: Any] = [
      "action": "list_mcp_tools",
      "id": id,
      "timeoutMs": 15_000,
    ]
    if let filter = filter?.trimmingCharacters(in: .whitespacesAndNewlines), !filter.isEmpty {
      payload["filter"] = filter
    }
    if let limit, limit > 0 {
      payload["limit"] = limit
    }
    do {
      let raw = try await ForgeBridge.request("ext_mcp_read", payload)
      return ExternalMcpToolsListOutcome.decode(from: raw)
    } catch {
      let msg = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      return ExternalMcpToolsListOutcome(ok: false, totalCount: 0, tools: [], errorMessage: msg)
    }
  }
}
