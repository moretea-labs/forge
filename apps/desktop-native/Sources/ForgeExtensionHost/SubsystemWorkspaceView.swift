import SwiftUI

/// Main-workspace container for hosting any enabled Subsystem without coupling ForgeNative to subsystem internals.
/// Styled in open-canvas flat hierarchy (zero outer card boxes or wireframe borders).
public struct ForgeSubsystemWorkspaceView: View {
  public let subsystem: ForgeSubsystemManifest?
  public let pendingRestart: Bool
  public let htmlEntryContent: String?
  public let isLoadingUI: Bool
  public let styleTokens: [String: String]
  public var onAction: ((String, Any?) -> Void)?
  public var onInvokeAction: ((String, Any?) async throws -> Any?)?
  public var onAskAgentModify: ((String) -> Void)?
  public var onExportBackup: ((String) -> Void)?

  public init(
    subsystem: ForgeSubsystemManifest?,
    pendingRestart: Bool = false,
    htmlEntryContent: String? = nil,
    isLoadingUI: Bool = false,
    styleTokens: [String: String] = [:],
    onAction: ((String, Any?) -> Void)? = nil,
    onInvokeAction: ((String, Any?) async throws -> Any?)? = nil,
    onAskAgentModify: ((String) -> Void)? = nil,
    onExportBackup: ((String) -> Void)? = nil
  ) {
    self.subsystem = subsystem
    self.pendingRestart = pendingRestart
    self.htmlEntryContent = htmlEntryContent
    self.isLoadingUI = isLoadingUI
    self.styleTokens = styleTokens
    self.onAction = onAction
    self.onInvokeAction = onInvokeAction
    self.onAskAgentModify = onAskAgentModify
    self.onExportBackup = onExportBackup
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let subsystem {
        if pendingRestart {
          HStack(spacing: 8) {
            Label(
              L10n.t("extension.subsystem.restartRequiredNotice"),
              systemImage: "arrow.triangle.2.circlepath"
            )
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(.orange)
            Spacer()
          }
          .padding(.horizontal, 20)
          .padding(.vertical, 6)
          .background(Color.orange.opacity(0.08))
        }

        Group {
          if isLoadingUI && htmlEntryContent == nil {
            ProgressView(L10n.t("extension.subsystem.loadingView"))
              .frame(maxWidth: .infinity, maxHeight: .infinity)
          } else if subsystem.ui.mode == .sandboxedWeb, let html = htmlEntryContent {
            ForgeSandboxedWebHostView(
              htmlBody: html,
              styleTokens: styleTokens,
              onAction: onAction,
              onInvoke: onInvokeAction
            )
          } else if subsystem.ui.mode == .sdui,
            let raw = htmlEntryContent,
            let sduiDoc = ForgeSDUIDocumentCache.parse(payloadJSON: raw, manifestTemplate: nil)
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
                L10n.t("extension.subsystem.isolatedStoragePath", "\(subsystem.id)"),
                systemImage: "cylinder.split.1x2"
              )
              .font(.system(size: 11.5, design: .monospaced))
              .foregroundStyle(.secondary)
              if !subsystem.linkedComponentIds.isEmpty {
                HStack(spacing: 6) {
                  Text(L10n.t("extension.subsystem.linkedDisplayComponents"))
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
              if !subsystem.actions.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                  Text(L10n.t("extension.subsystem.availableActions"))
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                  HStack(spacing: 6) {
                    ForEach(subsystem.actions) { action in
                      Text("\(action.name) · \(action.backendKind.uppercased())")
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(Color.accentColor.opacity(0.08), in: Capsule())
                    }
                  }
                }
              }
              Text(
                L10n.t(
                  "extension.subsystem.entryViewInfo", "\(subsystem.ui.entry)",
                  "\(subsystem.ui.mode.rawValue)")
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
        Text(L10n.t("extension.subsystem.noneSelected"))
          .font(.system(size: 13))
          .foregroundStyle(.secondary)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
  }
}
