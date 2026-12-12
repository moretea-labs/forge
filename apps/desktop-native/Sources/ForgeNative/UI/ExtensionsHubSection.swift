import AppKit
import ForgeExtensionHost
import SwiftUI

enum ExtensionsHubTab: String, CaseIterable, Identifiable {
  case plugins = "插件与能力"
  case components = "组件库"
  case subsystems = "子系统"
  var id: String { rawValue }
}

private enum ExtensionGalleryFilter: String, CaseIterable, Identifiable {
  case all = "全部"
  case active = "已启用"
  case inactive = "已停用"
  case blueprints = "蓝图模板"
  var id: String { rawValue }
}

private struct ExtensionBlueprintSpec: Identifiable {
  let id: String
  let kind: ForgeExtensionKind
  let title: String
  let symbol: String
  let badge: String
  let summary: String
  let prompt: String
  let presetId: String?
}

/// Borderless visual-preview gallery for Components & Subsystems.
/// Follows the user's reference style: 8pt borderless thumbnail stage on top,
/// title/description/actions directly on open canvas below — zero outer card boxes or shadows.
struct ForgeExtensionsGalleryView: View {
  @ObservedObject var model: NativeWorkspace
  let filterKind: ForgeExtensionKind
  @ObservedObject private var coordinator: ForgeExtensionHostCoordinator
  @State private var selectedSubsystemID: String?
  @State private var selectedSubsystemHTML: String?
  @State private var loadingSubsystemUI = false
  @State private var searchQuery = ""
  @State private var filter: ExtensionGalleryFilter = .all
  @State private var loading = false
  @State private var confirmingUninstallKey: String?
  @State private var statusBanner: (text: String, isError: Bool)?
  @Environment(\.forgeTheme) private var theme

  init(model: NativeWorkspace, filterKind: ForgeExtensionKind) {
    self._model = ObservedObject(wrappedValue: model)
    self.filterKind = filterKind
    self._coordinator = ObservedObject(wrappedValue: model.extensionHost)
  }

  private var kindEntries: [ForgeExtensionRegistryEntry] {
    coordinator.entries.filter { $0.kind == filterKind }
  }

  private var filteredEntries: [ForgeExtensionRegistryEntry] {
    guard filter != .blueprints else { return [] }
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    return kindEntries.filter { entry in
      let matchesFilter: Bool = {
        switch filter {
        case .all: return true
        case .active: return entry.enabled
        case .inactive: return !entry.enabled
        case .blueprints: return false
        }
      }()
      guard matchesFilter else { return false }
      guard !q.isEmpty else { return true }
      let hints = coordinator.componentsByID[entry.id]?.triggerHints.joined(separator: " ") ?? ""
      return entry.title.localizedCaseInsensitiveContains(q)
        || entry.id.localizedCaseInsensitiveContains(q)
        || hints.localizedCaseInsensitiveContains(q)
    }
  }

