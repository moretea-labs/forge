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
    case .connectedServices: return "已连接服务"
    case .developmentEnvironment: return "开发环境"
    case .knowledgeSources: return "知识来源"
    case .automation: return "自动化"
    }
  }

  var subtitle: String {
    switch self {
    case .connectedServices: return "外部账号、代码托管、邮件与发布服务"
    case .developmentEnvironment: return "本地构建、设备调试与工程执行环境"
    case .knowledgeSources: return "项目知识库、记忆与文档检索来源"
    case .automation: return "浏览器、桌面操作与事件感知能力"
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
        badge: "已禁用",
        summary: "服务已停用 · 模型自动路由不会调用此能力",
        repairActionTitle: "重新检查",
        taskStatus: .idleRequirement,
        needsAttention: false
      )
    }

    if plugin.ready {
      return PluginServiceActionableStatus(
        badge: "已就绪",
        summary: "模型按需自动路由 · 健康正常",
        repairActionTitle: nil,
        taskStatus: .delivered,
        needsAttention: false
      )
    }

    if normalizedHealth.contains("auth") || normalizedHealth.contains("unauth") || normalizedLifecycle.contains("auth") {
      return PluginServiceActionableStatus(
        badge: "需要授权",
        summary: "缺少有效授权或凭据 · 完成授权后自动恢复",
        repairActionTitle: "刷新诊断",
        taskStatus: .waitingDecision,
        needsAttention: true
      )
    }

    if normalizedHealth.contains("fail") || normalizedHealth.contains("error") || normalizedHealth.contains("unhealthy") || normalizedHealth.contains("degraded") {
      return PluginServiceActionableStatus(
        badge: "需要修复",
        summary: "健康检查异常（\(plugin.health)）· 可重新探测或检查运行时",
        repairActionTitle: "重新诊断",
        taskStatus: .failed,
        needsAttention: true
      )
    }

    return PluginServiceActionableStatus(
      badge: "未就绪",
      summary: "当前状态（\(plugin.lifecycle) / \(plugin.health)）· 检查配置或重新探测",
      repairActionTitle: "重新探测",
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

  private static func matchesAny(_ text: String, keywords: [String]) -> Bool {
    keywords.contains { text.contains($0) }
  }
}
