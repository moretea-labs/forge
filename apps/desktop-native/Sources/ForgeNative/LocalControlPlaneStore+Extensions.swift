import Foundation

/// Direct local filesystem store for Forge Extensions (`<ControllerHome>/extensions`)
/// and canonical UserRequests (`<ControllerHome>/system/user-requests/requests.json`).
/// Keeps component/subsystem catalog, toggle, subsystem UI, and pending decision flows
/// working with millisecond latency even when the optional MCP HTTP gateway is stopped.
extension LocalControlPlaneStore {
  static func resolveControllerHomeURL(overrideHome: URL? = nil) -> URL? {
    let fm = FileManager.default
    if let overrideHome {
      return fm.fileExists(atPath: overrideHome.path) ? overrideHome : nil
    }
    if let envHome = ProcessInfo.processInfo.environment["FORGE_CONTROLLER_HOME"], !envHome.isEmpty
    {
      let direct = URL(fileURLWithPath: envHome)
      if fm.fileExists(atPath: direct.path) { return direct }
    }
    let home = fm.homeDirectoryForCurrentUser
    let canonical = home.appendingPathComponent(".forge/controller")
    if fm.fileExists(atPath: canonical.path) { return canonical }
    let rootFallback = home.appendingPathComponent(".forge")
    if fm.fileExists(atPath: rootFallback.path) { return rootFallback }
    return nil
  }

  static func resolveExtensionsRootURL(overrideRoot: URL? = nil) -> URL? {
    let fm = FileManager.default
    if let overrideRoot {
      return fm.fileExists(atPath: overrideRoot.path) ? overrideRoot : nil
    }
    if let envHome = ProcessInfo.processInfo.environment["FORGE_CONTROLLER_HOME"], !envHome.isEmpty
    {
      let direct = URL(fileURLWithPath: envHome).appendingPathComponent("extensions")
      if fm.fileExists(atPath: direct.path) { return direct }
      let nested = URL(fileURLWithPath: envHome).appendingPathComponent("controller/extensions")
      if fm.fileExists(atPath: nested.path) { return nested }
    }
    let home = fm.homeDirectoryForCurrentUser
    let canonical = home.appendingPathComponent(".forge/controller/extensions")
    if fm.fileExists(atPath: canonical.path) { return canonical }
    let rootFallback = home.appendingPathComponent(".forge/extensions")
    if fm.fileExists(atPath: rootFallback.path) { return rootFallback }
    return nil
  }

  /// Unified dispatcher for local-disk extension & user-request operations.
  static func tryHandleLocalFilesystemOperation(
    _ name: String,
    arguments: [String: Any]
  ) throws -> [String: Any]? {
    switch name {
    case "ext_catalog":
      guard arguments["componentPreviewRequest"] == nil else { return nil }
      return readExtensionCatalog()

    case "ext_subsystem_ui":
      guard let id = arguments["id"] as? String, !id.isEmpty else { return nil }
      return readSubsystemUI(id: id, relativePath: arguments["relativePath"] as? String)

    case "ext_mutate_def":
      guard (arguments["action"] as? String) == "set_enabled",
        let kind = arguments["kind"] as? String,
        let id = arguments["id"] as? String,
        let enabled = arguments["enabled"] as? Bool
      else { return nil }
      return try setExtensionEnabled(kind: kind, id: id, enabled: enabled)

    case "read_user_requests":
      return readUserRequests(arguments)

    case "control_user_request":
      return try controlUserRequest(arguments)

    default:
      return nil
    }
  }

  static func readExtensionCatalog(overrideRoot: URL? = nil) -> [String: Any]? {
    guard let root = resolveExtensionsRootURL(overrideRoot: overrideRoot) else { return nil }
    let registryURL = root.appendingPathComponent("registry.json")
    guard let registryObj = readJSONObject(at: registryURL) else { return nil }

    let rawEntries = registryObj["entries"] as? [[String: Any]] ?? []
    var components: [[String: Any]] = []
    var subsystems: [[String: Any]] = []
    var seenComponentIds = Set<String>()
    var seenSubsystemIds = Set<String>()

    for entry in rawEntries {
      guard let kind = entry["kind"] as? String,
        let id = entry["id"] as? String,
        isSafeExtensionId(id)
      else { continue }
      if kind == "component" {
        if let manifest = readJSONObject(at: root.appendingPathComponent("components/\(id)/manifest.json")) {
          components.append(manifest)
          seenComponentIds.insert(id)
        }
      } else if kind == "subsystem" {
        if let manifest = readJSONObject(at: root.appendingPathComponent("subsystems/\(id)/manifest.json")) {
          subsystems.append(manifest)
          seenSubsystemIds.insert(id)
        }
      }
    }

    for manifest in scanManifests(in: root.appendingPathComponent("components"), excluding: seenComponentIds) {
      components.append(manifest)
    }
    for manifest in scanManifests(in: root.appendingPathComponent("subsystems"), excluding: seenSubsystemIds) {
      subsystems.append(manifest)
    }

    let mcpServersURL = root.appendingPathComponent("mcp-servers.json")
    let externalMcpServers =
      (readJSONObject(at: mcpServersURL)?["servers"] as? [[String: Any]]) ?? []

    return [
      "schemaVersion": registryObj["schemaVersion"] as? Int ?? 1,
      "entries": rawEntries,
      "components": components,
      "subsystems": subsystems,
      "externalMcpServers": externalMcpServers,
      "source": "local_disk",
    ]
  }

