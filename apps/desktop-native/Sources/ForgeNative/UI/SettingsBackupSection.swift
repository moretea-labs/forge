import AppKit
import SwiftUI

private enum BackupExportModeOption: String, CaseIterable, Identifiable {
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

private struct BackupDomainRowItem: Identifiable {
  let id: String
  let title: String
  let description: String
  let supported: Bool
  let itemCount: Int
  let totalBytes: Int64
  let dataPath: String
  let includesSensitiveData: Bool
}

private struct RecentBackupRowItem: Identifiable {
  let id: String
  let bundleDir: String
  let mode: String
  let createdAt: String
  let domains: [String]
}

private struct BackupRestoreDomainPreviewItem: Identifiable {
  let id: String
  let title: String
  let supported: Bool
  let itemCount: Int
  let willAddCount: Int
  let willOverwriteCount: Int
  let summary: String
}

private struct BackupRestorePreviewState {
  let bundleDir: String
  let backupId: String
  let sourceKind: String
  let mode: String
  let createdAt: String
  let valid: Bool
  let errors: [String]
  let domains: [BackupRestoreDomainPreviewItem]
}

/// Global data domain inventory, backup export, and dry-run restore preview (#649 C06).
struct SettingsBackupSection: View {
  let model: NativeWorkspace
  let refreshToken: Int
  @Binding var isLoading: Bool
  @Environment(\.forgeTheme) private var theme

  @State private var backupDomains: [BackupDomainRowItem] = []
  @State private var selectedBackupDomains: Set<String> = []
  @State private var hasInitializedBackupDomains = false
  @State private var backupExportMode: BackupExportModeOption = .fullBackup
  @State private var backupRootPath: String?
  @State private var recentBackups: [RecentBackupRowItem] = []
  @State private var lastExportedBackupPath: String?
  @State private var restorePreview: BackupRestorePreviewState?
  @State private var pendingRestoreConfirmation: BackupRestorePreviewState?
  @State private var backupBanner: (text: String, isError: Bool)?

  var body: some View {
    VStack(alignment: .leading, spacing: 24) {
      if let banner = backupBanner {
        HStack(spacing: 8) {
          ForgeIcon(
            banner.isError ? .alertTriangle : .checkCircle,
            size: 11.5
          )
          .foregroundStyle(
            banner.isError ? theme.semantic.decision.color : theme.semantic.delivered.color)
          Text(banner.text)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(3)
          Spacer()
          if let exportedPath = lastExportedBackupPath, !banner.isError {
            Button(L10n.t("projectAction.revealInFinder")) {
              NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: exportedPath)])
            }
            .buttonStyle(.forgeGhost)
          }
          Button(L10n.t("botComposerRouting.close")) { backupBanner = nil }
            .buttonStyle(.forgeGhost)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        )
      }

