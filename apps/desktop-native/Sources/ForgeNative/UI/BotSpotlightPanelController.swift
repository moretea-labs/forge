import AppKit
import Carbon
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
  private var spotlightObserver: NSObjectProtocol?

  private static weak var sharedActiveController: BotSpotlightPanelController?

  init(workspace: NativeWorkspace, appearanceStore: ForgeAppearanceStore) {
    self.workspace = workspace
    self.appearanceStore = appearanceStore
    super.init()
    Self.sharedActiveController = self
    registerGlobalHotKey()
    spotlightObserver = NotificationCenter.default.addObserver(
      forName: .forgeOpenBotSpotlight,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor in
        self?.toggle()
      }
    }
  }

  deinit {
    if let hotKeyRef { UnregisterEventHotKey(hotKeyRef) }
    if let hotKeyHandlerRef { RemoveEventHandler(hotKeyHandlerRef) }
    if let localKeyMonitor { NSEvent.removeMonitor(localKeyMonitor) }
    if let resignObserver { NotificationCenter.default.removeObserver(resignObserver) }
    if let spotlightObserver { NotificationCenter.default.removeObserver(spotlightObserver) }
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
    let hotKeyID = EventHotKeyID(signature: OSType(0x46474254), id: 1) // 'FGBT'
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
    NotificationCenter.default.post(name: .forgeNavigateDestination, object: DetaillessDestination.bot)
    NSApp.activate(ignoringOtherApps: true)
    if let mainWindow = NSApp.windows.first(where: { !($0 is BotSpotlightPanel) && $0.canBecomeMain }) {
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
    let screen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main
    let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
    let width: CGFloat = 640
    let hasHistory = !(workspace.thread?.messages.isEmpty ?? true) || workspace.busy
    let height: CGFloat = hasHistory ? 420 : 108
    let x = visible.midX - width / 2
    let y = visible.maxY - min(visible.height * 0.22, 180) - height
    panel.setFrame(NSRect(x: x, y: max(visible.minY + 40, y), width: width, height: height), display: true)
  }

  private func installLocalKeyMonitor() {
    removeLocalKeyMonitor()
    localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
      if event.keyCode == 53 { // Escape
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
  @ObservedObject var workspace: NativeWorkspace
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
  @ObservedObject var workspace: NativeWorkspace
  @Environment(\.forgeTheme) private var theme
  @FocusState private var inputFocused: Bool
  let onClose: () -> Void
  let onExpandToMain: () -> Void

  private var messages: [ChatMessage] {
    workspace.thread?.messages ?? []
  }

  private var canSend: Bool {
    !workspace.busy && !workspace.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        Image(systemName: workspace.busy ? "sparkles" : "sparkle")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(workspace.busy ? theme.semantic.running.color : theme.semantic.accent.color)
          .frame(width: 24, height: 24)

        TextField("向 Forge Bot 提问或下达指令… (Enter 发送 · Esc 收起)", text: $workspace.draft)
          .textFieldStyle(.plain)
          .font(.system(size: 15, weight: .regular))
          .foregroundStyle(theme.ink.primary.color)
          .focused($inputFocused)
          .onSubmit {
            submitDraft()
          }

        if workspace.busy {
          Button {
            Task { await workspace.cancel() }
          } label: {
            Image(systemName: "stop.fill")
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(theme.semantic.failed.color)
              .frame(width: 26, height: 26)
              .background(theme.surfaces.controlSecondary.color, in: Circle())
          }
          .buttonStyle(.plain)
          .help("停止生成")
        } else {
          Button {
            submitDraft()
          } label: {
            Image(systemName: "arrow.up.circle.fill")
              .font(.system(size: 20))
              .foregroundStyle(canSend ? theme.semantic.accent.color : theme.ink.tertiary.color)
          }
          .buttonStyle(.plain)
          .disabled(!canSend)
          .help("发送 (Enter)")
        }

        Button {
          onExpandToMain()
        } label: {
          Image(systemName: "arrow.up.forward.app")
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 26, height: 26)
            .forgeHoverFill(cornerRadius: 6)
        }
        .buttonStyle(.plain)
        .help("在主窗口继续处理")
      }
      .padding(.horizontal, 16)
      .frame(height: 58)

      if !messages.isEmpty || workspace.busy {
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)

        ScrollViewReader { proxy in
          ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
              ForEach(Array(messages.suffix(8).enumerated()), id: \.offset) { idx, msg in
                if msg.role == "user" {
                  HStack {
                    Spacer(minLength: 40)
                    Text(msg.text)
                      .font(.system(size: 13))
                      .foregroundStyle(theme.ink.primary.color)
                      .padding(.horizontal, 12)
                      .padding(.vertical, 8)
                      .background(
                        theme.surfaces.userBubble.color,
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                      )
                  }
                  .id(idx)
                } else {
                  ForgeContentRenderView(
                    text: msg.text,
                    style: .from(theme),
                    componentResolver: { id in
                      workspace.extensionHost.resolveActiveComponent(id: id)
                    }
                  )
                  .id(idx)
                }
              }

              if workspace.busy {
                VStack(alignment: .leading, spacing: 6) {
                  HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text(workspace.liveActivity?.lastActivity ?? "正在思考与执行…")
                      .font(.system(size: 11.5, weight: .medium))
                      .foregroundStyle(theme.ink.secondary.color)
                      .lineLimit(1)
                  }
                  if !workspace.streamedAnswer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text(workspace.streamedAnswer)
                      .font(.system(size: 13))
                      .foregroundStyle(theme.ink.primary.color)
                      .fixedSize(horizontal: false, vertical: true)
                  }
                }
                .id("spotlight-streaming")
              }
            }
            .padding(16)
          }
          .onChange(of: messages.count) { _ in
            if workspace.busy {
              proxy.scrollTo("spotlight-streaming", anchor: .bottom)
            } else if !messages.isEmpty {
              proxy.scrollTo(max(0, min(7, messages.count - 1)), anchor: .bottom)
            }
          }
          .onChange(of: workspace.streamedAnswer) { _ in
            if workspace.busy {
              proxy.scrollTo("spotlight-streaming", anchor: .bottom)
            }
          }
        }
        .frame(maxHeight: 312)
      }

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.6))
        .frame(height: 0.5)

      HStack(spacing: 10) {
        Text("⌥Space 唤醒 · Esc 收起")
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
        if !messages.isEmpty {
          Button("新对话") {
            workspace.newThread()
          }
          .buttonStyle(.forgeGhost)
        }
        Button("在主窗口继续") {
          onExpandToMain()
        }
        .buttonStyle(.forgeSecondary)
      }
      .padding(.horizontal, 14)
      .frame(height: 36)
    }
    .background(
      theme.surfaces.canvasOpaque.color,
      in: RoundedRectangle(cornerRadius: 16, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 16, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 1)
    )
    .onAppear {
      inputFocused = true
    }
  }

  private func submitDraft() {
    guard canSend else { return }
    Task {
      await workspace.send()
    }
  }
}
