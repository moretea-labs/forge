import SwiftUI

/// One-click historical data cleanup sheet for completed requirements and bloated
/// local SQLite runtime history (process handles, execution sessions, interaction targets).
struct HistoryCleanupSheet: View {
  let onCompleted: () -> Void

  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme

  @State private var olderThanDays: Int = 30
  @State private var requirementAction: String = "archive"  // "archive" | "delete" | "none"
  @State private var pruneRuntimeHistory: Bool = true
  @State private var vacuumDatabase: Bool = true

  @State private var loadingPreview = false
  @State private var applying = false
  @State private var matchedRequirements = 0
  @State private var unarchivedCompleted = 0
  @State private var matchedRuntimeRows = 0
  @State private var databaseBytes: Int64 = 0
  @State private var errorMessage: String?
  @State private var resultSummary: String?
  @State private var showDeleteConfirm = false

  private var dayOptions: [(days: Int, label: String)] {
    [
      (7, L10n.t("historyCleanup.range7Days")),
      (30, L10n.t("historyCleanup.range30Days")),
      (90, L10n.t("historyCleanup.range90Days")),
      (180, L10n.t("historyCleanup.range180Days")),
    ]
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      HStack {
        VStack(alignment: .leading, spacing: 3) {
          Text(L10n.t("historyCleanup.sheetTitle"))
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text(L10n.t("historyCleanup.localSqliteNotice"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
        Spacer()
        Button(L10n.t("botComposerRouting.close")) { dismiss() }
          .buttonStyle(.forgeGhost)
      }

      Divider().opacity(0.4)

      VStack(alignment: .leading, spacing: 14) {
        VStack(alignment: .leading, spacing: 6) {
          Text(L10n.t("historyCleanup.timeRangeLabel"))
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.secondary.color)
          HStack(spacing: 6) {
            ForEach(dayOptions, id: \.days) { opt in
              optionChip(
                title: opt.label,
                selected: olderThanDays == opt.days
              ) {
                olderThanDays = opt.days
              }
            }
          }
        }

        VStack(alignment: .leading, spacing: 6) {
          Text(L10n.t("historyCleanup.completedPolicyLabel"))
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.secondary.color)
          HStack(spacing: 6) {
            optionChip(
              title: L10n.t("historyCleanup.archiveRecommended"),
              selected: requirementAction == "archive"
            ) {
              requirementAction = "archive"
            }
            optionChip(
              title: L10n.t("historyCleanup.permanentDelete"),
              selected: requirementAction == "delete"
            ) {
              requirementAction = "delete"
            }
            optionChip(
              title: L10n.t("historyCleanup.keepUntouched"),
              selected: requirementAction == "none"
            ) {
              requirementAction = "none"
            }
          }
        }

        Toggle(L10n.t("historyCleanup.cleanExpiredRuns"), isOn: $pruneRuntimeHistory)
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.primary.color)

        Toggle(L10n.t("historyCleanup.vacuumSqlite"), isOn: $vacuumDatabase)
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.primary.color)
      }

      // Live preview card
      VStack(alignment: .leading, spacing: 8) {
        HStack {
          Text(L10n.t("historyCleanup.scanPreview", "\(olderThanDays)"))
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer()
          if loadingPreview {
            ProgressView().controlSize(.small)
          }
        }
        HStack(spacing: 16) {
          metricPill(
            label: requirementAction == "archive"
              ? L10n.t("historyCleanup.pendingArchive") : L10n.t("historyCleanup.matchedCompleted"),
            value: L10n.t(
              "extension.sdui.itemCount",
              "\(requirementAction == "archive" ? unarchivedCompleted : matchedRequirements)")
          )
          metricPill(
            label: L10n.t("historyCleanup.expiredRunHistory"),
            value: L10n.t("extension.sdui.itemCount", "\(matchedRuntimeRows)"))
          metricPill(
            label: L10n.t("historyCleanup.databaseSize"),
            value: ByteCountFormatter.string(fromByteCount: databaseBytes, countStyle: .file)
          )
        }
      }
      .padding(12)
      .background(
        RoundedRectangle(cornerRadius: 10).fill(theme.surfaces.controlSecondary.color)
      )

      if let errorMessage, !errorMessage.isEmpty {
        Text(errorMessage)
          .font(.system(size: 12))
          .foregroundStyle(theme.semantic.decision.color)
      }

      if let resultSummary, !resultSummary.isEmpty {
        Text(resultSummary)
          .font(.system(size: 12))
          .foregroundStyle(theme.semantic.delivered.color)
      }