      ForgeOpenSection(
        L10n.t("settings.backup.dataDomainsOverview"),
        subtitle: L10n.t("settings.backup.sectionSubtitle")
      ) {
        if backupDomains.isEmpty {
          HStack(spacing: 8) {
            Text(isLoading ? L10n.t("settings.backup.scanningDomains") : L10n.t("settings.backup.domainsNotLoaded"))
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.secondary.color)
            Spacer()
            Button(L10n.t("common.refresh")) {
              Task { await loadBackupSnapshot() }
            }
            .buttonStyle(.forgeSecondary)
            .disabled(isLoading)
          }
        } else {
          ForgeListContainer {
            ForEach(Array(backupDomains.enumerated()), id: \.element.id) { idx, domain in
              ForgeListRow(showDivider: idx < backupDomains.count - 1, verticalPadding: 9) {
                HStack(spacing: 10) {
                  Button {
                    guard domain.supported else { return }
                    if selectedBackupDomains.contains(domain.id) {
                      selectedBackupDomains.remove(domain.id)
                    } else {
                      selectedBackupDomains.insert(domain.id)
                    }
                  } label: {
                    ForgeIcon(
                      systemName: !domain.supported
                        ? "minus.square"
                        : (selectedBackupDomains.contains(domain.id)
                          ? "checkmark.square.fill" : "square"),
                      size: 13
                    )
                    .foregroundStyle(
                      !domain.supported
                        ? theme.ink.tertiary.color
                        : (selectedBackupDomains.contains(domain.id)
                          ? theme.semantic.accent.color : theme.ink.secondary.color)
                    )
                  }
                  .buttonStyle(.plain)
                  .disabled(!domain.supported)
                  .accessibilityLabel(domain.title)

                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                      Text(domain.title)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(theme.ink.primary.color)
                      if !domain.supported {
                        ForgeMetaBadge(
                          text: L10n.t("settings.backup.comingSoon"),
                          tone: .neutral
                        )
                      }
                    }
                    Text(domain.description)
                      .font(.system(size: 11))
                      .foregroundStyle(theme.ink.secondary.color)
                      .lineLimit(2)
                  }

                  Spacer(minLength: 8)

                  VStack(alignment: .trailing, spacing: 2) {
                    Text(L10n.t("settings.backup.itemCount", "\(domain.itemCount)"))
                      .font(.system(size: 11.5, weight: .medium).monospacedDigit())
                      .foregroundStyle(theme.ink.primary.color)
                    Text(
                      ByteCountFormatter.string(
                        fromByteCount: domain.totalBytes, countStyle: .file)
                    )
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                  }
                }
              }
            }
          }
        }
      }

      ForgeOpenSection(
        L10n.t("settings.backup.globalExport"),
        subtitle: L10n.t("settings.backup.exportDescription"),
        showTopDivider: true
      ) {
        VStack(alignment: .leading, spacing: 12) {
          ForgeSegmentedControl(
            options: BackupExportModeOption.allCases,
            selection: $backupExportMode,
            title: { $0.title }
          )

          HStack(spacing: 8) {
            Button(isLoading ? L10n.t("settings.backup.exporting") : L10n.t("settings.backup.exportNow")) {
              Task { await exportGlobalBackup() }
            }
            .buttonStyle(.forgePrimary)
            .disabled(isLoading || selectedBackupDomains.isEmpty)

            if let backupRootPath, !backupRootPath.isEmpty {
              Button(L10n.t("settings.backup.openBackupFolder")) {
                NSWorkspace.shared.open(URL(fileURLWithPath: backupRootPath))
              }
              .buttonStyle(.forgeSecondary)
            }

            Spacer()

            Button(L10n.t("settings.backup.refreshOverview")) {
              Task { await loadBackupSnapshot() }
            }
            .buttonStyle(.forgeGhost)
            .disabled(isLoading)
          }
        }
      }

      ForgeOpenSection(
        L10n.t("settings.backup.safeRestoreDryRun"),
        subtitle: L10n.t("settings.backup.preflightDescription"),
        showTopDivider: true
      ) {
        VStack(alignment: .leading, spacing: 12) {
          HStack(spacing: 8) {
            Button(L10n.t("settings.backup.selectFolderPreflightShort")) {
              chooseAndPreviewBackupRestore()
            }
            .buttonStyle(.forgeSecondary)
            .disabled(isLoading)

            if restorePreview != nil {
              Button(L10n.t("settings.backup.clearPreflight")) {
                restorePreview = nil
              }
              .buttonStyle(.forgeGhost)
            }
            Spacer()
          }

          if let preview = restorePreview {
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
                        text: L10n.currentLanguage == .en
                          ? "Overwrite \(item.willOverwriteCount)"
                          : "覆盖 \(item.willOverwriteCount)",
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

            let previewErrors = Self.presentablePreviewErrors(preview.errors)
            if !previewErrors.isEmpty {
              Text(previewErrors.joined(separator: "\n"))
                .font(.system(size: 11.5))
                .foregroundStyle(theme.semantic.decision.color)
            }

            if preview.valid {
              let overwriteTotal = Self.totalOverwriteCount(in: preview.domains)
              HStack(spacing: 8) {
                Button(isLoading ? L10n.t("settings.backup.restoring") : L10n.t("settings.backup.confirmRestoreWithSnapshot")) {
                  if Self.requiresOverwriteConfirmation(in: preview.domains) {
                    pendingRestoreConfirmation = preview
                  } else {
                    Task { await applyGlobalBackupRestore(bundleDir: preview.bundleDir) }
                  }
                }
                .buttonStyle(.forgePrimary)
                .disabled(isLoading)
                if overwriteTotal > 0 {
                  Text(
                    L10n.currentLanguage == .en
                      ? "\(overwriteTotal) existing item(s) will be overwritten"
                      : "将覆盖 \(overwriteTotal) 项现有数据"
                  )
                  .font(.system(size: 11))
                  .foregroundStyle(theme.semantic.decision.color)
                }
                Spacer()
              }
            }
          }
        }
      }

      if !recentBackups.isEmpty {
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
                    Task { await previewBackupRestore(bundleDir: item.bundleDir) }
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
    .task(id: refreshToken) {
      await loadBackupSnapshot()
    }
    .alert(
      L10n.currentLanguage == .en ? "Confirm Backup Restore Overwrite" : "确认覆盖恢复备份",
      isPresented: Binding(
        get: { pendingRestoreConfirmation != nil },
        set: { if !$0 { pendingRestoreConfirmation = nil } }
      ),
      presenting: pendingRestoreConfirmation
    ) { preview in
      Button(L10n.t("browser.tab.cancel"), role: .cancel) {
        pendingRestoreConfirmation = nil
      }
      Button(L10n.t("settings.backup.confirmRestoreWithSnapshot"), role: .destructive) {
        pendingRestoreConfirmation = nil
        Task { await applyGlobalBackupRestore(bundleDir: preview.bundleDir) }
      }
    } message: { preview in
      let overwriteCount = Self.totalOverwriteCount(in: preview.domains)
      let addCount = Self.totalAddCount(in: preview.domains)
      Text(
        L10n.currentLanguage == .en
          ? "Restoring \(preview.backupId) will overwrite \(overwriteCount) existing item(s) and add \(addCount) item(s). A pre-restore snapshot will be created automatically."
          : "恢复 \(preview.backupId) 将覆盖 \(overwriteCount) 项现有数据并新增 \(addCount) 项数据。系统会自动创建恢复前快照。"
      )
    }
  }

  private func loadBackupSnapshot() async {
    isLoading = true
    defer { isLoading = false }
    do {
      let raw = try await ForgeBridge.request("global_backup", ["action": "inspect"])
      backupRootPath = raw["backupsRoot"] as? String
      let domainRows = raw["domains"] as? [[String: Any]] ?? []
      let parsedDomains = domainRows.compactMap { row -> BackupDomainRowItem? in
        guard let id = row["id"] as? String,
          let rawTitle = row["title"] as? String
        else { return nil }
        let rawDesc = row["description"] as? String ?? ""
        return BackupDomainRowItem(
          id: id,
          title: Self.localizedDomainTitle(id: id, fallback: rawTitle),
          description: Self.localizedDomainDescription(id: id, fallback: rawDesc),
          supported: row["supported"] as? Bool ?? false,
          itemCount: row["itemCount"] as? Int ?? 0,
          totalBytes: (row["totalBytes"] as? NSNumber)?.int64Value ?? 0,
          dataPath: row["dataPath"] as? String ?? "",
          includesSensitiveData: row["includesSensitiveData"] as? Bool ?? false
        )
      }
      backupDomains = parsedDomains
      let supportedIds = Set(parsedDomains.filter(\.supported).map(\.id))
      let resolved = Self.resolveSelectedBackupDomains(
        current: selectedBackupDomains,
        supported: supportedIds,
        hasInitialized: hasInitializedBackupDomains
      )
      selectedBackupDomains = resolved.selection
      hasInitializedBackupDomains = resolved.hasInitialized

      let recentRows = raw["recentBackups"] as? [[String: Any]] ?? []
      recentBackups = recentRows.compactMap { row in
        guard let id = row["backupId"] as? String,
          let bundleDir = row["bundleDir"] as? String
        else { return nil }
        return RecentBackupRowItem(
          id: id,
          bundleDir: bundleDir,
          mode: row["mode"] as? String ?? "full_backup",
          createdAt: row["createdAt"] as? String ?? "",
          domains: row["domains"] as? [String] ?? []
        )
      }
      if backupBanner?.isError == true {
        backupBanner = nil
      }
    } catch is CancellationError {
      return
    } catch {
      if Task.isCancelled { return }
      backupBanner = (
        L10n.t(
          "settings.backup.loadOverviewFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        ),
        true
      )
    }
  }

  private func exportGlobalBackup() async {
    isLoading = true
    defer { isLoading = false }
    do {
      let raw = try await ForgeBridge.request(
        "global_backup",
        [
          "action": "export",
          "mode": backupExportMode.rawValue,
          "domains": Array(selectedBackupDomains).sorted(),
        ]
      )
      let bundleDir = raw["bundleDir"] as? String
      lastExportedBackupPath = bundleDir
      backupBanner = (
        bundleDir.map { L10n.t("settings.backup.globalExportedPath", "\($0)") } ?? L10n.t("settings.backup.globalExportComplete"),
        false
      )
      await loadBackupSnapshot()
    } catch is CancellationError {
      return
    } catch {
      if Task.isCancelled { return }
      backupBanner = (
        L10n.t(
          "settings.backup.exportFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        ),
        true
      )
    }
  }

  private func chooseAndPreviewBackupRestore() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.prompt = L10n.t("settings.backup.selectFolderToPreflight")
    guard panel.runModal() == .OK, let url = panel.url else { return }
    Task { await previewBackupRestore(bundleDir: url.path) }
  }

  private func previewBackupRestore(bundleDir: String) async {
    isLoading = true
    defer { isLoading = false }
    do {
      let raw = try await ForgeBridge.request(
        "global_backup",
        ["action": "preview_restore", "bundleDir": bundleDir]
      )
      let domainRows = raw["domains"] as? [[String: Any]] ?? []
      let items = domainRows.compactMap { row -> BackupRestoreDomainPreviewItem? in
        guard let domain = row["domain"] as? String,
          let rawTitle = row["title"] as? String
        else { return nil }
        return BackupRestoreDomainPreviewItem(
          id: domain,
          title: Self.localizedDomainTitle(id: domain, fallback: rawTitle),
          supported: row["supported"] as? Bool ?? false,
          itemCount: row["itemCount"] as? Int ?? 0,
          willAddCount: row["willAddCount"] as? Int ?? 0,
          willOverwriteCount: row["willOverwriteCount"] as? Int ?? 0,
          summary: row["summary"] as? String ?? ""
        )
      }
      let preview = BackupRestorePreviewState(
        bundleDir: bundleDir,
        backupId: raw["backupId"] as? String ?? URL(fileURLWithPath: bundleDir).lastPathComponent,
        sourceKind: raw["sourceKind"] as? String ?? "global_manifest",
        mode: raw["mode"] as? String ?? "full_backup",
        createdAt: raw["createdAt"] as? String ?? "",
        valid: raw["valid"] as? Bool ?? false,
        errors: raw["errors"] as? [String] ?? [],
        domains: items
      )
      restorePreview = preview
      if preview.valid, backupBanner?.isError == true {
        backupBanner = nil
      }
    } catch is CancellationError {
      return
    } catch {
      if Task.isCancelled { return }
      restorePreview = nil
      backupBanner = (
        L10n.t(
          "settings.backup.preflightFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        ),
        true
      )
    }
  }

  private func applyGlobalBackupRestore(bundleDir: String) async {
    isLoading = true
    defer { isLoading = false }
    do {
      let raw = try await ForgeBridge.request(
        "global_backup",
        ["action": "restore", "bundleDir": bundleDir]
      )
      let pending = raw["pendingRestartIds"] as? [String] ?? []
      let snapshotDir = raw["preRestoreSnapshotDir"] as? String
      var message = L10n.t("settings.backup.safeRestoreComplete")
      if let snapshotDir, !snapshotDir.isEmpty {
        message += L10n.t("settings.backup.preRestoreSnapshotSuffix", "\(URL(fileURLWithPath: snapshotDir).lastPathComponent)")
      }
      if !pending.isEmpty {
        message += L10n.t("settings.backup.advancedExtensionsRestartSuffix", "\(pending.joined(separator: ", "))")
      }
      backupBanner = (message, false)
      restorePreview = nil
      await model.refreshExtensionCatalog()
      await model.loadLocalVaultState()
      await model.loadBrokeredCredentials()
      await model.refreshProjects()
      await loadBackupSnapshot()
    } catch is CancellationError {
      return
    } catch {
      if Task.isCancelled { return }
      backupBanner = (
        L10n.t(
          "settings.backup.restoreFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        ),
        true
      )
    }
  }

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

  private static func localizedDomainTitle(id: String, fallback: String) -> String {
    let key = "settings.backup.domain.\(id).title"
    let localized = L10n.t(key)
    return localized == key ? fallback : localized
  }

  private static func localizedDomainDescription(id: String, fallback: String) -> String {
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

  private static func totalAddCount(in domains: [BackupRestoreDomainPreviewItem]) -> Int {
    domains.reduce(0) { $0 + max(0, $1.willAddCount) }
  }

  private static func totalOverwriteCount(in domains: [BackupRestoreDomainPreviewItem]) -> Int {
    domains.reduce(0) { $0 + max(0, $1.willOverwriteCount) }
  }

  private static func requiresOverwriteConfirmation(
    in domains: [BackupRestoreDomainPreviewItem]
  ) -> Bool {
    totalOverwriteCount(in: domains) > 0
  }

  static func requiresOverwriteConfirmation(overwriteCounts: [Int]) -> Bool {
    overwriteCounts.reduce(0) { $0 + max(0, $1) } > 0
  }
}
