import AppKit
import ForgeExtensionHost
import SwiftUI

private enum ExtensionGalleryFilter: String, CaseIterable, Identifiable {
  case all = "全部"
  case active = "已启用"
  case inactive = "已停用"
  var id: String { rawValue }
}

private enum ExtensionGallerySort: String, CaseIterable, Identifiable {
  case status = "启用优先"
  case name = "按名称"
  case version = "按版本"
  var id: String { rawValue }
}

/// Borderless visual-preview gallery for Components & Subsystems.
/// Uses clean icon stages and open-canvas rows without hardcoded business blueprints.
struct ForgeExtensionsGalleryView: View {
  @ObservedObject var model: NativeWorkspace
  let filterKind: ForgeExtensionKind
  @ObservedObject private var coordinator: ForgeExtensionHostCoordinator
  @State private var previewComponent: ForgeExtensionRegistryEntry?
  @State private var detailEntry: ForgeExtensionRegistryEntry?
  @State private var catalogReadFailed = false
  @State private var sortOrder: ExtensionGallerySort = .status
  @State private var showSortPopover = false
  @State private var hoveringPreviewID: String?
  @State private var graceVisibleIDs: Set<String> = []
  @State private var undoToggle: (entry: ForgeExtensionRegistryEntry, previousEnabled: Bool)?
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
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    let filtered = kindEntries.filter { entry in
      let matchesFilter: Bool = {
        if graceVisibleIDs.contains(entry.id) { return true }
        switch filter {
        case .all: return true
        case .active: return entry.enabled
        case .inactive: return !entry.enabled
        }
      }()
      guard matchesFilter else { return false }
      guard !q.isEmpty else { return true }
      let hints = coordinator.componentsByID[entry.id]?.triggerHints.joined(separator: " ") ?? ""
      return entry.title.localizedCaseInsensitiveContains(q)
        || entry.id.localizedCaseInsensitiveContains(q)
        || hints.localizedCaseInsensitiveContains(q)
    }
    return filtered.sorted { lhs, rhs in
      switch sortOrder {
      case .status:
        if lhs.enabled != rhs.enabled { return lhs.enabled && !rhs.enabled }
        return lhs.title.localizedCompare(rhs.title) == .orderedAscending
      case .name:
        return lhs.title.localizedCompare(rhs.title) == .orderedAscending
      case .version:
        if lhs.activeVersion != rhs.activeVersion {
          return lhs.activeVersion > rhs.activeVersion
        }
        return lhs.title.localizedCompare(rhs.title) == .orderedAscending
      }
    }
  }

  private let gridColumns = [
    GridItem(.adaptive(minimum: 260, maximum: 380), spacing: 20, alignment: .top)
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
      ForgeScrollView {
        VStack(alignment: .leading, spacing: 22) {
          toolbarStrip

          if let banner = statusBanner {
            HStack(spacing: 8) {
              ForgeIcon(
                systemName: banner.isError ? "exclamationmark.triangle" : "checkmark.circle",
                size: 11.5
              )
              .foregroundStyle(
                banner.isError ? theme.semantic.decision.color : theme.semantic.delivered.color)
              Text(banner.text)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              if let undo = undoToggle {
                Button("撤销") {
                  undoToggle = nil
                  statusBanner = nil
                  Task {
                    await setEnabled(undo.entry, enabled: undo.previousEnabled, recordUndo: false)
                  }
                }
                .buttonStyle(.forgeGhost)
              }
              Button("关闭") {
                undoToggle = nil
                statusBanner = nil
              }
              .buttonStyle(.forgeGhost)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
            )
          }

          if catalogReadFailed {
            ForgeInlineEmptyNotice("扩展目录刷新失败。若有缓存，仍可查看上次读到的组件。") {
              Button("重试") { Task { await loadCatalog() } }
                .buttonStyle(.forgeSecondary)
            }
          }
          installedGallerySection
        }
        .padding(theme.metrics.canvasPadding)
      }
      .task { await loadCatalog() }
      .sheet(item: $previewComponent) { entry in
        ForgeInstalledComponentPreview(
          entry: entry,
          manifest: coordinator.componentsByID[entry.id],
          onAskBotRepair: { prompt in
            openInBotDraft(prompt, contextTitle: entry.title)
          },
          onRollback: { version in await rollbackExtension(entry, targetVersion: version) }
        )
      }
      .sheet(item: $detailEntry) { entry in
        ForgeExtensionDetailSheet(
          entry: entry,
          component: coordinator.componentsByID[entry.id],
          subsystem: coordinator.subsystemsByID[entry.id],
          loading: loading,
          onAskBot: {
            let kindLabel = entry.kind == .component ? "组件" : "子系统"
            detailEntry = nil
            openInBotDraft(
              "请帮我优化\(kindLabel) `\(entry.id)`（\(entry.title)）的展示风格或功能：",
              contextTitle: entry.title
            )
          },
          onPreview: entry.kind == .component
            ? {
              detailEntry = nil
              previewComponent = entry
            }
            : nil,
          onRevokeCapability: { cap in
            Task { await revokeSubsystemCapability(id: entry.id, capability: cap) }
          },
          onRollback: entry.activeVersion > 1
            ? { targetVersion in
              await rollbackExtension(entry, targetVersion: targetVersion)
            }
            : nil
        )
      }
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

      Button {
        showSortPopover.toggle()
      } label: {
        HStack(spacing: 4) {
          ForgeIcon(systemName: "arrow.up.arrow.down", size: 11)
          Text(sortOrder.rawValue)
            .font(.system(size: 11.5, weight: .medium))
        }
        .foregroundStyle(theme.ink.secondary.color)
        .padding(.horizontal, 10)
        .frame(height: 28)
        .background(theme.surfaces.controlSecondary.color, in: Capsule())
        .contentShape(Capsule())
      }
      .buttonStyle(.plain)
      .fixedSize()
      .help("调整列表排序")
      .popover(isPresented: $showSortPopover, arrowEdge: .bottom) {
        ForgeSelectionMenuPopover(
          options: ExtensionGallerySort.allCases,
          isSelected: { $0 == sortOrder },
          title: { $0.rawValue },
          onSelect: {
            sortOrder = $0
            showSortPopover = false
          }
        )
      }

      Spacer()

      Button {
        openInBotDraft(
          filterKind == .component
            ? "帮我创建一个新的展示组件并加入组件库："
            : "帮我创建一个新的内嵌子系统并加入扩展库：",
          contextTitle: filterKind == .component ? "组件库" : "子系统"
        )
      } label: {
        Label("让 Bot 创建", systemImage: "sparkles")
      }
      .buttonStyle(.forgePrimary)
    }
  }

  private var installedGallerySection: some View {
    ForgeOpenSection(
      filterKind == .component ? "已安装组件" : "已安装子系统"
    ) {
      if loading && kindEntries.isEmpty {
        ProgressView("正在读取扩展目录…")
      } else if filteredEntries.isEmpty && !catalogReadFailed {
        ForgeInlineEmptyNotice(
          kindEntries.isEmpty
            ? (filterKind == .component
              ? "尚未安装展示组件，可通过「让 Bot 创建」或导入扩展包添加。"
              : "尚未安装内嵌子系统，可通过「让 Bot 创建」或导入扩展包添加。")
            : "当前筛选条件下没有匹配项。"
        ) {
          if kindEntries.isEmpty {
            Button("让 Bot 创建") {
              openInBotDraft(
                filterKind == .component
                  ? "帮我创建一个新的展示组件并加入组件库："
                  : "帮我创建一个新的内嵌子系统并加入扩展库："
              )
            }
            .buttonStyle(.forgeSecondary)
          }
        }
      } else if !filteredEntries.isEmpty {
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
    let isHoveringPreview = hoveringPreviewID == entry.id

    return VStack(alignment: .leading, spacing: 10) {
      // Top: Title + Version + Quiet Status + Toggle
      HStack(spacing: 6) {
        if entry.enabled && !entry.pendingRestart {
          Circle()
            .fill(theme.semantic.delivered.color)
            .frame(width: 6, height: 6)
            .help("已启用")
        }

        Text(entry.title)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)

        if entry.pendingRestart {
          ForgeMetaBadge(text: "待重启", tone: .caution, showDot: true)
        } else if !entry.enabled {
          ForgeMetaBadge(text: "已停用", tone: .neutral, showDot: true)
        }

        Spacer(minLength: 4)

        Toggle(
          "",
          isOn: Binding(
            get: { entry.enabled },
            set: { nextValue in
              Task { await setEnabled(entry, enabled: nextValue, recordUndo: true) }
            }
          )
        )
        .toggleStyle(.switch)
        .labelsHidden()
        .controlSize(.mini)
        .disabled(loading)
        .help(entry.enabled ? "停用" : "启用")
      }

      // Middle: Direct clickable component preview (no redundant 预览 button)
      ZStack(alignment: .topTrailing) {
        specimenViewport(entry: entry, component: component)
          .saturation(entry.enabled ? 1.0 : 0.25)

        if isHoveringPreview && (filterKind == .component || entry.enabled) {
          HStack(spacing: 4) {
            ForgeIcon(
              systemName: filterKind == .component
                ? "arrow.up.left.and.arrow.down.right"
                : "arrow.up.right.square",
              size: 10.5
            )
            Text(filterKind == .component ? "预览" : "打开")
              .font(.system(size: 10.5, weight: .medium))
          }
          .foregroundStyle(theme.ink.primary.color)
          .padding(.horizontal, 8)
          .padding(.vertical, 4)
          .background(theme.surfaces.card.color.opacity(0.92), in: Capsule())
          .overlay(Capsule().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
          .padding(8)
        }
      }
      .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
      .onHover { hovering in
        hoveringPreviewID =
          hovering ? entry.id : (hoveringPreviewID == entry.id ? nil : hoveringPreviewID)
      }
      .onTapGesture {
        if filterKind == .component {
          previewComponent = entry
        } else if filterKind == .subsystem && entry.enabled {
          NotificationCenter.default.post(name: .forgeOpenSubsystem, object: entry.id)
        }
      }

      // Bottom-right: Restrained secondary controls
      HStack(spacing: 6) {
        Spacer(minLength: 0)

        let uninstallKey = "\(entry.kind.rawValue):\(entry.id)"
        if confirmingUninstallKey == uninstallKey {
          Button("确认卸载") {
            confirmingUninstallKey = nil
            Task { await uninstallExtension(entry) }
          }
          .buttonStyle(.forgeDestructive)
          .disabled(loading)

          Button("取消") {
            confirmingUninstallKey = nil
          }
          .buttonStyle(.forgeGhost)
        } else {
          Button {
            detailEntry = entry
          } label: {
            ForgeIcon(systemName: "info.circle", size: 12)
          }
          .buttonStyle(.forgeGhost)
          .help("查看详情与说明")

          ForgeFlatMenuTrigger(systemName: "ellipsis", helpText: "更多扩展操作") {
            Button("详情与说明…") {
              detailEntry = entry
            }
            Button("AI 调整") {
              let kindLabel = filterKind == .component ? "组件" : "子系统"
              openInBotDraft(
                "请帮我优化\(kindLabel) `\(entry.id)`（\(entry.title)）的展示风格或功能：",
                contextTitle: entry.title
              )
            }
            Button("导出蓝图") {
              Task { await exportBlueprint(kind: entry.kind, id: entry.id) }
            }
            if entry.activeVersion > 1 {
              Button("回退 v\(entry.activeVersion - 1)") {
                Task { await rollbackExtension(entry, targetVersion: entry.activeVersion - 1) }
              }
            }
            Divider()
            Button("卸载", role: .destructive) {
              confirmingUninstallKey = uninstallKey
            }
          }

          if filterKind == .subsystem && entry.enabled {
            Button("打开") {
              NotificationCenter.default.post(name: .forgeOpenSubsystem, object: entry.id)
            }
            .buttonStyle(.forgeSecondary)
          }
        }
      }
    }
    .opacity(entry.enabled ? 1.0 : 0.68)
    .animation(.easeInOut(duration: 0.18), value: entry.enabled)
  }

  /// Live 2D visual specimen viewport: renders real synthetic component output when available,
  /// falling back to a quiet native symbol stage for subsystems or non-declarative components.
  @ViewBuilder
  private func specimenViewport(
    entry: ForgeExtensionRegistryEntry,
    component: ForgeComponentManifest?
  ) -> some View {
    let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
    if filterKind == .component,
      let component,
      let payload = ForgeInstalledComponentPreview.syntheticPayload(for: component)
    {
      var previewManifest = component
      let _ = { previewManifest.enabled = true }()
      ForgeComponentHostBlockView(payload: payload, manifest: previewManifest, showHeader: false)
        .allowsHitTesting(false)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .frame(height: 152, alignment: .top)
        .clipShape(shape)
        .contentShape(shape)
    } else {
      ZStack(alignment: .topLeading) {
        shape.fill(theme.surfaces.canvasRecessed.color)

        VStack(alignment: .leading, spacing: 8) {
          HStack {
            ForgeIcon(
              systemName: filterKind == .component ? "square.grid.2x2" : "square.stack.3d.up",
              size: 17
            )
            .foregroundStyle(
              entry.enabled ? theme.semantic.accent.color : theme.ink.tertiary.color
            )
            Spacer()
          }
          Spacer(minLength: 0)
        }
        .padding(12)
      }
      .frame(height: 84)
      .overlay(shape.strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
      .contentShape(Rectangle())
    }
  }

  // MARK: - Actions

  private func openInBotDraft(_ prompt: String, contextTitle: String? = nil) {
    NotificationCenter.default.post(
      name: .forgeSummonBot,
      object: ForgeBotSummonRequest(prompt: prompt, contextTitle: contextTitle)
    )
  }

  private func loadCatalog() async {
    loading = true
    defer { loading = false }
    if let refreshed = await model.refreshExtensionCatalog() {
      catalogReadFailed = !refreshed
    }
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

  private func setEnabled(
    _ entry: ForgeExtensionRegistryEntry,
    enabled: Bool,
    recordUndo: Bool
  ) async {
    let previous = entry.enabled
    if filter != .all {
      graceVisibleIDs.insert(entry.id)
    }
    loading = true
    defer { loading = false }
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "set_enabled",
          "kind": entry.kind.rawValue,
          "id": entry.id,
          "enabled": enabled,
        ]
      )
      await loadCatalog()
      if recordUndo {
        undoToggle = (entry, previous)
        statusBanner = ("已\(enabled ? "启用" : "停用")「\(entry.title)」", false)
      }
      if filter != .all {
        let targetId = entry.id
        Task {
          try? await Task.sleep(nanoseconds: 1_000_000_000)
          await MainActor.run {
            withAnimation(.easeInOut(duration: 0.2)) {
              _ = graceVisibleIDs.remove(targetId)
            }
          }
        }
      }
    } catch {
      graceVisibleIDs.remove(entry.id)
      undoToggle = nil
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
