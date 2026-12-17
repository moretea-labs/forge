import AppKit
import Carbon
import Combine
import ForgeExtensionHost
import SwiftUI

private final class BotSpotlightPanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
}

@MainActor
final class BotSpotlightPanelController: NSObject {
  private let workspace: NativeWorkspace
  private let appearanceStore: ForgeAppearanceStore
  private var panel: BotSpotlightPanel?
  private var hotKeyRef: EventHotKeyRef?
  private var hotKeyHandlerRef: EventHandlerRef?
  private var localKeyMonitor: Any?
  private var resignObserver: NSObjectProtocol?
  private var spotlightCancellable: AnyCancellable?

  private static weak var sharedActiveController: BotSpotlightPanelController?

  init(workspace: NativeWorkspace, appearanceStore: ForgeAppearanceStore) {
    self.workspace = workspace
    self.appearanceStore = appearanceStore
    super.init()
    Self.sharedActiveController = self
    registerGlobalHotKey()
    spotlightCancellable = ForgeWindowRouter.shared.routes
      .sink { [weak self] route in
        if case .openBotSpotlight = route {
          self?.toggle()
        }
      }
  }

  deinit {
    if let hotKeyRef { UnregisterEventHotKey(hotKeyRef) }
    if let hotKeyHandlerRef { RemoveEventHandler(hotKeyHandlerRef) }
    if let localKeyMonitor { NSEvent.removeMonitor(localKeyMonitor) }
    if let resignObserver { NotificationCenter.default.removeObserver(resignObserver) }
    spotlightCancellable?.cancel()
  }

  private func registerGlobalHotKey() {
    var eventSpec = EventTypeSpec(
      eventClass: OSType(kEventClassKeyboard),
      eventKind: UInt32(kEventHotKeyPressed)
    )
    let callback: EventHandlerUPP = { _, event, _ in
      var hotKeyID = EventHotKeyID()
      let status = GetEventParameter(
        event,
        EventParamName(kEventParamDirectObject),
        EventParamType(typeEventHotKeyID),
        nil,
        MemoryLayout<EventHotKeyID>.size,
        nil,
        &hotKeyID
      )
      if status == noErr, hotKeyID.id == 1 {
        Task { @MainActor in
          BotSpotlightPanelController.sharedActiveController?.toggle()
        }
      }
      return noErr
    }
    InstallEventHandler(
      GetApplicationEventTarget(),
      callback,
      1,
      &eventSpec,
      nil,
      &hotKeyHandlerRef
    )
    let hotKeyID = EventHotKeyID(signature: OSType(0x4647_4254), id: 1)  // 'FGBT'
    RegisterEventHotKey(
      UInt32(kVK_Space),
      UInt32(optionKey),
      hotKeyID,
      GetApplicationEventTarget(),
      0,
      &hotKeyRef
    )
  }

  func toggle() {
    if let panel, panel.isVisible {
      hide()
    } else {
      show()
    }
  }

  func show() {
    let panel = ensurePanel()
    positionPanel(panel)
    NSApp.activate(ignoringOtherApps: true)
    panel.makeKeyAndOrderFront(nil)
    installLocalKeyMonitor()
  }

  func hide() {
    removeLocalKeyMonitor()
    panel?.orderOut(nil)
  }

  func expandToMainWindow() {
    hide()
    ForgeWindowRouter.shared.navigate(to: DetaillessDestination.bot)
    NSApp.activate(ignoringOtherApps: true)
    if let mainWindow = NSApp.windows.first(where: {
      !($0 is BotSpotlightPanel) && $0.canBecomeMain
    }) {
      mainWindow.makeKeyAndOrderFront(nil)
    }
  }

  private func ensurePanel() -> BotSpotlightPanel {
    if let existing = panel {
      return existing
    }
    let created = BotSpotlightPanel(
      contentRect: NSRect(x: 0, y: 0, width: 640, height: 112),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    created.level = .floating
    created.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
    created.isMovableByWindowBackground = true
    created.backgroundColor = .clear
    created.isOpaque = false
    created.hasShadow = true
    created.hidesOnDeactivate = false

    let rootView = BotSpotlightHostView(
      workspace: workspace,
      appearanceStore: appearanceStore,
      onClose: { [weak self] in self?.hide() },
      onExpandToMain: { [weak self] in self?.expandToMainWindow() }
    )
    let hosting = NSHostingView(rootView: rootView)
    hosting.translatesAutoresizingMaskIntoConstraints = true
    hosting.autoresizingMask = [.width, .height]
    created.contentView = hosting

    resignObserver = NotificationCenter.default.addObserver(
      forName: NSWindow.didResignKeyNotification,
      object: created,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor in
        self?.hide()
      }
    }

    self.panel = created
    return created
  }