      HStack {
        Button(L10n.t("historyCleanup.rescan")) {
          Task { await loadPreview() }
        }
        .buttonStyle(.forgeSecondary)
        .disabled(loadingPreview || applying)

        Spacer()

        Button(
          applying ? L10n.t("historyCleanup.cleaning") : L10n.t("historyCleanup.runCleanupNow"),
          action: handlePrimaryCleanupAction
        )
        .buttonStyle(requirementAction == "delete" ? .forgeDestructive : .forgePrimary)
        .disabled(applying || loadingPreview || !hasAnythingToClean)
      }
    }
    .padding(20)
    .frame(width: 520)
    .background(theme.surfaces.canvasOpaque.color)
    .task(id: olderThanDays) {
      await loadPreview()
    }
    .alert(L10n.t("historyCleanup.confirmPermanentDeleteTitle"), isPresented: $showDeleteConfirm) {
      Button(L10n.t("browser.tab.cancel"), role: .cancel) {}
      Button(L10n.t("historyCleanup.permanentDelete"), role: .destructive) {
        Task { await applyCleanup() }
      }
    } message: {
      Text(
        L10n.t(
          "historyCleanup.permanentDeleteWarning", "\(matchedRequirements)", "\(olderThanDays)"))
    }
  }

  private func handlePrimaryCleanupAction() {
    if requirementAction == "delete" && matchedRequirements > 0 {
      showDeleteConfirm = true
    } else {
      Task { await applyCleanup() }
    }
  }

  private var hasAnythingToClean: Bool {
    let reqCount =
      requirementAction == "archive"
      ? unarchivedCompleted : (requirementAction == "delete" ? matchedRequirements : 0)
    return reqCount > 0 || (pruneRuntimeHistory && matchedRuntimeRows > 0)
  }

  private func metricPill(label: String, value: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(label)
        .font(.system(size: 10.5))
        .foregroundStyle(theme.ink.tertiary.color)
      Text(value)
        .font(.system(size: 13, weight: .semibold, design: .monospaced))
        .foregroundStyle(theme.ink.primary.color)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func loadPreview() async {
    loadingPreview = true
    errorMessage = nil
    defer { loadingPreview = false }
    do {
      let raw = try await ForgeBridge.request(
        "history_cleanup_preview",
        ["olderThanDays": olderThanDays]
      )
      matchedRequirements = raw["matchedRequirements"] as? Int ?? 0
      unarchivedCompleted = raw["unarchivedCompletedRequirements"] as? Int ?? 0
      matchedRuntimeRows = raw["matchedRuntimeRows"] as? Int ?? 0
      databaseBytes = (raw["databaseBytes"] as? NSNumber)?.int64Value ?? 0
    } catch {
      errorMessage = L10n.t(
        "historyCleanup.scanFailed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
    }
  }

  private func applyCleanup() async {
    applying = true
    errorMessage = nil
    resultSummary = nil
    defer { applying = false }
    do {
      let raw = try await ForgeBridge.request(
        "history_cleanup_apply",
        [
          "olderThanDays": olderThanDays,
          "requirementAction": requirementAction,
          "pruneRuntimeHistory": pruneRuntimeHistory,
          "vacuumDatabase": vacuumDatabase,
        ]
      )
      let affectedReqs = raw["affectedRequirements"] as? Int ?? 0
      let deletedRuntime = raw["deletedRuntimeRows"] as? Int ?? 0
      let reclaimed = (raw["reclaimedBytes"] as? NSNumber)?.int64Value ?? 0
      let reclaimedStr = ByteCountFormatter.string(fromByteCount: reclaimed, countStyle: .file)
      let actionWord = Self.cleanupActionWord(for: requirementAction)
      resultSummary =
        L10n.t(
          "historyCleanup.cleanupComplete", "\(actionWord)", "\(affectedReqs)", "\(deletedRuntime)",
          "\(reclaimedStr)")
      await loadPreview()
      onCompleted()
    } catch {
      errorMessage = L10n.t(
        "historyCleanup.cleanupFailed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
    }
  }
  static func cleanupActionWord(
    for requirementAction: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> String {
    switch requirementAction {
    case "delete":
      return L10n.t("historyCleanup.delete", language: language)
    case "none":
      return L10n.t("historyCleanup.keepUntouched", language: language)
    default:
      return L10n.t("historyCleanup.archive", language: language)
    }
  }

  @ViewBuilder
  private func optionChip(title: String, selected: Bool, action: @escaping () -> Void) -> some View
  {
    if selected {
      Button(title, action: action)
        .buttonStyle(.forgePrimary(size: .sm))
    } else {
      Button(title, action: action)
        .buttonStyle(.forgeSecondary(size: .sm))
    }
  }

}
