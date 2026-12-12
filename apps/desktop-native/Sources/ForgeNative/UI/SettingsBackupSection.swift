import AppKit
import SwiftUI

private enum BackupExportModeOption: String, CaseIterable, Identifiable {
  case fullBackup = "full_backup"
  case designOnly = "design_only"
  var id: String { rawValue }
  var title: String {
    switch self {
    case .fullBackup: return "完整灾备包（含隔离数据）"
    case .designOnly: return "轻量迁移包（仅配置与设计）"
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
  @ObservedObject var model: NativeWorkspace
  let refreshToken: Int
  @Binding var isLoading: Bool
  @Environment(\.forgeTheme) private var theme

  @State private var backupDomains: [BackupDomainRowItem] = []
  @State private var selectedBackupDomains: Set<String> = ["extensions"]
  @State private var backupExportMode: BackupExportModeOption = .fullBackup
  @State private var backupRootPath: String?
  @State private var recentBackups: [RecentBackupRowItem] = []
  @State private var lastExportedBackupPath: String?
  @State private var restorePreview: BackupRestorePreviewState?
  @State private var backupBanner: (text: String, isError: Bool)?

  var body: some View {
    VStack(alignment: .leading, spacing: 24) {
      if let banner = backupBanner {
        HStack(spacing: 8) {
          Image(systemName: banner.isError ? "exclamationmark.triangle" : "checkmark.circle")
            .font(.system(size: 11.5))
            .foregroundStyle(
              banner.isError ? theme.semantic.decision.color : theme.semantic.delivered.color)
          Text(banner.text)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(3)
          Spacer()
          if let exportedPath = lastExportedBackupPath, !banner.isError {
            Button("在 Finder 中显示") {
              NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: exportedPath)])
            }
            .buttonStyle(.forgeGhost)
          }
          Button("关闭") { backupBanner = nil }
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
        "全局数据域概览",
        subtitle: "统一管理 Controller Home 下各数据域的本地存储、完整灾备与换机迁移。凭据密钥不随备份明文导出。"
      ) {
        if backupDomains.isEmpty {
          HStack(spacing: 8) {
            Text(isLoading ? "正在扫描数据域…" : "尚未加载数据域信息。")
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.secondary.color)
            Spacer()
            Button("刷新") {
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
                    Image(
                      systemName: !domain.supported
                        ? "minus.square"
                        : (selectedBackupDomains.contains(domain.id)
                          ? "checkmark.square.fill" : "square")
                    )
                    .font(.system(size: 13))
                    .foregroundStyle(
                      !domain.supported
                        ? theme.ink.tertiary.color
                        : (selectedBackupDomains.contains(domain.id)
                          ? theme.semantic.accent.color : theme.ink.secondary.color)
                    )
                  }
                  .buttonStyle(.plain)
                  .disabled(!domain.supported)

                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                      Text(domain.title)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(theme.ink.primary.color)
                      ForgeMetaBadge(
                        text: domain.supported ? "可备份与恢复" : "即将接入",
                        tone: domain.supported ? .positive : .neutral
                      )
                    }
                    Text(domain.description)
                      .font(.system(size: 11))
                      .foregroundStyle(theme.ink.secondary.color)
                      .lineLimit(2)
                  }

                  Spacer(minLength: 8)

                  VStack(alignment: .trailing, spacing: 2) {
                    Text("\(domain.itemCount) 项")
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
        "全局导出",
        subtitle: "导出带 SHA-256 校验清单的备份包；如需仅分享单个组件或子系统模板，请在「扩展」页面点击单品「导出蓝图」。",
        showTopDivider: true
      ) {
        VStack(alignment: .leading, spacing: 12) {
          ForgeSegmentedControl(
            options: BackupExportModeOption.allCases,
            selection: $backupExportMode,
            title: { $0.title }
          )

          HStack(spacing: 8) {
            Button(isLoading ? "导出中…" : "立即导出备份") {
              Task { await exportGlobalBackup() }
            }
            .buttonStyle(.forgePrimary)
            .disabled(isLoading || selectedBackupDomains.isEmpty)

            if let backupRootPath, !backupRootPath.isEmpty {
              Button("打开备份目录") {
                NSWorkspace.shared.open(URL(fileURLWithPath: backupRootPath))
              }
              .buttonStyle(.forgeSecondary)
            }

            Spacer()

            Button("刷新概览") {
              Task { await loadBackupSnapshot() }
            }
            .buttonStyle(.forgeGhost)
            .disabled(isLoading)
          }
        }
      }

      ForgeOpenSection(
        "安全恢复（Dry-Run 预检）",
        subtitle: "选择备份目录后先校验 SHA-256 与变更差异；确认恢复前会自动为当前数据创建一份恢复前快照。",
        showTopDivider: true
      ) {
        VStack(alignment: .leading, spacing: 12) {
          HStack(spacing: 8) {
            Button("选择备份目录预检") {
              chooseAndPreviewBackupRestore()
            }
            .buttonStyle(.forgeSecondary)
            .disabled(isLoading)

            if restorePreview != nil {
              Button("清除预检") {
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
                      "\(preview.mode == "design_only" ? "轻量迁移包" : "完整灾备包") · \(preview.createdAt)"
                    )
                    .font(.system(size: 11))
                    .foregroundStyle(theme.ink.secondary.color)
                  }
                  Spacer()
                  ForgeMetaBadge(
                    text: preview.valid ? "SHA-256 校验通过" : "校验失败",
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
                    Spacer()
                    Text(item.summary)
                      .font(.system(size: 11.5))
                      .foregroundStyle(theme.ink.secondary.color)
                  }
                }
              }
            }

            if !preview.errors.isEmpty {
              Text(preview.errors.joined(separator: "\n"))
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(theme.semantic.decision.color)
            }

            if preview.valid {
              HStack(spacing: 8) {
                Button(isLoading ? "恢复中…" : "确认恢复（自动创建恢复前快照）") {
                  Task { await applyGlobalBackupRestore(bundleDir: preview.bundleDir) }
                }
                .buttonStyle(.forgePrimary)
                .disabled(isLoading)
                Spacer()
              }
            }
          }
        }
      }

      if !recentBackups.isEmpty {
        ForgeOpenSection("最近本地备份", showTopDivider: true) {
          ForgeListContainer {
            ForEach(Array(recentBackups.enumerated()), id: \.element.id) { idx, item in
              ForgeListRow(showDivider: idx < recentBackups.count - 1, verticalPadding: 8) {
                HStack(spacing: 8) {
                  VStack(alignment: .leading, spacing: 2) {
                    Text(item.id)
                      .font(.system(size: 12, weight: .medium, design: .monospaced))
                      .foregroundStyle(theme.ink.primary.color)
                    Text(
                      "\(item.mode == "design_only" ? "轻量迁移包" : "完整灾备包") · \(item.createdAt)"
                    )
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.ink.tertiary.color)
                  }
                  Spacer()
                  Button("预检恢复") {
                    Task { await previewBackupRestore(bundleDir: item.bundleDir) }
                  }
                  .buttonStyle(.forgeGhost)
                  .disabled(isLoading)

                  Button("显示") {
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
          let title = row["title"] as? String
        else { return nil }
        return BackupDomainRowItem(
          id: id,
          title: title,
          description: row["description"] as? String ?? "",
          supported: row["supported"] as? Bool ?? false,
          itemCount: row["itemCount"] as? Int ?? 0,
          totalBytes: (row["totalBytes"] as? NSNumber)?.int64Value ?? 0,
          dataPath: row["dataPath"] as? String ?? "",
          includesSensitiveData: row["includesSensitiveData"] as? Bool ?? false
        )
      }
      backupDomains = parsedDomains
      let supportedIds = Set(parsedDomains.filter(\.supported).map(\.id))
      selectedBackupDomains = selectedBackupDomains.intersection(supportedIds)
      if selectedBackupDomains.isEmpty {
        selectedBackupDomains = supportedIds
      }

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
    } catch {
      backupBanner = ("加载备份概览失败：\(error.localizedDescription)", true)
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
        bundleDir.map { "全局备份已导出：\($0)" } ?? "全局备份导出完成",
        false
      )
      await loadBackupSnapshot()
    } catch {
      backupBanner = ("导出备份失败：\(error.localizedDescription)", true)
    }
  }

  private func chooseAndPreviewBackupRestore() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.prompt = "选择备份目录进行预检"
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
          let title = row["title"] as? String
        else { return nil }
        return BackupRestoreDomainPreviewItem(
          id: domain,
          title: title,
          supported: row["supported"] as? Bool ?? false,
          itemCount: row["itemCount"] as? Int ?? 0,
          willAddCount: row["willAddCount"] as? Int ?? 0,
          willOverwriteCount: row["willOverwriteCount"] as? Int ?? 0,
          summary: row["summary"] as? String ?? ""
        )
      }
      restorePreview = BackupRestorePreviewState(
        bundleDir: bundleDir,
        backupId: raw["backupId"] as? String ?? URL(fileURLWithPath: bundleDir).lastPathComponent,
        sourceKind: raw["sourceKind"] as? String ?? "global_manifest",
        mode: raw["mode"] as? String ?? "full_backup",
        createdAt: raw["createdAt"] as? String ?? "",
        valid: raw["valid"] as? Bool ?? false,
        errors: raw["errors"] as? [String] ?? [],
        domains: items
      )
    } catch {
      restorePreview = nil
      backupBanner = ("预检失败：\(error.localizedDescription)", true)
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
      var message = "安全恢复完成"
      if let snapshotDir, !snapshotDir.isEmpty {
        message += "（已自动备份恢复前快照：\(URL(fileURLWithPath: snapshotDir).lastPathComponent)）"
      }
      if !pending.isEmpty {
        message += "；以下高阶扩展重启后生效：\(pending.joined(separator: ", "))"
      }
      backupBanner = (message, false)
      restorePreview = nil
      await model.refreshExtensionCatalog()
      await loadBackupSnapshot()
    } catch {
      backupBanner = ("执行恢复失败：\(error.localizedDescription)", true)
    }
  }
}