  private func positionPanel(_ panel: BotSpotlightPanel) {
    let mouse = NSEvent.mouseLocation
    let screen =
      NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main
    let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
    let width: CGFloat = 640
    let hasHistory = !(workspace.thread?.messages.isEmpty ?? true) || workspace.busy
    let height: CGFloat = hasHistory ? 420 : 108
    let x = visible.midX - width / 2
    let y = visible.maxY - min(visible.height * 0.22, 180) - height
    panel.setFrame(
      NSRect(x: x, y: max(visible.minY + 40, y), width: width, height: height), display: true)
  }

  private func installLocalKeyMonitor() {
    removeLocalKeyMonitor()
    localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
      if event.keyCode == 53 {  // Escape
        Task { @MainActor in
          self?.hide()
        }
        return nil
      }
      return event
    }
  }

  private func removeLocalKeyMonitor() {
    if let localKeyMonitor {
      NSEvent.removeMonitor(localKeyMonitor)
      self.localKeyMonitor = nil
    }
  }
}

private struct BotSpotlightHostView: View {
  let workspace: NativeWorkspace
  @ObservedObject var appearanceStore: ForgeAppearanceStore
  @Environment(\.colorScheme) private var systemColorScheme
  let onClose: () -> Void
  let onExpandToMain: () -> Void

  private var activeTheme: ForgeTheme {
    appearanceStore.theme(for: systemColorScheme)
  }

  var body: some View {
    BotSpotlightView(
      workspace: workspace,
      onClose: onClose,
      onExpandToMain: onExpandToMain
    )
    .environment(\.forgeTheme, activeTheme)
    .environmentObject(appearanceStore)
    .preferredColorScheme(appearanceStore.mode.colorScheme)
  }
}

struct BotSpotlightView: View {
  let workspace: NativeWorkspace
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
  @ObservedObject private var composerState: ForgeComposerState
  @State private var scopeRevision: UInt64 = 0
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @FocusState private var inputFocused: Bool
  @State private var botSwitcherPresented = false

  let onClose: () -> Void
  let onExpandToMain: () -> Void

  init(
    workspace: NativeWorkspace,
    onClose: @escaping () -> Void,
    onExpandToMain: @escaping () -> Void
  ) {
    self.workspace = workspace
    self._executionRegistry = ObservedObject(wrappedValue: workspace.executionRegistry)
    self._composerState = ObservedObject(wrappedValue: workspace.composerState)
    self.onClose = onClose
    self.onExpandToMain = onExpandToMain
  }

  private var messages: [ChatMessage] {
    workspace.thread?.messages ?? []
  }

