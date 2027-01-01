import AppKit
import SwiftUI

// Universal floating conversational Bot component:
// - Non-blocking smart placement away from the user's active trigger point
// - Freely draggable with viewport bounds clamping
// - Conversational Bot reply + shrink-to-top-right-Activity animation on send
struct ForgeBotQuickComposerOverlay: View {
  enum SendPhase: Equatable {
    case composing
    case botAcknowledged
    case flyingToActivity
  }

  let bots: [ForgeBotProfile]
  let initialBotId: String
  let runningBotIds: Set<String>
  var pendingDecisionCountByBot: [String: Int] = [:]
  var leftRailReservedWidth: CGFloat = 0
  var rightRailReservedWidth: CGFloat = 0
  let request: ForgeBotSummonRequest
  let onSend: (_ botId: String, _ prompt: String) -> Void
  var onOpenConversation: (() -> Void)? = nil
  let onDismiss: () -> Void

  @State private var selectedBotId: String = ""
  @State private var promptText: String = ""
  @State private var sentText: String = ""
  @State private var botSwitcherPresented = false
  @State private var mascotHovering = false
  @State private var sendPhase: SendPhase = .composing
  @State private var dismissTask: Task<Void, Never>?
  @State private var baseAnchorPoint: CGPoint? = nil
  @State private var manualOffset: CGSize = .zero
  @GestureState private var dragDelta: CGSize = .zero
  @FocusState private var inputFocused: Bool
  @StateObject private var voiceDictation = AgentVoiceDictation()
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private let clusterWidth: CGFloat = 416
  private let clusterHeight: CGFloat = 256

  private var selectedBot: ForgeBotProfile {
    bots.first(where: { $0.id == selectedBotId })
      ?? bots.first
      ?? ForgeBotProfile(
        id: ForgeBotProfile.defaultId,
        name: ForgeBotProfile.defaultName,
        mascotStyleRaw: ForgeBotMascotStyle.classicBot.rawValue
      )
  }

  private var isSelectedBotBusy: Bool {
    runningBotIds.contains(selectedBot.id)
  }

  private var botMessage: String {
    switch sendPhase {
    case .composing:
      if let custom = request.assistantPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
        !custom.isEmpty
      {
        return custom
      }
      if isSelectedBotBusy {
        return L10n.t("quickComposer.busyQueueNotice")
      }
      if let ctx = request.contextTitle, !ctx.isEmpty {
        return L10n.t("quickComposer.contextGreeting", "\(ctx)")
      }
      return L10n.t("quickComposer.greeting")
    case .botAcknowledged, .flyingToActivity:
      if let ctx = request.contextTitle, !ctx.isEmpty {
        return L10n.t("quickComposer.startedWithTitle", "\(ctx)")
      }
      return L10n.t("quickComposer.startedGeneric")
    }
  }

