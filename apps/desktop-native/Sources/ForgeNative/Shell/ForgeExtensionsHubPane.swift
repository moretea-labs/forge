import AppKit
import ForgeExtensionHost
import SwiftUI

enum ForgePluginsHubMode: String, CaseIterable, Identifiable, Hashable {
  case plugins = "插件与能力"
  case components = "组件库"
  case subsystems = "子系统"
  var id: String { rawValue }
}

private enum ForgeExtensionFilter: String, CaseIterable, Identifiable {
  case all = "全部"
  case active = "已启用"
  case inactive = "已停用"
  case blueprints = "蓝图模板"
  var id: String { rawValue }
}

private struct ExtensionBlueprint: Identifiable {
  let id: String
  let kind: ForgeExtensionKind
  let title: String
  let symbol: String
  let badge: String
  let summary: String
  let prompt: String
}

/// Linear × Raycast styled Management Hub for `components` and `subsystems`.
struct ForgeExtensionsHubPane: View {
  @ObservedObject var model: NativeWorkspace
  let filterKind: ForgeExtensionKind
  @ObservedObject private var coordinator: ForgeExtensionHostCoordinator
  @State private var selectedSubsystemID: String?
  @State private var selectedSubsystemHTML: String?
  @State private var loadingSubsystemUI = false
  @State private var searchQuery = ""
  @State private var filter: ForgeExtensionFilter = .all
  @State private var loading = false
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

  private var enabledCount: Int { kindEntries.filter(\.enabled).count }
  private var pendingRestartCount: Int { kindEntries.filter(\.pendingRestart).count }

  private var filteredEntries: [ForgeExtensionRegistryEntry] {
    guard filter != .blueprints else { return [] }
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    return kindEntries.filter { entry in
      let matchesStatus: Bool = {
        switch filter {
        case .all: return true
        case .active: return entry.enabled
        case .inactive: return !entry.enabled
        case .blueprints: return false
        }
      }()
      guard matchesStatus else { return false }
      guard !q.isEmpty else { return true }
      let hints = coordinator.componentsByID[entry.id]?.triggerHints.joined(separator: " ") ?? ""
      return entry.title.localizedCaseInsensitiveContains(q)
        || entry.id.localizedCaseInsensitiveContains(q)
        || hints.localizedCaseInsensitiveContains(q)
    }
  }

