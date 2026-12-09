import SwiftUI

/// Main-workspace container for hosting any enabled Subsystem without coupling ForgeNative to subsystem internals.
public struct ForgeSubsystemWorkspaceView: View {
  public let subsystem: ForgeSubsystemManifest?
  public let pendingRestart: Bool
  public let htmlEntryContent: String?
  public var onAction: ((String, Any?) -> Void)?
  public var onAskAgentModify: ((String) -> Void)?
  public var onExportBackup: ((String) -> Void)?

  public init(
    subsystem: ForgeSubsystemManifest?,
    pendingRestart: Bool = false,
    htmlEntryContent: String? = nil,
    onAction: ((String, Any?) -> Void)? = nil,
    onAskAgentModify: ((String) -> Void)? = nil,
    onExportBackup: ((String) -> Void)? = nil
  ) {
    self.subsystem = subsystem
    self.pendingRestart = pendingRestart
    self.htmlEntryContent = htmlEntryContent
    self.onAction = onAction
    self.onAskAgentModify = onAskAgentModify
    self.onExportBackup = onExportBackup
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if let subsystem {
        HStack(spacing: 10) {
          VStack(alignment: .leading, spacing: 2) {
            Text(subsystem.title)
              .font(.system(size: 15, weight: .semibold))
            Text("\(subsystem.description) · v\(subsystem.version)")
              .font(.system(size: 11.5))
              .foregroundStyle(.secondary)
          }
          Spacer()
          if pendingRestart {
            Label("高阶特性待重启生效", systemImage: "arrow.triangle.2.circlepath")
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(.orange)
          }
          if let onExportBackup {
            Button("导出备份") { onExportBackup(subsystem.id) }
              .buttonStyle(.plain)
              .font(.system(size: 11.5))
          }
          if let onAskAgentModify {
            Button("AI 调整功能") { onAskAgentModify(subsystem.id) }
              .buttonStyle(.plain)
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(Color.accentColor)
          }
        }
        Divider().opacity(0.35)

        if subsystem.ui.mode == .sandboxedWeb, let html = htmlEntryContent {
          ForgeSandboxedWebHostView(htmlBody: html, onAction: onAction)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
          Text("子系统入口：\(subsystem.ui.entry)（模式：\(subsystem.ui.mode.rawValue)）")
            .font(.system(size: 12))
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
      } else {
        Text("未选择子系统")
          .font(.system(size: 13))
          .foregroundStyle(.secondary)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .padding(16)
  }
}
