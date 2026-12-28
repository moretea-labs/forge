import AppKit
import Carbon
import Combine
import ForgeExtensionHost
import SwiftUI

private final class BotSpotlightPanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
}

enum BotSpotlightPresentationMode: String, Equatable, Sendable {
  case transientSpotlight
  case pinnedMini
}

enum BotSpotlightPanelPolicy {
  static func shouldHideOnResignKey(
    mode: BotSpotlightPresentationMode,
    hasChildWindows: Bool,
    isPopoverKeyWindow: Bool
  ) -> Bool {
    if mode == .pinnedMini { return false }
    if hasChildWindows || isPopoverKeyWindow { return false }
    return true
  }

  static func shouldConsumeEscapeEvent(
    isPanelKeyWindow: Bool,
    eventMatchesPanel: Bool
  ) -> Bool {
    isPanelKeyWindow && eventMatchesPanel
  }

  static func clampedFrame(
    _ desired: NSRect,
    within visible: NSRect,
    margin: CGFloat = 16
  ) -> NSRect {
    let minX = visible.minX + margin
    let maxX = max(minX, visible.maxX - desired.width - margin)
    let minY = visible.minY + margin
    let maxY = max(minY, visible.maxY - desired.height - margin)
    let x = min(max(desired.origin.x, minX), maxX)
    let y = min(max(desired.origin.y, minY), maxY)
    return NSRect(x: x, y: y, width: desired.width, height: desired.height)
  }

  static func collectionBehavior(for mode: BotSpotlightPresentationMode)
    -> NSWindow.CollectionBehavior
  {
    switch mode {
    case .transientSpotlight:
      return [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
    case .pinnedMini:
      return [.canJoinAllSpaces, .fullScreenAuxiliary]
    }
  }

  /// Resolves the bot/thread identity that must be restored in the main window
  /// when expanding from a pinned Mini Bot back to the full Bot workspace.
  static func handoverTarget(
    mode: BotSpotlightPresentationMode,
    pinnedBotId: String?,
    pinnedThreadId: String?,
    selectedBotId: String,
    selectedThreadId: String?
  ) -> (restoreBotId: String?, restoreThreadId: String?) {
    guard mode == .pinnedMini else { return (nil, nil) }
    let botToRestore: String? =
      (pinnedBotId.flatMap { $0.isEmpty ? nil : $0 }).flatMap { $0 != selectedBotId ? $0 : nil }
    let threadToRestore: String? =
      (pinnedThreadId.flatMap { $0.isEmpty ? nil : $0 }).flatMap {
        $0 != selectedThreadId ? $0 : nil
      }
    return (botToRestore, threadToRestore)
  }

  /// Safely hands off an unsent Spotlight draft to the main window composer
  /// without silently overwriting an existing non-empty main-window draft.
  static func handoffDraft(spotlightDraft: String, mainDraft: String) -> (nextMainDraft: String, transferred: Bool) {
    let incoming = spotlightDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !incoming.isEmpty else { return (mainDraft, false) }
    if mainDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return (spotlightDraft, true)
    }
    return (mainDraft, false)
  }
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
  private var moveObserver: NSObjectProtocol?
  private var spotlightCancellable: AnyCancellable?
  private let focusTrigger = PassthroughSubject<Void, Never>()
  private let pinnedState = BotSpotlightPinState()
  private var latestSpotlightDraft = ""
  private var pinnedOriginsByBot: [String: NSPoint] = [:]
  private let pinnedDefaultsKeyPrefix = "forge.botSpotlight.pinnedOrigin."

  private(set) var presentationMode: BotSpotlightPresentationMode = .transientSpotlight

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
    if let moveObserver { NotificationCenter.default.removeObserver(moveObserver) }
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

  func setPinned(_ pinned: Bool) {
    presentationMode = pinned ? .pinnedMini : .transientSpotlight
    pinnedState.isPinned = pinned
    if pinned {
      pinnedState.pinnedBotId = workspace.selectedBotId
      pinnedState.pinnedThreadId = workspace.selectedThreadId
    } else {
      pinnedState.pinnedBotId = nil
      pinnedState.pinnedThreadId = nil
    }
    if let panel {
      panel.collectionBehavior = BotSpotlightPanelPolicy.collectionBehavior(for: presentationMode)
      if pinned {
        savePinnedOrigin(
          panel.frame.origin,
          forBot: pinnedState.pinnedBotId ?? workspace.selectedBotId
        )
      }
    }
  }

  func togglePinned() {
    setPinned(presentationMode != .pinnedMini)
  }

