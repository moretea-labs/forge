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
  @SceneStorage("forge.v4.inspectorRailWidth") private var inspectorRailWidth: Double = ForgePaneWidthSpec.inspector.defaultWidth
  @State private var inspectorTab: BotInspectorTab = .progress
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
        GeometryReader { proxy in
          let containerWidth = Double(max(proxy.size.width, 360))
          let maxInspectorWidth = ForgePaneLayoutState.dynamicMaxWidth(
            for: .inspector,
            containerWidth: containerWidth,
            reservedOtherWidth: 0
          )
          let activeInspectorWidth = ForgePaneLayoutState.clampedWidth(
            raw: inspectorRailWidth,
            spec: .inspector,
            containerWidth: containerWidth,
            reservedOtherWidth: 0
          )
          let currentMessages = model.thread?.messages ?? []
          let activeAutopilotItems = model.cachedScopedActivityItems.filter {
            $0.actuallyRunning || $0.status == .waitingDecision || $0.status == .blocked
          }
          HStack(spacing: 0) {
            BotChatView(
              model: model,
              extensionHost: model.extensionHost,
              sidebarCollapsed: $sidebarCollapsed,
              clientMode: $clientMode,
              onChooseContextFiles: chooseContextFiles,
              onChooseImages: chooseImages
            )
            .frame(
              minWidth: min(CGFloat(ForgePaneLayoutState.centerMinWidth), proxy.size.width),
              maxWidth: .infinity,
              maxHeight: .infinity
            )
            .layoutPriority(1)

            if inspectorVisible {
              ForgeSplitHandle(
                width: $inspectorRailWidth,
                edge: .leading,
                spec: .inspector,
                dynamicMaxWidth: maxInspectorWidth,
                tooltipKey: "inspector.resizeHint"
              )
              BotInspectorPanel(
                model: model,
                extensionHost: model.extensionHost,
                inspectorVisible: $inspectorVisible,
                inspectorTab: $inspectorTab,
                messages: currentMessages,
                activeAutopilotItems: activeAutopilotItems,
                onChooseImages: chooseImages,
                onChooseContextFiles: chooseContextFiles
              )
              .frame(width: activeInspectorWidth)
              .frame(maxHeight: .infinity)
              .transition(reduceMotion ? .identity : .move(edge: .trailing).combined(with: .opacity))
            }
          }
          .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: inspectorVisible)
        }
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
