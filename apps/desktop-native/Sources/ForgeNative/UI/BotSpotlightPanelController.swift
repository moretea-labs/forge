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
  private let focusTrigger = PassthroughSubject<Void, Never>()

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
    DispatchQueue.main.async { [weak self] in
      self?.focusTrigger.send(())
    }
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
      focusTrigger: focusTrigger,
      onClose: { [weak self] in self?.hide() },
      onExpandToMain: { [weak self] in self?.expandToMainWindow() },
      onLayoutHeightChange: { [weak self] hasExpandedContent in
        self?.updatePanelHeight(expanded: hasExpandedContent)
      }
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
        guard let self, let panel = self.panel else { return }
        if let children = panel.childWindows, !children.isEmpty { return }
        if let keyWin = NSApp.keyWindow,
          keyWin.parent === panel || String(describing: type(of: keyWin)).contains("Popover")
        {
          return
        }
        self.hide()
      }
    }

    self.panel = created
    return created
  }

  private func updatePanelHeight(expanded: Bool) {
    guard let panel, panel.isVisible else { return }
    let targetHeight: CGFloat = expanded ? 420 : 108
    guard abs(panel.frame.height - targetHeight) > 1 else { return }
    let screen = panel.screen ?? NSScreen.main
    let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
    let topY = panel.frame.maxY
    let nextY = max(visible.minY + 40, topY - targetHeight)
    let nextFrame = NSRect(x: panel.frame.origin.x, y: nextY, width: panel.frame.width, height: targetHeight)
    panel.setFrame(nextFrame, display: true, animate: true)
  }

  private func positionPanel(_ panel: BotSpotlightPanel) {
    let mouse = NSEvent.mouseLocation
    let screen =
      NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main
    let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
    let width: CGFloat = 640
    let hasHistory = !(workspace.thread?.messages.isEmpty ?? true) || workspace.isActiveThreadBusy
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
  @ObservedObject private var languageStore: ForgeLanguageStore = .shared
  let focusTrigger: PassthroughSubject<Void, Never>
  @Environment(\.colorScheme) private var systemColorScheme
  @State private var isInputFocused = false
  let onClose: () -> Void
  let onExpandToMain: () -> Void
  let onLayoutHeightChange: (Bool) -> Void

  private var activeTheme: ForgeTheme {
    appearanceStore.theme(for: systemColorScheme)
  }

  var body: some View {
    BotSpotlightView(
      workspace: workspace,
      focusTrigger: focusTrigger,
      onFocusChange: { isInputFocused = $0 },
      onClose: onClose,
      onExpandToMain: onExpandToMain,
      onLayoutHeightChange: onLayoutHeightChange
    )
    .forgeGlassOverlay(
      cornerRadius: 22,
      material: .hudWindow,
      blendingMode: .behindWindow,
      isFocused: isInputFocused
    )
    .environment(\.forgeTheme, activeTheme)
    .environment(\.forgeLocaleId, languageStore.resolvedLocaleId)
    .environment(\.locale, languageStore.resolvedLocale)
    .environmentObject(appearanceStore)
    .environmentObject(languageStore)
    .preferredColorScheme(appearanceStore.mode.colorScheme)
  }
}