  static func setExtensionEnabled(
    kind: String,
    id: String,
    enabled: Bool,
    overrideRoot: URL? = nil
  ) throws -> [String: Any]? {
    guard isSafeExtensionId(id),
      let root = resolveExtensionsRootURL(overrideRoot: overrideRoot)
    else { return nil }
    let registryURL = root.appendingPathComponent("registry.json")
    guard var registryObj = readJSONObject(at: registryURL),
      var entries = registryObj["entries"] as? [[String: Any]]
    else { return nil }

    let previousRegistryObj = registryObj
    let now = isoNow()
    var matchedIndex: Int?
    for idx in entries.indices {
      if (entries[idx]["kind"] as? String) == kind && (entries[idx]["id"] as? String) == id {
        entries[idx]["enabled"] = enabled
        entries[idx]["updatedAt"] = now
        matchedIndex = idx
        break
      }
    }
    guard matchedIndex != nil else { return nil }
    registryObj["entries"] = entries
    try writeJSONObjectAtomic(registryObj, to: registryURL)

    let subdir = kind == "subsystem" ? "subsystems" : (kind == "component" ? "components" : nil)
    if let subdir {
      let manifestURL = root.appendingPathComponent("\(subdir)/\(id)/manifest.json")
      if var manifest = readJSONObject(at: manifestURL) {
        manifest["enabled"] = enabled
        manifest["updatedAt"] = now
        do {
          try writeJSONObjectAtomic(manifest, to: manifestURL)
        } catch {
          try? writeJSONObjectAtomic(previousRegistryObj, to: registryURL)
          throw error
        }
      }
    }

    return [
      "ok": true,
      "kind": kind,
      "id": id,
      "enabled": enabled,
      "updatedAt": now,
      "source": "local_disk",
    ]
  }

