import ForgeExtensionHost
import SwiftUI

/// Standalone full-workspace Subsystem host launched directly from the Sidebar or Command Palette.
struct SubsystemDirectWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  let subsystemId: String
  @Binding var sidebarCollapsed: Bool
  let returnLabel: String
  let onClose: () -> Void
  @ObservedObject private var coordinator: ForgeExtensionHostCoordinator
  @State private var htmlContent: String?
  @State private var loadingUI = false
  @State private var statusText: String?
  @Environment(\.forgeTheme) private var theme

  init(
    model: NativeWorkspace,
    subsystemId: String,
    sidebarCollapsed: Binding<Bool>,
    returnLabel: String = "关闭子系统",
    onClose: @escaping () -> Void
  ) {
    self._model = ObservedObject(wrappedValue: model)
    self.subsystemId = subsystemId
    self._sidebarCollapsed = sidebarCollapsed
    self.returnLabel = returnLabel
    self.onClose = onClose
    self._coordinator = ObservedObject(wrappedValue: model.extensionHost)
  }

  private var manifest: ForgeSubsystemManifest? {
    coordinator.subsystemsByID[subsystemId]
  }

  var body: some View {
    ForgePageShell(
      title: manifest?.title ?? subsystemId,
      metaBadge: manifest.map { (.positive, "子系统 v\($0.version)") } ?? (.neutral, "未加载"),
      headerHeight: 40,
      reserveActivityCornerSpace: true,
      leadingExtra: {
      },
      trailing: {
        HStack(spacing: 6) {
          if let statusText {
            Text(statusText)
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.secondary.color)
          }
          ForgeFlatIconButton(
            systemName: "arrow.clockwise", helpText: "重新加载子系统界面", isLoading: loadingUI
          ) {
            Task { await reloadUI() }
          }
          Button {
            onClose()
          } label: {
            Label(returnLabel, systemImage: "xmark")
          }
          .buttonStyle(.forgeGhost)
          .keyboardShortcut(.escape, modifiers: [])
        }
      },
      content: {
        ZStack(alignment: .bottomTrailing) {
          ForgeSubsystemWorkspaceView(
            subsystem: manifest,
            pendingRestart: coordinator.pendingRestartIDs.contains(subsystemId),
            htmlEntryContent: htmlContent,
            isLoadingUI: loadingUI,
            onAction: { action, payload in
              model.handleExtensionAction(
                sourceSubsystemID: subsystemId, action: action, payload: payload)
            },
            onInvokeAction: { action, payload in
              try await model.invokeSubsystemAction(
                id: subsystemId, actionName: action, params: payload)
            },
            onAskAgentModify: { target in
              NotificationCenter.default.post(
                name: .forgeSummonBot,
                object: ForgeBotSummonRequest(
                  prompt: "请调整子系统 `\(target)` 的功能或视图设计（保留现有 SQLite 历史数据，采用增量迁移）：",
                  contextTitle: manifest?.title ?? target
                )
              )
            },
            onExportBackup: { _ in
              Task {
                do {
                  let raw = try await ForgeBridge.request(
                    "ext_backup",
                    [
                      "action": "export_backup",
                      "mode": "design_only",
                      "kind": "subsystem",
                      "id": subsystemId,
                    ]
                  )
                  statusText = (raw["bundleDir"] as? String).map { "已导出蓝图：\($0)" } ?? "已导出蓝图"
                } catch {
                  statusText = "导出蓝图失败：\(error.localizedDescription)"
                }
              }
            }
          )
          .task(id: subsystemId) {
            await reloadUI()
          }

          SubsystemFloatingBotDock(
            botName: model.activeBot.name,
            mascotStyle: model.activeBotMascotStyle,
            isBusy: model.busy,
            latestAssistantReply: model.thread?.messages.last(where: { $0.role == "assistant" })?
              .text
              .trimmingCharacters(in: .whitespacesAndNewlines),
            subsystemTitle: manifest?.title ?? subsystemId,
            onSubmitQuestion: { question in
              let title = manifest?.title ?? subsystemId
              model.draft = "【子系统 \(title) (`\(subsystemId)`) 反馈/提问】\(question)"
              Task { await model.sendOrAppendInBot() }
            },
            onReturnToChat: onClose
          )
        }
      }
    )
  }

  private func reloadUI() async {
    loadingUI = true
    htmlContent = nil
    defer { loadingUI = false }
    if manifest == nil {
      await model.refreshExtensionCatalog()
    }
    if manifest?.ui.mode == .sandboxedWeb || manifest?.ui.mode == .sdui || manifest == nil {
      do {
        htmlContent = try await model.fetchSubsystemUI(id: subsystemId)
        statusText = nil
      } catch {
        statusText = "界面加载失败"
      }
    } else {
      statusText = nil
    }
  }
}
