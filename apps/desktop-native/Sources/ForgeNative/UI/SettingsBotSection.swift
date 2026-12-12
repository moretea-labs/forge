import SwiftUI

/// Bot collaboration, default working mode, and quick-entry preferences (#649 C06).
struct SettingsBotSection: View {
  @ObservedObject var model: NativeWorkspace
  @AppStorage("forge.v3.clientMode") private var clientModeRaw = ForgeClientMode.bot.rawValue
  @Environment(\.forgeTheme) private var theme

  private var clientModeBinding: Binding<ForgeClientMode> {
    Binding(
      get: { ForgeClientMode(rawValue: clientModeRaw) ?? .bot },
      set: { clientModeRaw = $0.rawValue }
    )
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 24) {
      ForgeOpenSection(
        "默认工作模式",
        subtitle: "Bot 面向长期委托与结果交付，Agent 面向会话级协作；两者共享同一核心状态、上下文与授权边界。"
      ) {
        VStack(alignment: .leading, spacing: 10) {
          ForgeSegmentedControl(
            options: ForgeClientMode.allCases,
            selection: clientModeBinding,
            title: { $0 == .bot ? "Bot（全局托管）" : "Agent（会话协作）" }
          )
          Text(
            clientModeBinding.wrappedValue == .bot
              ? "当前默认以 Bot 模式进入：结果优先、细节按需展开，可在全局「活动」查看跨项目推进。"
              : "当前默认以 Agent 模式进入：聚焦当前会话工作区与工具过程，不另设全局活动角标。"
          )
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.secondary.color)
        }
      }

      ForgeOpenSection(
        "全局快速唤起与桌面入口",
        subtitle: "随时在任意应用上方通过 Spotlight 浮窗或菜单栏向 Bot 交代任务。",
        showTopDivider: true
      ) {
        ForgeListContainer {
          ForgeListRow(verticalPadding: 9) {
            HStack(spacing: 10) {
              VStack(alignment: .leading, spacing: 2) {
                Text("Bot Spotlight 浮窗")
                  .font(.system(size: 12.5, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                Text("支持全局快捷键 ⌥Space 随时呼出，直接派发任务或切回主窗口。")
                  .font(.system(size: 11))
                  .foregroundStyle(theme.ink.secondary.color)
              }
              Spacer()
              ForgeMetaBadge(text: "⌥Space", tone: .neutral)
              Button("立即打开") {
                NotificationCenter.default.post(name: .forgeOpenBotSpotlight, object: nil)
              }
              .buttonStyle(.forgeSecondary)
            }
          }
          ForgeListRow(showDivider: false, verticalPadding: 9) {
            HStack(spacing: 10) {
              VStack(alignment: .leading, spacing: 2) {
                Text("菜单栏常驻状态")
                  .font(.system(size: 12.5, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                Text("实时汇总推进中任务与待我确认数量，一键直达对话、活动或收件箱。")
                  .font(.system(size: 11))
                  .foregroundStyle(theme.ink.secondary.color)
              }
              Spacer()
              ForgeMetaBadge(text: "已启用", tone: .positive, showDot: true)
            }
          }
        }
      }

      ForgeOpenSection(
        "委托与交互边界",
        subtitle: "以下安全与持久性规则由 Forge 核心统一强制执行，关闭客户端或切换会话不会破坏已授权任务。",
        showTopDivider: true
      ) {
        ForgeListContainer {
          ForgeListRow(verticalPadding: 8) {
            HStack {
              Text("语音输入确认模式")
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              ForgeMetaBadge(text: "仅写入草稿（不自动发送）", tone: .positive)
            }
          }
          ForgeListRow(verticalPadding: 8) {
            HStack {
              Text("后台托管持久性")
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              ForgeMetaBadge(text: "关闭窗口不中断已授权运行", tone: .neutral)
            }
          }
          ForgeListRow(showDivider: false, verticalPadding: 8) {
            HStack {
              Text("默认外部操作授权")
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              ForgeMetaBadge(
                text: model.repositoryAccessMode == "full_access" ? "完全访问" : "请求确认",
                tone: model.repositoryAccessMode == "full_access" ? .caution : .positive
              )
            }
          }
        }
      }
    }
  }
}
