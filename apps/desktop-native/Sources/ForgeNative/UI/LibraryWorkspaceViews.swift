import AppKit
import ForgeExtensionHost
import SwiftUI

/// Open-canvas Extensions Hub: Plugins & Capabilities | Components | Subsystems.
struct ExtensionsWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var sidebarCollapsed: Bool
  @Binding var tab: ExtensionsHubTab
  @State private var expandedAuthPluginId: String?
  @State private var pluginSearchQuery = ""
  @Environment(\.forgeTheme) private var theme

  private var filteredPlugins: [ProjectPluginDetail] {
    let q = pluginSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return model.plugins }
    return model.plugins.filter { item in
      let status = PluginServiceDirectory.actionableStatus(for: item)
      return item.displayName.localizedCaseInsensitiveContains(q)
        || item.pluginId.localizedCaseInsensitiveContains(q)
        || status.summary.localizedCaseInsensitiveContains(q)
        || status.badge.localizedCaseInsensitiveContains(q)
    }
  }

  private var filteredOfficialPlugins: [PluginManagementItem] {
    let q = pluginSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return model.pluginManagement }
    return model.pluginManagement.filter { item in
      item.name.localizedCaseInsensitiveContains(q)
        || item.pluginId.localizedCaseInsensitiveContains(q)
        || item.description.localizedCaseInsensitiveContains(q)
    }
  }

  private var headerBadgeText: String {
    switch tab {
    case .plugins:
      let readyCount = model.plugins.filter { $0.enabled && $0.ready }.count
      let totalCount = model.plugins.isEmpty ? model.pluginManagement.count : model.plugins.count
      let enabledFallback = model.pluginManagement.filter { $0.enabled == true }.count
      return model.plugins.isEmpty
        ? "\(enabledFallback) / \(totalCount) 已启用"
        : "\(readyCount) / \(totalCount) 就绪"
    case .components:
      let items = model.extensionHost.entries.filter { $0.kind == .component }
      return "\(items.filter(\.enabled).count) / \(items.count) 已启用"
    case .subsystems:
      let items = model.extensionHost.entries.filter { $0.kind == .subsystem }
      return "\(items.filter(\.enabled).count) / \(items.count) 已启用"
    }
  }

  var body: some View {
    ForgePageShell(
      title: "扩展",
      metaBadge: (.neutral, headerBadgeText),
      leadingExtra: {
        if sidebarCollapsed {
          ForgeFlatIconButton(systemName: "sidebar.left", helpText: "展开侧栏 (⌘\\)") {
            sidebarCollapsed = false
          }
        }
      },
      trailing: {
        HStack(spacing: 8) {
          if tab == .plugins {
            ForgeSearchField(placeholder: "搜索插件或能力…", text: $pluginSearchQuery)
              .frame(width: 180)
          }
          ForgeInlineTabBar(
            options: ExtensionsHubTab.allCases,
            selection: $tab,
            title: { $0.rawValue }
          )
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: "刷新扩展列表",
            isLoading: model.pluginManagementLoading || model.pluginsLoading
              || model.extensionCatalogLoading
          ) {
            Task {
              await model.loadPluginsPage()
              await model.refreshExtensionCatalog()
            }
          }
        }
      }
    ) {
      Group {
        switch tab {
        case .plugins:
          pluginsCatalogBody
        case .components:
          ForgeExtensionsGalleryView(model: model, filterKind: .component)
        case .subsystems:
          ForgeExtensionsGalleryView(model: model, filterKind: .subsystem)
        }
      }
    }
  }

  private var pluginsCatalogBody: some View {
    let groups = PluginServiceDirectory.grouped(filteredPlugins)
    let officialItems = filteredOfficialPlugins
    let trimmedQuery = pluginSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    return ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        if !groups.isEmpty {
          ForEach(groups) { group in
            serviceGroupSection(group)
          }
        }

        if !officialItems.isEmpty {
          officialPluginsSection(items: officialItems, showTopDivider: !groups.isEmpty)
        }

        if groups.isEmpty && officialItems.isEmpty {
          if !trimmedQuery.isEmpty {
            ForgeInlineEmptyNotice("未找到与「\(trimmedQuery)」匹配的插件或能力。") {
              Button("清空搜索") {
                pluginSearchQuery = ""
              }
              .buttonStyle(.forgeSecondary)
            }
          } else {
            ForgeInlineEmptyNotice("暂无已发现的能力扩展。")
          }
        }
      }
      .frame(maxWidth: 920, alignment: .leading)
      .padding(theme.metrics.canvasPadding)
    }
  }

  private func serviceGroupSection(_ group: PluginServiceGroup) -> some View {
    ForgeOpenSection(
      "\(group.category.title) · \(group.readyCount)/\(group.items.count)",
      subtitle: group.category.subtitle
    ) {
      ForgeListContainer {
        ForEach(Array(group.items.enumerated()), id: \.element.pluginId) { idx, item in
          servicePluginRow(item, showDivider: idx < group.items.count - 1)
        }
      }
    }
  }

  private func servicePluginRow(_ item: ProjectPluginDetail, showDivider: Bool) -> some View {
    let status = PluginServiceDirectory.actionableStatus(for: item)
    return ForgeListRow(showDivider: showDivider, verticalPadding: 10) {
      HStack(spacing: 12) {
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(item.displayName)
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            if let version = item.pluginVersion, !version.isEmpty {
              Text("v\(version)")
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
            }
          }
          Text(status.summary)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(2)
        }
        Spacer()
        ForgeMetaBadge(
          text: status.badge,
          tone: status.needsAttention
            ? .caution : (item.enabled && item.ready ? .positive : .neutral),
          showDot: true
        )
      }
    }
  }

  private func officialPluginsSection(
    items: [PluginManagementItem], showTopDivider: Bool
  ) -> some View {
    ForgeOpenSection(
      "官方插件目录与授权",
      subtitle: "支持一键安装/升级官方插件，并审查或撤销已授予的能力凭据。",
      showTopDivider: showTopDivider
    ) {
      if let err = model.pluginManagementError, !err.isEmpty {
        Text(err)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
          .padding(.bottom, 6)
      }
      ForgeListContainer {
        ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
          let isExpanded = expandedAuthPluginId == item.pluginId
          let needsInstallOrUpdate = item.compatible && item.installedVersion != item.version
          VStack(alignment: .leading, spacing: 0) {
            ForgeListRow(
              showDivider: !isExpanded && idx < items.count - 1,
              verticalPadding: 10
            ) {
              HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                  HStack(spacing: 6) {
                    Text(item.name)
                      .font(.system(size: 12.5, weight: .semibold))
                      .foregroundStyle(theme.ink.primary.color)
                    Text("v\(item.version)")
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.tertiary.color)
                    if item.authorizationCount > 0 {
                      ForgeMetaBadge(text: "\(item.authorizationCount) 项授权", tone: .neutral)
                    }
                  }
                  if !item.description.isEmpty {
                    Text(item.description)
                      .font(.system(size: 11.5))
                      .foregroundStyle(theme.ink.secondary.color)
                      .lineLimit(2)
                  }
                }
                Spacer()
                if needsInstallOrUpdate {
                  Button(item.installedVersion == nil ? "安装" : "更新") {
                    Task { await model.installOfficialPlugin(item) }
                  }
                  .buttonStyle(.forgeSecondary)
                  .disabled(model.pluginManagementLoading)
                } else {
                  ForgeMetaBadge(
                    text: (item.enabled ?? false) ? "已启用" : "已安装",
                    tone: (item.enabled ?? false) ? .positive : .neutral,
                    showDot: true
                  )
                }

                Button(isExpanded ? "收起授权" : "授权") {
                  if isExpanded {
                    expandedAuthPluginId = nil
                  } else {
                    expandedAuthPluginId = item.pluginId
                    Task { await model.loadPluginAuthorizations(for: item.pluginId) }
                  }
                }
                .buttonStyle(.forgeGhost)
              }
            }

            if isExpanded {
              pluginAuthorizationsDetail(pluginId: item.pluginId)
                .padding(.leading, 16)
                .padding(.trailing, 10)
                .padding(.bottom, 10)
              if idx < items.count - 1 {
                Rectangle()
                  .fill(theme.strokes.hairline.color)
                  .frame(height: 0.5)
              }
            }
          }
        }
      }
    }
  }

  @ViewBuilder
  private func pluginAuthorizationsDetail(pluginId: String) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      if model.pluginAuthorizationLoading && model.pluginAuthorizationRequestedPluginId == pluginId
      {
        Text("正在读取插件授权记录…")
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
      } else if let err = model.pluginAuthorizationError,
        model.pluginAuthorizationRequestedPluginId == pluginId
      {
        Text(err)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
      } else if let snapshot = model.pluginAuthorizationSnapshot, snapshot.pluginId == pluginId {
        if snapshot.items.isEmpty {
          Text("当前插件没有生效中的授权凭据。")
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
        } else {
          ForEach(snapshot.items, id: \.grantId) { grant in
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                Text("\(grant.capabilityId) · \(grant.targetKind):\(grant.targetId)")
                  .font(.system(size: 11.5, design: .monospaced))
                  .foregroundStyle(theme.ink.primary.color)
                Text("范围：\(grant.scopes.joined(separator: ", ")) · 风险上限：\(grant.riskCeiling)")
                  .font(.system(size: 10.5))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
              Spacer()
              Button("撤销") {
                Task { await model.revokePluginAuthorization(grant) }
              }
              .buttonStyle(.forgeDestructive)
            }
            .padding(.vertical, 4)
          }
        }
      }
    }
    .padding(10)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
  }
}

