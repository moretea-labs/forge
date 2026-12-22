import AppKit
import Combine
import SwiftUI

private final class StatusItemHoverView: NSView {
  var onMouseEntered: (() -> Void)?
  var onMouseExited: (() -> Void)?
  private var trackingArea: NSTrackingArea?

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let trackingArea {
      removeTrackingArea(trackingArea)
    }
    let area = NSTrackingArea(
      rect: bounds,
      options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
      owner: self,
      userInfo: nil
    )
    addTrackingArea(area)
    trackingArea = area
  }

  override func mouseEntered(with event: NSEvent) {
    super.mouseEntered(with: event)
    onMouseEntered?()
  }

  override func mouseExited(with event: NSEvent) {
    super.mouseExited(with: event)
    onMouseExited?()
  }
}

@MainActor
final class ForgeMenuBarController: NSObject, NSPopoverDelegate {
  private let workspace: NativeWorkspace
  private let appearanceStore: ForgeAppearanceStore
  private let statusItem: NSStatusItem
  private let popover: NSPopover
  private var cancellables: Set<AnyCancellable> = []
  private var animationTimer: Timer?
  private var animationFrame: Int = 0
  private var hoverOpenTask: Task<Void, Never>?
  private var hoverCloseTask: Task<Void, Never>?
  private var openedByHover = false
  private var isPinnedByClick = false
  private var isRunning = false
  private var pendingDecisionCount = 0
  private var statusImageCache: [String: NSImage] = [:]

  init(workspace: NativeWorkspace, appearanceStore: ForgeAppearanceStore) {
    self.workspace = workspace
    self.appearanceStore = appearanceStore
    self.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    self.popover = NSPopover()
    super.init()

    setupStatusButton()
    setupPopover()
    bindWorkspace()
    refreshStatusAppearance()
  }

  deinit {
    animationTimer?.invalidate()
    hoverOpenTask?.cancel()
    hoverCloseTask?.cancel()
  }

  private func setupStatusButton() {
    guard let button = statusItem.button else { return }
    button.target = self
    button.action = #selector(togglePopover(_:))
    button.sendAction(on: [.leftMouseUp, .rightMouseUp])
    button.toolTip = L10n.t("menubar.tooltip")

    let hoverView = StatusItemHoverView(frame: button.bounds)
    hoverView.autoresizingMask = [.width, .height]
    hoverView.onMouseEntered = { [weak self] in
      self?.scheduleHoverOpen()
    }
    hoverView.onMouseExited = { [weak self] in
      self?.scheduleHoverClose()
    }
    button.addSubview(hoverView)
  }

  private func setupPopover() {
    popover.behavior = .transient
    popover.animates = true
    popover.delegate = self
    popover.contentSize = NSSize(width: 340, height: 360)
    popover.contentViewController = NSHostingController(
      rootView: ForgeMenuBarPopoverHostView(
        workspace: workspace,
        appearanceStore: appearanceStore,
        onOpenMainWindow: { [weak self] destination, activityItemId in
          self?.closePopover()
          NSApp.activate(ignoringOtherApps: true)
          if let mainWindow = NSApp.windows.first(where: { $0.canBecomeMain }) {
            if mainWindow.isMiniaturized {
              mainWindow.deminiaturize(nil)
            }
            mainWindow.makeKeyAndOrderFront(nil)
          }
          if destination == .requirements, let itemId = activityItemId, !itemId.isEmpty {
            ForgeWindowRouter.shared.openTaskItem(itemId)
          } else if let itemId = activityItemId, !itemId.isEmpty {
            ForgeWindowRouter.shared.openActivityPanel(itemId: itemId)
          } else {
            ForgeWindowRouter.shared.navigate(to: destination)
          }
        },
        onOpenSpotlight: { [weak self] in
          self?.closePopover()
          ForgeWindowRouter.shared.send(.openBotSpotlight)
        }
      )
    )
  }

