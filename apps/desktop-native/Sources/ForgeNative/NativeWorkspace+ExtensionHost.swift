import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

private struct LossyDecodableArray<Element: Decodable>: Decodable {
  let elements: [Element]

  private struct AnyDecodableElement: Decodable {}

  init(from decoder: Decoder) throws {
    var container = try decoder.unkeyedContainer()
    var decoded: [Element] = []
    while !container.isAtEnd {
      if let value = try? container.decode(Element.self) {
        decoded.append(value)
      } else {
        _ = try? container.decode(AnyDecodableElement.self)
      }
    }
    self.elements = decoded
  }
}

@MainActor
extension NativeWorkspace {
  private var extensionCatalogCacheURL: URL {
    store.deletingLastPathComponent().appendingPathComponent("extension-catalog-cache.json")
  }

  func hydrateExtensionCatalogCacheIfAvailable() {
    guard extensionHost.entries.isEmpty,
      let cached = ThreadStorageEngine.loadExtensionCatalog(from: extensionCatalogCacheURL)
    else { return }
    extensionHost.applyCatalog(
      entries: cached.entries,
      components: cached.components,
      subsystems: cached.subsystems
    )
  }

  @discardableResult
  func refreshExtensionCatalog() async -> Bool? {
    guard !extensionCatalogLoading else { return nil }
    extensionCatalogLoading = true
    defer { extensionCatalogLoading = false }
    do {
      let raw = try await ForgeBridge.request("ext_catalog", [:])
      let data = try JSONSerialization.data(withJSONObject: raw)
      struct CatalogResponse: Decodable {
        let entries: LossyDecodableArray<ForgeExtensionRegistryEntry>?
        let components: LossyDecodableArray<ForgeComponentManifest>?
        let subsystems: LossyDecodableArray<ForgeSubsystemManifest>?
        let externalMcpServers: LossyDecodableArray<ExternalMcpServerItem>?
      }
      let decoded = try JSONDecoder().decode(CatalogResponse.self, from: data)
      guard let entries = decoded.entries?.elements,
        let components = decoded.components?.elements,
        let subsystems = decoded.subsystems?.elements
      else { return false }
      extensionHost.applyCatalog(
        entries: entries,
        components: components,
        subsystems: subsystems
      )
      if let mcpServers = decoded.externalMcpServers?.elements {
        extensionsStore.externalMcpServers = mcpServers
        let validIds = Set(mcpServers.map(\.id))
        extensionsStore.externalMcpProbeResults = extensionsStore.externalMcpProbeResults.filter {
          validIds.contains($0.key)
        }
      }
      let cacheURL = extensionCatalogCacheURL
      let snapshot = ExtensionCatalogDiskSnapshot(
        entries: entries,
        components: components,
        subsystems: subsystems
      )
      Task.detached(priority: .utility) {
        await ThreadPersistenceActor.shared.persistExtensionCatalog(snapshot, to: cacheURL)
      }
      return true
    } catch {
      // Preserve the last catalog but let callers distinguish failure from an empty result.
      return false
    }
  }

  private static var subsystemUICache: [String: (version: Int, content: String, cachedAt: Date)] =
    [:]
  private static var subsystemActionCacheEpoch: UInt64 = 0

  func cachedSubsystemUI(id: String, relativePath: String? = nil) -> String? {
    let key = "\(id)::\(relativePath ?? "")"
    guard let entry = Self.subsystemUICache[key] else { return nil }
    let currentVersion = extensionHost.subsystemsByID[id]?.version ?? 0
    if currentVersion > 0 && entry.version != currentVersion {
      return nil
    }
    return entry.content
  }

  func fetchSubsystemUI(id: String, relativePath: String? = nil, forceRefresh: Bool = false)
    async throws -> String
  {
    if !forceRefresh, let cached = cachedSubsystemUI(id: id, relativePath: relativePath) {
      return cached
    }
    var args: [String: Any] = ["id": id]
    if let relativePath, !relativePath.isEmpty { args["relativePath"] = relativePath }
    let raw = try await ForgeBridge.request("ext_subsystem_ui", args, bypassCache: forceRefresh)
    guard let content = raw["content"] as? String else {
      throw ForgeBridgeError.invalidResponse
    }
    let version = extensionHost.subsystemsByID[id]?.version ?? 0
    if Self.subsystemUICache.count >= 32 {
      let oldest = Self.subsystemUICache.sorted { $0.value.cachedAt < $1.value.cachedAt }.prefix(8)
      for (staleKey, _) in oldest { Self.subsystemUICache.removeValue(forKey: staleKey) }
    }
    Self.subsystemUICache["\(id)::\(relativePath ?? "")"] = (
      version: version, content: content, cachedAt: Date()
    )
    return content
  }

  private static var subsystemActionCache: [String: (expiresAt: Date, value: Any?)] = [:]

  func invalidateSubsystemActionCache(id: String? = nil) {
    Self.subsystemActionCacheEpoch &+= 1
    if let id {
      let prefix = "\(id)::"
      Self.subsystemActionCache = Self.subsystemActionCache.filter { !$0.key.hasPrefix(prefix) }
    } else {
      Self.subsystemActionCache.removeAll()
    }
  }