  static func readSubsystemUI(
    id: String,
    relativePath: String? = nil,
    overrideRoot: URL? = nil
  ) -> [String: Any]? {
    guard isSafeExtensionId(id),
      let root = resolveExtensionsRootURL(overrideRoot: overrideRoot)
    else { return nil }

    let subsystemDir = root.appendingPathComponent("subsystems/\(id)")
    guard let manifest = readJSONObject(at: subsystemDir.appendingPathComponent("manifest.json"))
    else { return nil }

    let uiSpec = manifest["ui"] as? [String: Any]
    let defaultEntry = (uiSpec?["entry"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let requested = relativePath?.trimmingCharacters(in: .whitespacesAndNewlines)
    let targetRel = (requested?.isEmpty == false ? requested! : (defaultEntry ?? "index.html"))

    let uiRoot = subsystemDir.appendingPathComponent("ui").standardizedFileURL
    let candidate = uiRoot.appendingPathComponent(targetRel).standardizedFileURL
    guard candidate.path.hasPrefix(uiRoot.path + "/") || candidate.path == uiRoot.path,
      let content = try? String(contentsOf: candidate, encoding: .utf8)
    else { return nil }

    return [
      "id": id,
      "relativePath": targetRel,
      "content": content,
      "source": "local_disk",
    ]
  }

  // MARK: - Canonical UserRequests Direct Disk Store

  static func readUserRequests(
    _ arguments: [String: Any],
    overrideControllerHome: URL? = nil
  ) -> [String: Any]? {
    guard let home = resolveControllerHomeURL(overrideHome: overrideControllerHome) else {
      return nil
    }
    let storeURL = home.appendingPathComponent("system/user-requests/requests.json")
    guard FileManager.default.fileExists(atPath: storeURL.path),
      let storeObj = readJSONObject(at: storeURL),
      let rawRequests = storeObj["requests"] as? [[String: Any]]
    else { return nil }

    let repoFilter = (arguments["repoId"] as? String)?.trimmingCharacters(
      in: .whitespacesAndNewlines)
    let statusFilter = (arguments["status"] as? String)?.lowercased()

    // Deduplicate by requestId keeping newest updatedAt (matching TS canonicalUserRequests).
    var byId: [String: [String: Any]] = [:]
    for req in rawRequests {
      guard let rid = req["requestId"] as? String, !rid.isEmpty else { continue }
      let ts = (req["updatedAt"] as? String) ?? ""
      if let existing = byId[rid] {
        let existingTs = (existing["updatedAt"] as? String) ?? ""
        if ts >= existingTs { byId[rid] = req }
      } else {
        byId[rid] = req
      }
    }

    let items = byId.values
      .filter { req in
        if let statusFilter, !statusFilter.isEmpty, statusFilter != "all" {
          let st = (req["status"] as? String)?.lowercased() ?? ""
          if st != statusFilter { return false }
        }
        if let repoFilter, !repoFilter.isEmpty {
          let scope = req["targetScope"] as? [String: Any]
          if let reqRepo = scope?["repoId"] as? String, reqRepo != repoFilter {
            return false
          }
        }
        return true
      }
      .sorted { lhs, rhs in
        ((lhs["updatedAt"] as? String) ?? "") > ((rhs["updatedAt"] as? String) ?? "")
      }

    return [
      "items": items,
      "totalCount": items.count,
      "countExact": true,
      "possiblyTruncated": false,
      "source": "local_disk",
    ]
  }

  static func controlUserRequest(
    _ arguments: [String: Any],
    overrideControllerHome: URL? = nil
  ) throws -> [String: Any]? {
    guard let requestId = (arguments["requestId"] as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines),
      !requestId.isEmpty,
      let decision = (arguments["decision"] as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines),
      !decision.isEmpty,
      let home = resolveControllerHomeURL(overrideHome: overrideControllerHome)
    else { return nil }

    let storeURL = home.appendingPathComponent("system/user-requests/requests.json")
    guard var storeObj = readJSONObject(at: storeURL),
      var rawRequests = storeObj["requests"] as? [[String: Any]]
    else { return nil }

    let now = isoNow()
    var updatedItem: [String: Any]?
    var changed = false
    for idx in rawRequests.indices {
      guard (rawRequests[idx]["requestId"] as? String) == requestId else { continue }
      if (rawRequests[idx]["status"] as? String) == "pending" {
        rawRequests[idx]["status"] = "resolved"
        rawRequests[idx]["resolution"] = [
          "decision": decision,
          "resolvedBy": "desktop-client",
          "resolvedAt": now,
        ]
        rawRequests[idx]["updatedAt"] = now
        changed = true
      }
      updatedItem = rawRequests[idx]
    }
    guard let item = updatedItem else { return nil }
    if changed {
      storeObj["requests"] = rawRequests
      try writeJSONObjectAtomic(storeObj, to: storeURL)
    }
    return ["item": item, "source": "local_disk"]
  }

  // MARK: - Private Helpers

  private static func isSafeExtensionId(_ id: String) -> Bool {
    !id.isEmpty && !id.contains("/") && !id.contains("\\") && !id.contains("..")
  }

  private static func readJSONObject(at url: URL) -> [String: Any]? {
    guard let data = try? Data(contentsOf: url),
      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return nil }
    return obj
  }

  static func writeJSONObjectAtomic(
    _ obj: [String: Any],
    to url: URL,
    fileManager: FileManager = .default
  ) throws {
    guard JSONSerialization.isValidJSONObject(obj) else {
      throw ForgeBridgeError.remote("LOCAL_JSON_INVALID_OBJECT")
    }
    try fileManager.createDirectory(
      at: url.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    let data = try JSONSerialization.data(
      withJSONObject: obj, options: [.prettyPrinted, .sortedKeys])
    try data.write(to: url, options: .atomic)
  }

  private static func scanManifests(
    in directory: URL,
    excluding seenIds: Set<String>
  ) -> [[String: Any]] {
    let fm = FileManager.default
    guard let children = try? fm.contentsOfDirectory(atPath: directory.path) else { return [] }
    var results: [[String: Any]] = []
    for child in children.sorted() where isSafeExtensionId(child) && !seenIds.contains(child) {
      let manifestURL = directory.appendingPathComponent(child).appendingPathComponent("manifest.json")
      if let manifest = readJSONObject(at: manifestURL) {
        results.append(manifest)
      }
    }
    return results
  }
}
