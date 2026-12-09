import ForgeExtensionHost
import SwiftUI

enum ForgePluginsHubMode: String, CaseIterable, Identifiable, Hashable {
  case plugins = "插件与能力"
  case components = "组件库"
  case subsystems = "子系统"
  var id: String { rawValue }
}

/// Thin shell view connecting ForgeBridge (`ext_catalog` / `ext_mutate_def` / `ext_backup`)
/// to `ForgeExtensionHost` without coupling `ForgeNative` to individual extension internals.
struct ForgeExtensionsHubPane: View {
  @ObservedObject var model: NativeWorkspace
  let filterKind: ForgeExtensionKind
  @State private var coordinator = ForgeExtensionHostCoordinator()
  @State private var selectedSubsystemID: String?
  @State private var loading = false
  @State private var statusMessage: String?
  @Environment(\.forgeTheme) private var theme

  private var filteredEntries: [ForgeExtensionRegistryEntry] {
    coordinator.entries.filter { $0.kind == filterKind }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        Text(filterKind == .component ? "Bot 展示组件库" : "内嵌子系统工作区")
          .font(.system(size: 13, weight: .semibold))
        Spacer()
        if let statusMessage {
          Text(statusMessage)
            .font(.system(size: 11))
            .foregroundStyle(.secondary)
            .lineLimit(1)
        }
        Button("导出全量备份") {
          Task { await exportBackup(mode: "full_backup") }
        }
        .buttonStyle(.forgeSecondary)
        .disabled(loading)

        Button("刷新") {
          Task { await loadCatalog() }
        }
        .buttonStyle(.forgeSecondary)
        .disabled(loading)
      }

      if filterKind == .subsystem,
        let selectedID = selectedSubsystemID,
        let manifest = coordinator.subsystemsByID[selectedID]
      {
        HStack {
          Button("← 返回子系统列表") {
            selectedSubsystemID = nil
          }
          .buttonStyle(.plain)
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.semantic.accent.color)
          Spacer()
        }
        ForgeSubsystemWorkspaceView(
          subsystem: manifest,
          pendingRestart: coordinator.pendingRestartIDs.contains(manifest.id),
          htmlEntryContent: nil,
          onAskAgentModify: { id in
            openInBotDraft("请调整子系统 `\(id)` 的功能或视图设计（保留现有 SQLite 历史数据，走增量迁移）：")
          },
          onExportBackup: { _ in
            Task { await exportBackup(mode: "full_backup") }
          }
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else if filteredEntries.isEmpty {
        VStack(alignment: .leading, spacing: 8) {
          Text(filterKind == .component ? "暂无已保存的展示组件" : "暂无已安装的内嵌子系统")
            .font(.system(size: 13, weight: .medium))
          Text(
            filterKind == .component
              ? "在对话中让 Bot 生成 Mermaid 图或结构化卡片后，点击「加入组件库」即可固定复用。"
              : "可直接让 Bot 创建子系统（例如投资管理子系统），数据独立保存在 Controller Home 并支持导出备份。"
          )
          .font(.system(size: 11.5))
          .foregroundStyle(.secondary)
          Button(filterKind == .component ? "让 Bot 设计一个邮件汇总组件" : "让 Bot 创建投资管理子系统") {
            openInBotDraft(
              filterKind == .component
                ? "帮我设计一个用于邮件汇总展示的组件，并保存到组件库（支持后续调整样式）。"
                : "帮我创建一个投资管理子系统（支持记录持仓、查询过去三个月投资汇总，并挂载到主工作区）。"
            )
          }
          .buttonStyle(.forgeSecondary)
        }
        .padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      } else {
        ScrollView {
          VStack(spacing: 8) {
            ForEach(filteredEntries) { entry in
              HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                  HStack(spacing: 6) {
                    Text(entry.title)
                      .font(.system(size: 13, weight: .semibold))
                    Text("v\(entry.activeVersion)")
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(.secondary)
                    if entry.pendingRestart {
                      Text("待重启生效")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(.orange)
                    }
                  }
                  Text(entry.id)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.secondary)
                }
                Spacer()
                if filterKind == .subsystem {
                  Button("打开主工作区") {
                    selectedSubsystemID = entry.id
                  }
                  .buttonStyle(.forgeSecondary)
                }
                Button(entry.enabled ? "已启用" : "已停用") {
                  Task { await toggleEnabled(entry) }
                }
                .buttonStyle(.forgeSecondary)
              }
              .padding(12)
              .background(Color.white.opacity(0.04), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
          }
        }
      }
    }
    .padding(16)
    .task { await loadCatalog() }
  }

  private func openInBotDraft(_ prompt: String) {
    model.draft = prompt
    NotificationCenter.default.post(
      name: .forgeNavigateDestination,
      object: DetaillessDestination.bot
    )
  }

  private func loadCatalog() async {
    loading = true
    defer { loading = false }
    do {
      let raw = try await ForgeBridge.request("ext_catalog", [:])
      let data = try JSONSerialization.data(withJSONObject: raw)
      struct CatalogResponse: Decodable {
        let entries: [ForgeExtensionRegistryEntry]?
        let components: [ForgeComponentManifest]?
        let subsystems: [ForgeSubsystemManifest]?
      }
      let decoded = try JSONDecoder().decode(CatalogResponse.self, from: data)
      coordinator.applyCatalog(
        entries: decoded.entries ?? [],
        components: decoded.components ?? [],
        subsystems: decoded.subsystems ?? []
      )
      statusMessage = nil
    } catch {
      statusMessage = "加载失败：\(error.localizedDescription)"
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
      statusMessage = "状态切换失败：\(error.localizedDescription)"
    }
  }

  private func exportBackup(mode: String) async {
    loading = true
    defer { loading = false }
    do {
      let raw = try await ForgeBridge.request(
        "ext_backup",
        ["action": "export_backup", "mode": mode]
      )
      if let path = raw["bundleDir"] as? String {
        statusMessage = "已导出备份：\(URL(fileURLWithPath: path).lastPathComponent)"
      } else {
        statusMessage = "备份导出完成"
      }
    } catch {
      statusMessage = "备份失败：\(error.localizedDescription)"
    }
  }
}