  nonisolated static func isReadOnlySubsystemAction(_ actionName: String) -> Bool {
    let trimmed = actionName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    // Split on `_`, `.`, `-`, whitespace, and camelCase transitions so read-only
    // names like `get_settings`, `get_output`, `get_runtime`, `list_presets`
    // are never misclassified by substring matches (`set`, `put`, `run`).
    var tokens: [String] = []
    var current = ""
    var prevWasLower = false
    for ch in trimmed {
      if ch == "_" || ch == "." || ch == "-" || ch == " " || ch == "/" {
        if !current.isEmpty {
          tokens.append(current.lowercased())
          current = ""
        }
        prevWasLower = false
      } else if ch.isUppercase && prevWasLower {
        if !current.isEmpty {
          tokens.append(current.lowercased())
          current = ""
        }
        current.append(ch)
        prevWasLower = false
      } else {
        current.append(ch)
        prevWasLower = ch.isLowercase
      }
    }
    if !current.isEmpty { tokens.append(current.lowercased()) }
    guard let first = tokens.first else { return false }
    let readPrefixes: Set<String> = [
      "get", "list", "read", "query", "fetch", "load", "search",
      "summary", "stats", "overview", "status", "inspect", "count", "view", "preview",
    ]
    let writeTokens: Set<String> = [
      "create", "add", "insert", "update", "edit", "delete", "remove", "save",
      "set", "write", "submit", "run", "execute", "sync", "reset", "clear",
      "toggle", "complete", "approve", "reject", "send", "import", "post",
      "patch", "put", "upsert", "archive", "mutate",
    ]
    if tokens.contains(where: { writeTokens.contains($0) }) { return false }
    return readPrefixes.contains(first)
  }

  nonisolated static func resolveSubsystemActionReadOnly(
    actionName: String,
    manifest: ForgeSubsystemManifest?
  ) -> Bool {
    let normalized = actionName.trimmingCharacters(in: .whitespacesAndNewlines)
    if let explicit = manifest?.actions.first(where: { $0.name == normalized }) {
      return explicit.readOnly
    }
    return isReadOnlySubsystemAction(actionName)
  }

