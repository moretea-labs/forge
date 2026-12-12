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
            NotificationCenter.default.post(name: .forgeOpenActivityPanel, object: itemId)
          } else {
            NotificationCenter.default.post(name: .forgeNavigateDestination, object: destination)
          }
        },
        onOpenSpotlight: { [weak self] in
          self?.closePopover()
          NotificationCenter.default.post(name: .forgeOpenBotSpotlight, object: nil)
        }
      )
    )
  }

  private func bindWorkspace() {
    Publishers.CombineLatest4(
      workspace.$busy,
      workspace.$planningAutopilotStatuses,
      workspace.$userRequests,
      workspace.$records
    )
    .receive(on: RunLoop.main)
    .sink { [weak self] _, _, _, _ in
      self?.refreshStatusAppearance()
    }
    .store(in: &cancellables)
  }

  private func computeRunningAndPending() -> (running: Bool, pendingCount: Int) {
    let activeItems = DetaillessActivityProjectionEngine.build(
      records: workspace.records,
      autopilotStatuses: workspace.planningAutopilotStatuses,
      projectName: workspace.semanticProject?.displayName ?? workspace.project?.displayName
    )
    let hasActiveTask = activeItems.contains(where: { $0.actuallyRunning })
    let pending = DetaillessInboxProjectionEngine.build(
      from: workspace.relevantUserRequests,
      includeResolved: false
    ).count
    return (workspace.busy || hasActiveTask, pending)
  }

  private func refreshStatusAppearance() {
    let state = computeRunningAndPending()
    isRunning = state.running
    pendingDecisionCount = state.pendingCount

    if isRunning {
      startAnimationIfNeeded()
    } else {
      stopAnimation()
    }
    updateStatusIcon()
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
    let size = NSSize(width: 18, height: 18)
    let image = NSImage(size: size, flipped: false) { rect in
      NSColor.labelColor.setStroke()
      NSColor.labelColor.setFill()
      let center = NSPoint(x: rect.midX, y: rect.midY)

      if running {
        // Outer rotating arc spinner + inner Forge dot
        let radius: CGFloat = 6.2
        let startAngle = CGFloat(frame) * -45.0
        let arc = NSBezierPath()
        arc.lineWidth = 1.75
        arc.lineCapStyle = .round
        arc.appendArc(withCenter: center, radius: radius, startAngle: startAngle, endAngle: startAngle + 230.0, clockwise: false)
        arc.stroke()

        let dotRect = NSRect(x: center.x - 2.1, y: center.y - 2.1, width: 4.2, height: 4.2)
        NSBezierPath(ovalIn: dotRect).fill()
      } else {
        // Crisp idle Forge emblem (ring + inner diamond/spark)
        let ring = NSBezierPath(ovalIn: NSRect(x: center.x - 6, y: center.y - 6, width: 12, height: 12))
        ring.lineWidth = 1.4
        ring.stroke()

        let dotRect = NSRect(x: center.x - 2.0, y: center.y - 2.0, width: 4.0, height: 4.0)
        NSBezierPath(ovalIn: dotRect).fill()
      }
      return true
    }
    image.isTemplate = true
    return image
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
         popWin.frame.insetBy(dx: -8, dy: -8).contains(mouse) {
        self.scheduleHoverClose()
        return
      }
      self.closePopover()
    }
  }
}

private struct ForgeMenuBarPopoverHostView: View {
  @ObservedObject var workspace: NativeWorkspace
  @ObservedObject var appearanceStore: ForgeAppearanceStore
  @Environment(\.colorScheme) private var systemColorScheme
  let onOpenMainWindow: (DetaillessDestination, String?) -> Void
  let onOpenSpotlight: () -> Void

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
  @ObservedObject var workspace: NativeWorkspace
  @Environment(\.forgeTheme) private var theme
  let onOpenMainWindow: (DetaillessDestination, String?) -> Void
  let onOpenSpotlight: () -> Void

  private var activeTasks: [DetaillessActivityItem] {
    DetaillessActivityProjectionEngine.build(
      records: workspace.records,
      autopilotStatuses: workspace.planningAutopilotStatuses,
      projectName: workspace.semanticProject?.displayName ?? workspace.project?.displayName
    ).filter { $0.actuallyRunning || $0.status == .waitingDecision || $0.status == .blocked }
  }

  private var pendingDecisions: [DetaillessInboxDedupeItem] {
    DetaillessInboxProjectionEngine.build(from: workspace.relevantUserRequests, includeResolved: false)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Text("Forge 状态")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)

        if workspace.busy || activeTasks.contains(where: { $0.actuallyRunning }) {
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
          Image(systemName: "magnifyingglass")
            .font(.system(size: 11.5, weight: .medium))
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

      ScrollView {
        VStack(alignment: .leading, spacing: 10) {
          if workspace.busy {
            Button {
              onOpenMainWindow(.bot, nil)
            } label: {
              HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                VStack(alignment: .leading, spacing: 2) {
                  Text("Bot 当前对话")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                  Text(workspace.liveActivity?.lastActivity ?? "正在执行中…")
                    .font(.system(size: 11))
                    .foregroundStyle(theme.ink.secondary.color)
                    .lineLimit(1)
                }
                Spacer(minLength: 0)
              }
              .padding(8)
              .background(
                theme.surfaces.card.color,
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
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
                onOpenMainWindow(.activity, item.id)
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
                onOpenMainWindow(.inbox, nil)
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

          if !workspace.busy && activeTasks.isEmpty && pendingDecisions.isEmpty {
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
    .background(theme.surfaces.canvasOpaque.color)
  }
}
