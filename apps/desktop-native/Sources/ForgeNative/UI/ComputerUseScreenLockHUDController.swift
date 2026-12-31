import AppKit
import Combine
import SwiftUI

private final class ComputerUseLockHUDPanel: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

enum ComputerUseScreenLockHUDPolicy {
  static func shouldShowHUD(
    snapshot: ComputerUseFeedbackProjection.Snapshot
  ) -> Bool {
    switch snapshot.lockState {
    case .controlling, .takingOver:
      return snapshot.isExternalDesktop
    case .handedOff:
      return true
    case .idle, .completed, .failed:
      return false
    }
  }

  static func topCenterFrame(
    size: NSSize,
    within visible: NSRect,
    topMargin: CGFloat = 14
  ) -> NSRect {
    let clampedWidth = min(size.width, max(240, visible.width - 32))
    let clampedHeight = min(size.height, max(42, visible.height - topMargin - 16))
    let x = visible.midX - clampedWidth / 2
    let y = max(visible.minY + 16, visible.maxY - clampedHeight - topMargin)
    return NSRect(x: x, y: y, width: clampedWidth, height: clampedHeight)
  }

  static func selectScreenFrame(
    for point: NSPoint,
    candidates: [NSRect],
    fallback: NSRect
  ) -> NSRect {
    candidates.first(where: { $0.contains(point) }) ?? fallback
  }

  static func preferredPanelSize(isPreviewExpanded: Bool, hasPreview: Bool) -> NSSize {
    if isPreviewExpanded && hasPreview {
      return NSSize(width: 460, height: 224)
    }
    return NSSize(width: 460, height: 42)
  }

  /// Picks the display currently containing the HUD's center when visible;
  /// falls back to `fallback` if the previous display was disconnected.
  static func selectScreenFrameForExistingPanel(
    currentFrame: NSRect,
    candidates: [NSRect],
    fallback: NSRect
  ) -> NSRect {
    let center = NSPoint(x: currentFrame.midX, y: currentFrame.midY)
    if let match = candidates.first(where: { $0.contains(center) }) {
      return match
    }
    if let best = candidates
      .map({ (screen: $0, area: $0.intersection(currentFrame).width * $0.intersection(currentFrame).height) })
      .filter({ $0.area > 0 })
      .max(by: { $0.area < $1.area })
    {
      return best.screen
    }
    return fallback
  }

  /// Computes the target panel frame while preserving the user's dragged position
  /// and keeping the top edge (`maxY`) anchored when expanding or collapsing preview.
  static func repositionFrame(
    currentFrame: NSRect?,
    preferredSize: NSSize,
    within visible: NSRect,
    topMargin: CGFloat = 14,
    edgeMargin: CGFloat = 16
  ) -> NSRect {
    guard let currentFrame else {
      return topCenterFrame(size: preferredSize, within: visible, topMargin: topMargin)
    }
    let clampedWidth = min(preferredSize.width, max(240, visible.width - edgeMargin * 2))
    let clampedHeight = min(preferredSize.height, max(42, visible.height - topMargin - edgeMargin))
    let minX = visible.minX + edgeMargin
    let maxX = max(minX, visible.maxX - clampedWidth - edgeMargin)
    let x = min(max(currentFrame.midX - clampedWidth / 2, minX), maxX)
    let minY = visible.minY + edgeMargin
    let maxY = max(minY, visible.maxY - clampedHeight - topMargin)
    let anchoredOriginY = currentFrame.maxY - clampedHeight
    let y = min(max(anchoredOriginY, minY), maxY)
    return NSRect(x: x, y: y, width: clampedWidth, height: clampedHeight)
  }
}