  private var blueprints: [ExtensionBlueprintSpec] {
    let all: [ExtensionBlueprintSpec] = [
      ExtensionBlueprintSpec(
        id: "bp-mail-mermaid",
        kind: .component,
        title: "邮件汇总流程与优先级卡片",
        symbol: "envelope.badge",
        badge: "Mermaid · Tier 1",
        summary: "对话汇总每日邮件时自动按「待决策 / 待回复 / 归档」分层渲染，并支持随时调整样式。",
        prompt: "帮我设计一个用于邮件汇总展示的 Mermaid / 卡片组件并存入组件库（triggerHints 包含「邮件汇总」），方便后续固定用该格式汇报。",
        presetId: nil
      ),
      ExtensionBlueprintSpec(
        id: "bp-invest-card",
        kind: .component,
        title: "今日投资情况摘要卡",
        symbol: "chart.line.uptrend.xyaxis",
        badge: "Sandboxed Web · Tier 1",
        summary: "在对话中直观展示当日盈亏、核心持仓占比与涨跌色块，可绑定投资子系统数据。",
        prompt: "帮我创建一个「今日投资情况」展示组件并加入组件库，包含总市值、当日盈亏、Top 持仓与风格配色 Token。",
        presetId: nil
      ),
      ExtensionBlueprintSpec(
        id: "bp-invest-subsystem",
        kind: .subsystem,
        title: "投资管理子系统（Investment Tracker）",
        symbol: "briefcase",
        badge: "Isolated SQLite · Bot 工具",
        summary: "独立 SQLite 管理持仓与交易流水；问 Bot「过去三个月投资情况」可直接聚合，主工作区支持全屏浏览与筛选。",
        prompt:
          "帮我创建并启用「投资管理子系统（investment-tracker）」：包含独立 SQLite 表结构、记录交易与查询过去三个月汇总的 Bot 工具，以及主工作区看板。",
        presetId: "investment-tracker"
      ),
      ExtensionBlueprintSpec(
        id: "bp-reading-subsystem",
        kind: .subsystem,
        title: "个人知识与阅读追踪子系统",
        symbol: "books.vertical",
        badge: "Isolated SQLite · Tier 1",
        summary: "记录书单、文章摘录与季度复盘指标，Bot 可随时检索历史笔记并输出结构化复盘。",
        prompt: "帮我创建一个「阅读与知识追踪」内嵌子系统，带独立 SQLite 数据表和主工作区浏览界面，支持 Bot 随时检索和汇总。",
        presetId: nil
      ),
    ]
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    return all.filter { bp in
      guard bp.kind == filterKind else { return false }
      guard !q.isEmpty else { return true }
      return bp.title.localizedCaseInsensitiveContains(q)
        || bp.summary.localizedCaseInsensitiveContains(q)
    }
  }

  private let gridColumns = [
    GridItem(.adaptive(minimum: 270, maximum: 360), spacing: 20, alignment: .top)
  ]