  private var blueprints: [ExtensionBlueprint] {
    let all: [ExtensionBlueprint] = [
      ExtensionBlueprint(
        id: "bp-mail-mermaid",
        kind: .component,
        title: "邮件汇总流程与优先级卡片",
        symbol: "envelope.badge.fill",
        badge: "Mermaid · Tier 1",
        summary: "Bot 汇总每日邮件时自动按「待决策 / 待回复 / 归档」分层渲染，并支持一键调样式。",
        prompt: "帮我设计一个用于邮件汇总展示的 Mermaid / 卡片组件并存入组件库（triggerHints 包含「邮件汇总」），方便后续固定用该格式汇报。"
      ),
      ExtensionBlueprint(
        id: "bp-invest-card",
        kind: .component,
        title: "今日投资情况摘要卡",
        symbol: "chart.line.uptrend.xyaxis",
        badge: "Sandboxed Web · Tier 1",
        summary: "在对话中直观展示当日盈亏、核心持仓占比与涨跌色块，可绑定投资子系统数据。",
        prompt: "帮我创建一个「今日投资情况」展示组件并加入组件库，包含总市值、当日盈亏、Top 持仓与风格配色 Token。"
      ),
      ExtensionBlueprint(
        id: "bp-invest-subsystem",
        kind: .subsystem,
        title: "投资管理子系统（Investment Tracker）",
        symbol: "briefcase.fill",
        badge: "Isolated SQLite · Bot 工具",
        summary: "独立 SQLite 管理持仓与交易流水；问 Bot「过去三个月投资情况」可直接聚合，主工作区支持全屏浏览与筛选。",
        prompt:
          "帮我创建并启用「投资管理子系统（investment-tracker）」：包含独立 SQLite 表结构、记录交易与查询过去三个月汇总的 Bot 工具，以及主工作区看板。"
      ),
      ExtensionBlueprint(
        id: "bp-reading-subsystem",
        kind: .subsystem,
        title: "个人知识与阅读追踪子系统",
        symbol: "books.vertical.fill",
        badge: "Isolated SQLite · Tier 1",
        summary: "记录书单、文章摘录与季度复盘指标，Bot 可随时检索历史笔记并输出结构化复盘。",
        prompt: "帮我创建一个「阅读与知识追踪」内嵌子系统，带独立 SQLite 数据表和主工作区浏览界面，支持 Bot 随时检索和汇总。"
      ),
    ]
    return all.filter { $0.kind == filterKind }
  }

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
            Label("返回子系统管理", systemImage: "chevron.left")
          }
          .buttonStyle(.forgeSecondary)
          Spacer()
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)

        ForgeSubsystemWorkspaceView(
          subsystem: manifest,
          pendingRestart: coordinator.pendingRestartIDs.contains(manifest.id),
          htmlEntryContent: selectedSubsystemHTML,
          isLoadingUI: loadingSubsystemUI,
          onAskAgentModify: { target in
            openInBotDraft("请调整子系统 `\(target)` 的功能或视图设计（保留现有 SQLite 历史数据，采用增量迁移）：")
          },
          onExportBackup: { _ in
            Task { await exportBackup(mode: "full_backup") }
          },
          onInvokeAction: { action, payload in
            try await model.invokeSubsystemAction(
              id: manifest.id, actionName: action, params: payload)
          }
        )
      }
      .task(id: selectedID) {
        await loadSubsystemUI(id: selectedID)
      }
    } else {
      ScrollView {
        VStack(alignment: .leading, spacing: theme.metrics.sectionGap) {
          overviewHeaderCard
          filterAndSearchBar
          if let banner = statusBanner { statusBannerView(banner) }
          if !filteredEntries.isEmpty {
            installedSection
          } else if filter != .blueprints {
            emptyStateCard
          }
          if filter == .all || filter == .blueprints {
            blueprintsSection
          }
        }
        .padding(16)
      }
      .task { await loadCatalog() }
    }
  }

  private var overviewHeaderCard: some View {
    ForgeSurfaceCard {
      HStack(alignment: .center, spacing: 14) {
        ZStack {
          RoundedRectangle(cornerRadius: 10, style: .continuous)
            .fill(theme.semantic.accent.color.opacity(0.14))
            .frame(width: 38, height: 38)
          Image(
            systemName: filterKind == .component
              ? "square.grid.2x2.fill" : "square.stack.3d.up.fill"
          )
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(theme.semantic.accent.color)
        }

        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 8) {
            Text(filterKind == .component ? "Bot 展示组件库（Components）" : "内嵌子系统（Subsystems）")
              .font(.system(size: 14, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            ForgeStatusPill(
              status: enabledCount > 0 ? .delivered : .idleRequirement,
              detail: "已启用 \(enabledCount) / \(kindEntries.count)"
            )
            if pendingRestartCount > 0 {
              ForgeStatusPill(status: .waitingDecision, detail: "\(pendingRestartCount) 项待重启")
            }
          }
          Text(
            filterKind == .component
              ? "统一管理 Bot 输出的 Mermaid 图表、结构化卡片与样式版本；支持版本回退与 Ask Agent 实时调优。"
              : "由 Forge Runtime 托管的独立数据子系统：自动向 Bot 暴露查询工具、支持主工作区全屏交互，数据存放于 Controller Home 可随时导出恢复。"
          )
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
        }

        Spacer(minLength: 12)

        HStack(spacing: 8) {
          Menu {
            Button("导出全量备份（含设计 + 业务数据）") { Task { await exportBackup(mode: "full_backup") } }
            Button("仅导出设计模板（不含个人数据）") { Task { await exportBackup(mode: "design_only") } }
            Divider()
            Button("从备份目录恢复...") { chooseAndImportBackup() }
          } label: {
            Label("备份与恢复", systemImage: "externaldrive.badge.timemachine")
          }
          .menuStyle(.borderlessButton)
          .padding(.horizontal, 10)
          .frame(height: 28)
          .background(
            theme.surfaces.controlSecondary.color,
            in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          )
          .overlay {
            RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
              .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.75)
          }

          Button {
            Task { await loadCatalog() }
          } label: {
            if loading {
              ProgressView().controlSize(.small)
            } else {
              Label("刷新", systemImage: "arrow.clockwise")
            }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(loading)

          Button {
            openInBotDraft(
              filterKind == .component
                ? "帮我设计一个新的 Bot 展示组件并保存到组件库："
                : "帮我设计并创建一个新的内嵌子系统（包含独立 SQLite 数据表与主工作区看板）："
            )
          } label: {
            Label(filterKind == .component ? "新建组件" : "新建子系统", systemImage: "plus")
          }
          .buttonStyle(.forgePrimary)
        }
      }
    }
  }

  private var filterAndSearchBar: some View {
    HStack(spacing: 10) {
      HStack(spacing: 6) {
        Image(systemName: "magnifyingglass")
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.secondary.color)
        TextField(
          filterKind == .component ? "搜索组件名称、ID 或触发词..." : "搜索子系统名称或 ID...",
          text: $searchQuery
        )
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        if !searchQuery.isEmpty {
          Button {
            searchQuery = ""
          } label: {
            Image(systemName: "xmark.circle.fill")
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.secondary.color)
          }
          .buttonStyle(.plain)
        }
      }
      .padding(.horizontal, 10)
      .frame(height: 30)
      .background(
        theme.surfaces.input.color,
        in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
      )
      .overlay {
        RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.75)
      }

      ForgeSegmentedControl(
        options: ForgeExtensionFilter.allCases, selection: $filter, title: { $0.rawValue })
    }
  }

  private func statusBannerView(_ banner: (text: String, isError: Bool)) -> some View {
    let tint = banner.isError ? theme.semantic.failed.color : theme.semantic.delivered.color
    return HStack(spacing: 8) {
      Image(systemName: banner.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
        .foregroundStyle(tint)
        .font(.system(size: 12))
      Text(banner.text)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.primary.color)
      Spacer()
      Button("关闭") { statusBanner = nil }
        .buttonStyle(.forgeGhost)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
    .background(tint.opacity(0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .strokeBorder(tint.opacity(0.26), lineWidth: 0.75)
    }
  }

  private var installedSection: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(
        filterKind == .component
          ? "已保存组件（\(filteredEntries.count)）" : "已安装子系统（\(filteredEntries.count)）"
      )
      .font(.system(size: 12, weight: .semibold))
      .foregroundStyle(theme.ink.secondary.color)

      LazyVGrid(columns: [GridItem(.adaptive(minimum: 340), spacing: 12)], spacing: 12) {
        ForEach(filteredEntries) { entry in extensionCard(for: entry) }
      }
    }
  }

  private func extensionCard(for entry: ForgeExtensionRegistryEntry) -> some View {
    let comp = coordinator.componentsByID[entry.id]
    let sub = coordinator.subsystemsByID[entry.id]

    return ForgeSurfaceCard(elevated: entry.enabled) {
      HStack(alignment: .top, spacing: 10) {
        VStack(alignment: .leading, spacing: 5) {
          HStack(spacing: 6) {
            ForgeStatusDot(status: entry.enabled ? .delivered : .idleRequirement)
            Text(entry.title)
              .font(.system(size: 13.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            Text("v\(entry.activeVersion)")
              .font(.system(size: 10, weight: .medium, design: .monospaced))
              .foregroundStyle(theme.ink.secondary.color)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(theme.surfaces.controlSecondary.color, in: Capsule())
          }

          Text(comp?.description ?? sub?.description ?? entry.id)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(2)

          HStack(spacing: 6) {
            if let comp {
              badgePill(comp.renderer.rawValue, tint: theme.semantic.accent.color)
              ForEach(comp.triggerHints.prefix(2), id: \.self) { hint in
                badgePill("#\(hint)", tint: theme.ink.secondary.color)
              }
            }
            if let sub {
              badgePill("SQLite 隔离", tint: theme.semantic.delivered.color)
              badgePill(sub.ui.mode.rawValue, tint: theme.semantic.accent.color)
              if entry.pendingRestart {
                badgePill("待重启生效", tint: theme.semantic.decision.color)
              }
            }
          }
          .padding(.top, 2)
        }

        Spacer(minLength: 6)

        Toggle(
          "",
          isOn: Binding(get: { entry.enabled }, set: { _ in Task { await toggleEnabled(entry) } })
        )
        .toggleStyle(.switch)
        .controlSize(.small)
        .labelsHidden()
      }

      Divider().opacity(0.28)

      HStack(spacing: 8) {
        if filterKind == .subsystem {
          Button {
            selectedSubsystemID = entry.id
          } label: {
            Label("主工作区打开", systemImage: "rectangle.inset.filled")
          }
          .buttonStyle(.forgePrimary)
        }

        Button {
          openInBotDraft(
            filterKind == .component
              ? "请调整组件 `\(entry.id)`（当前 v\(entry.activeVersion)）的样式或布局模板，并递增版本号："
              : "请调整子系统 `\(entry.id)`（当前 v\(entry.activeVersion)）的功能或交互界面，保留现有 SQLite 历史数据："
          )
        } label: {
          Label(filterKind == .component ? "Ask Agent 调样式" : "AI 调整功能", systemImage: "sparkles")
        }
        .buttonStyle(.forgeSecondary)

        if filterKind == .component, entry.activeVersion > 1 {
          Button {
            Task { await rollbackComponent(id: entry.id, targetVersion: entry.activeVersion - 1) }
          } label: {
            Label("回退 v\(entry.activeVersion - 1)", systemImage: "arrow.uturn.backward")
          }
          .buttonStyle(.forgeGhost)
        }

        Spacer()
      }
    }
  }

  private var emptyStateCard: some View {
    ForgeSurfaceCard {
      HStack(spacing: 12) {
        Image(
          systemName: filterKind == .component ? "sparkles.rectangle.stack" : "cube.transparent"
        )
        .font(.system(size: 22))
        .foregroundStyle(theme.semantic.accent.color)
        VStack(alignment: .leading, spacing: 3) {
          Text(filterKind == .component ? "尚未固定任何展示组件" : "尚未安装任何内嵌子系统")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text("可直接从下方蓝图模板一键发起设计，或从备份目录恢复历史配置与数据。")
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
        }
        Spacer()
        Button("从备份恢复") { chooseAndImportBackup() }
          .buttonStyle(.forgeSecondary)
      }
    }
  }

  private var blueprintsSection: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("推荐蓝图模板")
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(theme.ink.secondary.color)

      LazyVGrid(columns: [GridItem(.adaptive(minimum: 320), spacing: 12)], spacing: 12) {
        ForEach(blueprints) { bp in
          ForgeSurfaceCard {
            HStack(alignment: .top, spacing: 10) {
              ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                  .fill(theme.semantic.accent.color.opacity(0.12))
                  .frame(width: 30, height: 30)
                Image(systemName: bp.symbol)
                  .font(.system(size: 13, weight: .semibold))
                  .foregroundStyle(theme.semantic.accent.color)
              }
              VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                  Text(bp.title)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(theme.ink.primary.color)
                  badgePill(bp.badge, tint: theme.semantic.accent.color)
                }
                Text(bp.summary)
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.secondary.color)
                  .fixedSize(horizontal: false, vertical: true)
              }
            }
            HStack(spacing: 8) {
              Spacer()
              if bp.id == "bp-invest-subsystem" {
                Button {
                  Task { await installPreset("investment-tracker") }
                } label: {
                  Label("一键安装预设", systemImage: "bolt.fill")
                }
                .buttonStyle(.forgePrimary)
                .disabled(loading)
              }
              Button {
                openInBotDraft(bp.prompt)
              } label: {
                Label("交由 Bot 生成", systemImage: "sparkles")
              }
              .buttonStyle(.forgeSecondary)
            }
          }
        }
      }
    }
  }

  private func badgePill(_ text: String, tint: Color) -> some View {
    Text(text)
      .font(.system(size: 10, weight: .medium))
      .foregroundStyle(tint)
      .padding(.horizontal, 7)
      .padding(.vertical, 2)
      .background(tint.opacity(0.12), in: Capsule())
  }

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
          "action": "set_enabled", "kind": entry.kind.rawValue, "id": entry.id,
          "enabled": !entry.enabled,
        ]
      )
      await loadCatalog()
    } catch {
      statusBanner = ("状态切换失败：\(error.localizedDescription)", true)
    }
  }

  private func rollbackComponent(id: String, targetVersion: Int) async {
    loading = true
    defer { loading = false }
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        ["action": "rollback_component", "id": id, "targetVersion": targetVersion]
      )
      statusBanner = ("已将组件 \(id) 回退至 v\(targetVersion)", false)
      await loadCatalog()
    } catch {
      statusBanner = ("版本回退失败：\(error.localizedDescription)", true)
    }
  }

  private func exportBackup(mode: String) async {
    loading = true
    defer { loading = false }
    do {
      let raw = try await ForgeBridge.request(
        "ext_backup", ["action": "export_backup", "mode": mode])
      if let path = raw["bundleDir"] as? String {
        statusBanner = ("备份已导出：\(path)", false)
      } else {
        statusBanner = ("备份导出完成", false)
      }
    } catch {
      statusBanner = ("导出备份失败：\(error.localizedDescription)", true)
    }
  }

  private func chooseAndImportBackup() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.prompt = "选择备份目录恢复"
    guard panel.runModal() == .OK, let url = panel.url else { return }
    Task {
      loading = true
      defer { loading = false }
      do {
        let raw = try await ForgeBridge.request(
          "ext_backup", ["action": "import_backup", "bundleDir": url.path])
        let pending = (raw["pendingRestartIds"] as? [String]) ?? []
        statusBanner = (
          pending.isEmpty
            ? "已成功从备份恢复组件与子系统"
            : "恢复完成，以下高阶扩展重启后生效：\(pending.joined(separator: ", "))",
          false
        )
        await loadCatalog()
      } catch {
        statusBanner = ("导入备份失败：\(error.localizedDescription)", true)
      }
    }
  }
}
