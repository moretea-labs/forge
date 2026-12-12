import AppKit
import ForgeExtensionHost
import SwiftUI

/// Open-canvas split Knowledge view backed by canonical Cognitive memory store.
struct KnowledgeWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var sidebarCollapsed: Bool
  let onUseInBot: (KnowledgeMemoryDetail) -> Void
  @State private var selectedMemoryId: String?
  @State private var copiedMemoryId: String?
  @State private var markingStaleId: String?
  @Environment(\.forgeTheme) private var theme

  private var items: [KnowledgeItemDetail] {
    model.knowledgeResult?.items ?? []
  }

  private var selectedItem: KnowledgeItemDetail? {
    if let selectedMemoryId, let match = items.first(where: { $0.memory.id == selectedMemoryId }) {
      return match
    }
    return items.first
  }

  var body: some View {
    ForgePageShell(
      title: "记忆库",
      metaBadge: (.neutral, "\(items.count) 条记忆"),
      leadingExtra: {
        if sidebarCollapsed {
          ForgeFlatIconButton(systemName: "sidebar.left", helpText: "展开侧栏 (⌘\\)") {
            sidebarCollapsed = false
          }
        }
      },
      trailing: {
        HStack(spacing: 8) {
          ForgeSearchField(placeholder: "搜索项目或工作区记忆…", text: $model.knowledgeQuery)
            .frame(width: 240)
            .onSubmit { Task { await model.searchKnowledge() } }
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: "重新检索",
            isLoading: model.knowledgeLoading
          ) {
            Task { await model.searchKnowledge() }
          }
        }
      }
    ) {
      if items.isEmpty {
        ScrollView {
          ForgeInlineEmptyNotice("暂无匹配记忆。选择一个已注册工作区后点击刷新以读取。") {
            Button("刷新记忆") {
              Task { await model.searchKnowledge() }
            }
            .buttonStyle(.forgeSecondary)
          }
          .padding(theme.metrics.canvasPadding)
        }
      } else {
        HStack(spacing: 0) {
          ScrollView {
            ForgeListContainer {
              ForEach(Array(items.enumerated()), id: \.element.memory.id) { idx, item in
                let isSelected = selectedItem?.memory.id == item.memory.id
                Button {
                  selectedMemoryId = item.memory.id
                } label: {
                  ForgeListRow(
                    showDivider: idx < items.count - 1,
                    selected: isSelected,
                    verticalPadding: 10
                  ) {
                    VStack(alignment: .leading, spacing: 4) {
                      Text(item.memory.canonicalText)
                        .font(.system(size: 12.5, weight: isSelected ? .medium : .regular))
                        .foregroundStyle(theme.ink.primary.color)
                        .lineLimit(2)
                      HStack(spacing: 6) {
                        Text(item.memory.scope.kind)
                          .font(.system(size: 10.5, design: .monospaced))
                          .foregroundStyle(theme.ink.tertiary.color)
                        if !item.memory.concepts.isEmpty {
                          Text(item.memory.concepts.prefix(3).joined(separator: " · "))
                            .font(.system(size: 10.5))
                            .foregroundStyle(theme.ink.tertiary.color)
                            .lineLimit(1)
                        }
                      }
                    }
                  }
                }
                .buttonStyle(.plain)
              }
            }
            .padding(14)
          }
          .frame(minWidth: 280, idealWidth: 340, maxWidth: 400)

          Rectangle()
            .fill(theme.strokes.hairline.color)
            .frame(width: 0.5)

          if let detail = selectedItem {
            ScrollView {
              VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 8) {
                  ForgeMetaBadge(text: detail.memory.scope.kind, tone: .neutral)
                  ForgeMetaBadge(
                    text: "置信度 \(Int((detail.memory.confidence * 100).rounded()))%",
                    tone: detail.memory.confidence >= 0.7 ? .positive : .neutral
                  )
                  if !detail.memory.concepts.isEmpty {
                    ForEach(detail.memory.concepts.prefix(5), id: \.self) { concept in
                      ForgeMetaBadge(text: concept, tone: .neutral)
                    }
                  }
                  Spacer()
                  if let recorded = detail.memory.provenance?.recordedAt, !recorded.isEmpty {
                    Text(recorded)
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.tertiary.color)
                  }
                }

                Text(detail.memory.canonicalText)
                  .font(.system(size: 13))
                  .foregroundStyle(theme.ink.primary.color)
                  .lineSpacing(4)
                  .textSelection(.enabled)
                  .frame(maxWidth: .infinity, alignment: .leading)

                Rectangle()
                  .fill(theme.strokes.hairline.color)
                  .frame(height: 0.5)

                HStack(spacing: 8) {
                  Button("引用到对话") {
                    onUseInBot(detail.memory)
                  }
                  .buttonStyle(.forgePrimary)

                  Button(copiedMemoryId == detail.memory.id ? "✓ 已复制" : "复制内容") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(detail.memory.canonicalText, forType: .string)
                    copiedMemoryId = detail.memory.id
                    Task {
                      try? await Task.sleep(for: .seconds(1.5))
                      if copiedMemoryId == detail.memory.id { copiedMemoryId = nil }
                    }
                  }
                  .buttonStyle(.forgeSecondary)

                  Button(markingStaleId == detail.memory.id ? "标记中…" : "标记过期") {
                    markingStaleId = detail.memory.id
                    Task {
                      _ = await model.markKnowledgeStale(detail)
                      markingStaleId = nil
                    }
                  }
                  .buttonStyle(.forgeGhost)
                  .disabled(markingStaleId == detail.memory.id)

                  Spacer()
                }
              }
              .padding(theme.metrics.canvasPadding)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
          }
        }
      }
    }
  }
}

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

  private var modelBreakdown: [(model: String, messages: Int, tokens: Int)] {
    var counts: [String: (messages: Int, tokens: Int)] = [:]
    for thread in model.threads {
      for msg in thread.messages where msg.role == "assistant" {
        let name = (msg.modelUsed?.isEmpty == false) ? (msg.modelUsed ?? "") : "未记录模型"
        var entry = counts[name, default: (0, 0)]
        entry.messages += 1
        entry.tokens += msg.usage?.totalTokens ?? 0
        counts[name] = entry
      }
    }
    return
      counts
      .map { (model: $0.key, messages: $0.value.messages, tokens: $0.value.tokens) }
      .sorted { $0.messages > $1.messages }
  }

  var body: some View {
    let totals = tokenTotals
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
            metricItem("已启用工作流", "\(model.workflowCatalog.filter(\.isActive).count)")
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
                      if row.tokens > 0 {
                        ForgeMetaBadge(text: "\(formattedCount(row.tokens)) tokens", tone: .neutral)
                      }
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
