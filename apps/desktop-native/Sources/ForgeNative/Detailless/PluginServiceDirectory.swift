import Foundation

/// Service-oriented grouping for Forge Client plugin management (#744 item 13 / #649).
/// Keeps plugin management organized by user-facing capability domain rather than raw plugin lists.
enum PluginServiceCategory: String, CaseIterable, Identifiable, Hashable, Sendable {
  case connectedServices = "connected_services"
  case developmentEnvironment = "development_environment"
  case knowledgeSources = "knowledge_sources"
  case automation = "automation"

  var id: String { rawValue }

  var title: String {
    switch self {
    case .connectedServices: return L10n.t("plugin.service.connectedTitle")
    case .developmentEnvironment: return L10n.t("plugin.service.devEnvTitle")
    case .knowledgeSources: return L10n.t("plugin.service.knowledgeSourcesTitle")
    case .automation: return L10n.t("nav.workflows")
    }
  }

  var subtitle: String {
    switch self {
    case .connectedServices: return L10n.t("plugin.service.connectedDescription")
    case .developmentEnvironment: return L10n.t("plugin.service.devEnvDescription")
    case .knowledgeSources: return L10n.t("plugin.service.knowledgeSourcesDescription")
    case .automation: return L10n.t("plugin.service.automationDescription")
    }
  }

  var symbolName: String {
    switch self {
    case .connectedServices: return "link.circle"
    case .developmentEnvironment: return "hammer"
    case .knowledgeSources: return "books.vertical"
    case .automation: return "bolt.circle"
    }
  }

  var accessibilityIdentifier: String {
    "plugins.group.\(rawValue)"
  }
}

/// Actionable service status shown in Client UI instead of raw action counts (#744 item 13).
struct PluginServiceActionableStatus: Equatable, Sendable {
  let badge: String
  let summary: String
  let repairActionTitle: String?
  let taskStatus: ForgeTaskStatus
  let needsAttention: Bool
}

struct PluginServiceGroup: Identifiable {
  let category: PluginServiceCategory
  let items: [ProjectPluginDetail]

  var id: String { category.id }

  var readyCount: Int {
    items.filter { $0.enabled && $0.ready }.count
  }
}

enum PluginServiceDirectory {
  static func category(for plugin: ProjectPluginDetail) -> PluginServiceCategory {
    let corpus = [
      plugin.pluginId,
      plugin.displayName,
      plugin.provider ?? "",
      plugin.capabilities.joined(separator: " "),
    ]
    .joined(separator: " ")
    .lowercased()

    if matchesAny(
      corpus,
      keywords: [
        "pks", "knowledge", "memory", "wiki", "notion", "obsidian", "rag", "docs", "notebook",
      ]
    ) {
      return .knowledgeSources
    }

    if matchesAny(
      corpus,
      keywords: [
        "ios", "xcode", "simulator", "android", "local-system", "local_system",
        "managed-process", "managed_process", "toolchain", "build", "git-worktree",
      ]
    ) {
      return .developmentEnvironment
    }

    if matchesAny(
      corpus,
      keywords: [
        "browser", "computer", "desktop-operator", "desktop_operator", "automation",
        "event", "watch", "schedule", "cron", "uu-remote", "windows-host-recovery",
      ]
    ) {
      return .automation
    }

    return .connectedServices
  }

  static func actionableStatus(for plugin: ProjectPluginDetail) -> PluginServiceActionableStatus {
    let normalizedHealth = plugin.health.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let normalizedLifecycle = plugin.lifecycle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    if !plugin.enabled || normalizedLifecycle == "disabled" {
      return PluginServiceActionableStatus(
        badge: L10n.t("plugin.service.disabled"),
        summary: L10n.t("plugin.service.disabledHint"),
        repairActionTitle: L10n.t("plugin.service.recheck"),
        taskStatus: .idleRequirement,
        needsAttention: false
      )
    }

    if plugin.ready {
      return PluginServiceActionableStatus(
        badge: L10n.t("plugin.service.ready"),
        summary: L10n.t("plugin.service.healthyHint"),
        repairActionTitle: nil,
        taskStatus: .delivered,
        needsAttention: false
      )
    }

    if normalizedHealth.contains("auth") || normalizedHealth.contains("unauth") || normalizedLifecycle.contains("auth") {
      return PluginServiceActionableStatus(
        badge: L10n.t("plugin.service.needsAuthorization"),
        summary: L10n.t("plugin.service.authMissingHint"),
        repairActionTitle: L10n.t("plugin.service.refreshDiagnostics"),
        taskStatus: .waitingDecision,
        needsAttention: true
      )
    }

    if normalizedHealth.contains("fail") || normalizedHealth.contains("error") || normalizedHealth.contains("unhealthy") || normalizedHealth.contains("degraded") {
      return PluginServiceActionableStatus(
        badge: L10n.t("plugin.service.needsRepair"),
        summary: L10n.t("plugin.service.healthCheckAbnormal", "\(plugin.health)"),
        repairActionTitle: L10n.t("plugin.service.rediagnose"),
        taskStatus: .failed,
        needsAttention: true
      )
    }

    if normalizedHealth.isEmpty || normalizedHealth == "unprobed" || normalizedHealth == "unknown" || normalizedHealth == "idle" {
      return PluginServiceActionableStatus(
        badge: L10n.t("plugin.service.enabledUnprobed"),
        summary: L10n.t("plugin.service.unprobedHint"),
        repairActionTitle: L10n.t("plugin.service.reprobe"),
        taskStatus: .idleRequirement,
        needsAttention: false
      )
    }

    return PluginServiceActionableStatus(
      badge: L10n.t("plugin.service.notReady"),
      summary: L10n.t("plugin.service.currentStateHint", "\(plugin.lifecycle)", "\(plugin.health)"),
      repairActionTitle: L10n.t("plugin.service.reprobe"),
      taskStatus: .blocked,
      needsAttention: true
    )
  }