@MainActor
final class ComputerUseScreenLockHUDState: ObservableObject {
  @Published var lockState: ComputerUseFeedbackProjection.LockState = .idle
  @Published var actionSummary: String?
  @Published var progressLabel: String?
  @Published var activeAppName: String?
  @Published var previewSource: ComputerUseFeedbackProjection.PreviewSource?
  @Published var activeCoordinate: ComputerUseFeedbackProjection.NormalizedPoint?
  @Published var activeCoordinateLabel: String?
  @Published var isPreviewExpanded: Bool = false
  @Published var targetThreadId: String?
}

/// Non-activating floating desktop HUD shown while Forge Bot controls external macOS apps.
/// Mirrors `BrowserControlSurfaceOverlay` with pulsing status dot, target app + action label,
/// one-click Stop & Take Over, and brief auto-dismissing handoff receipt.
@MainActor
final class ComputerUseScreenLockHUDController: NSObject {
  private let workspace: NativeWorkspace
  private let appearanceStore: ForgeAppearanceStore
  private let hudState = ComputerUseScreenLockHUDState()
  private var panel: ComputerUseLockHUDPanel?
  private var cancellables: Set<AnyCancellable> = []
  private var takeoverThreadId: String?
  private var receiptDismissTask: Task<Void, Never>?

  init(workspace: NativeWorkspace, appearanceStore: ForgeAppearanceStore) {
    self.workspace = workspace
    self.appearanceStore = appearanceStore
    super.init()
    observeWorkspace()
  }

  private func observeWorkspace() {
    let backgroundLiveUpdates = workspace.executionRegistry.$runningThreadIds
      .map { [weak self] ids -> AnyPublisher<Void, Never> in
        guard let self, !ids.isEmpty else {
          return Empty<Void, Never>().eraseToAnyPublisher()
        }
        let publishers = ids.sorted().map { threadId in
          self.workspace.executionRegistry.streamState(for: threadId).$liveActivity
            .map { _ in () }
            .eraseToAnyPublisher()
        }
        return Publishers.MergeMany(publishers).eraseToAnyPublisher()
      }
      .switchToLatest()
      .eraseToAnyPublisher()

    Publishers.Merge4(
      workspace.streamState.$liveActivity.map { _ in () }.eraseToAnyPublisher(),
      workspace.$selectedThreadId.map { _ in () }.eraseToAnyPublisher(),
      workspace.executionRegistry.$runningThreadIds.map { _ in () }.eraseToAnyPublisher(),
      backgroundLiveUpdates
    )
    .receive(on: RunLoop.main)
    .sink { [weak self] in
      self?.refreshHUD()
    }
    .store(in: &cancellables)
  }

  private func activeCandidate() -> (threadId: String?, snapshot: ComputerUseFeedbackProjection.Snapshot)? {
    // Check selected thread first, then any running background session.
    var orderedIds: [String] = []
    if let selected = workspace.selectedThreadId {
      orderedIds.append(selected)
    }
    for id in workspace.executionRegistry.runningThreadIds where !orderedIds.contains(id) {
      orderedIds.append(id)
    }

    var fallbackCandidate: (threadId: String?, snapshot: ComputerUseFeedbackProjection.Snapshot)?
    for threadId in orderedIds {
      let events = workspace.executionRegistry.streamState(for: threadId).liveActivity?.events
        ?? (threadId == workspace.selectedThreadId ? workspace.liveActivity?.events : nil)
      let isTakeover = takeoverThreadId == threadId
      let snap = ComputerUseFeedbackProjection.snapshot(from: events, takeoverRequested: isTakeover)
      if ComputerUseScreenLockHUDPolicy.shouldShowHUD(snapshot: snap) {
        if snap.lockState == .controlling || snap.lockState == .takingOver {
          return (threadId, snap)
        }
        if fallbackCandidate == nil {
          fallbackCandidate = (threadId, snap)
        }
      }
    }
    if let fallbackCandidate {
      return fallbackCandidate
    }

    if let takeoverThreadId {
      let events = workspace.executionRegistry.streamState(for: takeoverThreadId).liveActivity?.events
        ?? (takeoverThreadId == workspace.selectedThreadId ? workspace.liveActivity?.events : nil)
      let snap = ComputerUseFeedbackProjection.snapshot(from: events, takeoverRequested: true)
      return (takeoverThreadId, snap)
    }
    return nil
  }

