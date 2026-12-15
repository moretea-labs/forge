import AppKit
import ForgeExtensionHost
import SwiftUI
import UniformTypeIdentifiers

/// Dual-mode conversation surface router driven strictly by `clientMode`.
/// - `.bot`: pure Dot/Grok Detailless companion (`BotChatView`).
/// - `.agent`: full engineering workbench (`AgentSessionView`) with Inspector & execution traces.
struct BotWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var extensionHost: ForgeExtensionHostCoordinator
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
    self._model = ObservedObject(wrappedValue: model)
    self._extensionHost = ObservedObject(wrappedValue: model.extensionHost)
    self._sidebarCollapsed = sidebarCollapsed
    self._inspectorVisible = inspectorVisible
    self._clientMode = clientMode
  }

  var body: some View {
    Group {
      if clientMode == .bot {
        BotChatView(
          model: model,
          extensionHost: extensionHost,
          sidebarCollapsed: $sidebarCollapsed,
          clientMode: $clientMode,
          onChooseContextFiles: chooseContextFiles,
          onChooseImages: chooseImages
        )
        .transition(.opacity)
      } else {
        AgentSessionView(
          model: model,
          extensionHost: extensionHost,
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
    panel.prompt = "附加文件"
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
    panel.prompt = "附加图片"
    if panel.runModal() == .OK {
      model.addPendingImages(panel.urls)
    }
  }
}
