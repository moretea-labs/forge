import ForgeExtensionHost
import SwiftUI

extension ForgeCommandPaletteOverlay {
  func buildQuickActions() -> [(
    keywords: String, symbol: String, title: String, shortcut: String?, run: () -> Void
  )] {
    [
      (
        "新对话 new chat", "square.and.pencil", "新建对话", "⌘N",
        {
          onSelectDestination(.bot)
          if model.thread?.messages.isEmpty != true || !model.draft.isEmpty { model.newThread() }
        }
      ),
      (
        "浏览器 右侧 分屏 网页 browser web /browser", "globe", "打开 / 收起右侧浏览器栏", "⌘⇧B",
        {
          NotificationCenter.default.post(name: .forgeToggleBrowserSplit, object: nil)
        }
      ),
      (
        "新建 浏览器 标签页 browser new tab", "plus.rectangle.on.rectangle", "右侧浏览器 · 新建标签页", nil,
        {
          NotificationCenter.default.post(
            name: .forgeOpenBrowserPane,
            object: ForgeBrowserPaneRequest(action: .open, newTab: true)
          )
        }
      ),
      (
        "全屏 浏览器 browser fullscreen", "arrow.up.left.and.arrow.down.right", "全屏打开内置浏览器", "⌘⌥B",
        {
          onSelectDestination(.browser)
        }
      ),
      (
        "设置 偏好 settings preferences", "gearshape", "打开应用设置", "⌘,",
        { onSelectDestination(.settings) }
      ),
      (
        "工作区 项目 目录 workspace project", "folder", "管理已注册工作区目录", "⌘5",
        { onSelectDestination(.project) }
      ),
      (
        "外观 主题 亮色 暗色 theme", "circle.lefthalf.filled", "切换亮色 / 暗色主题", nil,
        {
          appearanceStore.mode = appearanceStore.mode == .dark ? .light : .dark
        }
      ),
      (
        "定时任务 调度 schedule automation", "clock.arrow.circlepath", "前往 定时任务调度", nil,
        {
          NotificationCenter.default.post(
            name: .forgeOpenAutomationTab, object: AutomationTab.schedules)
        }
      ),
      (
        "组件库 components", "square.grid.2x2", "前往 扩展 · 组件库", nil,
        {
          extensionsTab = .components
          onSelectDestination(.plugins)
        }
      ),
      (
        "子系统管理 subsystems", "square.stack.3d.up", "前往 扩展 · 子系统目录", nil,
        {
          extensionsTab = .subsystems
          onSelectDestination(.plugins)
        }
      ),
      (
        "bot 实例 管理 新建 隔离 切换", "sparkles", "管理 Bot 实例与多 Bot 隔离设置", nil,
        {
          settingsTab = .bot
          onSelectDestination(.settings)
        }
      ),
      (
        "新建 bot create bot", "plus", "新建独立 Bot 实例", nil,
        {
          _ = model.createBot(name: "Bot \(model.bots.count + 1)", mascotStyle: .auraOrb)
          onSelectDestination(.bot)
        }
      ),
      (
        "模型服务 编排 路由 受管密钥 api key routing", "cpu", "前往 模型与路由设置", nil,
        {
          settingsTab = .models
          onSelectDestination(.settings)
        }
      ),
      (
        "连接 凭据库 密钥 管理 vault connections credentials", "key", "打开凭据管理面板", nil,
        {
          NotificationCenter.default.post(name: .forgeOpenCredentialVault, object: nil)
        }
      ),
      (
        "安全扫描 权限 授权策略矩阵 policy security permissions", "checkmark.shield", "前往 权限与安全 / 运行本地安全扫描",
        nil,
        {
          settingsTab = .security
          onSelectDestination(.settings)
          Task { await model.runLocalSecurityScan() }
        }
      ),
      (
        "用量 预算 费用 额度 token usage budget", "chart.bar", "前往 用量与预算设置", nil,
        {
          settingsTab = .usage
          onSelectDestination(.settings)
        }
      ),
      (
        "数据 备份 恢复 灾备 backup restore data", "externaldrive", "前往 数据与全局备份", nil,
        {
          settingsTab = .backup
          onSelectDestination(.settings)
        }
      ),
      (
        "运行环境 诊断 清理 runtime cleanup advanced", "stethoscope", "前往 高级与运行环境诊断", nil,
        {
          settingsTab = .runtime
          onSelectDestination(.settings)
        }
      ),
    ]
  }
}