  private func refreshHUD() {
    guard let candidate = activeCandidate() else {
      hudState.isPreviewExpanded = false
      hudState.previewSource = nil
      hudState.activeCoordinate = nil
      hudState.activeCoordinateLabel = nil
      hudState.progressLabel = nil
      hudState.activeAppName = nil
      hidePanel()
      return
    }
    let snap = candidate.snapshot
    hudState.lockState = snap.lockState
    hudState.actionSummary = snap.actionSummary
    hudState.progressLabel = snap.progressLabel
    hudState.activeAppName = snap.activeAppName
    hudState.previewSource = snap.latestPreviewSource
    hudState.activeCoordinate = snap.activeStep?.coordinate
    hudState.activeCoordinateLabel = snap.activeStep?.coordinateLabel
    hudState.targetThreadId = candidate.threadId
    if snap.latestPreviewSource == nil || snap.lockState == .handedOff {
      hudState.isPreviewExpanded = false
    }
    showPanel(forceReposition: false)

    if snap.lockState == .handedOff {
      scheduleReceiptDismiss()
    } else {
      receiptDismissTask?.cancel()
      receiptDismissTask = nil
    }
  }

  private func togglePreviewExpanded() {
    guard hudState.previewSource != nil else { return }
    hudState.isPreviewExpanded.toggle()
    showPanel(forceReposition: false)
  }

  private func handleStopAndTakeOver() {
    let targetId = hudState.targetThreadId ?? workspace.selectedThreadId
    receiptDismissTask?.cancel()
    receiptDismissTask = nil
    takeoverThreadId = targetId
    hudState.lockState = .takingOver
    showPanel(forceReposition: false)
    Task { @MainActor [weak self] in
      guard let self else { return }
      await self.workspace.cancel(threadId: targetId)
      guard self.takeoverThreadId == targetId else { return }
      let events = targetId.flatMap { id in
        self.workspace.executionRegistry.streamState(for: id).liveActivity?.events
      } ?? (targetId == self.workspace.selectedThreadId ? self.workspace.liveActivity?.events : nil)
      let snap = ComputerUseFeedbackProjection.snapshot(from: events, takeoverRequested: true)
      if snap.isActive {
        // Still winding down: wait for stream events to settle, refreshHUD() will dismiss.
        self.hudState.lockState = .takingOver
      } else {
        self.hudState.lockState = .handedOff
        self.hudState.isPreviewExpanded = false
        self.scheduleReceiptDismiss()
      }
    }
  }