  static func grouped(_ plugins: [ProjectPluginDetail]) -> [PluginServiceGroup] {
    var buckets: [PluginServiceCategory: [ProjectPluginDetail]] = [:]
    for plugin in plugins {
      let category = category(for: plugin)
      buckets[category, default: []].append(plugin)
    }

    return PluginServiceCategory.allCases.compactMap { category in
      guard let items = buckets[category], !items.isEmpty else { return nil }
      let sorted = items.sorted { lhs, rhs in
        let lhsAttention = actionableStatus(for: lhs).needsAttention
        let rhsAttention = actionableStatus(for: rhs).needsAttention
        if lhsAttention != rhsAttention { return lhsAttention }
        if lhs.ready != rhs.ready { return lhs.ready }
        return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
      }
      return PluginServiceGroup(category: category, items: sorted)
    }
  }

  static func matchingOfficialPlugin(
    for plugin: ProjectPluginDetail,
    in officialPlugins: [PluginManagementItem]
  ) -> PluginManagementItem? {
    let targetId = plugin.pluginId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if let byId = officialPlugins.first(where: {
      $0.pluginId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == targetId
    }) {
      return byId
    }
    let targetName = plugin.displayName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !targetName.isEmpty else { return nil }
    return officialPlugins.first(where: {
      $0.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == targetName
    })
  }

  static func catalogOnlyOfficialPlugins(
    _ officialPlugins: [PluginManagementItem],
    connected: [ProjectPluginDetail]
  ) -> [PluginManagementItem] {
    let connectedIds = Set(
      connected.map { $0.pluginId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
    )
    let connectedNames = Set(
      connected.map { $0.displayName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
    )
    return officialPlugins.filter { item in
      let itemId = item.pluginId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      let itemName = item.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      return !connectedIds.contains(itemId) && !connectedNames.contains(itemName)
    }
  }

  static func rowSubtitle(
    for plugin: ProjectPluginDetail,
    official: PluginManagementItem?,
    status: PluginServiceActionableStatus
  ) -> String {
    if status.needsAttention {
      return status.summary
    }
    if let desc = official?.description.trimmingCharacters(in: .whitespacesAndNewlines),
      !desc.isEmpty
    {
      return desc
    }
    if !plugin.enabled {
      return status.summary
    }
    let readableCapabilities = formattedCapabilityLabels(plugin.capabilities, limit: 3)
    if !readableCapabilities.isEmpty {
      return readableCapabilities.joined(separator: " · ")
    }
    return status.summary
  }

  static func formattedCapabilityLabels(_ capabilities: [String], limit: Int = 3) -> [String] {
    var seen: Set<String> = []
    var labels: [String] = []
    for raw in capabilities {
      let cleaned = formatCapabilityLabel(raw)
      let key = cleaned.lowercased()
      guard !cleaned.isEmpty, seen.insert(key).inserted else { continue }
      labels.append(cleaned)
      if labels.count >= limit { break }
    }
    return labels
  }

  private static func formatCapabilityLabel(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    let segments = trimmed.split(separator: ".").map(String.init)
    let relevant: [String]
    if segments.count >= 2 && segments[0].lowercased() == "forge" {
      relevant = Array(segments.dropFirst())
    } else if segments.count > 2 {
      relevant = Array(segments.suffix(2))
    } else {
      relevant = segments
    }
    return relevant
      .joined(separator: " ")
      .replacingOccurrences(of: "_", with: " ")
      .replacingOccurrences(of: "-", with: " ")
      .split(whereSeparator: \.isWhitespace)
      .joined(separator: " ")
  }

  private static func matchesAny(_ text: String, keywords: [String]) -> Bool {
    keywords.contains { text.contains($0) }
  }
}