  var body: some View {
    if filterKind == .subsystem,
      let selectedID = selectedSubsystemID,
      let manifest = coordinator.subsystemsByID[selectedID]
    {
      VStack(alignment: .leading, spacing: 0) {
        HStack(spacing: 10) {
          Button {
            selectedSubsystemID = nil
            selectedSubsystemHTML = nil
          } label: {
            Label("返回子系统列表", systemImage: "chevron.left")
          }
          .buttonStyle(.forgeGhost)
          Spacer()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)

        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)

        ForgeSubsystemWorkspaceView(
          subsystem: manifest,
          pendingRestart: coordinator.pendingRestartIDs.contains(manifest.id),
          htmlEntryContent: selectedSubsystemHTML,
          isLoadingUI: loadingSubsystemUI,
          onAction: { action, payload in
            model.handleExtensionAction(
              sourceSubsystemID: manifest.id, action: action, payload: payload)
          },
          onInvokeAction: { action, payload in
            try await model.invokeExtensionHostBridge(
              sourceSubsystemID: manifest.id, actionName: action, params: payload)
          },
          onAskAgentModify: { target in
            openInBotDraft("请调整子系统 `\(target)` 的功能或视图设计（保留现有 SQLite 历史数据，采用增量迁移）：")
          },
          onExportBackup: { _ in
            Task { await exportBlueprint(kind: .subsystem, id: manifest.id) }
          }
        )
      }
      .task(id: selectedID) {
        await loadSubsystemUI(id: selectedID)
      }
    } else {
      ScrollView {
        VStack(alignment: .leading, spacing: 22) {
          toolbarStrip

          if let banner = statusBanner {
            HStack(spacing: 8) {
              Image(systemName: banner.isError ? "exclamationmark.triangle" : "checkmark.circle")
                .font(.system(size: 11.5))
                .foregroundStyle(
                  banner.isError ? theme.semantic.decision.color : theme.semantic.delivered.color)
              Text(banner.text)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              Button("关闭") { statusBanner = nil }
                .buttonStyle(.forgeGhost)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
            )
          }

          if filter != .blueprints {
            installedGallerySection
          }

          if filter == .all || filter == .blueprints {
            blueprintsGallerySection
          }
        }
        .padding(theme.metrics.canvasPadding)
      }
      .task { await loadCatalog() }
    }
  }

  private var toolbarStrip: some View {
    HStack(spacing: 10) {
      ForgeSearchField(
        placeholder: filterKind == .component ? "搜索组件名称或触发词…" : "搜索子系统名称…",
        text: $searchQuery
      )
      .frame(width: 220)

      ForgeInlineTabBar(
        options: ExtensionGalleryFilter.allCases,
        selection: $filter,
        title: { $0.rawValue }
      )

      Spacer()

      Button {
        NotificationCenter.default.post(name: .forgeOpenSettingsTab, object: SettingsTab.backup)
      } label: {
        Label("数据与备份", systemImage: "externaldrive.badge.timemachine")
      }
      .buttonStyle(.forgeSecondary)
      .help("前往「设置 → 数据与备份」进行全局导出与安全恢复")
    }
  }

  private var installedGallerySection: some View {
    ForgeOpenSection(
      filterKind == .component ? "已安装组件" : "已安装子系统",
      subtitle: filterKind == .component
        ? "在对话回复中自动匹配触发词渲染，支持版本回退与 AI 实时样式调优。"
        : "独立 SQLite 数据隔离，既可在主工作区全屏交互，也可由 Bot 直接查询聚合。"
    ) {
      if filteredEntries.isEmpty {
        ForgeInlineEmptyNotice(
          kindEntries.isEmpty
            ? (filterKind == .component
              ? "尚未安装展示组件。可从下方蓝图模板开始，或在对话中让 Forge 生成。"
              : "尚未安装内嵌子系统。可点击下方「一键安装预设」快速体验投资管理子系统。")
            : "当前筛选条件下没有匹配项。"
        )
      } else {
        LazyVGrid(columns: gridColumns, spacing: 22) {
          ForEach(filteredEntries, id: \.id) { entry in
            installedGalleryTile(entry)
          }
        }
      }
    }
  }

  private func installedGalleryTile(_ entry: ForgeExtensionRegistryEntry) -> some View {
    let component = coordinator.componentsByID[entry.id]
    let subsystem = coordinator.subsystemsByID[entry.id]
    let descriptionText: String = {
      if let c = component, !c.triggerHints.isEmpty {
        return "触发词：\(c.triggerHints.joined(separator: " · "))"
      }
      if let s = subsystem, !s.description.isEmpty {
        return s.description
      }
      return entry.id
    }()

    return VStack(alignment: .leading, spacing: 10) {
      // Borderless 8pt visual preview stage (zero outer card border, zero shadow)
      previewStage(
        symbol: filterKind == .component ? "square.grid.2x2" : "square.stack.3d.up",
        badge: "v\(entry.activeVersion)",
        isActive: entry.enabled,
        isSubsystem: filterKind == .subsystem,
        accentTint: entry.enabled ? theme.semantic.accent.color : theme.ink.tertiary.color
      )
      .onTapGesture {
        if filterKind == .subsystem && entry.enabled {
          selectedSubsystemID = entry.id
        }
      }

      // Open-canvas metadata & actions directly below
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 6) {
          Text(entry.title)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          Spacer(minLength: 4)
          ForgeMetaBadge(
            text: entry.pendingRestart ? "待重启" : (entry.enabled ? "已启用" : "已停用"),
            tone: entry.pendingRestart ? .caution : (entry.enabled ? .positive : .neutral),
            showDot: true
          )
        }

        Text(descriptionText)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.secondary.color)
          .lineLimit(2)
          .frame(minHeight: 30, alignment: .topLeading)

        if filterKind == .subsystem,
          let caps = subsystem?.permissions?.allowedCapabilities,
          !caps.isEmpty
        {
          HStack(spacing: 4) {
            ForEach(caps.prefix(3), id: \.self) { cap in
              Button {
                Task { await revokeSubsystemCapability(id: entry.id, capability: cap) }
              } label: {
                ForgeMetaBadge(text: "\(cap) ×", tone: .caution)
              }
              .buttonStyle(.forgeGhost)
              .disabled(loading)
              .help("点击撤销子系统权限：\(cap)")
            }
            if caps.count > 3 {
              ForgeMetaBadge(text: "+\(caps.count - 3)", tone: .neutral)
            }
          }
        }

        HStack(spacing: 6) {
          if filterKind == .subsystem && entry.enabled {
            Button("打开") {
              selectedSubsystemID = entry.id
            }
            .buttonStyle(.forgePrimary)
          }

          Button(entry.enabled ? "停用" : "启用") {
            Task { await toggleEnabled(entry) }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(loading)

          if entry.activeVersion > 1 {
            Button("回退 v\(entry.activeVersion - 1)") {
              Task { await rollbackExtension(entry, targetVersion: entry.activeVersion - 1) }
            }
            .buttonStyle(.forgeGhost)
            .disabled(loading)
          }

          let uninstallKey = "\(entry.kind.rawValue):\(entry.id)"
          if confirmingUninstallKey == uninstallKey {
            Button("确认卸载") {
              confirmingUninstallKey = nil
              Task { await uninstallExtension(entry) }
            }
            .buttonStyle(.forgeSecondary)
            .disabled(loading)

            Button("取消") {
              confirmingUninstallKey = nil
            }
            .buttonStyle(.forgeGhost)
          } else {
            Button("卸载") {
              confirmingUninstallKey = uninstallKey
            }
            .buttonStyle(.forgeGhost)
            .disabled(loading)
          }

          Spacer(minLength: 0)

          Button("导出蓝图") {
            Task { await exportBlueprint(kind: entry.kind, id: entry.id) }
          }
          .buttonStyle(.forgeGhost)
          .disabled(loading)
          .help("仅导出该扩展的设计蓝图（不含个人业务数据），方便分享与复用")

          Button("AI 调整") {
            let kindLabel = filterKind == .component ? "组件" : "子系统"
            openInBotDraft("请帮我优化\(kindLabel) `\(entry.id)`（\(entry.title)）的展示风格或功能：")
          }
          .buttonStyle(.forgeGhost)
        }
        .padding(.top, 2)
      }
    }
  }

  private var blueprintsGallerySection: some View {
    ForgeOpenSection(
      "推荐蓝图模板",
      subtitle: "一键安装官方预设，或交给 Forge 按你的习惯生成专属扩展。",
      showTopDivider: filter == .all
    ) {
      LazyVGrid(columns: gridColumns, spacing: 22) {
        ForEach(blueprints) { bp in
          VStack(alignment: .leading, spacing: 10) {
            previewStage(
              symbol: bp.symbol,
              badge: bp.badge,
              isActive: true,
              isSubsystem: bp.kind == .subsystem,
              accentTint: theme.semantic.accent.color
            )

            VStack(alignment: .leading, spacing: 4) {
              Text(bp.title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
                .lineLimit(1)

              Text(bp.summary)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
                .lineLimit(2)
                .frame(minHeight: 30, alignment: .topLeading)

              HStack(spacing: 6) {
                if let presetId = bp.presetId {
                  Button("一键安装预设") {
                    Task { await installPreset(presetId) }
                  }
                  .buttonStyle(.forgePrimary)
                  .disabled(loading)
                }
                Button("交由 Bot 生成") {
                  openInBotDraft(bp.prompt)
                }
                .buttonStyle(.forgeSecondary)
                Spacer(minLength: 0)
              }
              .padding(.top, 2)
            }
          }
        }
      }
    }
  }

  /// Borderless 8pt thumbnail preview stage (soft recessed fill, mini schematic motif, zero stroke/shadow).
  private func previewStage(
    symbol: String,
    badge: String,
    isActive: Bool,
    isSubsystem: Bool,
    accentTint: Color
  ) -> some View {
    ZStack(alignment: .topLeading) {
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .fill(theme.surfaces.canvasRecessed.color)

      // Subtle decorative wireframe-free schematic bars representing layout preview
      VStack(alignment: .leading, spacing: 7) {
        HStack {
          Image(systemName: symbol)
            .font(.system(size: 14, weight: .medium))
            .foregroundStyle(accentTint)
          Spacer()
          Text(badge)
            .font(.system(size: 10, weight: .medium, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(theme.surfaces.card.color.opacity(0.75), in: Capsule())
        }

        Spacer(minLength: 4)

        if isSubsystem {
          HStack(spacing: 6) {
            RoundedRectangle(cornerRadius: 4, style: .continuous)
              .fill(theme.surfaces.card.color)
              .frame(width: 54, height: 38)
            VStack(alignment: .leading, spacing: 5) {
              RoundedRectangle(cornerRadius: 3, style: .continuous)
                .fill(accentTint.opacity(isActive ? 0.20 : 0.08))
                .frame(height: 11)
              HStack(spacing: 5) {
                RoundedRectangle(cornerRadius: 3, style: .continuous)
                  .fill(theme.surfaces.card.color)
                  .frame(height: 22)
                RoundedRectangle(cornerRadius: 3, style: .continuous)
                  .fill(theme.surfaces.card.color)
                  .frame(height: 22)
              }
            }
          }
        } else {
          VStack(alignment: .leading, spacing: 5) {
            RoundedRectangle(cornerRadius: 3, style: .continuous)
              .fill(accentTint.opacity(isActive ? 0.18 : 0.08))
              .frame(width: 110, height: 10)
            RoundedRectangle(cornerRadius: 3, style: .continuous)
              .fill(theme.surfaces.card.color)
              .frame(height: 24)
          }
        }
      }
      .padding(12)
    }
    .frame(height: 108)
    .contentShape(Rectangle())
  }

  // MARK: - Actions

  private func openInBotDraft(_ prompt: String) {
    model.draft = prompt
    NotificationCenter.default.post(
      name: .forgeNavigateDestination, object: DetaillessDestination.bot)
  }

  private func loadCatalog() async {
    loading = true
    defer { loading = false }
    await model.refreshExtensionCatalog()
  }

  private func loadSubsystemUI(id: String) async {
    loadingSubsystemUI = true
    selectedSubsystemHTML = nil
    defer { loadingSubsystemUI = false }
    do {
      selectedSubsystemHTML = try await model.fetchSubsystemUI(id: id)
    } catch {
      statusBanner = ("加载子系统界面失败：\(error.localizedDescription)", true)
    }
  }

  private func installPreset(_ preset: String) async {
    loading = true
    defer { loading = false }
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        ["action": "install_preset", "preset": preset]
      )
      statusBanner = ("已一键安装预设子系统：\(preset)", false)
      await loadCatalog()
    } catch {
      statusBanner = ("安装预设失败：\(error.localizedDescription)", true)
    }
  }

  private func toggleEnabled(_ entry: ForgeExtensionRegistryEntry) async {
    loading = true
    defer { loading = false }
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "set_enabled",
          "kind": entry.kind.rawValue,
          "id": entry.id,
          "enabled": !entry.enabled,
        ]
      )
      await loadCatalog()
    } catch {
      statusBanner = ("状态切换失败：\(error.localizedDescription)", true)
    }
  }

  private func rollbackExtension(_ entry: ForgeExtensionRegistryEntry, targetVersion: Int) async {
    loading = true
    defer { loading = false }
    let action = entry.kind == .subsystem ? "rollback_subsystem" : "rollback_component"
    let kindLabel = entry.kind == .subsystem ? "子系统" : "组件"
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        ["action": action, "id": entry.id, "targetVersion": targetVersion]
      )
      statusBanner = ("已将\(kindLabel) \(entry.id) 回退至 v\(targetVersion)", false)
      await loadCatalog()
    } catch {
      statusBanner = ("版本回退失败：\(error.localizedDescription)", true)
    }
  }

  private func uninstallExtension(_ entry: ForgeExtensionRegistryEntry) async {
    loading = true
    defer { loading = false }
    let kindLabel = entry.kind == .subsystem ? "子系统" : "组件"
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "uninstall_extension",
          "kind": entry.kind.rawValue,
          "id": entry.id,
        ]
      )
      if selectedSubsystemID == entry.id {
        selectedSubsystemID = nil
        selectedSubsystemHTML = nil
      }
      statusBanner = ("已卸载\(kindLabel)：\(entry.title)", false)
      await loadCatalog()
    } catch {
      statusBanner = ("卸载失败：\(error.localizedDescription)", true)
    }
  }

  private func revokeSubsystemCapability(id: String, capability: String) async {
    loading = true
    defer { loading = false }
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "revoke_subsystem_capabilities",
          "id": id,
          "capabilities": [capability],
        ]
      )
      statusBanner = ("已撤销子系统 \(id) 权限：\(capability)", false)
      await loadCatalog()
    } catch {
      statusBanner = ("撤销权限失败：\(error.localizedDescription)", true)
    }
  }

  private func exportBlueprint(kind: ForgeExtensionKind, id: String) async {
    loading = true
    defer { loading = false }
    do {
      let raw = try await ForgeBridge.request(
        "ext_backup",
        ["action": "export_backup", "mode": "design_only", "kind": kind.rawValue, "id": id]
      )
      if let path = raw["bundleDir"] as? String {
        statusBanner = ("已导出单品蓝图（不含隐私数据）：\(path)", false)
      } else {
        statusBanner = ("单品蓝图导出完成", false)
      }
    } catch {
      statusBanner = ("导出蓝图失败：\(error.localizedDescription)", true)
    }
  }
}

