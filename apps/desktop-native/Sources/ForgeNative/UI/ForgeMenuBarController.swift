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
final class ForgeMenuBarController: NSObject {
  private let workspace: NativeWorkspace
  private let appearanceStore: ForgeAppearanceStore
  private let statusItem: NSStatusItem
  private let popover: NSPopover
  private var cancellables: Set<AnyCancellable> = []
  private var animationTimer: Timer?
  private var animationFrame: Int = 0
  private var hoverOpenTask: Task<Void, Never>?
  private var hoverCloseTask: Task<Void, Never>?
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
    button.toolTip = "Forge 任务与状态预览"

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
    popover.contentSize = NSSize(width: 340, height: 360)
    popover.contentViewController = NSHostingController(
      rootView: ForgeMenuBarPopoverHostView(
        workspace: workspace,
        appearanceStore: appearanceStore,
        onOpenMainWindow: { [weak self] destination, activityItemId in
          self?.closePopover()
          NSApp.activate(ignoringOtherApps: true)
          if let mainWindow = NSApp.windows.first(where: { $0.canBecomeMain }) {
            mainWindow.makeKeyAndOrderFront(nil)
          }
          if let itemId = activityItemId, !itemId.isEmpty {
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

    ForgeMascotStore.shared.$style
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        self?.updateStatusIcon()
      }
      .store(in: &cancellables)
  }

  private func computeRunningAndPending() -> (running: Bool, pendingCount: Int) {
    let activeItems = workspace.cachedScopedActivityItems
    let hasActiveTask = activeItems.contains(where: { $0.actuallyRunning })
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
      closePopover()
    } else {
      showPopover()
    }
  }

  private func showPopover() {
    guard let button = statusItem.button, !popover.isShown else { return }
    popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
  }

  private func closePopover() {
    if popover.isShown {
      popover.performClose(nil)
    }
  }

  private func scheduleHoverOpen() {
    hoverCloseTask?.cancel()
    guard !popover.isShown else { return }
    hoverOpenTask?.cancel()
    hoverOpenTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .milliseconds(180))
      guard !Task.isCancelled else { return }
      self?.showPopover()
    }
  }

  private func scheduleHoverClose() {
    hoverOpenTask?.cancel()
    hoverCloseTask?.cancel()
    hoverCloseTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .milliseconds(320))
      guard let self, !Task.isCancelled, self.popover.isShown else { return }
      let mouse = NSEvent.mouseLocation
      if let popWin = self.popover.contentViewController?.view.window,
        popWin.frame.insetBy(dx: -8, dy: -8).contains(mouse)
      {
        self.scheduleHoverClose()
        return
      }
      self.closePopover()
    }
  }
}

private struct ForgeMenuBarPopoverHostView: View {
  let workspace: NativeWorkspace
  @ObservedObject var appearanceStore: ForgeAppearanceStore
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
    .environmentObject(appearanceStore)
    .preferredColorScheme(appearanceStore.mode.colorScheme)
  }
}

private struct ForgeMenuBarPopoverView: View {
  let workspace: NativeWorkspace
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
  @ObservedObject private var automationStore: AutomationWorkspaceStore
  @ObservedObject private var userRequestsStatusStore: UserRequestsStatusStore
  @State private var scopeRevision: UInt64 = 0
  @Environment(\.forgeTheme) private var theme
  let onOpenMainWindow: (DetaillessDestination, String?) -> Void
  let onOpenSpotlight: () -> Void

  init(
    workspace: NativeWorkspace,
    onOpenMainWindow: @escaping (DetaillessDestination, String?) -> Void,
    onOpenSpotlight: @escaping () -> Void
  ) {
    self.workspace = workspace
    self._executionRegistry = ObservedObject(wrappedValue: workspace.executionRegistry)
    self._automationStore = ObservedObject(wrappedValue: workspace.automationStore)
    self._userRequestsStatusStore = ObservedObject(wrappedValue: workspace.userRequestsStatusStore)
    self.onOpenMainWindow = onOpenMainWindow
    self.onOpenSpotlight = onOpenSpotlight
  }

  var body: some View {
    let _ = scopeRevision
    let activeTasks = workspace.cachedScopedActivityItems.filter {
      $0.actuallyRunning || $0.status == .waitingDecision || $0.status == .blocked
    }
    let pendingDecisions = workspace.cachedPendingDecisionCards
    let hasRunningExecution = executionRegistry.hasAnyRunning
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Text("Forge 状态")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)

