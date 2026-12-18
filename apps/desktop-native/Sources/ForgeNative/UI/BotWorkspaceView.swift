import AppKit
import ForgeExtensionHost
import SwiftUI
import UniformTypeIdentifiers

/// Dual-mode conversation surface router driven strictly by `clientMode`.
/// - `.bot`: pure Dot/Grok Detailless companion (`BotChatView`).
/// - `.agent`: full engineering workbench (`AgentSessionView`) with Inspector & execution traces.
struct BotWorkspaceView: View {
  let model: NativeWorkspace
  @Binding var sidebarCollapsed: Bool
  @Binding var inspectorVisible: Bool
  @Binding var clientMode: ForgeClientMode
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  init(
    model: NativeWorkspace,
    sidebarCollapsed: Binding<Bool>,
    inspectorVisible: Binding<Bool>,
    clientMode: Binding<ForgeClientMode> = .constant(.bot)
  ) {
    self.model = model
    self._sidebarCollapsed = sidebarCollapsed
    self._inspectorVisible = inspectorVisible
    self._clientMode = clientMode
  }

  var body: some View {
    Group {
      if clientMode == .bot {
        BotChatView(
          model: model,
          extensionHost: model.extensionHost,
          sidebarCollapsed: $sidebarCollapsed,
          clientMode: $clientMode,
          onChooseContextFiles: chooseContextFiles,
          onChooseImages: chooseImages
        )
        .transition(.opacity)
      } else {
        AgentSessionView(
          model: model,
          extensionHost: model.extensionHost,
          sidebarCollapsed: $sidebarCollapsed,
          inspectorVisible: $inspectorVisible,
          clientMode: $clientMode,
          onChooseContextFiles: chooseContextFiles,
          onChooseImages: chooseImages
        )
        .transition(.opacity)
      }
    }
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: clientMode)
  }

  private func chooseContextFiles() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = false
    panel.canChooseFiles = true
    panel.allowsMultipleSelection = true
    panel.directoryURL = model.checkoutRoot
    panel.prompt = L10n.t("botWorkspace.attachFile")
    if panel.runModal() == .OK {
      model.addPendingContextFiles(panel.urls)
    }
  }

  private func chooseImages() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = false
    panel.canChooseFiles = true
    panel.allowsMultipleSelection = true
    panel.allowedContentTypes = [.image]
    panel.prompt = L10n.t("botWorkspace.attachImage")
    if panel.runModal() == .OK {
      model.addPendingImages(panel.urls)
    }
  }
}
