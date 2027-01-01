import AppKit
import ForgeExtensionHost
import SwiftUI

enum ExtensionGalleryFilter: String, CaseIterable, Identifiable {
  case all, active, inactive
  var id: String { rawValue }
  var title: String { L10n.t("enum.extensionGalleryFilter.\(rawValue)") }
}

private enum ExtensionGallerySort: String, CaseIterable, Identifiable {
  case status, name, version
  var id: String { rawValue }
  var title: String { L10n.t("enum.extensionGallerySort.\(rawValue)") }
}

/// Borderless visual-preview gallery for Components & Subsystems.
/// Uses clean icon stages and open-canvas rows without hardcoded business blueprints.
struct ForgeExtensionsGalleryView: View {
  let model: NativeWorkspace
  let filterKind: ForgeExtensionKind
  @ObservedObject private var coordinator: ForgeExtensionHostCoordinator
  @State private var previewComponent: ForgeExtensionRegistryEntry?
  @State private var detailEntry: ForgeExtensionRegistryEntry?
  @State private var catalogReadFailed = false
  @State private var sortOrder: ExtensionGallerySort = .status
  @State private var showSortPopover = false
  @State private var hoveringPreviewID: String?
  @State private var graceVisibleIDs: Set<String> = []
  @State private var graceTasks: [String: Task<Void, Never>] = [:]
  @State private var undoToggle: (entry: ForgeExtensionRegistryEntry, previousEnabled: Bool)?
  @State private var searchQuery = ""
  @State private var filter: ExtensionGalleryFilter = .all
  @State private var loading = false
  @State private var mutatingKeys: Set<String> = []
  @State private var confirmingUninstallKey: String?
  @State private var statusBanner: (text: String, isError: Bool)?
  @State private var exportedBundlePath: String?
  @State private var copiedExportPath = false
  @State private var exportCopyResetTask: Task<Void, Never>?
  @Environment(\.forgeTheme) var theme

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
              .lineLimit(2)
              .textSelection(.enabled)
            Spacer(minLength: 4)
            if let path = exportedBundlePath, !banner.isError {
              Button(L10n.t("projectAction.revealInFinder")) {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
              }
              .buttonStyle(.forgeGhost)
              Button(
                copiedExportPath
                  ? L10n.t("extension.renderer.copiedCheckmark") : L10n.t("projectAction.copyPath")
              ) {
                copyExportPath(
                  path,
                  copiedExportPath: $copiedExportPath,
                  exportCopyResetTask: $exportCopyResetTask
                )
              }
              .buttonStyle(.forgeGhost)
            }
            if let undo = undoToggle {
              Button(L10n.t("botInlineCard.revoke")) {
                undoToggle = nil
                statusBanner = nil
                exportedBundlePath = nil
                Task {
                  await setEnabled(
                    undo.entry, enabled: undo.previousEnabled, recordUndo: false, filter: filter,
                    graceVisibleIDs: $graceVisibleIDs, graceTasks: $graceTasks,
                    mutatingKeys: $mutatingKeys, loading: $loading,
                    catalogReadFailed: $catalogReadFailed, undoToggle: $undoToggle,
                    statusBanner: $statusBanner, exportedBundlePath: $exportedBundlePath)
                }
              }
              .buttonStyle(.forgeGhost)
            }
            Button(L10n.t("botComposerRouting.close")) {
              exportCopyResetTask?.cancel()
              exportCopyResetTask = nil
              undoToggle = nil
              statusBanner = nil
              exportedBundlePath = nil
              copiedExportPath = false
            }
            .buttonStyle(.forgeGhost)
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          .background(
            theme.surfaces.canvasRecessed.color,
            in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous))
        }

        if catalogReadFailed {
          ForgeInlineEmptyNotice(L10n.t("extensionsHub.refreshFailed")) {
            Button(L10n.t("task.action.retry")) {
              Task { await loadCatalog(loading: $loading, catalogReadFailed: $catalogReadFailed) }
            }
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
    .task { await loadCatalog(loading: $loading, catalogReadFailed: $catalogReadFailed) }
    .sheet(item: $previewComponent) { entry in
      let liveEntry =
        coordinator.entries.first(where: { $0.id == entry.id && $0.kind == entry.kind }) ?? entry
      ForgeInstalledComponentPreview(
        entry: liveEntry,
        manifest: coordinator.componentsByID[liveEntry.id],
        onAskBotRepair: { prompt in
          openInBotDraft(prompt, contextTitle: liveEntry.title)
        },
        onRollback: { version in
          _ = await rollbackExtension(
            liveEntry, targetVersion: version, mutatingKeys: $mutatingKeys, loading: $loading,
            catalogReadFailed: $catalogReadFailed, statusBanner: $statusBanner,
            exportedBundlePath: $exportedBundlePath)
        },
        onPinAsMicroApp: {
          await pinComponentAsMicroApp(liveEntry, statusBanner: $statusBanner)
        }
      )
    }
    .sheet(item: $detailEntry) { entry in
      let liveEntry =
        coordinator.entries.first(where: { $0.id == entry.id && $0.kind == entry.kind }) ?? entry
      let liveKey = "\(liveEntry.kind.rawValue):\(liveEntry.id)"
      ForgeExtensionDetailSheet(
        entry: liveEntry,
        component: coordinator.componentsByID[liveEntry.id],
        subsystem: coordinator.subsystemsByID[liveEntry.id],
        loading: mutatingKeys.contains(liveKey),
        onAskBot: {
          let kindLabel =
            liveEntry.kind == .component
            ? L10n.t("extensionsHub.action.component") : L10n.t("sidebar.subsystems")
          detailEntry = nil
          openInBotDraft(
            L10n.t(
              "extensionsHub.promptOptimizeExtension", "\(kindLabel)", "\(liveEntry.id)",
              "\(liveEntry.title)"),
            contextTitle: liveEntry.title
          )
        },
        onPreview: liveEntry.kind == .component
          ? {
            detailEntry = nil
            previewComponent = liveEntry
          }
          : nil,
        onRevokeCapability: { cap in
          await revokeSubsystemCapability(
            id: liveEntry.id, capability: cap, mutatingKeys: $mutatingKeys, loading: $loading,
            catalogReadFailed: $catalogReadFailed, statusBanner: $statusBanner,
            exportedBundlePath: $exportedBundlePath)
        },
        onRollback: liveEntry.activeVersion > 1
          ? { targetVersion in
            await rollbackExtension(
              liveEntry, targetVersion: targetVersion, mutatingKeys: $mutatingKeys,
              loading: $loading, catalogReadFailed: $catalogReadFailed,
              statusBanner: $statusBanner, exportedBundlePath: $exportedBundlePath)
          }
          : nil
      )
    }
  }

  private var toolbarStrip: some View {
    HStack(spacing: 10) {
      ForgeSearchField(
        placeholder: filterKind == .component
          ? L10n.t("extensionsHub.searchComponentsPlaceholder")
          : L10n.t("extensionsHub.searchSubsystemsPlaceholder"),
        text: $searchQuery
      )
      .frame(width: 220)

      ForgeFlatMenuTrigger(
        systemName: "line.3.horizontal.decrease.circle",
        helpText: L10n.t("extensionsHub.filterByStatus"),
        title: filter.title
      ) {
        ForEach(ExtensionGalleryFilter.allCases) { option in
          Button {
            filter = option
          } label: {
            Text(filter == option ? "✓ \(option.title)" : option.title)
          }
        }
      }

      Button {
        showSortPopover.toggle()
      } label: {
        HStack(spacing: 4) {
          ForgeIcon(systemName: "arrow.up.arrow.down", size: 11)
          Text(sortOrder.title)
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
      .help(L10n.t("extensionsHub.sortOrder"))
      .popover(isPresented: $showSortPopover, arrowEdge: .bottom) {
        ForgeSelectionMenuPopover(
          options: ExtensionGallerySort.allCases,
          isSelected: { $0 == sortOrder },
          title: { $0.title },
          onSelect: {
            sortOrder = $0
            showSortPopover = false
          }
        )
      }

      Spacer()

      Button {
        Task {
          await importBlueprint(mutatingKeys: $mutatingKeys, loading: $loading, catalogReadFailed: $catalogReadFailed, statusBanner: $statusBanner, exportedBundlePath: $exportedBundlePath)
        }
      } label: {
        HStack(spacing: 5) {
          ForgeIcon(systemName: "square.and.arrow.down", size: ForgeRhythm.compactIconSize)
          Text(L10n.t("extensionsHub.importBlueprint"))
        }
      }
      .buttonStyle(.forgeSecondary)
      .disabled(mutatingKeys.contains("blueprint:import"))

      Button {
        openInBotDraft(
          filterKind == .component
            ? L10n.t("extensionsHub.promptCreateComponent")
            : L10n.t("extensionsHub.promptCreateSubsystem"),
          contextTitle: filterKind == .component
            ? L10n.t("enum.extensionsHubTab.components") : L10n.t("sidebar.subsystems")
        )
      } label: {
        HStack(spacing: 6) {
          ForgeIcon(.sparkles, size: ForgeRhythm.compactIconSize)
          Text(L10n.t("extensionsHub.createWithBot"))
        }
      }
      .buttonStyle(.forgePrimary)
    }
  }

  private var installedGallerySection: some View {
    let baseTitle =
      filterKind == .component
      ? L10n.t("extensionsHub.installedComponents")
      : L10n.t("extensionsHub.installedSubsystems")
    let sectionTitle: String = {
      guard !kindEntries.isEmpty else { return baseTitle }
      if filteredEntries.count == kindEntries.count {
        return "\(baseTitle) · \(kindEntries.count)"
      }
      return "\(baseTitle) · \(filteredEntries.count)/\(kindEntries.count)"
    }()
    return ForgeOpenSection(sectionTitle) {
      if loading && kindEntries.isEmpty {
        ProgressView(L10n.t("extensionsHub.loadingCatalog"))
      } else if filteredEntries.isEmpty && !catalogReadFailed {
        ForgeInlineEmptyNotice(
          kindEntries.isEmpty
            ? (filterKind == .component
              ? L10n.t("extensionsHub.emptyComponents")
              : L10n.t("extensionsHub.emptySubsystems"))
            : L10n.t("extensionsHub.noFilterMatches")
        ) {
          if kindEntries.isEmpty {
            Button(L10n.t("extensionsHub.createWithBot")) {
              openInBotDraft(
                filterKind == .component
                  ? L10n.t("extensionsHub.promptCreateComponent")
                  : L10n.t("extensionsHub.promptCreateSubsystem")
              )
            }
            .buttonStyle(.forgeSecondary)
          } else {
            Button(L10n.t("extensionsHub.clearFilters")) {
              searchQuery = ""
              filter = .all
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
    let subsystem = coordinator.subsystemsByID[entry.id]
    let entryKey = "\(entry.kind.rawValue):\(entry.id)"
    let isMutating = mutatingKeys.contains(entryKey)
    let isHoveringPreview = hoveringPreviewID == entry.id
    let cardShape = RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)

    return VStack(alignment: .leading, spacing: 10) {
      // Top: Title + Quiet Status + Toggle
      HStack(spacing: 6) {
        if entry.enabled && !entry.pendingRestart {
          Circle()
            .fill(theme.semantic.delivered.color)
            .frame(width: 6, height: 6)
            .help(L10n.t("enum.workflowFilterTab.active"))
        }

        Text(entry.title)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)

        if entry.pendingRestart {
          ForgeMetaBadge(
            text: L10n.t("extensionsHub.restartRequired"), tone: .caution, showDot: true)
        } else if !entry.enabled {
          ForgeMetaBadge(
            text: L10n.t("enum.workflowFilterTab.inactive"), tone: .neutral, showDot: true)
        }

        Spacer(minLength: 4)

        Toggle(
          "",
          isOn: Binding(
            get: { entry.enabled },
            set: { nextValue in
              Task {
                await setEnabled(
                  entry, enabled: nextValue, recordUndo: true, filter: filter,
                  graceVisibleIDs: $graceVisibleIDs, graceTasks: $graceTasks,
                  mutatingKeys: $mutatingKeys, loading: $loading,
                  catalogReadFailed: $catalogReadFailed, undoToggle: $undoToggle,
                  statusBanner: $statusBanner, exportedBundlePath: $exportedBundlePath)
              }
            }
          )
        )
        .toggleStyle(.switch)
        .labelsHidden()
        .controlSize(.mini)
        .disabled(isMutating)
        .help(entry.enabled ? L10n.t("botInlineCard.disable") : L10n.t("activitySchedules.enable"))
      }

      // Middle: Direct clickable preview well
      ZStack(alignment: .topTrailing) {
        specimenViewport(entry: entry, component: component, subsystem: subsystem)
          .saturation(entry.enabled ? 1.0 : 0.25)

        if isHoveringPreview && (filterKind == .component || entry.enabled) {
          HStack(spacing: 4) {
            ForgeIcon(
              systemName: filterKind == .component
                ? "arrow.up.left.and.arrow.down.right"
                : "arrow.up.right.square",
              size: 10.5
            )
            Text(
              filterKind == .component
                ? L10n.t("extension.component.preview") : L10n.t("extension.renderer.open")
            )
            .font(.system(size: 10.5, weight: .medium))
          }
          .foregroundStyle(theme.ink.primary.color)
          .padding(.horizontal, 8)
          .padding(.vertical, 4)
          .background(theme.surfaces.card.color.opacity(0.94), in: Capsule())
          .overlay(Capsule().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
          .padding(8)
        }
      }
      .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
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

      // Bottom: Version metadata + restrained actions anchored inside card
      HStack(spacing: 6) {
        Text("v\(entry.activeVersion)")
          .font(.system(size: 11, weight: .medium, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)

        Spacer(minLength: 0)

        let uninstallKey = "\(entry.kind.rawValue):\(entry.id)"
        if confirmingUninstallKey == uninstallKey {
          let triggerUninstall: (Bool) -> Void = { retainData in
            confirmingUninstallKey = nil
            Task {
              await uninstallExtension(
                entry, retainData: retainData, mutatingKeys: $mutatingKeys, loading: $loading,
                catalogReadFailed: $catalogReadFailed, confirmingUninstallKey: $confirmingUninstallKey,
                detailEntry: $detailEntry, previewComponent: $previewComponent,
                statusBanner: $statusBanner, exportedBundlePath: $exportedBundlePath)
            }
          }
          if entry.kind == .subsystem {
            Button(L10n.t("extensionsHub.uninstallKeepData")) { triggerUninstall(true) }
              .buttonStyle(.forgeSecondary)
              .disabled(isMutating)
          }
          Button(L10n.t(entry.kind == .subsystem ? "extensionsHub.uninstallDeleteData" : "extensionsHub.confirmUninstall")) {
            triggerUninstall(false)
          }
          .buttonStyle(.forgeDestructive)
          .disabled(isMutating)
          Button(L10n.t("browser.tab.cancel")) { confirmingUninstallKey = nil }
            .buttonStyle(.forgeGhost)
        } else {
          ForgeFlatMenuTrigger(
            systemName: "ellipsis", helpText: L10n.t("extensionsHub.moreActions")
          ) {
            Button(L10n.t("extensionsHub.detailsAndNotes")) {
              detailEntry = entry
            }
            Button(L10n.t("extensionsHub.aiTune")) {
              let kindLabel =
                filterKind == .component
                ? L10n.t("extensionsHub.action.component") : L10n.t("sidebar.subsystems")
              openInBotDraft(
                L10n.t(
                  "extensionsHub.promptOptimizeExtension", "\(kindLabel)", "\(entry.id)",
                  "\(entry.title)"),
                contextTitle: entry.title
              )
            }
            Button(L10n.t("extensionsHub.exportBlueprint")) {
              Task {
                await exportBlueprint(
                  kind: entry.kind, id: entry.id, includeData: false, mutatingKeys: $mutatingKeys,
                  statusBanner: $statusBanner, exportedBundlePath: $exportedBundlePath,
                  copiedExportPath: $copiedExportPath)
              }
            }
            if entry.kind == .subsystem {
              Button(L10n.t("extensionsHub.exportBackupWithData")) {
                Task {
                  await exportBlueprint(
                    kind: entry.kind, id: entry.id, includeData: true, mutatingKeys: $mutatingKeys,
                    statusBanner: $statusBanner, exportedBundlePath: $exportedBundlePath,
                    copiedExportPath: $copiedExportPath)
                }
              }
            }
            if entry.activeVersion > 1 {
              Button(L10n.t("botStream.rollbackVersion", "\(entry.activeVersion - 1)")) {
                Task {
                  _ = await rollbackExtension(
                    entry, targetVersion: entry.activeVersion - 1, mutatingKeys: $mutatingKeys,
                    loading: $loading, catalogReadFailed: $catalogReadFailed,
                    statusBanner: $statusBanner, exportedBundlePath: $exportedBundlePath)
                }
              }
            }
            Divider()
            Button(L10n.t("extensionsHub.uninstall"), role: .destructive) {
              confirmingUninstallKey = uninstallKey
            }
          }

          if filterKind == .subsystem && entry.enabled {
            Button(L10n.t("extension.renderer.open")) {
              ForgeWindowRouter.shared.openSubsystem(entry.id)
            }
            .buttonStyle(.forgeSecondary)
          }
        }
      }
    }
    .padding(14)
    .background(theme.surfaces.card.color, in: cardShape)
    .overlay(cardShape.strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
    .opacity(entry.enabled ? 1.0 : 0.72)
    .animation(.easeInOut(duration: 0.18), value: entry.enabled)
  }
}
