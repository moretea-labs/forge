import ForgeExtensionHost
import SwiftUI

struct DocumentWorkspaceDrawerSlot: View {
  let request: ForgeDocumentWorkspaceRequest?
  let isOpen: Bool
  let isSettingsSurface: Bool
  let availableWidth: CGFloat
  @Binding var drawerWidth: Double
  @Binding var isExpanded: Bool
  let model: NativeWorkspace
  let extensionHost: ForgeExtensionHostCoordinator
  let reduceMotion: Bool
  let onLocateMessage: (String) -> Void
  let onClose: () -> Void

  var body: some View {
    if isOpen, !isSettingsSurface, let request {
      let maxAllowed = ForgePaneLayoutState.dynamicMaxWidth(
        for: .document,
        containerWidth: Double(availableWidth),
        reservedOtherWidth: 0
      )
      let width = isExpanded
        ? CGFloat(maxAllowed)
        : ForgePaneLayoutState.clampedWidth(
            raw: drawerWidth,
            spec: .document,
            containerWidth: Double(availableWidth),
            reservedOtherWidth: 0
          )
      ForgeSplitHandle(
        width: $drawerWidth,
        edge: .leading,
        spec: .document,
        dynamicMaxWidth: maxAllowed,
        showHairline: true,
        tooltipKey: "docWorkspace.resizeHint",
        onDragResetExpanded: { if isExpanded { isExpanded = false } }
      )
      BotDocumentWorkspacePane(
        request: request,
        extensionHost: extensionHost,
        isExpanded: $isExpanded,
        onLocateMessage: onLocateMessage,
        onInsertDraft: { prompt in
          model.draft = prompt
          if !request.messageId.isEmpty { onLocateMessage(request.messageId) }
        },
        onSendInstruction: { prompt in
          sendInstruction(prompt, for: request)
        },
        onComponentAction: { model.handleExtensionAction(action: $0, payload: $1) },
        onComponentInvoke: {
          try await model.invokeExtensionHostBridge(actionName: $0, params: $1)
        },
        onClose: onClose
      )
      .frame(width: width)
      .frame(maxHeight: .infinity)
      .transition(reduceMotion ? .identity : .move(edge: .trailing).combined(with: .opacity))
    }
  }

  private func sendInstruction(_ prompt: String, for request: ForgeDocumentWorkspaceRequest) {
    model.draft = prompt
    if !request.messageId.isEmpty { onLocateMessage(request.messageId) }
    Task { await model.sendOrAppendInBot() }
  }
}