  private var canSend: Bool {
    !composerState.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    let _ = scopeRevision
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        ForgeBotMascotView(
          isTyping: workspace.isActiveThreadBusy, overrideStyle: workspace.activeBotMascotStyle,
          scale: 0.30
        )
        .frame(width: 28, height: 28)

        TextField("向 Forge Bot 提问或下达指令… (Enter 发送 · Esc 收起)", text: $composerState.text)
          .textFieldStyle(.plain)
          .font(.system(size: 14.5, weight: .regular))
          .foregroundStyle(theme.ink.primary.color)
          .focused($inputFocused)
          .onSubmit {
            submitDraft()
          }

        Button {
          submitDraft()
        } label: {
          ForgeIcon(.arrowUp, size: ForgeRhythm.toolbarIconSize)
            .foregroundStyle(canSend ? theme.surfaces.canvasOpaque.color : theme.ink.tertiary.color)
            .frame(width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget)
            .background(
              canSend ? theme.ink.primary.color : theme.surfaces.controlSecondary.color,
              in: Circle()
            )
            .scaleEffect(canSend ? 1.0 : 0.94)
            .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: canSend)
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .help(workspace.busy ? "追加消息 (Enter)" : "发送 (Enter)")

        Button {
          onExpandToMain()
        } label: {
          ForgeIcon(.externalLink, size: ForgeRhythm.toolbarIconSize)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget)
            .forgeHoverFill(cornerRadius: 14)
        }
        .buttonStyle(.plain)
        .help("在主窗口继续处理")
      }
      .padding(.horizontal, 18)
      .frame(height: 58)

      if !messages.isEmpty || workspace.isActiveThreadBusy {
        Rectangle()
          .fill(theme.strokes.hairline.color.opacity(0.75))
          .frame(height: 0.5)

        ScrollViewReader { proxy in
          ForgeScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
              ForEach(Array(messages.suffix(8)), id: \.id) { msg in
                if msg.role == "user" {
                  HStack {
                    Spacer(minLength: 48)
                    Text(msg.text)
                      .font(.system(size: 13.5))
                      .foregroundStyle(theme.ink.primary.color)
                      .padding(.horizontal, 14)
                      .padding(.vertical, 9)
                      .background(
                        theme.surfaces.userBubble.color,
                        in: RoundedRectangle(cornerRadius: 18, style: .continuous)
                      )
                      .overlay(
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                          .strokeBorder(
                            theme.semantic.accent.color.opacity(theme.isDark ? 0.20 : 0.10),
                            lineWidth: 0.5
                          )
                      )
                  }
                  .id(msg.id)
                } else {
                  ForgeContentRenderView(
                    text: msg.text,
                    style: .from(theme),
                    componentResolver: { id in
                      workspace.extensionHost.resolveActiveComponent(id: id)
                    }
                  )
                  .id(msg.id)
                }
              }

              if workspace.isActiveThreadBusy {
                BotSpotlightStreamingRow(
                  workspace: workspace,
                  streamState: workspace.streamState(for: workspace.selectedThreadId)
                )
                .id("spotlight-streaming")
              }
            }
            .padding(18)
          }
          .onChange(of: messages.count) { _ in
            if workspace.isActiveThreadBusy {
              proxy.scrollTo("spotlight-streaming", anchor: .bottom)
            } else if let lastId = messages.last?.id {
              proxy.scrollTo(lastId, anchor: .bottom)
            }
          }
          .onReceive(workspace.streamState(for: workspace.selectedThreadId).$streamedAnswer) {
            _ in
            if executionRegistry.isRunning(threadId: workspace.selectedThreadId) {
              proxy.scrollTo("spotlight-streaming", anchor: .bottom)
            }
          }
        }
        .frame(maxHeight: 312)
      }

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.55))
        .frame(height: 0.5)

      HStack(spacing: 10) {
        Button {
          botSwitcherPresented.toggle()
        } label: {
          HStack(spacing: 5) {
            ForgeBotMascotView(
              isTyping: workspace.isActiveThreadBusy,
              overrideStyle: workspace.activeBotMascotStyle,
              scale: 0.16
            )
            .frame(width: 15, height: 15)
            Text(workspace.activeBot.name)
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            ForgeIcon(.chevronDown, size: 9)
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .padding(.horizontal, 6)
          .frame(height: 22)
          .forgeHoverFill(cornerRadius: 6)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .fixedSize()
        .help("切换 Spotlight 当前使用的 Bot")
        .popover(isPresented: $botSwitcherPresented, arrowEdge: .top) {
          ForgeCompactBotMenuPopover(
            bots: workspace.bots,
            selectedBotId: workspace.selectedBotId,
            onSelectBot: { workspace.selectBot($0) },
            manageTitle: "管理 Bot…",
            onManageBots: {
              onExpandToMain()
              ForgeWindowRouter.shared.openSettings(SettingsTab.bot)
            },
            onDismiss: { botSwitcherPresented = false }
          )
        }

        Text("⌥Space 唤醒 · Esc 收起")
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
        if !messages.isEmpty {
          Button("新对话") {
            workspace.newThread(switchToAgentPage: false)
          }
          .buttonStyle(.forgeGhost)
        }
        Button("在主窗口继续") {
          onExpandToMain()
        }
        .buttonStyle(.forgeSecondary)
      }
      .padding(.horizontal, 16)
      .frame(height: 38)
    }
    .forgeGlassOverlay(
      cornerRadius: 22,
      material: .hudWindow,
      blendingMode: .behindWindow,
      isFocused: inputFocused
    )
    .onAppear {
      inputFocused = true
    }
    .onReceive(
      Publishers.Merge4(
        workspace.$threads.dropFirst().map { _ in () },
        workspace.$selectedThreadId.dropFirst().map { _ in () },
        workspace.$bots.dropFirst().map { _ in () },
        workspace.$selectedBotId.dropFirst().map { _ in () }
      ).receive(on: RunLoop.main)
    ) { _ in scopeRevision &+= 1 }
  }

  private func submitDraft() {
    guard canSend else { return }
    Task {
      await workspace.sendOrAppendInBot()
    }
  }
}

private struct BotSpotlightStreamingRow: View {
  let workspace: NativeWorkspace
  @ObservedObject var streamState: AgentStreamState
  @Environment(\.forgeTheme) private var theme

  private var humanizedStatus: String {
    if !streamState.streamedAnswer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return "正在回复…"
    }
    switch streamState.liveActivity?.phase {
    case "tool": return "正在核对…"
    case "thinking", "model": return "正在整理…"
    default: return "正在思考…"
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 7) {
        Circle().fill(theme.semantic.accent.color.opacity(0.85)).frame(width: 6, height: 6)
        Text(humanizedStatus)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
          .lineLimit(1)
      }
      if !streamState.streamedAnswer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        ForgeContentRenderView(
          text: streamState.streamedAnswer,
          style: .from(theme),
          componentResolver: { workspace.extensionHost.resolveActiveComponent(id: $0) }
        )
      }
    }
  }
}