  private func scheduleReceiptDismiss() {
    receiptDismissTask?.cancel()
    receiptDismissTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 2_400_000_000)
      guard !Task.isCancelled, let self else { return }
      if let targetId = self.takeoverThreadId {
        let events = self.workspace.executionRegistry.streamState(for: targetId).liveActivity?.events
          ?? (targetId == self.workspace.selectedThreadId ? self.workspace.liveActivity?.events : nil)
        let snap = ComputerUseFeedbackProjection.snapshot(from: events, takeoverRequested: true)
        if snap.isActive {
          self.hudState.lockState = .takingOver
          return
        }
      }
      self.takeoverThreadId = nil
      self.hudState.lockState = .idle
      self.hidePanel()
    }
  }

  private func showForgeMainWindow() {
    if let targetThreadId = hudState.targetThreadId,
      targetThreadId != workspace.selectedThreadId
    {
      workspace.selectThread(targetThreadId)
    }
    ForgeWindowRouter.shared.navigate(to: .bot)
    ForgeWindowRouter.shared.send(.openInspector)
    NSApp.activate(ignoringOtherApps: true)
    if let mainWindow = NSApp.windows.first(where: { $0.canBecomeMain && $0 !== panel }) {
      mainWindow.makeKeyAndOrderFront(nil)
    }
  }

  private func ensurePanel() -> ComputerUseLockHUDPanel {
    if let panel { return panel }
    let content = ComputerUseScreenLockHUDHostView(
      state: hudState,
      appearanceStore: appearanceStore,
      onTogglePreview: { [weak self] in self?.togglePreviewExpanded() },
      onStopAndTakeOver: { [weak self] in self?.handleStopAndTakeOver() },
      onShowForge: { [weak self] in self?.showForgeMainWindow() }
    )

    let hosting = NSHostingView(rootView: content)
    let hudSize = ComputerUseScreenLockHUDPolicy.preferredPanelSize(
      isPreviewExpanded: hudState.isPreviewExpanded,
      hasPreview: hudState.previewSource != nil
    )
    let visible = currentTargetVisibleFrame()
    let frame = ComputerUseScreenLockHUDPolicy.topCenterFrame(size: hudSize, within: visible)

    let created = ComputerUseLockHUDPanel(
      contentRect: frame,
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    created.level = .floating
    created.isOpaque = false
    created.backgroundColor = .clear
    created.hasShadow = false
    created.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    created.hidesOnDeactivate = false
    created.isMovableByWindowBackground = true
    created.contentView = hosting
    panel = created
    return created
  }

  private func currentTargetVisibleFrame() -> NSRect {
    let fallback = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let screens = NSScreen.screens
    guard !screens.isEmpty else { return fallback }
    return ComputerUseScreenLockHUDPolicy.selectScreenFrame(
      for: NSEvent.mouseLocation,
      candidates: screens.map(\.visibleFrame),
      fallback: fallback
    )
  }

  private func showPanel(forceReposition: Bool = false) {
    let target = ensurePanel()
    let preferredSize = ComputerUseScreenLockHUDPolicy.preferredPanelSize(
      isPreviewExpanded: hudState.isPreviewExpanded,
      hasPreview: hudState.previewSource != nil
    )
    let frame: NSRect
    if !forceReposition && target.isVisible {
      let current = target.frame
      let fallback = currentTargetVisibleFrame()
      let screens = NSScreen.screens.map(\.visibleFrame)
      let activeScreen = screens.isEmpty
        ? fallback
        : ComputerUseScreenLockHUDPolicy.selectScreenFrameForExistingPanel(
          currentFrame: current,
          candidates: screens,
          fallback: fallback
        )
      frame = ComputerUseScreenLockHUDPolicy.repositionFrame(
        currentFrame: current,
        preferredSize: preferredSize,
        within: activeScreen
      )
    } else {
      let visible = currentTargetVisibleFrame()
      frame = ComputerUseScreenLockHUDPolicy.topCenterFrame(
        size: preferredSize,
        within: visible
      )
    }
    if abs(target.frame.origin.x - frame.origin.x) > 0.5
      || abs(target.frame.origin.y - frame.origin.y) > 0.5
      || abs(target.frame.size.width - frame.size.width) > 0.5
      || abs(target.frame.size.height - frame.size.height) > 0.5
    {
      target.setFrame(frame, display: true)
    }
    if !target.isVisible {
      target.orderFrontRegardless()
    }
  }

  private func hidePanel() {
    panel?.orderOut(nil)
  }
}


private struct ComputerUseScreenLockHUDHostView: View {
  @ObservedObject var state: ComputerUseScreenLockHUDState
  @ObservedObject var appearanceStore: ForgeAppearanceStore
  let onTogglePreview: () -> Void
  let onStopAndTakeOver: () -> Void
  let onShowForge: () -> Void
  @Environment(\.colorScheme) private var systemColorScheme