  private func bindWorkspace() {
    Publishers.CombineLatest4(
      workspace.executionRegistry.$runningThreadIds,
      workspace.automationStore.$planningAutopilotStatuses,
      workspace.userRequestsStatusStore.$userRequests,
      workspace.$records
    )
    .receive(on: RunLoop.main)
    .sink { [weak self] _, _, _, _ in
      self?.refreshStatusAppearance()
    }
    .store(in: &cancellables)

    Publishers.Merge3(
      workspace.$repoId.dropFirst().map { _ in () },
      workspace.$selectedProjectId.dropFirst().map { _ in () },
      workspace.globalActivityStore.$records.dropFirst().map { _ in () }
    )
    .receive(on: RunLoop.main)
    .sink { [weak self] _ in
      self?.refreshStatusAppearance()
    }
    .store(in: &cancellables)

    ForgeMascotStore.shared.$style
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        self?.updateStatusIcon()
      }
      .store(in: &cancellables)
  }

  private func computeRunningAndPending() -> (running: Bool, pendingCount: Int) {
    let hasActiveTask =
      workspace.cachedScopedActivityItems.contains(where: { $0.actuallyRunning })
      || workspace.globalActivityItems.contains(where: { $0.actuallyRunning })
    let pending = workspace.cachedPendingDecisionCards.count
    return (workspace.hasAnyRunningExecution || hasActiveTask, pending)
  }

  private func refreshStatusAppearance() {
    let state = computeRunningAndPending()
    let changed = state.running != isRunning || state.pendingCount != pendingDecisionCount
    isRunning = state.running
    pendingDecisionCount = state.pendingCount

    if isRunning {
      startAnimationIfNeeded()
    } else {
      stopAnimation()
    }
    if changed || statusItem.button?.image == nil {
      updateStatusIcon()
    }
  }

  private func startAnimationIfNeeded() {
    guard animationTimer == nil else { return }
    guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
      animationFrame = 0
      return
    }
    let timer = Timer(timeInterval: 0.22, repeats: true) { [weak self] _ in
      Task { @MainActor in
        guard let self else { return }
        self.animationFrame = (self.animationFrame + 1) % 8
        self.updateStatusIcon()
      }
    }
    RunLoop.main.add(timer, forMode: .common)
    animationTimer = timer
  }

  private func stopAnimation() {
    animationTimer?.invalidate()
    animationTimer = nil
    animationFrame = 0
  }

  private func updateStatusIcon() {
    guard let button = statusItem.button else { return }
    button.image = renderStatusImage(running: isRunning, frame: animationFrame)
    if pendingDecisionCount > 0 {
      button.title = " \(pendingDecisionCount)"
      button.imagePosition = .imageLeading
    } else {
      button.title = ""
      button.imagePosition = .imageOnly
    }
  }

  private func renderStatusImage(running: Bool, frame: Int) -> NSImage {
    let style = ForgeMascotStore.shared.style
    let key = "\(style.rawValue)-\(running)-\(frame)"
    if let cached = statusImageCache[key] {
      return cached
    }
    let rendered = ForgeMascotIconRenderer.renderMenuBarIcon(
      style: style,
      running: running,
      frame: frame
    )
    statusImageCache[key] = rendered
    return rendered
  }

  @objc private func togglePopover(_ sender: AnyObject?) {
    hoverOpenTask?.cancel()
    hoverCloseTask?.cancel()
    if popover.isShown {
      if openedByHover {
        openedByHover = false
        isPinnedByClick = true
      } else {
        closePopover()
      }
    } else {
      showPopover(triggeredByHover: false)
    }
  }

  private func showPopover(triggeredByHover: Bool) {
    guard let button = statusItem.button, !popover.isShown else { return }
    openedByHover = triggeredByHover
    isPinnedByClick = !triggeredByHover
    popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
  }

  private func closePopover() {
    hoverOpenTask?.cancel()
    hoverCloseTask?.cancel()
    openedByHover = false
    isPinnedByClick = false
    if popover.isShown {
      popover.performClose(nil)
    }
  }

  private func scheduleHoverOpen() {
    hoverCloseTask?.cancel()
    guard !popover.isShown, !isPinnedByClick else { return }
    hoverOpenTask?.cancel()
    hoverOpenTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .milliseconds(180))
      guard let self, !Task.isCancelled, !self.isPinnedByClick else { return }
      self.showPopover(triggeredByHover: true)
    }
  }

  private func scheduleHoverClose() {
    hoverOpenTask?.cancel()
    hoverCloseTask?.cancel()
    guard openedByHover && !isPinnedByClick else { return }
    hoverCloseTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .milliseconds(320))
      guard let self, !Task.isCancelled, self.popover.isShown,
        self.openedByHover, !self.isPinnedByClick
      else { return }
      if let popWin = self.popover.contentViewController?.view.window {
        if popWin.isKeyWindow {
          self.openedByHover = false
          self.isPinnedByClick = true
          return
        }
        let mouse = NSEvent.mouseLocation
        if popWin.frame.insetBy(dx: -8, dy: -8).contains(mouse) {
          self.scheduleHoverClose()
          return
        }
      }
      if let button = self.statusItem.button,
        let buttonWindow = button.window
      {
        let buttonRect = buttonWindow.convertToScreen(button.convert(button.bounds, to: nil))
        if buttonRect.insetBy(dx: -4, dy: -4).contains(NSEvent.mouseLocation) {
          self.scheduleHoverClose()
          return
        }
      }
      self.closePopover()
    }
  }

  private func handlePopoverDidClose() {
    hoverOpenTask?.cancel()
    hoverCloseTask?.cancel()
    openedByHover = false
    isPinnedByClick = false
  }

  nonisolated func popoverDidClose(_ notification: Notification) {
    Task { @MainActor [weak self] in
      self?.handlePopoverDidClose()
    }
  }
}

private struct ForgeMenuBarPopoverHostView: View {
  let workspace: NativeWorkspace
  @ObservedObject var appearanceStore: ForgeAppearanceStore
  @ObservedObject var languageStore = ForgeLanguageStore.shared
  @Environment(\.colorScheme) private var systemColorScheme
  let onOpenMainWindow: (DetaillessDestination, String?) -> Void
  let onOpenSpotlight: () -> Void

  init(
    workspace: NativeWorkspace,
    appearanceStore: ForgeAppearanceStore,
    onOpenMainWindow: @escaping (DetaillessDestination, String?) -> Void,
    onOpenSpotlight: @escaping () -> Void
  ) {
    self.workspace = workspace
    self._appearanceStore = ObservedObject(wrappedValue: appearanceStore)
    self.onOpenMainWindow = onOpenMainWindow
    self.onOpenSpotlight = onOpenSpotlight
  }

  private var activeTheme: ForgeTheme {
    appearanceStore.theme(for: systemColorScheme)
  }

  var body: some View {
    ForgeMenuBarPopoverView(
      workspace: workspace,
      onOpenMainWindow: onOpenMainWindow,
      onOpenSpotlight: onOpenSpotlight
    )
    .environment(\.forgeTheme, activeTheme)
    .environment(\.locale, languageStore.resolvedLocale)
    .environment(\.forgeLocaleId, languageStore.resolvedLocaleId)
    .environmentObject(appearanceStore)
    .environmentObject(languageStore)
    .preferredColorScheme(appearanceStore.mode.colorScheme)
  }
}