  func invokeSubsystemAction(id: String, actionName: String, params: Any?) async throws -> Any? {
    let isReadOnly = Self.resolveSubsystemActionReadOnly(
      actionName: actionName,
      manifest: extensionHost.subsystemsByID[id]
    )
    let paramsKey: String = {
      guard let params,
        JSONSerialization.isValidJSONObject(params),
        let data = try? JSONSerialization.data(withJSONObject: params, options: [.sortedKeys]),
        let str = String(data: data, encoding: .utf8)
      else {
        return String(describing: params)
      }
      return str
    }()
    let cacheKey = "\(id)::\(actionName)::\(paramsKey)"
    if isReadOnly, let entry = Self.subsystemActionCache[cacheKey], entry.expiresAt > Date() {
      return entry.value
    }

    let startEpoch = Self.subsystemActionCacheEpoch
    var args: [String: Any] = [
      "id": id,
      "actionName": actionName,
    ]
    if let repoId, !repoId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      args["repoId"] = repoId
    }
    if let params {
      args["params"] = params
    }
    let result = try await ForgeBridge.request("ext_invoke", args)
    if isReadOnly {
      if Self.subsystemActionCacheEpoch == startEpoch {
        let now = Date()
        if Self.subsystemActionCache.count >= 128 {
          Self.subsystemActionCache = Self.subsystemActionCache.filter { $0.value.expiresAt > now }
          if Self.subsystemActionCache.count >= 128 {
            let oldest = Self.subsystemActionCache.sorted {
              $0.value.expiresAt < $1.value.expiresAt
            }.prefix(32)
            for (staleKey, _) in oldest { Self.subsystemActionCache.removeValue(forKey: staleKey) }
          }
        }
        Self.subsystemActionCache[cacheKey] = (
          expiresAt: now.addingTimeInterval(15.0), value: result
        )
      }
    } else {
      invalidateSubsystemActionCache(id: id)
    }
    return result
  }

  func handleExtensionAction(sourceSubsystemID: String? = nil, action: String, payload: Any?) {
    let normalized = action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let dict = payload as? [String: Any]

    switch normalized {
    case "__forge_ask_bot", "ask_bot":
      let rawPrompt =
        (dict?["prompt"] as? String)
        ?? (payload as? String)
        ?? ""
      let prompt = rawPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !prompt.isEmpty else { return }
      let prefix: String
      if let sourceSubsystemID, !sourceSubsystemID.isEmpty,
        !prompt.localizedCaseInsensitiveContains(sourceSubsystemID)
      {
        prefix = L10n.t("workspace.extensionHost.subsystemPrefix", "\(sourceSubsystemID)")
      } else {
        prefix = ""
      }
      draft = "\(prefix)\(prompt)"
      ForgeWindowRouter.shared.navigate(to: DetaillessDestination.bot)

    case "__forge_open_subsystem", "open_subsystem":
      let targetId =
        ((dict?["id"] as? String) ?? (dict?["subsystemId"] as? String) ?? (payload as? String) ?? "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      guard !targetId.isEmpty else { return }
      ForgeWindowRouter.shared.openSubsystem(targetId)

    case "__forge_emit_decision", "emit_decision":
      let title = ((dict?["title"] as? String) ?? L10n.t("workspace.extensionHost.pendingConfirmationTitle"))
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let summary = ((dict?["summary"] as? String) ?? (dict?["body"] as? String) ?? "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let sourceLabel = sourceSubsystemID ?? "extension"
      let reqId = "subsystem:\(sourceLabel):\(UUID().uuidString.prefix(8))"
      let detail = UserRequestDetail(
        requestId: reqId,
        kind: "subsystem_decision",
        title: title.isEmpty ? L10n.t("workspace.extensionHost.pendingConfirmationTitle") : title,
        summary: summary.isEmpty ? L10n.t("workspace.extensionHost.pendingDecisionFrom", "\(sourceLabel)") : summary,
        actionRequired: L10n.t("workspace.extensionHost.enterOrSelectDecision"),
        status: "pending",
        targetRepoId: repoId,
        targetScopeKind: "subsystem",
        updatedAt: ForgeISO8601.nowString()
      )
      userRequests.insert(detail, at: 0)

    default:
      break
    }
  }

  func invokeExtensionHostBridge(
    sourceSubsystemID: String? = nil,
    actionName: String,
    params: Any?
  ) async throws -> Any? {
    if actionName == "__forge_syscall" {
      guard let dict = params as? [String: Any],
        let capability = (dict["capability"] as? String)?
          .trimmingCharacters(in: .whitespacesAndNewlines),
        !capability.isEmpty
      else {
        throw ForgeExtensionDispatchError.invalidPayload(L10n.t("workspace.extensionHost.missingCapability"))
      }
      let subAction = ((dict["action"] as? String) ?? "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let syscallParams = dict["params"]

      if let sourceSubsystemID, !sourceSubsystemID.isEmpty,
        let subsystem = extensionHost.subsystemsByID[sourceSubsystemID]
      {
        let allowed = subsystem.permissions?.allowedCapabilities ?? []
        guard allowed.contains(capability) else {
          throw ForgeExtensionDispatchError.extensionDisabled(
            L10n.t("workspace.extensionHost.capabilityUnauthorized", "\(sourceSubsystemID)", "\(capability)")
          )
        }
      }

      switch capability {
      case "bot.ask":
        handleExtensionAction(
          sourceSubsystemID: sourceSubsystemID,
          action: "__forge_ask_bot",
          payload: syscallParams
        )
        return ["ok": true, "capability": capability]

      case "bot.decision":
        handleExtensionAction(
          sourceSubsystemID: sourceSubsystemID,
          action: "__forge_emit_decision",
          payload: syscallParams
        )
        return ["ok": true, "capability": capability]

      case "controller.extensions":
        switch subAction {
        case "catalog":
          return try await ForgeBridge.request("ext_catalog", [:])
        case "query_subsystem", "invoke_subsystem":
          let pDict = syscallParams as? [String: Any] ?? [:]
          let targetId = (pDict["id"] as? String) ?? (pDict["subsystemId"] as? String) ?? ""
          let targetAction = (pDict["actionName"] as? String) ?? (pDict["action"] as? String) ?? ""
          return try await invokeSubsystemAction(
            id: targetId,
            actionName: targetAction,
            params: pDict["params"]
          )
        default:
          throw ForgeExtensionDispatchError.invalidPayload(L10n.t("workspace.extensionHost.unsupportedSyscall", "\(subAction)"))
        }

      default:
        return try await ForgeBridge.request(
          "capability_execute",
          [
            "capability_id": capability,
            "action": subAction,
            "arguments": (syscallParams as? [String: Any]) ?? [:],
            "request_id": "ext-syscall-\(UUID().uuidString)",
          ]
        )
      }
    }

    if let sourceSubsystemID, !sourceSubsystemID.isEmpty {
      return try await invokeSubsystemAction(
        id: sourceSubsystemID,
        actionName: actionName,
        params: params
      )
    }

    if let dict = params as? [String: Any],
      let targetSubsystemId = (dict["subsystemId"] as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines),
      !targetSubsystemId.isEmpty
    {
      return try await invokeSubsystemAction(
        id: targetSubsystemId,
        actionName: actionName,
        params: dict["params"] ?? params
      )
    }

    throw ForgeExtensionDispatchError.invalidPayload(L10n.t("workspace.extensionHost.missingSubsystemId"))
  }

  func cancel(threadId: String? = nil) async {
    if zenRefinementActive { zenRefinementCancelRequested = true }
    guard let targetId = threadId ?? selectedThreadId else { return }
    executionRegistry.cancelSession(threadId: targetId)
  }

}