  var body: some View {
    ComputerUseScreenLockHUDView(
      state: state,
      onTogglePreview: onTogglePreview,
      onStopAndTakeOver: onStopAndTakeOver,
      onShowForge: onShowForge
    )
    .environment(\.forgeTheme, appearanceStore.theme(for: systemColorScheme))
    .environmentObject(appearanceStore)
    .preferredColorScheme(appearanceStore.mode.colorScheme)
  }
}

private struct ComputerUseScreenLockHUDView: View {
  @ObservedObject var state: ComputerUseScreenLockHUDState
  let onTogglePreview: () -> Void
  let onStopAndTakeOver: () -> Void
  let onShowForge: () -> Void
  @State private var pulsing = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var tint: Color {
    switch state.lockState {
    case .takingOver: return theme.semantic.decision.color
    case .handedOff: return theme.semantic.delivered.color
    default: return theme.semantic.accent.color
    }
  }

  private var titleText: String {
    switch state.lockState {
    case .takingOver: return L10n.t("computerUse.hud.takingOverTitle")
    case .handedOff: return L10n.t("computerUse.hud.handedOffTitle")
    default: return L10n.t("computerUse.hud.controllingTitle")
    }
  }

  var body: some View {
    VStack(spacing: 6) {
      HStack(spacing: 8) {
        ZStack {
          if state.lockState == .controlling && !reduceMotion {
            Circle()
              .fill(tint.opacity(pulsing ? 0.38 : 0.14))
              .frame(width: 14, height: 14)
          }
          Circle()
            .fill(tint)
            .frame(width: 7, height: 7)
        }
        .frame(width: 14, height: 14)

        ForgeIcon(
          systemName: state.lockState == .handedOff ? "checkmark.circle" : "lock",
          size: 12
        )
        .foregroundStyle(tint)

        Text(titleText)
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)

        if let progress = state.progressLabel, state.lockState != .handedOff {
          ForgeMetaBadge(
            text: progress,
            tone: state.lockState == .takingOver ? .caution : .accent
          )
        }

        if let summary = state.actionSummary, !summary.isEmpty, state.lockState != .handedOff {
          Rectangle()
            .fill(theme.strokes.hairline.color.opacity(0.85))
            .frame(width: 0.75, height: 12)
          Text(summary)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
            .truncationMode(.tail)
        }

        Spacer(minLength: 6)

        if state.previewSource != nil && state.lockState != .handedOff {
          Button(action: onTogglePreview) {
            ForgeIcon(systemName: state.isPreviewExpanded ? "eye.slash" : "eye", size: 11.5)
              .foregroundStyle(state.isPreviewExpanded ? tint : theme.ink.secondary.color)
          }
          .buttonStyle(.plain)
          .help(L10n.t(state.isPreviewExpanded ? "computerUse.hud.hidePreview" : "computerUse.hud.togglePreview"))
          .accessibilityLabel(L10n.t(state.isPreviewExpanded ? "computerUse.hud.hidePreview" : "computerUse.hud.togglePreview"))
          .accessibilityIdentifier("computerUse.hud.togglePreviewButton")
        }

        Button(action: onShowForge) {
          ForgeIcon(systemName: "arrow.up.right.square", size: 11.5)
            .foregroundStyle(theme.ink.secondary.color)
        }
        .buttonStyle(.plain)
        .help(L10n.t("computerUse.hud.openForge"))
        .accessibilityLabel(L10n.t("computerUse.hud.openForge"))

        if state.lockState == .controlling || state.lockState == .takingOver {
          let stopping = state.lockState == .takingOver
          Button(action: onStopAndTakeOver) {
            HStack(spacing: 4) {
              if stopping {
                ProgressView().controlSize(.mini)
              } else {
                ForgeIcon(systemName: "stop.fill", size: 10)
              }
              Text(
                stopping
                  ? L10n.t("computerUse.control.stopping")
                  : L10n.t("computerUse.control.stopTakeOver")
              )
              .font(.system(size: 10.5, weight: .semibold))
              .lineLimit(1)
            }
            .foregroundStyle(stopping ? tint : theme.ink.primary.color)
            .padding(.horizontal, 9)
            .padding(.vertical, 3.5)
            .background(
              stopping ? tint.opacity(0.14) : theme.surfaces.controlSecondary.color,
              in: Capsule()
            )
            .overlay(
              Capsule().strokeBorder(tint.opacity(0.42), lineWidth: 0.65)
            )
          }
          .buttonStyle(.plain)
          .disabled(stopping)
          .accessibilityIdentifier("computerUse.hud.stopTakeOverButton")
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 7)
      .background(theme.surfaces.cardElevated.color.opacity(0.96), in: Capsule())
      .overlay(Capsule().strokeBorder(tint.opacity(0.48), lineWidth: 0.9))
      .shadow(color: Color.black.opacity(theme.isDark ? 0.30 : 0.12), radius: 10, y: 3)

      if state.isPreviewExpanded,
        state.lockState != .handedOff,
        let previewImage = ComputerUseFeedbackProjection.loadPreviewImage(from: state.previewSource)
      {
        GeometryReader { geo in
          ZStack {
            Image(nsImage: previewImage)
              .resizable()
              .aspectRatio(contentMode: .fit)
              .frame(width: geo.size.width, height: geo.size.height)
              .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

            if let coord = state.activeCoordinate {
              let target = ComputerUseFeedbackProjection.reticlePoint(
                for: coord,
                imageSize: previewImage.size,
                in: geo.size
              )
              ZStack {
                Circle()
                  .stroke(
                    tint.opacity(pulsing && state.lockState == .controlling && !reduceMotion ? 0.25 : 0.72),
                    lineWidth: 1.5
                  )
                  .frame(
                    width: pulsing && state.lockState == .controlling && !reduceMotion ? 26 : 16,
                    height: pulsing && state.lockState == .controlling && !reduceMotion ? 26 : 16
                  )
                Circle()
                  .fill(tint)
                  .frame(width: 5.5, height: 5.5)
              }
              .position(x: target.x, y: target.y)
              .allowsHitTesting(false)
            }

            if let coordLabel = state.activeCoordinateLabel {
              VStack {
                Spacer()
                HStack {
                  Spacer()
                  Text(coordLabel)
                    .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(theme.ink.secondary.color)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(theme.surfaces.card.color.opacity(0.92), in: Capsule())
                    .overlay(
                      Capsule().strokeBorder(theme.strokes.hairline.color.opacity(0.55), lineWidth: 0.5)
                    )
                }
              }
              .padding(6)
              .allowsHitTesting(false)
            }
          }
        }
        .frame(maxWidth: .infinity)
        .frame(height: 158)
        .padding(6)
        .background(
          theme.surfaces.cardElevated.color.opacity(0.96),
          in: RoundedRectangle(cornerRadius: 12, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 12, style: .continuous)
            .strokeBorder(tint.opacity(0.35), lineWidth: 0.8)
        )
        .shadow(color: Color.black.opacity(theme.isDark ? 0.28 : 0.10), radius: 10, y: 4)
        .contentShape(Rectangle())
        .onTapGesture(perform: onShowForge)
        .accessibilityIdentifier("computerUse.hud.expandedPreview")
      }
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 4)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("computerUse.screenLockHUD")
    .onAppear {
      guard state.lockState == .controlling, !reduceMotion else { return }
      withAnimation(.easeInOut(duration: 1.05).repeatForever(autoreverses: true)) {
        pulsing = true
      }
    }
    .onChange(of: state.lockState) { next in
      if next == .controlling && !reduceMotion {
        withAnimation(.easeInOut(duration: 1.05).repeatForever(autoreverses: true)) {
          pulsing = true
        }
      } else {
        pulsing = false
      }
    }
  }
}