  private func pinnedOriginKey(forBot botId: String) -> String {
    let normalized = botId.trimmingCharacters(in: .whitespacesAndNewlines)
    return "\(pinnedDefaultsKeyPrefix)\(normalized.isEmpty ? "default" : normalized)"
  }

  private func savePinnedOrigin(_ origin: NSPoint, forBot botId: String) {
    pinnedOriginsByBot[botId] = origin
    UserDefaults.standard.set(
      [Double(origin.x), Double(origin.y)], forKey: pinnedOriginKey(forBot: botId))
  }

  private func loadPinnedOrigin(forBot botId: String) -> NSPoint? {
    if let cached = pinnedOriginsByBot[botId] {
      return cached
    }
    guard
      let coords = UserDefaults.standard.array(forKey: pinnedOriginKey(forBot: botId)) as? [Double],
      coords.count == 2
    else {
      return nil
    }
    let point = NSPoint(x: coords[0], y: coords[1])
    pinnedOriginsByBot[botId] = point
    return point
  }

  func expandToMainWindow() {
    let handover = BotSpotlightPanelPolicy.handoverTarget(
      mode: presentationMode,
      pinnedBotId: pinnedState.pinnedBotId,
      pinnedThreadId: pinnedState.pinnedThreadId,
      selectedBotId: workspace.selectedBotId,
      selectedThreadId: workspace.selectedThreadId
    )
    if let restoreBotId = handover.restoreBotId {
      workspace.selectBot(restoreBotId)
    }
    if let restoreThreadId = handover.restoreThreadId,
      workspace.threads.contains(where: { $0.id == restoreThreadId })
    {
      workspace.selectThread(restoreThreadId)
    }
    let draftHandoff = BotSpotlightPanelPolicy.handoffDraft(
      spotlightDraft: latestSpotlightDraft,
      mainDraft: workspace.composerState.text
    )
    if draftHandoff.transferred {
      workspace.composerState.text = draftHandoff.nextMainDraft
    }
    hide()
    ForgeWindowRouter.shared.navigate(to: DetaillessDestination.bot)
    NSApp.activate(ignoringOtherApps: true)
    if let mainWindow = NSApp.windows.first(where: {
      !($0 is BotSpotlightPanel) && $0.canBecomeMain
    }) {
      mainWindow.makeKeyAndOrderFront(nil)
    }
  }

  private func selectPinnedBot(_ botId: String) {
    guard workspace.bots.contains(where: { $0.id == botId }) else { return }
    pinnedState.pinnedBotId = botId
    let existing =
      workspace.threads.first(where: {
        ($0.botId ?? ForgeBotProfile.defaultId) == botId && $0.hasMessages
      })
      ?? workspace.threads.first(where: { ($0.botId ?? ForgeBotProfile.defaultId) == botId })
    pinnedState.pinnedThreadId = existing?.id
  }

  private func newPinnedThread() {
    let targetBotId = pinnedState.pinnedBotId ?? workspace.selectedBotId
    workspace.newThread(botId: targetBotId, switchToAgentPage: false)
    pinnedState.pinnedBotId = targetBotId
    pinnedState.pinnedThreadId = workspace.selectedThreadId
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
    created.collectionBehavior = BotSpotlightPanelPolicy.collectionBehavior(for: presentationMode)
    created.isMovableByWindowBackground = true
    created.backgroundColor = .clear
    created.isOpaque = false
    created.hasShadow = true
    created.hidesOnDeactivate = false

    let rootView = BotSpotlightHostView(
      workspace: workspace,
      appearanceStore: appearanceStore,
      pinState: pinnedState,
      focusTrigger: focusTrigger,
      onTogglePin: { [weak self] in self?.togglePinned() },
      onSelectPinnedBot: { [weak self] botId in self?.selectPinnedBot(botId) },
      onNewPinnedThread: { [weak self] in self?.newPinnedThread() },
      onClose: { [weak self] in self?.hide() },
      onDraftChange: { [weak self] in self?.latestSpotlightDraft = $0 },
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
        let hasChildren = !(panel.childWindows?.isEmpty ?? true)
        let isPopoverKey =
          NSApp.keyWindow.map {
            $0.parent === panel || String(describing: type(of: $0)).contains("Popover")
          } ?? false
        guard
          BotSpotlightPanelPolicy.shouldHideOnResignKey(
            mode: self.presentationMode,
            hasChildWindows: hasChildren,
            isPopoverKeyWindow: isPopoverKey
          )
        else {
          return
        }
        self.hide()
      }
    }