/// Standalone full-workspace Subsystem host launched directly from the Sidebar or Command Palette.
struct SubsystemDirectWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  let subsystemId: String
  @Binding var sidebarCollapsed: Bool
  let onClose: () -> Void
  @ObservedObject private var coordinator: ForgeExtensionHostCoordinator
  @State private var htmlContent: String?
  @State private var loadingUI = false
  @State private var statusText: String?
  @Environment(\.forgeTheme) private var theme

  init(
    model: NativeWorkspace,
    subsystemId: String,
    sidebarCollapsed: Binding<Bool>,
    onClose: @escaping () -> Void
  ) {
    self._model = ObservedObject(wrappedValue: model)
    self.subsystemId = subsystemId
    self._sidebarCollapsed = sidebarCollapsed
    self.onClose = onClose
    self._coordinator = ObservedObject(wrappedValue: model.extensionHost)
  }

  private var manifest: ForgeSubsystemManifest? {
    coordinator.subsystemsByID[subsystemId]
  }

  var body: some View {
    ForgePageShell(
      title: manifest?.title ?? subsystemId,
      metaBadge: manifest.map { (.positive, "子系统 v\($0.version)") } ?? (.neutral, "未加载"),
      leadingExtra: {
        if sidebarCollapsed {
          ForgeFlatIconButton(systemName: "sidebar.left", helpText: "展开侧栏 (⌘\\)") {
            sidebarCollapsed = false
          }
        }
      },
      trailing: {
        HStack(spacing: 6) {
          if let statusText {
            Text(statusText)
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.secondary.color)
          }
          ForgeFlatIconButton(
            systemName: "arrow.clockwise", helpText: "重新加载子系统界面", isLoading: loadingUI
          ) {
            Task { await reloadUI() }
          }
          Button("返回扩展中心") {
            onClose()
          }
          .buttonStyle(.forgeGhost)
        }
      }
    ) {
      ForgeSubsystemWorkspaceView(
        subsystem: manifest,
        pendingRestart: coordinator.pendingRestartIDs.contains(subsystemId),
        htmlEntryContent: htmlContent,
        isLoadingUI: loadingUI,
        onInvokeAction: { action, payload in
          try await model.invokeSubsystemAction(
            id: subsystemId, actionName: action, params: payload)
        },
        onAskAgentModify: { target in
          model.draft = "请调整子系统 `\(target)` 的功能或视图设计（保留现有 SQLite 历史数据，采用增量迁移）："
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.bot)
        },
        onExportBackup: { _ in
          Task {
            do {
              let raw = try await ForgeBridge.request(
                "ext_backup",
                [
                  "action": "export_backup",
                  "mode": "design_only",
                  "kind": "subsystem",
                  "id": subsystemId,
                ]
              )
              statusText = (raw["bundleDir"] as? String).map { "已导出蓝图：\($0)" } ?? "已导出蓝图"
            } catch {
              statusText = "导出蓝图失败：\(error.localizedDescription)"
            }
          }
        }
      )
      .task(id: subsystemId) {
        await reloadUI()
      }
    }
  }

  private func reloadUI() async {
    loadingUI = true
    htmlContent = nil
    defer { loadingUI = false }
    if manifest == nil {
      await model.refreshExtensionCatalog()
    }
    do {
      htmlContent = try await model.fetchSubsystemUI(id: subsystemId)
      statusText = nil
    } catch {
      statusText = "界面加载失败"
    }
  }
}
