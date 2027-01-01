import SwiftUI

/// Read-only inventory of host macOS LaunchAgent services related to Forge.
/// Surfaces ownership boundary (`forge-core` vs `provider` vs `auxiliary`),
/// runtime state, cadence, `observedAt`, recent log activity, and redacted
/// log inspection without creating a second writable scheduler.
struct PersistentServicesSection: View {
  private enum ServiceFilter: String, CaseIterable, Hashable {
    case all
    case running
    case forgeCore
    case other
  }

  @State private var snapshot: PersistentAutomationServiceSnapshot = .empty
  @State private var isLoading = false
  @State private var hasLoaded = false
  @State private var inspectedService: PersistentAutomationService?
  @State private var selectedFilter: ServiceFilter = .all
  @Environment(\.forgeTheme) private var theme

  private var filteredServices: [PersistentAutomationService] {
    switch selectedFilter {
    case .all:
      return snapshot.services
    case .running:
      return snapshot.services.filter { $0.isRunning }
    case .forgeCore:
      return snapshot.services.filter { $0.owner == .forgeCore }
    case .other:
      return snapshot.services.filter { $0.owner != .forgeCore }
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        ForgeSectionHeader(
          L10n.t("automation.services.title"),
          count: hasLoaded ? snapshot.services.count : nil
        )
        if hasLoaded {
          ForgeMetaBadge(
            text: freshnessLabel,
            tone: freshnessTone,
            showDot: true
          )
        }
        Spacer(minLength: 8)
        if !snapshot.observedAt.isEmpty {
          Text(L10n.t("automation.services.observedAt", compactTimestamp(snapshot.observedAt)))
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
        }
        ForgeFlatIconButton(
          systemName: "arrow.clockwise",
          helpText: L10n.t("common.refresh"),
          isLoading: isLoading
        ) {
          refresh()
        }
      }

      if let detail = snapshot.diagnosticDetail, !detail.isEmpty {
        ForgeRecoverableErrorBanner(
          message: snapshot.status == .unknown
            ? L10n.t("automation.services.errorUnknown")
            : L10n.t("automation.services.errorStale"),
          diagnosticDetail: detail,
          isLoading: isLoading,
          onRetry: refresh
        )
      }

      if !hasLoaded && isLoading {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text(L10n.t("common.loading"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
        .padding(.vertical, 6)
      } else if snapshot.services.isEmpty {
        ForgeInlineEmptyNotice(L10n.t("automation.services.empty"))
      } else {
        if snapshot.services.count > 1 {
          ForgeSegmentedControl(
            options: ServiceFilter.allCases,
            selection: $selectedFilter
          ) { filter in
            filterLabel(for: filter)
          }
        }
        if filteredServices.isEmpty {
          ForgeInlineEmptyNotice(L10n.t("automation.services.filterEmpty"))
        } else {
          ForgeListContainer {
            ForEach(Array(filteredServices.enumerated()), id: \.element.id) { idx, service in
              ForgeListRow(showDivider: idx < filteredServices.count - 1, verticalPadding: 9) {
                serviceRow(service)
              }
            }
          }
        }
      }
    }
    .sheet(item: $inspectedService) { service in
      PersistentServiceInspectorSheet(
        service: service,
        ownerLabel: ownerLabel(for: service),
        ownerTone: ownerTone(for: service),
        runtimeLabel: runtimeLabel(for: service),
        runtimeTone: rowBadgeTone(for: service)
      )
    }
    .task {
      if !hasLoaded {
        refresh()
      }
    }
  }

  private func serviceRow(_ service: PersistentAutomationService) -> some View {
    HStack(alignment: .center, spacing: 10) {
      ForgeIconBadge(
        icon: service.owner == .forgeCore ? .cpu : (service.owner == .provider ? .shieldCheck : .layers),
        tone: rowBadgeTone(for: service),
        size: 26
      )

      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Text(service.label)
            .font(.system(size: 12, weight: .medium, design: .monospaced))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
            .truncationMode(.middle)

          ForgeMetaBadge(
            text: ownerLabel(for: service),
            tone: ownerTone(for: service)
          )
        }

        Text(subtitleText(for: service))
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.tertiary.color)
          .lineLimit(1)
          .truncationMode(.middle)
      }

