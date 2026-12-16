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

  private let dayOptions: [(days: Int, label: String)] = [
    (7, "7 天前"),
    (30, "30 天前"),
    (90, "90 天前"),
    (180, "180 天前"),
  ]

  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      HStack {
        VStack(alignment: .leading, spacing: 3) {
          Text("一键清理历史数据")
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text("直接针对本地 SQLite 数据库清理已完成需求与过期运行记录，不依赖 MCP 服务。")
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
        Spacer()
        Button("关闭") { dismiss() }
          .buttonStyle(.forgeGhost)
      }

      Divider().opacity(0.4)

      VStack(alignment: .leading, spacing: 14) {
        VStack(alignment: .leading, spacing: 6) {
          Text("清理时间范围")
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
          Text("已完成 / 已取消需求处理方式")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.secondary.color)
          HStack(spacing: 6) {
            optionChip(
              title: "归档（推荐，可随时恢复）",
              selected: requirementAction == "archive"
            ) {
              requirementAction = "archive"
            }
            optionChip(
              title: "永久删除",
              selected: requirementAction == "delete"
            ) {
              requirementAction = "delete"
            }
            optionChip(
              title: "暂不处理",
              selected: requirementAction == "none"
            ) {
              requirementAction = "none"
            }
          }
        }

        Toggle("同时清理过期运行历史（进程句柄、执行会话、交互目标缓存）", isOn: $pruneRuntimeHistory)
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.primary.color)

        Toggle("清理后执行 SQLite 压缩（WAL Checkpoint + VACUUM 释放磁盘空间）", isOn: $vacuumDatabase)
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.primary.color)
      }

      // Live preview card
      VStack(alignment: .leading, spacing: 8) {
        HStack {
          Text("扫描预览（\(olderThanDays) 天前）")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer()
          if loadingPreview {
            ProgressView().controlSize(.small)
          }
        }
        HStack(spacing: 16) {
          metricPill(
            label: requirementAction == "archive" ? "待归档已完成需求" : "匹配已完成需求",
            value: "\(requirementAction == "archive" ? unarchivedCompleted : matchedRequirements) 条"
          )
          metricPill(label: "过期运行历史记录", value: "\(matchedRuntimeRows) 条")
          metricPill(
            label: "当前数据库体积",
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
        Button("重新扫描") {
          Task { await loadPreview() }
        }
        .buttonStyle(.forgeSecondary)
        .disabled(loadingPreview || applying)

        Spacer()

        Button(applying ? "清理中…" : "立即执行清理") {
          if requirementAction == "delete" && matchedRequirements > 0 {
            showDeleteConfirm = true
          } else {
            Task { await applyCleanup() }
          }
        }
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
    .alert("确认永久删除已完成需求？", isPresented: $showDeleteConfirm) {
      Button("取消", role: .cancel) {}
      Button("永久删除", role: .destructive) {
        Task { await applyCleanup() }
      }
    } message: {
      Text("将永久删除 \(matchedRequirements) 条 \(olderThanDays) 天前的已完成/已取消需求及其修订历史，此操作不可恢复。")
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
      errorMessage = "扫描失败：\(error.localizedDescription)"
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
      let actionWord = requirementAction == "delete" ? "删除" : "归档"
      resultSummary =
        "清理完成：已\(actionWord) \(affectedReqs) 条已完成需求，清理 \(deletedRuntime) 条过期运行记录，释放 \(reclaimedStr) 空间。"
      await loadPreview()
      onCompleted()
    } catch {
      errorMessage = "清理失败：\(error.localizedDescription)"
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
