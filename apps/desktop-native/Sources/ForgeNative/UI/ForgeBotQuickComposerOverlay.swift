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
  let isBusy: Bool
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
  @State private var baseAnchorPoint: CGPoint? = nil
  @State private var manualOffset: CGSize = .zero
  @GestureState private var dragDelta: CGSize = .zero
  @FocusState private var inputFocused: Bool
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

  private var botMessage: String {
    switch sendPhase {
    case .composing:
      if isBusy {
        return "当前任务进行中，发送后会自动追加排队。"
      }
      if let ctx = request.contextTitle, !ctx.isEmpty {
        return "我在看「\(ctx)」，想怎么调整或优化？"
      }
      return "嗨，想让我帮你做什么？"
    case .botAcknowledged, .flyingToActivity:
      if let ctx = request.contextTitle, !ctx.isEmpty {
        return "收到，我已经开始处理「\(ctx)」，进度可在右上角「活动」中查看。"
      }
      return "收到，我已经开始处理了，进度可在右上角「活动」中查看。"
    }
  }

  private var canSend: Bool {
    sendPhase == .composing
      && !promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    GeometryReader { geo in
      let resolvedCenter = currentCenter(in: geo.size)
      let activityTarget = CGPoint(x: max(geo.size.width - 52, 60), y: 24)
      let activePoint = sendPhase == .flyingToActivity ? activityTarget : resolvedCenter

      ZStack {
        Color.black.opacity(sendPhase == .flyingToActivity ? 0.0 : 0.05)
          .ignoresSafeArea()
          .onTapGesture {
            if sendPhase == .composing {
              onDismiss()
            } else {
              onDismiss()
            }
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
              .shadow(color: Color.black.opacity(0.14), radius: 10, y: 4)

            ForgeBotMascotView(
              state: sendPhase != .composing ? .thinking : (isBusy ? .thinking : .idle),
              overrideStyle: selectedBot.mascotStyle,
              scale: 0.42
            )
          }
        }
        .buttonStyle(.plain)
        .onHover { mascotHovering = $0 }
        .help("点击切换助手（当前：\(selectedBot.name)）")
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
                .frame(width: 20, height: 20)
                .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .keyboardShortcut(.cancelAction)
            .help("收起 (Esc)")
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
        .background(
          theme.surfaces.warmCanvas.color,
          in: RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 16, style: .continuous)
            .strokeBorder(
              sendPhase == .composing
                ? theme.strokes.hairline.color
                : theme.semantic.accent.color.opacity(0.45),
              lineWidth: sendPhase == .composing ? 0.75 : 1.0
            )
        )
        .shadow(color: Color.black.opacity(0.12), radius: 16, y: 6)
        .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .gesture(clusterDragGesture)
        .help("可拖动调整位置")
      }
      .frame(maxWidth: clusterWidth, alignment: .leading)

      // Row 2: User outgoing message card (composer -> sent bubble)
      if sendPhase == .composing {
        VStack(alignment: .trailing, spacing: 8) {
          ZStack(alignment: .topLeading) {
            if promptText.isEmpty {
              Text("和 \(selectedBot.name) 聊聊你的想法…")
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

          HStack(spacing: 8) {
            Text("可拖动顶部卡片 · ⌘↩ 发送")
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.tertiary.color)

            Spacer()

            Button(action: triggerSend) {
              HStack(spacing: 5) {
                ForgeIcon(systemName: "arrow.up", size: 11)
                Text(isBusy ? "排队发送" : "发送")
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
        .background(
          theme.surfaces.card.color,
          in: RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 16, style: .continuous)
            .strokeBorder(theme.semantic.accent.color.opacity(0.32), lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.14), radius: 20, y: 8)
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
              Text(isBusy ? "已加入 \(selectedBot.name) 队列" : "已发送给 \(selectedBot.name)")
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            if let onOpenConversation {
              Button("查看对话 →") {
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
        .background(
          theme.semantic.accentSoft.color,
          in: RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 16, style: .continuous)
            .strokeBorder(theme.semantic.accent.color.opacity(0.28), lineWidth: 0.75)
        )
        .shadow(color: Color.black.opacity(0.10), radius: 14, y: 5)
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
    let trimmed = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, sendPhase == .composing else { return }
    sentText = trimmed
    inputFocused = false
    onSend(selectedBot.id, trimmed)
    sendPhase = .botAcknowledged
    Task { @MainActor in
      try? await Task.sleep(nanoseconds: 1_350_000_000)
      guard sendPhase == .botAcknowledged else { return }
      sendPhase = .flyingToActivity
      try? await Task.sleep(nanoseconds: 440_000_000)
      onDismiss()
    }
  }

  private func currentCenter(in size: CGSize) -> CGPoint {
    let usableWidth = max(size.width - rightRailReservedWidth, clusterWidth + 32)
    let anchor =
      baseAnchorPoint
      ?? CGPoint(
        x: max(usableWidth - clusterWidth / 2 - 24, clusterWidth / 2 + 16),
        y: max(size.height - clusterHeight / 2 - 24, clusterHeight / 2 + 48)
      )
    let rawX = anchor.x + manualOffset.width + dragDelta.width
    let rawY = anchor.y + manualOffset.height + dragDelta.height
    let minX = min(clusterWidth / 2 + 16, usableWidth / 2)
    let maxX = max(usableWidth - clusterWidth / 2 - 16, usableWidth / 2)
    let minY = min(clusterHeight / 2 + 48, size.height / 2)
    let maxY = max(size.height - clusterHeight / 2 - 16, size.height / 2)
    return CGPoint(
      x: min(max(rawX, minX), maxX),
      y: min(max(rawY, minY), maxY)
    )
  }

  /// Places the floating cluster in a quadrant that does not cover the user's trigger pointer.
  private func computeSafeAnchor(in size: CGSize) -> CGPoint {
    let usableWidth = max(size.width - rightRailReservedWidth, clusterWidth + 32)
    let margin: CGFloat = 24
    let topMargin: CGFloat = 68
    let rightX = max(usableWidth - clusterWidth / 2 - margin, clusterWidth / 2 + 16)
    let leftX = min(clusterWidth / 2 + margin, usableWidth / 2)
    let bottomY = max(size.height - clusterHeight / 2 - margin, clusterHeight / 2 + topMargin)
    let topY = min(clusterHeight / 2 + topMargin, size.height / 2)

    let candidates: [CGPoint] = [
      CGPoint(x: rightX, y: bottomY),
      CGPoint(x: leftX, y: bottomY),
      CGPoint(x: leftX, y: topY),
      CGPoint(x: rightX, y: topY),
    ]

    guard let pointer = currentWindowPointer(in: size) else {
      return candidates[0]
    }

    let avoidRect = CGRect(x: pointer.x - 84, y: pointer.y - 68, width: 168, height: 136)
    if let clear = candidates.first(where: { center in
      let box = CGRect(
        x: center.x - clusterWidth / 2,
        y: center.y - clusterHeight / 2,
        width: clusterWidth,
        height: clusterHeight
      )
      return !box.intersects(avoidRect)
    }) {
      return clear
    }

    return candidates.max(by: { a, b in
      hypot(a.x - pointer.x, a.y - pointer.y) < hypot(b.x - pointer.x, b.y - pointer.y)
    }) ?? candidates[0]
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
    VStack(alignment: .leading, spacing: 2) {
      Text("选择对话助手")
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(theme.ink.tertiary.color)
        .padding(.horizontal, 8)
        .padding(.top, 4)

      ForEach(bots) { bot in
        let isCurrent = bot.id == selectedBot.id
        Button {
          selectedBotId = bot.id
          botSwitcherPresented = false
        } label: {
          HStack(spacing: 9) {
            ForgeBotMascotView(
              state: isCurrent ? .listening : .idle,
              overrideStyle: bot.mascotStyle,
              scale: 0.24
            )
            .frame(width: 24, height: 24)

            VStack(alignment: .leading, spacing: 1) {
              Text(bot.name)
                .font(.system(size: 12.5, weight: isCurrent ? .semibold : .regular))
                .foregroundStyle(theme.ink.primary.color)
              if let role = bot.roleSummary, !role.isEmpty {
                Text(role)
                  .font(.system(size: 10.5))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
              }
            }

            Spacer(minLength: 10)

            if isCurrent {
              Circle()
                .fill(theme.semantic.accent.color)
                .frame(width: 6, height: 6)
            }
          }
          .padding(.horizontal, 8)
          .padding(.vertical, 6)
          .background(
            isCurrent ? theme.semantic.accentSoft.color : Color.clear,
            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
          )
          .forgeHoverFill(cornerRadius: 8)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
    }
    .padding(6)
    .frame(minWidth: 210)
  }
}
