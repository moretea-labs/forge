import AppKit
import SwiftUI

enum BackupExportModeOption: String, CaseIterable, Identifiable {
  case fullBackup = "full_backup"
  case designOnly = "design_only"
  var id: String { rawValue }
  var title: String {
    switch self {
    case .fullBackup: return L10n.t("settings.backup.fullDisasterBundleWithIsolated")
    case .designOnly: return L10n.t("settings.backup.lightMigrationBundleDesc")
    }
  }
}

struct BackupDomainRowItem: Identifiable {
  let id: String
  let title: String
  let description: String
  let supported: Bool
  let itemCount: Int
  let totalBytes: Int64
  let dataPath: String
  let includesSensitiveData: Bool
}

struct RecentBackupRowItem: Identifiable {
  let id: String
  let bundleDir: String
  let mode: String
  let createdAt: String
  let domains: [String]
}

struct BackupRestoreDomainPreviewItem: Identifiable {
  let id: String
  let title: String
  let supported: Bool
  let itemCount: Int
  let willAddCount: Int
  let willOverwriteCount: Int
  let summary: String
}

struct BackupRestorePreviewState {
  let bundleDir: String
  let backupId: String
  let sourceKind: String
  let mode: String
  let createdAt: String
  let valid: Bool
  let errors: [String]
  let domains: [BackupRestoreDomainPreviewItem]
}

struct SettingsBackupRestorePreviewView: View {
  let preview: BackupRestorePreviewState
  let isLoading: Bool
  let onRequestRestore: (BackupRestorePreviewState) -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      ForgeListContainer {
      ForgeListRow(showDivider: true, verticalPadding: 9) {
        HStack(spacing: 8) {
          VStack(alignment: .leading, spacing: 2) {
            Text(preview.backupId)
              .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
              .foregroundStyle(theme.ink.primary.color)
            Text(
              "\(preview.mode == "design_only" ? L10n.t("settings.backup.lightMigrationBundle") : L10n.t("settings.backup.fullDisasterBundle")) · \(preview.createdAt)"
            )
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
          }
          Spacer()
          ForgeMetaBadge(
            text: preview.valid ? L10n.t("settings.backup.sha256Passed") : L10n.t("settings.backup.verificationFailed"),
            tone: preview.valid ? .positive : .caution,
            showDot: true
          )
        }
      }

      ForEach(Array(preview.domains.enumerated()), id: \.element.id) { idx, item in
        ForgeListRow(showDivider: idx < preview.domains.count - 1, verticalPadding: 8) {
          HStack(spacing: 8) {
            Text(item.title)
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
            if item.willAddCount > 0 {
              ForgeMetaBadge(text: "+\(item.willAddCount)", tone: .neutral)
            }
            if item.willOverwriteCount > 0 {
              ForgeMetaBadge(
                text: L10n.t("settings.backup.overwriteBadge", "\(item.willOverwriteCount)"),
                tone: .caution
              )
            }
            Spacer()
            Text(item.summary)
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
          }
        }
      }
    }

    let previewErrors = SettingsBackupSection.presentablePreviewErrors(preview.errors)
    if !previewErrors.isEmpty {
      Text(previewErrors.joined(separator: "\n"))
        .font(.system(size: 11.5))
        .foregroundStyle(theme.semantic.decision.color)
    }

    if preview.valid {
      let overwriteTotal = SettingsBackupSection.totalOverwriteCount(in: preview.domains)
      HStack(spacing: 8) {
        Button(isLoading ? L10n.t("settings.backup.restoring") : L10n.t("settings.backup.confirmRestoreWithSnapshot")) {
          onRequestRestore(preview)
        }
        .buttonStyle(.forgePrimary)
        .disabled(isLoading)
        if overwriteTotal > 0 {
          Text(L10n.t("settings.backup.overwriteWarningSummary", "\(overwriteTotal)"))
          .font(.system(size: 11))
          .foregroundStyle(theme.semantic.decision.color)
        }
        Spacer()
      }
    }
    }
  }
}

struct SettingsBackupRecentListView: View {
  let recentBackups: [RecentBackupRowItem]
  let isLoading: Bool
  let onPreflight: (String) -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    ForgeOpenSection(L10n.t("settings.backup.recentLocalBackups"), showTopDivider: true) {
      ForgeListContainer {
        ForEach(Array(recentBackups.enumerated()), id: \.element.id) { idx, item in
          ForgeListRow(showDivider: idx < recentBackups.count - 1, verticalPadding: 8) {
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                Text(item.id)
                  .font(.system(size: 12, weight: .medium, design: .monospaced))
                  .foregroundStyle(theme.ink.primary.color)
                Text(
                  "\(item.mode == "design_only" ? L10n.t("settings.backup.lightMigrationBundle") : L10n.t("settings.backup.fullDisasterBundle")) · \(item.createdAt)"
                )
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
              }
              Spacer()
              Button(L10n.t("settings.backup.preflightRestore")) {
                onPreflight(item.bundleDir)
              }
              .buttonStyle(.forgeGhost)
              .disabled(isLoading)

              Button(L10n.t("browser.downloads.reveal")) {
                NSWorkspace.shared.activateFileViewerSelecting([
                  URL(fileURLWithPath: item.bundleDir)
                ])
              }
              .buttonStyle(.forgeGhost)
            }
          }
        }
      }
    }
  }
}

extension SettingsBackupSection {
  static func presentablePreviewErrors(
    _ errors: [String],
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> [String] {
    var seen = Set<String>()
    var results: [String] = []
    for raw in errors {
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { continue }
      let localized = ForgeBridgeErrorLocalizer.contextualNotice(
        trimmed,
        fallbackKey: "settings.backup.verificationFailed",
        language: language
      ).message
      if seen.insert(localized).inserted {
        results.append(localized)
      }
    }
    return results
  }

  static func localizedDomainTitle(id: String, fallback: String) -> String {
    let key = "settings.backup.domain.\(id).title"
    let localized = L10n.t(key)
    return localized == key ? fallback : localized
  }

  static func localizedDomainDescription(id: String, fallback: String) -> String {
    let key = "settings.backup.domain.\(id).description"
    let localized = L10n.t(key)
    return localized == key ? fallback : localized
  }

  static func resolveSelectedBackupDomains(
    current: Set<String>,
    supported: Set<String>,
    hasInitialized: Bool
  ) -> (selection: Set<String>, hasInitialized: Bool) {
    if !hasInitialized {
      return (supported, true)
    }
    return (current.intersection(supported), true)
  }

  static func totalAddCount(in domains: [BackupRestoreDomainPreviewItem]) -> Int {
    domains.reduce(0) { $0 + max(0, $1.willAddCount) }
  }

  static func totalOverwriteCount(in domains: [BackupRestoreDomainPreviewItem]) -> Int {
    domains.reduce(0) { $0 + max(0, $1.willOverwriteCount) }
  }

  static func requiresOverwriteConfirmation(
    in domains: [BackupRestoreDomainPreviewItem]
  ) -> Bool {
    totalOverwriteCount(in: domains) > 0
  }

  static func requiresOverwriteConfirmation(overwriteCounts: [Int]) -> Bool {
    overwriteCounts.reduce(0) { $0 + max(0, $1) } > 0
  }
}