        if hasRunningExecution || activeTasks.contains(where: { $0.actuallyRunning }) {
          ForgeMetaBadge(text: "执行中", tone: .caution, showDot: true)
        } else if !pendingDecisions.isEmpty {
          ForgeMetaBadge(text: "待确认 \(pendingDecisions.count)", tone: .caution, showDot: true)
        } else {
          ForgeMetaBadge(text: "空闲", tone: .neutral)
        }

        Spacer()

        Button {
          onOpenSpotlight()
        } label: {
          ForgeIcon(systemName: "magnifyingglass", size: 11.5)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 24, height: 24)
            .forgeHoverFill(cornerRadius: 6)
        }
        .buttonStyle(.plain)
        .help("唤醒 Bot Spotlight (⌥Space)")

        Button("主窗口") {
          onOpenMainWindow(.bot, nil)
        }
        .buttonStyle(.forgeSecondary)
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      ForgeScrollView {
        VStack(alignment: .leading, spacing: 10) {
          if hasRunningExecution {
            let runningThreadId =
              workspace.selectedThreadId.flatMap { workspace.isThreadRunning($0) ? $0 : nil }
              ?? workspace.runningThreadIds.first
            let runningStream = workspace.streamState(for: runningThreadId)
            Button {
              onOpenMainWindow(.bot, nil)
            } label: {
              HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                VStack(alignment: .leading, spacing: 2) {
                  Text(
                    workspace.runningThreadIds.count > 1
                      ? "Bot 对话执行中 (\(workspace.runningThreadIds.count))"
                      : "Bot 当前对话"
                  )
                  .font(.system(size: 12, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                  Text(
                    BotLiveFeedbackProjection.liveStatusLine(
                      busy: true,
                      liveActivity: runningStream.liveActivity,
                      admissionReceipt: nil,
                      hasPendingDecision: !pendingDecisions.isEmpty,
                      hasStreamedAnswer: !runningStream.streamedAnswer.trimmingCharacters(
                        in: .whitespacesAndNewlines
                      ).isEmpty
                    ) ?? "正在处理中…"
                  )
                  .font(.system(size: 11))
                  .foregroundStyle(theme.ink.secondary.color)
                  .lineLimit(1)
                }
                Spacer(minLength: 0)
              }
              .padding(9)
              .background(
                theme.surfaces.card.color,
                in: RoundedRectangle(cornerRadius: 10, style: .continuous)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                  .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
              )
            }
            .buttonStyle(.plain)
          }

          if !activeTasks.isEmpty {
            Text("活跃任务 (\(activeTasks.count))")
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(theme.ink.tertiary.color)

            ForEach(activeTasks.prefix(6)) { item in
              Button {
                onOpenMainWindow(.requirements, item.id)
              } label: {
                HStack(spacing: 8) {
                  ForgeStatusDot(status: item.status, size: 7)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    if !item.stageSummary.isEmpty {
                      Text(item.stageSummary)
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.ink.secondary.color)
                        .lineLimit(1)
                    }
                  }
                  Spacer(minLength: 0)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .forgeHoverFill(cornerRadius: 7)
              }
              .buttonStyle(.plain)
            }
          }

          if !pendingDecisions.isEmpty {
            Text("待我确认 (\(pendingDecisions.count))")
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.top, 2)

            ForEach(pendingDecisions.prefix(4)) { item in
              Button {
                onOpenMainWindow(.bot, nil)
              } label: {
                HStack(spacing: 8) {
                  ForgeStatusDot(status: .waitingDecision, size: 7)
                  Text(item.primaryRequest.title)
                    .font(.system(size: 11.5))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  Spacer(minLength: 0)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .forgeHoverFill(cornerRadius: 7)
              }
              .buttonStyle(.plain)
            }
          }

          if !hasRunningExecution && activeTasks.isEmpty && pendingDecisions.isEmpty {
            Text("当前没有运行中或待确认任务")
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(maxWidth: .infinity, alignment: .center)
              .padding(.vertical, 28)
          }
        }
        .padding(12)
      }
    }
    .background(theme.surfaces.warmCanvas.color)
    .onReceive(
      Publishers.Merge4(
        workspace.$records.dropFirst().map { _ in () },
        workspace.$repoId.dropFirst().map { _ in () },
        workspace.$selectedProjectId.dropFirst().map { _ in () },
        workspace.$semanticProjects.dropFirst().map { _ in () }
      )
      .receive(on: RunLoop.main)
    ) { _ in
      scopeRevision &+= 1
    }
  }
}
