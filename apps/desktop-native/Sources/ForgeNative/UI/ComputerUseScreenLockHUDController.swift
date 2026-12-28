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
    let x = visible.midX - clampedWidth / 2
    let y = max(visible.minY + 16, visible.maxY - size.height - topMargin)
    return NSRect(x: x, y: y, width: clampedWidth, height: size.height)
  }
}

@MainActor
final class ComputerUseScreenLockHUDState: ObservableObject {
  @Published var lockState: ComputerUseFeedbackProjection.LockState = .idle
  @Published var actionSummary: String?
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
    Publishers.Merge3(
      workspace.streamState.$liveActivity.map { _ in () }.eraseToAnyPublisher(),
      workspace.$selectedThreadId.map { _ in () }.eraseToAnyPublisher(),
      workspace.executionRegistry.$runningThreadIds.map { _ in () }.eraseToAnyPublisher()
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

    for threadId in orderedIds {
      let events = workspace.executionRegistry.streamState(for: threadId).liveActivity?.events
        ?? (threadId == workspace.selectedThreadId ? workspace.liveActivity?.events : nil)
      let isTakeover = takeoverThreadId == threadId
      let snap = ComputerUseFeedbackProjection.snapshot(from: events, takeoverRequested: isTakeover)
      if ComputerUseScreenLockHUDPolicy.shouldShowHUD(snapshot: snap) {
        return (threadId, snap)
      }
    }

    if let takeoverThreadId {
      let snap = ComputerUseFeedbackProjection.emptySnapshot(takeoverRequested: true)
      return (takeoverThreadId, snap)
    }
    return nil
  }

  private func refreshHUD() {
    guard let candidate = activeCandidate() else {
      hidePanel()
      return
    }
    let snap = candidate.snapshot
    hudState.lockState = snap.lockState
    hudState.actionSummary = snap.actionSummary
    hudState.targetThreadId = candidate.threadId
    showPanel()

    if snap.lockState == .handedOff {
      scheduleReceiptDismiss()
    } else {
      receiptDismissTask?.cancel()
      receiptDismissTask = nil
    }
  }

  private func handleStopAndTakeOver() {
    let targetId = hudState.targetThreadId ?? workspace.selectedThreadId
    takeoverThreadId = targetId
    hudState.lockState = .takingOver
    showPanel()
    Task { @MainActor [weak self] in
      guard let self else { return }
      await self.workspace.cancel(threadId: targetId)
      self.hudState.lockState = .handedOff
      self.scheduleReceiptDismiss()
    }
  }

  private func scheduleReceiptDismiss() {
    receiptDismissTask?.cancel()
    receiptDismissTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 2_400_000_000)
      guard !Task.isCancelled, let self else { return }
      self.takeoverThreadId = nil
      self.hudState.lockState = .idle
      self.hidePanel()
    }
  }

  private func showForgeMainWindow() {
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
      onStopAndTakeOver: { [weak self] in self?.handleStopAndTakeOver() },
      onShowForge: { [weak self] in self?.showForgeMainWindow() }
    )

    let hosting = NSHostingView(rootView: content)
    let hudSize = NSSize(width: 460, height: 42)
    let visible = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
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

  private func showPanel() {
    let target = ensurePanel()
    let visible = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let frame = ComputerUseScreenLockHUDPolicy.topCenterFrame(
      size: target.frame.size,
      within: visible
    )
    target.setFrame(frame, display: true)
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
  let onStopAndTakeOver: () -> Void
  let onShowForge: () -> Void
  @Environment(\.colorScheme) private var systemColorScheme

  var body: some View {
    ComputerUseScreenLockHUDView(
      state: state,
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

      Button(action: onShowForge) {
        ForgeIcon(systemName: "arrow.up.right.square", size: 11.5)
          .foregroundStyle(theme.ink.secondary.color)
      }
      .buttonStyle(.plain)
      .help(L10n.t("computerUse.hud.openForge"))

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
