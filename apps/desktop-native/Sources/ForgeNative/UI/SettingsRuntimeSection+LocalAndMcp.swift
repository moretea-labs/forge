import AppKit
import SwiftUI

extension SettingsRuntimeSection {
  var localDatabaseSection: some View {
    ForgeOpenSection(
      "本地数据库（Local-First 直连）",
      subtitle: "客户端直接读写本地 SQLite 控制面数据库，离线可用且完全不依赖 MCP 服务。"
    ) {
      ForgeListContainer {
        ForgeListRow {
          HStack {
            Text("数据访问模式")
              .font(.system(size: 12.5))
              .foregroundStyle(theme.ink.secondary.color)
            Spacer()
            ForgeMetaBadge(
              text: runtimeStore.localDatabaseHealth?.available == true ? "直连 SQLite（WAL）" : "未初始化",
              tone: runtimeStore.localDatabaseHealth?.available == true ? .positive : .neutral,
              showDot: true
            )
          }
        }
        if let health = runtimeStore.localDatabaseHealth, health.available {
          ForgeListRow {
            HStack {
              Text("数据库体积")
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              Text(
                ByteCountFormatter.string(fromByteCount: health.databaseBytes, countStyle: .file)
              )
              .font(.system(size: 12, design: .monospaced))
              .foregroundStyle(theme.ink.primary.color)
            }
          }
          ForgeListRow(showDivider: false) {
            HStack {
              Text("需求 / 历史运行记录")
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              Text("\(health.requirementCount) 条需求 · \(health.runtimeHistoryRowCount) 条运行记录")
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(theme.ink.secondary.color)
            }
          }
        }
      }

      HStack(spacing: 8) {
        Button("一键清理历史数据…") {
          historyCleanupShown = true
        }
        .buttonStyle(.forgePrimary)

        Button("刷新统计") {
          Task { await model.loadLocalDatabaseHealth() }
        }
        .buttonStyle(.forgeSecondary)
        Spacer()
      }
    }
  }

  var mcpServiceSection: some View {
    let mcp = runtimeStore.mcpServiceStatus
    let isRunning = mcp?.running == true
    return ForgeOpenSection(
      "MCP 服务模式（独立对外能力）",
      subtitle: "MCP 是面向外部 AI 客户端（Gemini、ChatGPT、Cursor 等）的独立协议服务；关闭后不影响本地 Forge 客户端使用。",
      showTopDivider: true
    ) {
      ForgeListContainer {
        ForgeListRow {
          HStack {
            VStack(alignment: .leading, spacing: 2) {
              Text("提供 MCP 服务")
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(theme.ink.primary.color)
              Text(isRunning ? "MCP 网关正在本地监听，外部客户端可接入" : "已关闭（仅使用本地客户端，不暴露 MCP 端口）")
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            Spacer()
            Toggle(
              "",
              isOn: Binding(
                get: { runtimeStore.mcpServiceStatus?.running == true },
                set: { next in
                  Task { await model.setMcpServiceEnabled(next, includeTunnel: false) }
                }
              )
            )
            .toggleStyle(.switch)
            .labelsHidden()
            .disabled(runtimeStore.mcpServiceLoading || mcp?.installed != true)
          }
        }
        if let mcp {
          ForgeListRow {
            HStack {
              Text("MCP 接口地址")
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              Text(mcp.endpoint)
                .font(.system(size: 11.5, design: .monospaced))
                .foregroundStyle(theme.ink.primary.color)
                .textSelection(.enabled)
              Button(copiedEndpoint ? "已复制" : "复制") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(mcp.endpoint, forType: .string)
                copiedEndpoint = true
                Task {
                  try? await Task.sleep(nanoseconds: 1_500_000_000)
                  copiedEndpoint = false
                }
              }
              .buttonStyle(.forgeGhost)
            }
          }
          ForgeListRow(showDivider: false) {
            HStack {
              Text("远程隧道（外部云端接入）")
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              ForgeMetaBadge(
                text: mcp.tunnelRunning ? "已连接" : (mcp.tunnelInstalled ? "未启动" : "未配置"),
                tone: mcp.tunnelRunning ? .positive : .neutral,
                showDot: true
              )
            }
          }
        }
      }
      if let err = runtimeStore.mcpServiceError, !err.isEmpty {
        Text(err)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
      }
    }
  }

}
