import AppKit
import ForgeExtensionHost
import SwiftUI

enum ExtensionGalleryFilter: String, CaseIterable, Identifiable {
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
  let model: NativeWorkspace
  let filterKind: ForgeExtensionKind
  @ObservedObject private var coordinator: ForgeExtensionHostCoordinator
  @State private var previewComponent: ForgeExtensionRegistryEntry?
  @State private var detailEntry: ForgeExtensionRegistryEntry?
  @State var catalogReadFailed = false
  @State private var sortOrder: ExtensionGallerySort = .status
  @State private var showSortPopover = false
  @State private var hoveringPreviewID: String?
  @State var graceVisibleIDs: Set<String> = []
  @State var undoToggle: (entry: ForgeExtensionRegistryEntry, previousEnabled: Bool)?
  @State private var searchQuery = ""
  @State var filter: ExtensionGalleryFilter = .all
  @State var loading = false
  @State private var confirmingUninstallKey: String?
  @State var statusBanner: (text: String, isError: Bool)?
  @Environment(\.forgeTheme) private var theme

  init(model: NativeWorkspace, filterKind: ForgeExtensionKind) {
    self.model = model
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
      .frame(maxWidth: 960, alignment: .leading)
      .padding(.horizontal, 36)
      .padding(.vertical, 18)
      .frame(maxWidth: .infinity, alignment: .center)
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

  private var toolbarStrip: some View {
    HStack(spacing: 10) {
      ForgeSearchField(
        placeholder: filterKind == .component ? "搜索组件名称或触发词…" : "搜索子系统名称…",
        text: $searchQuery
      )
      .frame(width: 220)

      ForgeFlatMenuTrigger(
        systemName: "line.3.horizontal.decrease.circle",
        helpText: "按启用状态筛选",
        title: filter.rawValue
      ) {
        ForEach(ExtensionGalleryFilter.allCases) { option in
          Button {
            filter = option
          } label: {
            Text(filter == option ? "✓ \(option.rawValue)" : option.rawValue)
          }
        }
      }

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
          ForgeWindowRouter.shared.openSubsystem(entry.id)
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
              ForgeWindowRouter.shared.openSubsystem(entry.id)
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

}
