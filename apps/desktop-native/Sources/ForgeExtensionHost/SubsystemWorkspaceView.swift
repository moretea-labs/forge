import SwiftUI

/// Main-workspace container for hosting any enabled Subsystem without coupling ForgeNative to subsystem internals.
/// Styled in open-canvas flat hierarchy (zero outer card boxes or wireframe borders).
public struct ForgeSubsystemWorkspaceView: View {
  public let subsystem: ForgeSubsystemManifest?
  public let pendingRestart: Bool
  public let htmlEntryContent: String?
  public let isLoadingUI: Bool
  public var onAction: ((String, Any?) -> Void)?
  public var onInvokeAction: ((String, Any?) async throws -> Any?)?
  public var onAskAgentModify: ((String) -> Void)?
  public var onExportBackup: ((String) -> Void)?
  @State private var quickPrompt = ""

  public init(
    subsystem: ForgeSubsystemManifest?,
    pendingRestart: Bool = false,
    htmlEntryContent: String? = nil,
    isLoadingUI: Bool = false,
    onAction: ((String, Any?) -> Void)? = nil,
    onInvokeAction: ((String, Any?) async throws -> Any?)? = nil,
    onAskAgentModify: ((String) -> Void)? = nil,
    onExportBackup: ((String) -> Void)? = nil
  ) {
    self.subsystem = subsystem
    self.pendingRestart = pendingRestart
    self.htmlEntryContent = htmlEntryContent
    self.isLoadingUI = isLoadingUI
    self.onAction = onAction
    self.onInvokeAction = onInvokeAction
    self.onAskAgentModify = onAskAgentModify
    self.onExportBackup = onExportBackup
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let subsystem {
        VStack(alignment: .leading, spacing: 10) {
          HStack(alignment: .center, spacing: 10) {
            Image(systemName: "square.stack.3d.up")
              .font(.system(size: 14, weight: .medium))
              .foregroundStyle(Color.accentColor)
              .frame(width: 28, height: 28)
              .background(
                Color.accentColor.opacity(0.10),
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
              )
            VStack(alignment: .leading, spacing: 2) {
              HStack(spacing: 8) {
                Text(subsystem.title)
                  .font(.system(size: 14, weight: .semibold))
                Text("v\(subsystem.version)")
                  .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                  .foregroundStyle(.secondary)
                  .padding(.horizontal, 6)
                  .padding(.vertical, 1.5)
                  .background(Color.primary.opacity(0.06), in: Capsule())
                Text(subsystem.tier == .tier2Restart ? "Tier 2 · 重启加载" : "Tier 1 · 热生效")
                  .font(.system(size: 10, weight: .medium))
                  .foregroundStyle(subsystem.tier == .tier2Restart ? .orange : .green)
                  .padding(.horizontal, 7)
                  .padding(.vertical, 1.5)
                  .background(
                    (subsystem.tier == .tier2Restart ? Color.orange : Color.green).opacity(0.11),
                    in: Capsule())
              }
              Text(subsystem.description)
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)
                .lineLimit(2)
            }
            Spacer()
            if pendingRestart {
              Label("待重启生效", systemImage: "arrow.triangle.2.circlepath")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.orange)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(Color.orange.opacity(0.11), in: Capsule())
            }
            if let onExportBackup {
              Button {
                onExportBackup(subsystem.id)
              } label: {
                Label("导出备份", systemImage: "square.and.arrow.up")
                  .font(.system(size: 11.5, weight: .medium))
                  .padding(.horizontal, 9)
                  .padding(.vertical, 5)
                  .background(
                    Color.primary.opacity(0.06),
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous))
              }
              .buttonStyle(.plain)
            }
          }

          if let onAskAgentModify {
            HStack(spacing: 8) {
              Image(systemName: "sparkles")
                .font(.system(size: 11.5))
                .foregroundStyle(Color.accentColor)
              TextField("输入想调整的功能或图表，例如：增加按币种筛选和近三个月收益折线图…", text: $quickPrompt)
                .textFieldStyle(.plain)
                .font(.system(size: 12))
              Button("AI 调整功能") {
                let detail = quickPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
                let suffix = detail.isEmpty ? "" : "\n需求：\(detail)"
                onAskAgentModify("\(subsystem.id)\(suffix)")
                quickPrompt = ""
              }
              .buttonStyle(.plain)
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(.white)
              .padding(.horizontal, 10)
              .padding(.vertical, 4.5)
              .background(
                Color.accentColor, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
              Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 8, style: .continuous)
            )
          }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 14)

        Rectangle()
          .fill(Color.primary.opacity(0.08))
          .frame(height: 0.5)

        Group {
          if isLoadingUI {
            ProgressView("正在加载子系统视图…")
              .frame(maxWidth: .infinity, maxHeight: .infinity)
          } else if subsystem.ui.mode == .sandboxedWeb, let html = htmlEntryContent {
            ForgeSandboxedWebHostView(
              htmlBody: html,
              onAction: onAction,
              onInvoke: onInvokeAction
            )
          } else if subsystem.ui.mode == .sdui,
            let raw = htmlEntryContent,
            let sduiDoc = ForgeSDUIDocument.parse(payloadJSON: raw)
          {
            ScrollView {
              ForgeSDUIRenderView(
                document: sduiDoc,
                onAction: onAction,
                onInvoke: onInvokeAction
              )
              .padding(20)
            }
          } else {
            VStack(alignment: .leading, spacing: 10) {
              Label(
                "隔离存储区：ControllerHome/extensions/subsystems/\(subsystem.id)/data.sqlite",
                systemImage: "cylinder.split.1x2"
              )
              .font(.system(size: 11.5, design: .monospaced))
              .foregroundStyle(.secondary)
              if !subsystem.linkedComponentIds.isEmpty {
                HStack(spacing: 6) {
                  Text("关联展示组件：")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                  ForEach(subsystem.linkedComponentIds, id: \.self) { cid in
                    Text(cid)
                      .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                      .padding(.horizontal, 7)
                      .padding(.vertical, 2.5)
                      .background(Color.accentColor.opacity(0.10), in: Capsule())
                  }
                }
              }
              Text(
                "入口视图：\(subsystem.ui.entry)（渲染模式：\(subsystem.ui.mode.rawValue)）。升级 Schema 前系统会自动对 data.sqlite 生成回滚快照。"
              )
              .font(.system(size: 12))
              .foregroundStyle(.secondary)
              Spacer()
            }
            .padding(20)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        Text("未选择子系统")
          .font(.system(size: 13))
          .foregroundStyle(.secondary)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
  }
}