  private var canSend: Bool {
    sendPhase == .composing
      && !voiceDictation.blocksSend
      && !promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    GeometryReader { geo in
      let resolvedCenter = currentCenter(in: geo.size)
      let activityTarget = CGPoint(x: max(geo.size.width - 52, 60), y: 24)
      let activePoint = sendPhase == .flyingToActivity ? activityTarget : resolvedCenter

      ZStack {
        theme.ink.primary.color.opacity(sendPhase == .flyingToActivity ? 0.0 : 0.04)
          .ignoresSafeArea()
          .onTapGesture {
            onDismiss()
          }

        clusterView
          .frame(width: clusterWidth)
          .scaleEffect(sendPhase == .flyingToActivity ? 0.12 : 1.0, anchor: .center)
          .opacity(sendPhase == .flyingToActivity ? 0.0 : 1.0)
          .position(activePoint)
          .animation(
            reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.86),
            value: sendPhase == .botAcknowledged
          )
          .animation(
            reduceMotion ? nil : .easeInOut(duration: 0.42),
            value: sendPhase == .flyingToActivity
          )
      }
      .onAppear {
        selectedBotId = request.preferredBotId ?? initialBotId
        promptText = request.prompt
        baseAnchorPoint = computeSafeAnchor(in: geo.size)
        DispatchQueue.main.async {
          inputFocused = true
        }
      }
      .onDisappear {
        voiceDictation.cancel()
        dismissTask?.cancel()
        dismissTask = nil
      }
    }
  }

  private var clusterView: some View {
    VStack(alignment: .trailing, spacing: 10) {
      // Row 1: Floating animated Bot icon + Bot message card (draggable handle)
      HStack(alignment: .top, spacing: 10) {
        Button {
          guard sendPhase == .composing else { return }
          botSwitcherPresented.toggle()
        } label: {
          ZStack {
            Circle()
              .fill(theme.surfaces.warmCanvas.color)
              .frame(width: 44, height: 44)
              .overlay(
                Circle()
                  .strokeBorder(
                    mascotHovering
                      ? theme.semantic.accent.color.opacity(0.6) : theme.strokes.hairline.color,
                    lineWidth: mascotHovering ? 1.25 : 0.75
                  )
              )
              .shadow(color: theme.elevatedShadow.key.color.color, radius: theme.elevatedShadow.key.radius, x: 0, y: theme.elevatedShadow.key.y)

            ForgeBotMascotView(
              state: sendPhase != .composing ? .thinking : (isSelectedBotBusy ? .thinking : .idle),
              overrideStyle: selectedBot.mascotStyle,
              scale: 0.42
            )
          }
        }
        .buttonStyle(.plain)
        .onHover { mascotHovering = $0 }
        .help(L10n.t("quickComposer.switchAssistantTooltip", "\(selectedBot.name)"))
        .accessibilityLabel(L10n.t("quickComposer.switchAssistantTooltip", "\(selectedBot.name)"))
        .accessibilityIdentifier("quickComposer.botSwitcher")
        .popover(isPresented: $botSwitcherPresented, arrowEdge: .leading) {
          botSwitcherPopover
        }

        VStack(alignment: .leading, spacing: 6) {
          HStack(spacing: 6) {
            ForgeIcon(systemName: "line.3.horizontal", size: 10)
              .foregroundStyle(theme.ink.tertiary.color.opacity(0.75))

            Text(selectedBot.name)
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)

            if let ctx = request.contextTitle, !ctx.isEmpty {
              ForgeMetaBadge(text: ctx, tone: .neutral)
            }

            Spacer(minLength: 8)

            Button {
              onDismiss()
            } label: {
              ForgeIcon(systemName: "xmark", size: 10)
                .foregroundStyle(theme.ink.tertiary.color)
                .frame(width: 24, height: 24)
                .contentShape(Circle())
                .forgeHoverFill(cornerRadius: 12)
            }
            .buttonStyle(.plain)
            .keyboardShortcut(.cancelAction)
            .help(L10n.t("quickComposer.collapse"))
            .accessibilityLabel(L10n.t("quickComposer.collapse"))
          }

          Text(botMessage)
            .font(.system(size: 12.5))
            .foregroundStyle(
              sendPhase == .composing ? theme.ink.secondary.color : theme.ink.primary.color
            )
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .frame(maxWidth: 344, alignment: .leading)
        .forgeElevatedSurface(
          cornerRadius: 16,
          surfaceColor: theme.surfaces.warmCanvas.color,
          isFocused: sendPhase != .composing
        )
        .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .gesture(clusterDragGesture)
        .help(L10n.t("quickComposer.dragToMove"))
      }
      .frame(maxWidth: clusterWidth, alignment: .leading)

      // Row 2: User outgoing message card (composer -> sent bubble)
      if sendPhase == .composing {
        VStack(alignment: .trailing, spacing: 8) {
          ZStack(alignment: .topLeading) {
            if promptText.isEmpty {
              Text(L10n.t("quickComposer.inputPlaceholder", "\(selectedBot.name)"))
                .font(.system(size: 13))
                .foregroundStyle(theme.ink.tertiary.color)
                .padding(.horizontal, 4)
                .padding(.vertical, 4)
                .allowsHitTesting(false)
            }

            TextEditor(text: $promptText)
              .font(.system(size: 13))
              .foregroundStyle(theme.ink.primary.color)
              .scrollContentBackground(.hidden)
              .frame(minHeight: 54, maxHeight: 112)
              .focused($inputFocused)
          }

          VoiceDictationInlineAccessory(voiceDictation: voiceDictation) { transcript in
            promptText = AgentVoiceDictation.mergedDraft(promptText, transcript: transcript)
            inputFocused = true
          }

          HStack(spacing: 8) {
            Text(L10n.t("quickComposer.headerHint"))
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.tertiary.color)

            Spacer()

            VoiceDictationTriggerButton(
              voiceDictation: voiceDictation,
              onInsertTranscript: { transcript in
                promptText = AgentVoiceDictation.mergedDraft(promptText, transcript: transcript)
                inputFocused = true
              },
              targetSize: 26,
              iconSize: 12,
              cornerRadius: 13,
              accessibilityId: "quickComposer.voiceDictation"
            )

            Button(action: triggerSend) {
              HStack(spacing: 5) {
                ForgeIcon(systemName: "arrow.up", size: 11)
                Text(isSelectedBotBusy ? L10n.t("quickComposer.queueSend") : L10n.t("botComposer.send"))
              }
            }
            .buttonStyle(.forgePrimary)
            .disabled(!canSend)
            .keyboardShortcut(.return, modifiers: .command)
          }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .frame(width: 360)
        .forgeElevatedSurface(
          cornerRadius: 16,
          surfaceColor: theme.surfaces.card.color,
          isFocused: true
        )
      } else {
        VStack(alignment: .trailing, spacing: 4) {
          Text(sentText)
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(3)
            .frame(maxWidth: 320, alignment: .leading)
          HStack(spacing: 8) {
            HStack(spacing: 4) {
              ForgeIcon(systemName: "checkmark.circle.fill", size: 10.5)
                .foregroundStyle(theme.semantic.delivered.color)
              Text(isSelectedBotBusy ? L10n.t("quickComposer.queuedForBot", "\(selectedBot.name)") : L10n.t("quickComposer.sentToBot", "\(selectedBot.name)"))
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            if let onOpenConversation {
              Button(L10n.t("quickComposer.viewConversation")) {
                onOpenConversation()
              }
              .buttonStyle(.plain)
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(theme.semantic.accent.color)
            }
          }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .forgeElevatedSurface(
          cornerRadius: 16,
          surfaceColor: theme.semantic.accentSoft.color,
          isFocused: false
        )
        .gesture(clusterDragGesture)
      }
    }
  }

  private var clusterDragGesture: some Gesture {
    DragGesture(minimumDistance: 4)
      .updating($dragDelta) { value, state, _ in
        guard sendPhase == .composing else { return }
        state = value.translation
      }
      .onEnded { value in
        guard sendPhase == .composing else { return }
        manualOffset.width += value.translation.width
        manualOffset.height += value.translation.height
      }
  }

  private func triggerSend() {
    guard !voiceDictation.blocksSend else { return }
    let trimmed = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, sendPhase == .composing else { return }
    sentText = trimmed
    inputFocused = false
    onSend(selectedBot.id, trimmed)
    sendPhase = .botAcknowledged
    dismissTask?.cancel()
    dismissTask = Task { @MainActor in
      do {
        try await Task.sleep(nanoseconds: 1_350_000_000)
        guard !Task.isCancelled, sendPhase == .botAcknowledged else { return }
        sendPhase = .flyingToActivity
        try await Task.sleep(nanoseconds: 440_000_000)
        guard !Task.isCancelled else { return }
        onDismiss()
      } catch {}
    }
  }

  private func currentCenter(in size: CGSize) -> CGPoint {
    Self.clampedCenter(
      anchor: baseAnchorPoint,
      offset: CGSize(
        width: manualOffset.width + dragDelta.width,
        height: manualOffset.height + dragDelta.height
      ),
      in: size,
      leftRailReservedWidth: leftRailReservedWidth,
      rightRailReservedWidth: rightRailReservedWidth,
      clusterSize: CGSize(width: clusterWidth, height: clusterHeight)
    )
  }

  /// Places the floating cluster inside the main content viewport (clear of expanded sidebar & right rails)
  /// and in a quadrant that does not cover the user's trigger pointer.
  private func computeSafeAnchor(in size: CGSize) -> CGPoint {
    Self.safeAnchor(
      in: size,
      leftRailReservedWidth: leftRailReservedWidth,
      rightRailReservedWidth: rightRailReservedWidth,
      clusterSize: CGSize(width: clusterWidth, height: clusterHeight),
      pointer: currentWindowPointer(in: size)
    )
  }

  static func clampedCenter(
    anchor: CGPoint?,
    offset: CGSize,
    in size: CGSize,
    leftRailReservedWidth: CGFloat,
    rightRailReservedWidth: CGFloat,
    clusterSize: CGSize
  ) -> CGPoint {
    let bounds = contentViewportHorizontalBounds(
      containerWidth: size.width,
      leftRailReservedWidth: leftRailReservedWidth,
      rightRailReservedWidth: rightRailReservedWidth,
      clusterWidth: clusterSize.width
    )
    let fallbackAnchor = CGPoint(
      x: max(bounds.maxX - clusterSize.width / 2 - 24, bounds.minX + clusterSize.width / 2 + 16),
      y: max(size.height - clusterSize.height / 2 - 24, clusterSize.height / 2 + 48)
    )
    let resolvedAnchor = anchor ?? fallbackAnchor
    let rawX = resolvedAnchor.x + offset.width
    let rawY = resolvedAnchor.y + offset.height
    let midX = (bounds.minX + bounds.maxX) / 2
    let minX = min(bounds.minX + clusterSize.width / 2 + 16, midX)
    let maxX = max(bounds.maxX - clusterSize.width / 2 - 16, midX)
    let minY = min(clusterSize.height / 2 + 48, size.height / 2)
    let maxY = max(size.height - clusterSize.height / 2 - 16, size.height / 2)
    return CGPoint(
      x: min(max(rawX, minX), maxX),
      y: min(max(rawY, minY), maxY)
    )
  }

  static func safeAnchor(
    in size: CGSize,
    leftRailReservedWidth: CGFloat,
    rightRailReservedWidth: CGFloat,
    clusterSize: CGSize,
    pointer: CGPoint?
  ) -> CGPoint {
    let bounds = contentViewportHorizontalBounds(
      containerWidth: size.width,
      leftRailReservedWidth: leftRailReservedWidth,
      rightRailReservedWidth: rightRailReservedWidth,
      clusterWidth: clusterSize.width
    )
    let margin: CGFloat = 24
    let topMargin: CGFloat = 68
    let midX = (bounds.minX + bounds.maxX) / 2
    let rightX = max(bounds.maxX - clusterSize.width / 2 - margin, midX)
    let leftX = min(bounds.minX + clusterSize.width / 2 + margin, midX)
    let bottomY = max(size.height - clusterSize.height / 2 - margin, clusterSize.height / 2 + topMargin)
    let topY = min(clusterSize.height / 2 + topMargin, size.height / 2)

    let candidates: [CGPoint] = [
      CGPoint(x: rightX, y: bottomY),
      CGPoint(x: leftX, y: bottomY),
      CGPoint(x: leftX, y: topY),
      CGPoint(x: rightX, y: topY),
    ]

    guard let pointer else {
      return candidates[0]
    }

    let avoidRect = CGRect(x: pointer.x - 84, y: pointer.y - 68, width: 168, height: 136)
    if let clear = candidates.first(where: { center in
      let box = CGRect(
        x: center.x - clusterSize.width / 2,
        y: center.y - clusterSize.height / 2,
        width: clusterSize.width,
        height: clusterSize.height
      )
      return !box.intersects(avoidRect)
    }) {
      return clear
    }

    return candidates.max(by: { a, b in
      hypot(a.x - pointer.x, a.y - pointer.y) < hypot(b.x - pointer.x, b.y - pointer.y)
    }) ?? candidates[0]
  }

  private static func contentViewportHorizontalBounds(
    containerWidth: CGFloat,
    leftRailReservedWidth: CGFloat,
    rightRailReservedWidth: CGFloat,
    clusterWidth: CGFloat
  ) -> (minX: CGFloat, maxX: CGFloat) {
    let minSpan = clusterWidth + 32
    let maxLeading = max(containerWidth - minSpan, 0)
    let leading = min(max(leftRailReservedWidth, 0), maxLeading)
    let maxTrailing = max(containerWidth - leading - minSpan, 0)
    let trailing = min(max(rightRailReservedWidth, 0), maxTrailing)
    return (leading, max(containerWidth - trailing, leading + minSpan))
  }

  private func currentWindowPointer(in size: CGSize) -> CGPoint? {
    guard let window = NSApp?.keyWindow else { return nil }
    let winPt = window.convertPoint(fromScreen: NSEvent.mouseLocation)
    let winHeight = window.contentView?.bounds.height ?? size.height
    let swiftUIPt = CGPoint(x: winPt.x, y: winHeight - winPt.y)
    guard swiftUIPt.x >= 0, swiftUIPt.y >= 0, swiftUIPt.x <= size.width, swiftUIPt.y <= size.height
    else {
      return nil
    }
    return swiftUIPt
  }

  private var botSwitcherPopover: some View {
    ForgeCompactBotMenuPopover(
      bots: bots,
      selectedBotId: selectedBot.id,
      runningBotIds: runningBotIds,
      pendingDecisionCountByBot: pendingDecisionCountByBot,
      onSelectBot: { id in
        selectedBotId = id
        botSwitcherPresented = false
      },
      manageTitle: L10n.t("botSpotlight.manageBots"),
      onManageBots: {
        botSwitcherPresented = false
        onDismiss()
        ForgeWindowRouter.shared.openSettings(SettingsTab.bot)
      },
      onDismiss: { botSwitcherPresented = false }
    )
  }
}
