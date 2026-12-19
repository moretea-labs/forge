import AppKit
import SwiftUI

/// Reusable macOS interactive canvas container with native trackpad two-finger pan,
/// pinch & Cmd+scroll cursor-anchored zoom, blank-space drag pan, viewport-synced dot grid,
/// keyboard shortcuts (Cmd+0/+/−/Esc), and floating overlays isolated from canvas gestures.
struct ForgeInteractiveCanvasContainer<
  Content: View,
  TopLeadingOverlay: View,
  TopTrailingOverlay: View,
  BottomLeadingOverlay: View,
  BottomCenterOverlay: View
>: View {
  @ObservedObject var controller: ForgeCanvasViewportController
  let contentSize: CGSize
  var cornerRadius: CGFloat = 16
  var showChromeBorder: Bool = true
  var onClearSelection: (() -> Void)? = nil
  var onViewportReady: ((CGSize) -> Void)? = nil

  @ViewBuilder let content: () -> Content
  @ViewBuilder let topLeadingOverlay: () -> TopLeadingOverlay
  @ViewBuilder let topTrailingOverlay: () -> TopTrailingOverlay
  @ViewBuilder let bottomLeadingOverlay: () -> BottomLeadingOverlay
  @ViewBuilder let bottomCenterOverlay: () -> BottomCenterOverlay

  @State private var dragStartOffset: CGSize?
  @State private var didNotifyViewport = false
  @Environment(\.forgeTheme) private var theme

  init(
    controller: ForgeCanvasViewportController,
    contentSize: CGSize,
    cornerRadius: CGFloat = 16,
    showChromeBorder: Bool = true,
    onClearSelection: (() -> Void)? = nil,
    onViewportReady: ((CGSize) -> Void)? = nil,
    @ViewBuilder content: @escaping () -> Content,
    @ViewBuilder topLeadingOverlay: @escaping () -> TopLeadingOverlay = { EmptyView() },
    @ViewBuilder topTrailingOverlay: @escaping () -> TopTrailingOverlay = { EmptyView() },
    @ViewBuilder bottomLeadingOverlay: @escaping () -> BottomLeadingOverlay = { EmptyView() },
    @ViewBuilder bottomCenterOverlay: @escaping () -> BottomCenterOverlay = { EmptyView() }
  ) {
    self.controller = controller
    self.contentSize = contentSize
    self.cornerRadius = cornerRadius
    self.showChromeBorder = showChromeBorder
    self.onClearSelection = onClearSelection
    self.onViewportReady = onViewportReady
    self.content = content
    self.topLeadingOverlay = topLeadingOverlay
    self.topTrailingOverlay = topTrailingOverlay
    self.bottomLeadingOverlay = bottomLeadingOverlay
    self.bottomCenterOverlay = bottomCenterOverlay
  }

  var body: some View {
    GeometryReader { geo in
      ZStack(alignment: .topLeading) {
        // 1. Base recessed canvas surface
        theme.surfaces.canvasRecessed.color.opacity(0.42)

        // 2. Viewport-synced dot-grid backdrop
        Canvas { ctx, size in
          let step = max(14, 24 * controller.zoom)
          let dotRadius = min(max(0.75, 0.85 * controller.zoom), 1.4)
          let dotColor = theme.ink.tertiary.color.opacity(0.20)
          var startX = controller.offset.width.truncatingRemainder(dividingBy: step)
          if startX < 0 { startX += step }
          var startY = controller.offset.height.truncatingRemainder(dividingBy: step)
          if startY < 0 { startY += step }
          let diameter = dotRadius * 2
          var dots = Path()
          var x = startX
          while x < size.width {
            var y = startY
            while y < size.height {
              dots.addEllipse(
                in: CGRect(
                  x: x - dotRadius, y: y - dotRadius,
                  width: diameter, height: diameter
                )
              )
              y += step
            }
            x += step
          }
          ctx.fill(dots, with: .color(dotColor))
        }
        .allowsHitTesting(false)

        // 3. Blank-canvas pan & click-to-deselect layer (strictly behind nodes & overlays)
        Color.clear
          .contentShape(Rectangle())
          .onTapGesture {
            onClearSelection?()
          }
          .gesture(
            DragGesture(minimumDistance: 3)
              .onChanged { value in
                let base = dragStartOffset ?? controller.offset
                dragStartOffset = base
                let proposed = CGSize(
                  width: base.width + value.translation.width,
                  height: base.height + value.translation.height
                )
                controller.offset = controller.clampOffset(proposed, zoom: controller.zoom)
              }
              .onEnded { _ in
                dragStartOffset = nil
              }
          )

        // 4. Transformed world content — strictly bounded to viewport so wide graphs never inflate ZStack/overlays
        ZStack(alignment: .topLeading) {
          content()
            .frame(width: contentSize.width, height: contentSize.height, alignment: .topLeading)
            .scaleEffect(controller.zoom, anchor: .topLeading)
            .offset(x: controller.offset.width, y: controller.offset.height)
        }
        .frame(width: geo.size.width, height: geo.size.height, alignment: .topLeading)
        .clipped()

        // 5. Native macOS scrollWheel / magnify / keyboard monitor (non-blocking hit test)
        ForgeCanvasEventMonitorView(
          onScrollPan: { dx, dy in
            controller.pan(by: CGSize(width: dx, height: dy))
          },
          onZoomAround: { factor, point in
            controller.zoom(to: controller.zoom * factor, around: point)
          },
          onFit: {
            controller.fitToContent(animated: true)
          },
          onZoomIn: {
            controller.zoomIn()
          },
          onZoomOut: {
            controller.zoomOut()
          },
          onEscape: onClearSelection
        )
        .allowsHitTesting(false)

        // 6. Floating chrome overlays — completely isolated from canvas drag/pan layer
        VStack(spacing: 0) {
          HStack(alignment: .top, spacing: 8) {
            topLeadingOverlay()
            Spacer(minLength: 8)
            topTrailingOverlay()
          }
          .padding(12)

          Spacer(minLength: 0)

          HStack(alignment: .bottom, spacing: 10) {
            bottomLeadingOverlay()
            Spacer(minLength: 8)
            bottomCenterOverlay()
            Spacer(minLength: 8)
            zoomControlPill
          }
          .padding(12)
        }
        .frame(width: geo.size.width, height: geo.size.height, alignment: .topLeading)
      }
      .frame(width: geo.size.width, height: geo.size.height, alignment: .topLeading)
      .onAppear {
        syncSizes(geo.size)
      }
      .onChange(of: geo.size) { newSize in
        syncSizes(newSize)
      }
      .onChange(of: contentSize) { newContent in
        controller.contentSize = newContent
      }
    }
    .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
    .overlay {
      if showChromeBorder {
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
          .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
      }
    }
  }

  private func syncSizes(_ viewport: CGSize) {
    controller.viewportSize = viewport
    controller.contentSize = contentSize
    if !didNotifyViewport, viewport.width > 10, viewport.height > 10 {
      didNotifyViewport = true
      onViewportReady?(viewport)
    }
  }

  private var zoomControlPill: some View {
    HStack(spacing: 2) {
      ForgeFlatIconButton(systemName: "minus", helpText: L10n.t("interactiveCanvas.zoomOut")) {
        controller.zoomOut()
      }
      Button {
        controller.resetZoom()
      } label: {
        Text("\(Int(round(controller.zoom * 100)))%")
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(theme.ink.secondary.color)
          .frame(minWidth: 40)
      }
      .buttonStyle(.plain)
      .help(L10n.t("interactiveCanvas.resetZoom"))
      ForgeFlatIconButton(systemName: "plus", helpText: L10n.t("interactiveCanvas.zoomIn")) {
        controller.zoomIn()
      }
      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(width: 0.5, height: 14)
        .padding(.horizontal, 2)
      ForgeFlatIconButton(
        systemName: "arrow.up.left.and.arrow.down.right",
        helpText: L10n.t("interactiveCanvas.zoomToFit")
      ) {
        controller.fitToContent(animated: true)
      }
    }
    .padding(.horizontal, 6)
    .padding(.vertical, 3)
    .background(theme.surfaces.cardElevated.color.opacity(0.94), in: Capsule())
    .overlay(Capsule().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
  }
}

/// Non-intrusive AppKit event monitor scoped strictly to the canvas bounds.
private struct ForgeCanvasEventMonitorView: NSViewRepresentable {
  let onScrollPan: (CGFloat, CGFloat) -> Void
  let onZoomAround: (CGFloat, CGPoint) -> Void
  let onFit: () -> Void
  let onZoomIn: () -> Void
  let onZoomOut: () -> Void
  let onEscape: (() -> Void)?

  func makeNSView(context: Context) -> MonitorAnchorNSView {
    let view = MonitorAnchorNSView()
    view.coordinator = context.coordinator
    context.coordinator.anchorView = view
    context.coordinator.installMonitor()
    return view
  }

  func updateNSView(_ nsView: MonitorAnchorNSView, context: Context) {
    context.coordinator.onScrollPan = onScrollPan
    context.coordinator.onZoomAround = onZoomAround
    context.coordinator.onFit = onFit
    context.coordinator.onZoomIn = onZoomIn
    context.coordinator.onZoomOut = onZoomOut
    context.coordinator.onEscape = onEscape
    context.coordinator.anchorView = nsView
  }

  static func dismantleNSView(_ nsView: MonitorAnchorNSView, coordinator: Coordinator) {
    coordinator.removeMonitor()
  }

  func makeCoordinator() -> Coordinator {
    Coordinator(
      onScrollPan: onScrollPan,
      onZoomAround: onZoomAround,
      onFit: onFit,
      onZoomIn: onZoomIn,
      onZoomOut: onZoomOut,
      onEscape: onEscape
    )
  }

  final class MonitorAnchorNSView: NSView {
    weak var coordinator: Coordinator?
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
  }

  final class Coordinator {
    var onScrollPan: (CGFloat, CGFloat) -> Void
    var onZoomAround: (CGFloat, CGPoint) -> Void
    var onFit: () -> Void
    var onZoomIn: () -> Void
    var onZoomOut: () -> Void
    var onEscape: (() -> Void)?

    weak var anchorView: MonitorAnchorNSView?
    private var monitor: Any?

    init(
      onScrollPan: @escaping (CGFloat, CGFloat) -> Void,
      onZoomAround: @escaping (CGFloat, CGPoint) -> Void,
      onFit: @escaping () -> Void,
      onZoomIn: @escaping () -> Void,
      onZoomOut: @escaping () -> Void,
      onEscape: (() -> Void)?
    ) {
      self.onScrollPan = onScrollPan
      self.onZoomAround = onZoomAround
      self.onFit = onFit
      self.onZoomIn = onZoomIn
      self.onZoomOut = onZoomOut
      self.onEscape = onEscape
    }

    func installMonitor() {
      guard monitor == nil else { return }
      monitor = NSEvent.addLocalMonitorForEvents(matching: [.scrollWheel, .magnify, .keyDown]) {
        [weak self] event in
        guard let self, let view = self.anchorView, let window = view.window else { return event }
        guard event.window === window, !view.isHiddenOrHasHiddenAncestor else { return event }

        if event.type == .keyDown {
          guard window.isKeyWindow else { return event }
          if window.firstResponder is NSTextView || window.firstResponder is NSTextField {
            return event
          }
          let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
          if event.keyCode == 53 && flags.isEmpty {
            guard window.attachedSheet == nil, let onEscape = self.onEscape else { return event }
            Task { @MainActor in onEscape() }
            return nil
          }
          if flags == .command {
            switch event.charactersIgnoringModifiers {
            case "0":
              Task { @MainActor in self.onFit() }
              return nil
            case "=", "+":
              Task { @MainActor in self.onZoomIn() }
              return nil
            case "-":
              Task { @MainActor in self.onZoomOut() }
              return nil
            default:
              break
            }
          }
          return event
        }

        let localPt = view.convert(event.locationInWindow, from: nil)
        guard view.bounds.contains(localPt) else { return event }

        if event.type == .magnify {
          let factor = max(0.5, 1.0 + event.magnification)
          Task { @MainActor in self.onZoomAround(factor, localPt) }
          return nil
        }

        if event.type == .scrollWheel {
          let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
          if flags.contains(.command) {
            let delta = event.hasPreciseScrollingDeltas ? event.scrollingDeltaY : event.scrollingDeltaY * 10
            let factor = max(0.75, min(1.35, 1.0 + delta * 0.008))
            Task { @MainActor in self.onZoomAround(factor, localPt) }
            return nil
          } else {
            let mult: CGFloat = event.hasPreciseScrollingDeltas ? 1.0 : 12.0
            let dx = event.scrollingDeltaX * mult
            let dy = event.scrollingDeltaY * mult
            if abs(dx) > 0.01 || abs(dy) > 0.01 {
              Task { @MainActor in self.onScrollPan(dx, dy) }
              return nil
            }
          }
        }

        return event
      }
    }

    func removeMonitor() {
      if let monitor {
        NSEvent.removeMonitor(monitor)
        self.monitor = nil
      }
    }

    deinit {
      removeMonitor()
    }
  }
}
