import Foundation

struct ExternalMcpServerItem: Identifiable, Decodable, Equatable {
  let id: String
  var title: String
  var description: String?
  var enabled: Bool
  var transport: String
  var url: String?
  var bearerTokenEnvVar: String?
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
      let joinedArgs = (args ?? []).joined(separator: " ")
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
      if let oauthSupported {
        payload["oauthSupported"] = oauthSupported
      }
    }
    return payload
  }
}

struct ExternalMcpProbeResult: Equatable {
  let ok: Bool
  let toolCount: Int?
  let message: String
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
      extensionsStore.externalMcpServers = decoded.servers ?? []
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
      await loadExternalMcpServers()
      return nil
    } catch {
      let msg = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      extensionsStore.externalMcpError = msg
      return msg
    }
  }

  func probeExternalMcpServer(id: String) async -> ExternalMcpProbeResult {
    do {
      let raw = try await ForgeBridge.request(
        "ext_mcp_read",
        ["action": "probe_mcp_server", "id": id, "timeoutMs": 15_000]
      )
      let ok = (raw["ok"] as? Bool) ?? (raw["reachable"] as? Bool) ?? false
      let count = (raw["toolCount"] as? Int) ?? (raw["tools"] as? [Any])?.count
      if ok {
        let label = count.map { L10n.t("mcp.probe.okWithCount", "\($0)") } ?? L10n.t("mcp.probe.ok")
        return ExternalMcpProbeResult(ok: true, toolCount: count, message: label)
      }
      let errMsg = (raw["error"] as? [String: Any])?["message"] as? String
        ?? (raw["message"] as? String)
        ?? L10n.t("mcp.probe.failed")
      return ExternalMcpProbeResult(ok: false, toolCount: nil, message: errMsg)
    } catch {
      let msg = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      return ExternalMcpProbeResult(ok: false, toolCount: nil, message: msg)
    }
  }
}