    moveObserver = NotificationCenter.default.addObserver(
      forName: NSWindow.didMoveNotification,
      object: created,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor in
        guard let self, let panel = self.panel, self.presentationMode == .pinnedMini else { return }
        let ownerBotId = self.pinnedState.pinnedBotId ?? self.workspace.selectedBotId
        self.savePinnedOrigin(panel.frame.origin, forBot: ownerBotId)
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
    let nextFrame = BotSpotlightPanelPolicy.clampedFrame(
      NSRect(x: panel.frame.origin.x, y: nextY, width: panel.frame.width, height: targetHeight),
      within: visible,
      margin: 16
    )
    panel.setFrame(nextFrame, display: true, animate: true)
  }

  private func positionPanel(_ panel: BotSpotlightPanel) {
    let width: CGFloat = 640
    let targetThreadId =
      presentationMode == .pinnedMini
      ? (pinnedState.pinnedThreadId ?? workspace.selectedThreadId)
      : workspace.selectedThreadId
    let targetThread = workspace.threads.first(where: { $0.id == targetThreadId })
    let hasHistory =
      !(targetThread?.messages.isEmpty ?? true)
      || workspace.executionRegistry.isRunning(threadId: targetThreadId)
    let height: CGFloat = hasHistory ? 420 : 108
    let ownerBotId =
      presentationMode == .pinnedMini
      ? (pinnedState.pinnedBotId ?? workspace.selectedBotId)
      : workspace.selectedBotId
    if presentationMode == .pinnedMini, let savedOrigin = loadPinnedOrigin(forBot: ownerBotId) {
      let matchingScreen =
        NSScreen.screens.first(where: { $0.frame.contains(savedOrigin) }) ?? NSScreen.main
      let visible = matchingScreen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
      let clamped = BotSpotlightPanelPolicy.clampedFrame(
        NSRect(origin: savedOrigin, size: NSSize(width: width, height: height)),
        within: visible,
        margin: 16
      )
      panel.setFrame(clamped, display: true)
      return
    }
    let mouse = NSEvent.mouseLocation
    let screen =
      NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main
    let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
    let x = visible.midX - width / 2
    let y = visible.maxY - min(visible.height * 0.22, 180) - height
    let clamped = BotSpotlightPanelPolicy.clampedFrame(
      NSRect(x: x, y: y, width: width, height: height),
      within: visible,
      margin: 16
    )
    panel.setFrame(clamped, display: true)
  }

  private func installLocalKeyMonitor() {
    removeLocalKeyMonitor()
    localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
      guard event.keyCode == 53 else { return event }
      guard let self, let panel = self.panel,
        BotSpotlightPanelPolicy.shouldConsumeEscapeEvent(
          isPanelKeyWindow: panel.isKeyWindow,
          eventMatchesPanel: event.window === panel
        )
      else {
        return event
      }
      Task { @MainActor in
        self.hide()
      }
      return nil
    }
  }

  private func removeLocalKeyMonitor() {
    if let localKeyMonitor {
      NSEvent.removeMonitor(localKeyMonitor)
      self.localKeyMonitor = nil
    }
  }
}

@MainActor
private final class BotSpotlightPinState: ObservableObject {
  @Published var isPinned = false
  @Published var pinnedBotId: String?
  @Published var pinnedThreadId: String?
}

private struct BotSpotlightHostView: View {
  let workspace: NativeWorkspace
  @ObservedObject var appearanceStore: ForgeAppearanceStore
  @ObservedObject var pinState: BotSpotlightPinState
  @ObservedObject private var languageStore: ForgeLanguageStore = .shared
  let focusTrigger: PassthroughSubject<Void, Never>
  @Environment(\.colorScheme) private var systemColorScheme
  @State private var isInputFocused = false
  let onTogglePin: () -> Void
  let onSelectPinnedBot: (String) -> Void
  let onNewPinnedThread: () -> Void
  let onClose: () -> Void
  let onDraftChange: (String) -> Void
  let onExpandToMain: () -> Void
  let onLayoutHeightChange: (Bool) -> Void

  private var activeTheme: ForgeTheme {
    appearanceStore.theme(for: systemColorScheme)
  }

  var body: some View {
    BotSpotlightView(
      workspace: workspace,
      focusTrigger: focusTrigger,
      isPinned: pinState.isPinned,
      pinnedBotId: pinState.pinnedBotId,
      pinnedThreadId: pinState.pinnedThreadId,
      onTogglePin: onTogglePin,
      onSelectPinnedBot: onSelectPinnedBot,
      onNewPinnedThread: onNewPinnedThread,
      onFocusChange: { isInputFocused = $0 },
      onClose: onClose,
      onDraftChange: onDraftChange,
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