      Spacer(minLength: 8)

      ForgeMetaBadge(
        text: runtimeLabel(for: service),
        tone: rowBadgeTone(for: service),
        showDot: true
      )

      Button(
        service.metadata.hasLogPath
          ? L10n.t("automation.services.action.logs")
          : L10n.t("automation.services.action.details")
      ) {
        inspectedService = service
      }
      .buttonStyle(.forgeGhost)
    }
  }

  private func subtitleText(for service: PersistentAutomationService) -> String {
    var parts: [String] = [
      L10n.t("automation.services.readOnlyOwnerHint", service.plistFileName),
      ForgeLaunchdInventory.cadenceSummary(for: service.metadata),
    ]
    if let nextTrigger = service.metadata.nextEligibleTriggerAt {
      parts.append(L10n.t("automation.services.nextTrigger", compactTimestamp(nextTrigger)))
    }
    if let lastLog = service.metadata.lastLogModifiedAt {
      parts.append(L10n.t("automation.services.logs.updatedAt", compactTimestamp(lastLog)))
    }
    return parts.joined(separator: " · ")
  }

  private func filterLabel(for filter: ServiceFilter) -> String {
    switch filter {
    case .all:
      return L10n.t("automation.services.filter.all", "\(snapshot.services.count)")
    case .running:
      let count = snapshot.services.filter(\.isRunning).count
      return L10n.t("automation.services.filter.running", "\(count)")
    case .forgeCore:
      let count = snapshot.services.filter { $0.owner == .forgeCore }.count
      return L10n.t("automation.services.filter.core", "\(count)")
    case .other:
      let count = snapshot.services.filter { $0.owner != .forgeCore }.count
      return L10n.t("automation.services.filter.other", "\(count)")
    }
  }

  private var freshnessLabel: String {
    switch snapshot.status {
    case .fresh: return L10n.t("automation.services.fresh")
    case .stale: return L10n.t("automation.services.stale")
    case .unknown: return L10n.t("automation.services.unknown")
    }
  }

  private var freshnessTone: ForgeNeutralTone {
    switch snapshot.status {
    case .fresh: return .positive
    case .stale: return .caution
    case .unknown: return .neutral
    }
  }

  private func ownerLabel(for service: PersistentAutomationService) -> String {
    switch service.inventoryState {
    case .current: return L10n.t("automation.services.owner.forgeCore")
    case .providerOwned: return L10n.t("automation.services.owner.provider")
    case .auxiliary: return L10n.t("automation.services.owner.auxiliary")
    case .retired: return L10n.t("automation.services.owner.retired")
    }
  }

  private func ownerTone(for service: PersistentAutomationService) -> ForgeNeutralTone {
    switch service.inventoryState {
    case .current: return .accent
    case .providerOwned: return .neutral
    case .auxiliary: return .neutral
    case .retired: return .caution
    }
  }

  private func rowBadgeTone(for service: PersistentAutomationService) -> ForgeNeutralTone {
    switch service.runtimeState {
    case .running:
      return .positive
    case .loaded(let exitCode):
      if let exitCode, exitCode != 0 { return .caution }
      return .neutral
    case .idle, .unknown:
      return .neutral
    }
  }

  private func runtimeLabel(for service: PersistentAutomationService) -> String {
    switch service.runtimeState {
    case .running(let pid):
      return L10n.t("automation.services.state.running", "\(pid)")
    case .loaded(let exitCode):
      if let exitCode, exitCode != 0 {
        return L10n.t("automation.services.state.exitError", "\(exitCode)")
      }
      return L10n.t("automation.services.state.loaded")
    case .idle:
      return L10n.t("automation.services.state.idle")
    case .unknown:
      return L10n.t("automation.services.unknown")
    }
  }

  private func compactTimestamp(_ iso: String) -> String {
    if let tIdx = iso.firstIndex(of: "T") {
      let timePart = iso[iso.index(after: tIdx)...]
      return String(timePart.prefix(8))
    }
    return iso
  }

  private func refresh() {
    guard !isLoading else { return }
    isLoading = true
    Task.detached(priority: .utility) {
      let next = ForgeLaunchdInventory.loadSnapshot()
      await MainActor.run {
        snapshot = next
        hasLoaded = true
        isLoading = false
      }
    }
  }
}