/// Open-canvas Usage overview (flat metric strip, token receipt summary & clickable thread list).
struct UsageWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var sidebarCollapsed: Bool
  @Environment(\.forgeTheme) private var theme

  private var totalMessages: Int {
    model.threads.reduce(0) { $0 + $1.messages.count }
  }

  private var tokenTotals: (input: Int, output: Int, total: Int, receiptMessages: Int) {
    var input = 0
    var output = 0
    var total = 0
    var count = 0
    for thread in model.threads {
      for msg in thread.messages {
        if let usage = msg.usage {
          input += usage.inputTokens
          output += usage.outputTokens
          total += usage.totalTokens
          count += 1
        }
      }
    }
    return (input, output, total, count)
  }

  private var assistantMessageCount: Int {
    model.threads.reduce(0) { acc, thread in
      acc + thread.messages.filter { $0.role == "assistant" }.count
    }
  }

  private var modelBreakdown: [(model: String, messages: Int, tokens: Int, missingReceipts: Int)] {
    var counts: [String: (messages: Int, tokens: Int, missing: Int)] = [:]
    for thread in model.threads {
      for msg in thread.messages where msg.role == "assistant" {
        let name = (msg.modelUsed?.isEmpty == false) ? (msg.modelUsed ?? "") : "未记录模型"
        var entry = counts[name, default: (0, 0, 0)]
        entry.messages += 1
        if let usage = msg.usage {
          entry.tokens += usage.totalTokens
        } else {
          entry.missing += 1
        }
        counts[name] = entry
      }
    }
    return
      counts
      .map {
        (
          model: $0.key, messages: $0.value.messages, tokens: $0.value.tokens,
          missingReceipts: $0.value.missing
        )
      }
      .sorted { $0.messages > $1.messages }
  }

  private var projectBreakdown: [(project: String, threads: Int, tokens: Int, receiptCount: Int)] {
    var counts: [String: (threads: Int, tokens: Int, receipts: Int)] = [:]
    for thread in model.threads {
      let projectLabel =
        (thread.repoId?.isEmpty == false) ? (thread.repoId ?? "未绑定项目") : "通用对话"
      var entry = counts[projectLabel, default: (0, 0, 0)]
      entry.threads += 1
      for msg in thread.messages {
        if let usage = msg.usage {
          entry.tokens += usage.totalTokens
          entry.receipts += 1
        }
      }
      counts[projectLabel] = entry
    }
    return
      counts
      .map {
        (
          project: $0.key, threads: $0.value.threads, tokens: $0.value.tokens,
          receiptCount: $0.value.receipts
        )
      }
      .sorted { $0.tokens > $1.tokens }
  }

  var body: some View {
    let totals = tokenTotals
    let assistantTotal = assistantMessageCount
    ForgePageShell(
      title: "用量",
      metaBadge: (.neutral, "\(model.threads.count) 个会话"),
      leadingExtra: {
        if sidebarCollapsed {
          ForgeFlatIconButton(systemName: "sidebar.left", helpText: "展开侧栏 (⌘\\)") {
            sidebarCollapsed = false
          }
        }
      }
    ) {
      ScrollView {
        VStack(alignment: .leading, spacing: 22) {
          HStack(spacing: 28) {
            metricItem("会话数", "\(model.threads.count)")
            metricItem("消息总数", "\(totalMessages)")
            metricItem("已记录 Token", totals.total > 0 ? formattedCount(totals.total) : "—")
            metricItem(
              "输入 / 输出",
              totals.total > 0
                ? "\(formattedCount(totals.input)) / \(formattedCount(totals.output))" : "—")
            metricItem(
              "回执覆盖",
              assistantTotal > 0 ? "\(totals.receiptMessages)/\(assistantTotal)" : "—")
          }
          .padding(.horizontal, 4)

          if !modelBreakdown.isEmpty {
            ForgeOpenSection(
              "模型调用分布",
              subtitle: "按已记录回执的助手回复统计。",
              showTopDivider: true
            ) {
              ForgeListContainer {
                ForEach(Array(modelBreakdown.prefix(8).enumerated()), id: \.offset) { idx, row in
                  ForgeListRow(
                    showDivider: idx < min(modelBreakdown.count, 8) - 1, verticalPadding: 8
                  ) {
                    HStack {
                      Text(row.model)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(theme.ink.primary.color)
                      Spacer()
                      Text("\(row.messages) 次回复")
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.ink.secondary.color)
                      if row.missingReceipts > 0 {
                        ForgeMetaBadge(text: "\(row.missingReceipts) 无回执", tone: .caution)
                      }
                      if row.tokens > 0 {
                        ForgeMetaBadge(text: "\(formattedCount(row.tokens)) tokens", tone: .neutral)
                      }
                    }
                  }
                }
              }
            }
          }

          if !projectBreakdown.isEmpty {
            ForgeOpenSection(
              "按项目用量分布",
              subtitle: "仅统计真实记录的 Token 回执，缺失回执不作估算。",
              showTopDivider: true
            ) {
              ForgeListContainer {
                ForEach(Array(projectBreakdown.prefix(8).enumerated()), id: \.offset) { idx, row in
                  ForgeListRow(
                    showDivider: idx < min(projectBreakdown.count, 8) - 1, verticalPadding: 8
                  ) {
                    HStack {
                      Text(row.project)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(theme.ink.primary.color)
                      Spacer()
                      Text("\(row.threads) 个会话")
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.ink.secondary.color)
                      ForgeMetaBadge(
                        text: row.tokens > 0 ? "\(formattedCount(row.tokens)) tokens" : "无用量回执",
                        tone: row.tokens > 0 ? .neutral : .caution
                      )
                    }
                  }
                }
              }
            }
          }

          ForgeOpenSection("最近会话记录", showTopDivider: true) {
            if model.threads.isEmpty {
              ForgeInlineEmptyNotice("暂无会话记录。")
            } else {
              ForgeListContainer {
                ForEach(Array(model.threads.prefix(20).enumerated()), id: \.element.id) {
                  idx, thread in
                  Button {
                    model.selectThread(thread.id)
                    NotificationCenter.default.post(
                      name: .forgeNavigateDestination, object: DetaillessDestination.bot)
                  } label: {
                    ForgeListRow(showDivider: idx < min(model.threads.count, 20) - 1) {
                      HStack(spacing: 8) {
                        Text(thread.title.isEmpty ? "新对话" : thread.title)
                          .font(.system(size: 12.5))
                          .foregroundStyle(theme.ink.primary.color)
                          .lineLimit(1)
                        Spacer()
                        if let m = thread.model, !m.isEmpty {
                          Text(m)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(theme.ink.tertiary.color)
                        }
                        Text("\(thread.messages.count) 条消息")
                          .font(.system(size: 11, design: .monospaced))
                          .foregroundStyle(theme.ink.tertiary.color)
                      }
                    }
                  }
                  .buttonStyle(.plain)
                }
              }
            }
          }
        }
        .frame(maxWidth: 860, alignment: .leading)
        .padding(theme.metrics.canvasPadding)
      }
    }
  }

  private func formattedCount(_ value: Int) -> String {
    if value >= 1_000_000 {
      return String(format: "%.1fM", Double(value) / 1_000_000.0)
    }
    if value >= 1_000 {
      return String(format: "%.1fK", Double(value) / 1_000.0)
    }
    return "\(value)"
  }

  private func metricItem(_ label: String, _ value: String) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(label)
        .font(.system(size: 11))
        .foregroundStyle(theme.ink.tertiary.color)
      Text(value)
        .font(.system(size: 20, weight: .semibold, design: .monospaced))
        .foregroundStyle(theme.ink.primary.color)
    }
  }
}
