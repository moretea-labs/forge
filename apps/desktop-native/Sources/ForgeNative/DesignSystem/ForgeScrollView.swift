import AppKit
import QuartzCore
import SwiftUI

/// AppKit-backed scroll thumb & native scroller suppressor:
/// observes NSClipView.boundsDidChangeNotification + NSView.frameDidChangeNotification
/// and updates a CALayer capsule thumb directly, eliminating SwiftUI body/PreferenceKey
/// re-evaluations during scrolling.
private final class ForgeScrollOverlayNSView: NSView {
  private weak var observedScrollView: NSScrollView?
  private weak var observedClipView: NSClipView?
  private weak var observedDocumentView: NSView?
  private var boundsObserver: NSObjectProtocol?
  private var frameObserver: NSObjectProtocol?
  private var trackingArea: NSTrackingArea?
  private var fadeWorkItem: DispatchWorkItem?

  private let thumbLayer = CALayer()
  private var isScrolling = false
  private var isHovering = false

  var thumbColor: NSColor = .gray
  var thumbHoverColor: NSColor = .darkGray
  var showsIndicator = true
  var tracksVertical = true
  var reduceMotion = false
  var onReachTopBoundary: (() -> Void)?
  var onReachBottomBoundary: (() -> Void)?
  var onScrollProgress: ((Double) -> Void)?
  private var lastTopTriggerAt: TimeInterval = 0
  private var lastBottomTriggerAt: TimeInterval = 0
  private var lastProgressEmitAt: TimeInterval = 0
  private var lastRawOffset: CGFloat = 0

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    thumbLayer.opacity = 0
    layer?.addSublayer(thumbLayer)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    nil
  }

  deinit {
    teardownObservers()
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    attachToEnclosingScrollViewIfNeeded()
    layoutThumb(animated: false)
  }

  override func viewDidMoveToSuperview() {
    super.viewDidMoveToSuperview()
    attachToEnclosingScrollViewIfNeeded()
  }

  override func layout() {
    super.layout()
    layoutThumb(animated: false)
  }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let trackingArea {
      removeTrackingArea(trackingArea)
    }
    let rect = NSRect(x: max(0, bounds.width - 14), y: 0, width: 14, height: bounds.height)
    let area = NSTrackingArea(
      rect: rect,
      options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
      owner: self,
      userInfo: nil
    )
    addTrackingArea(area)
    trackingArea = area
  }

  override func mouseEntered(with event: NSEvent) {
    isHovering = true
    layoutThumb(animated: true)
  }

  override func mouseExited(with event: NSEvent) {
    isHovering = false
    layoutThumb(animated: true)
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    nil
  }

  private func findFirstScrollView(in root: NSView, depth: Int) -> NSScrollView? {
    if let sv = root as? NSScrollView { return sv }
    guard depth < 4 else { return nil }
    for child in root.subviews {
      if let sv = findFirstScrollView(in: child, depth: depth + 1) {
        return sv
      }
    }
    return nil
  }

  func attachToEnclosingScrollViewIfNeeded() {
    var cursor: NSView? = superview
    var found: NSScrollView?
    while let node = cursor {
      if let sv = node as? NSScrollView {
        found = sv
        break
      }
      cursor = node.superview
    }
    if found == nil, let parent = superview {
      found =
        findFirstScrollView(in: parent, depth: 0)
        ?? parent.superview.flatMap { findFirstScrollView(in: $0, depth: 0) }
    }
    guard let scrollView = found else { return }

    if scrollView.hasVerticalScroller { scrollView.hasVerticalScroller = false }
    if scrollView.hasHorizontalScroller { scrollView.hasHorizontalScroller = false }
    if scrollView.scrollerStyle != .overlay { scrollView.scrollerStyle = .overlay }

    let clipView = scrollView.contentView
    let docView = scrollView.documentView

    if observedScrollView === scrollView && observedClipView === clipView
      && observedDocumentView === docView
    {
      return
    }

    teardownObservers()
    observedScrollView = scrollView
    observedClipView = clipView
    observedDocumentView = docView

    clipView.postsBoundsChangedNotifications = true
    boundsObserver = NotificationCenter.default.addObserver(
      forName: NSView.boundsDidChangeNotification,
      object: clipView,
      queue: .main
    ) { [weak self] _ in
      self?.handleScrollChange()
    }

    if let docView {
      docView.postsFrameChangedNotifications = true
      frameObserver = NotificationCenter.default.addObserver(
        forName: NSView.frameDidChangeNotification,
        object: docView,
        queue: .main
      ) { [weak self] _ in
        self?.layoutThumb(animated: false)
      }
    }
  }

  private func teardownObservers() {
    fadeWorkItem?.cancel()
    fadeWorkItem = nil
    if let boundsObserver {
      NotificationCenter.default.removeObserver(boundsObserver)
      self.boundsObserver = nil
    }
    if let frameObserver {
      NotificationCenter.default.removeObserver(frameObserver)
      self.frameObserver = nil
    }
  }

  private func handleScrollChange() {
    isScrolling = true
    layoutThumb(animated: false)
    checkScrollBoundaries()
    fadeWorkItem?.cancel()
    let work = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.isScrolling = false
      self.layoutThumb(animated: true)
    }
    fadeWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.1, execute: work)
  }

  private func checkScrollBoundaries() {
    guard tracksVertical,
      let clipView = observedClipView,
      let docView = observedDocumentView
    else { return }
    let viewportHeight = clipView.bounds.height
    let contentHeight = docView.frame.height
    guard contentHeight > viewportHeight + 20, viewportHeight > 20 else { return }
    let maxOffset = max(1, contentHeight - viewportHeight)
    let rawOffset =
      docView.isFlipped
      ? clipView.bounds.origin.y
      : (contentHeight - viewportHeight - clipView.bounds.origin.y)
    let delta = rawOffset - lastRawOffset
    lastRawOffset = rawOffset
    let now = ProcessInfo.processInfo.systemUptime
    if let onScrollProgress, now - lastProgressEmitAt >= 0.14 {
      lastProgressEmitAt = now
      let progress = min(max(rawOffset / maxOffset, 0), 1)
      onScrollProgress(progress)
    }
    if rawOffset <= 140, delta <= 0, let onReachTopBoundary, now - lastTopTriggerAt >= 0.30 {
      lastTopTriggerAt = now
      onReachTopBoundary()
    } else if (maxOffset - rawOffset) <= 140, delta >= 0, let onReachBottomBoundary,
      now - lastBottomTriggerAt >= 0.30
    {
      lastBottomTriggerAt = now
      onReachBottomBoundary()
    }
  }

  func layoutThumb(animated: Bool) {
    guard showsIndicator, tracksVertical,
      let clipView = observedClipView,
      let docView = observedDocumentView
    else {
      thumbLayer.opacity = 0
      return
    }

    let viewportHeight = clipView.bounds.height
    let contentHeight = docView.frame.height
    guard contentHeight > viewportHeight + 2, viewportHeight > 20 else {
      thumbLayer.opacity = 0
      return
    }

    let topInset: CGFloat = 6
    let bottomInset: CGFloat = 6
    let trackHeight = max(1, viewportHeight - topInset - bottomInset)
    let rawRatio = viewportHeight / max(contentHeight, 1)
    let thumbHeight = min(max(22, trackHeight * min(rawRatio, 0.36)), trackHeight)
    let maxOffset = max(1, contentHeight - viewportHeight)
    let rawOffset =
      docView.isFlipped
      ? clipView.bounds.origin.y
      : (contentHeight - viewportHeight - clipView.bounds.origin.y)
    let progress = min(max(rawOffset / maxOffset, 0), 1)

    let thumbWidth: CGFloat = isHovering ? 4.5 : 3.0
    let x = bounds.width - 3.0 - thumbWidth
    let yFromTop = topInset + (trackHeight - thumbHeight) * progress
    let y = isFlipped ? yFromTop : (bounds.height - yFromTop - thumbHeight)

    CATransaction.begin()
    CATransaction.setDisableActions(!animated || reduceMotion)
    CATransaction.setAnimationDuration(0.18)
    thumbLayer.frame = CGRect(x: x, y: y, width: thumbWidth, height: thumbHeight)
    thumbLayer.cornerRadius = thumbWidth * 0.5
    thumbLayer.backgroundColor = (isHovering ? thumbHoverColor : thumbColor).cgColor
    thumbLayer.opacity = (isScrolling || isHovering) ? 1.0 : 0.0
    CATransaction.commit()
  }
}

private struct ForgeScrollOverlayRepresentable: NSViewRepresentable {
  let thumbColor: Color
  let thumbHoverColor: Color
  let showsIndicator: Bool
  let tracksVertical: Bool
  let reduceMotion: Bool
  let onReachTopBoundary: (() -> Void)?
  let onReachBottomBoundary: (() -> Void)?
  let onScrollProgress: ((Double) -> Void)?

  func makeNSView(context: Context) -> ForgeScrollOverlayNSView {
    let view = ForgeScrollOverlayNSView(frame: .zero)
    apply(to: view)
    return view
  }

  func updateNSView(_ nsView: ForgeScrollOverlayNSView, context: Context) {
    apply(to: nsView)
    nsView.attachToEnclosingScrollViewIfNeeded()
    nsView.layoutThumb(animated: false)
  }

  private func apply(to view: ForgeScrollOverlayNSView) {
    view.thumbColor = NSColor(thumbColor)
    view.thumbHoverColor = NSColor(thumbHoverColor)
    view.showsIndicator = showsIndicator
    view.tracksVertical = tracksVertical
    view.reduceMotion = reduceMotion
    view.onReachTopBoundary = onReachTopBoundary
    view.onReachBottomBoundary = onReachBottomBoundary
    view.onScrollProgress = onScrollProgress
  }
}

/// Global unified Forge scrollbar container:
/// hides the heavy native macOS track and renders a short, thin, translucent capsule thumb
/// in AppKit/CALayer without triggering SwiftUI layout passes on scroll.
struct ForgeScrollView<Content: View>: View {
  let axes: Axis.Set
  let showsIndicator: Bool
  let onReachTopBoundary: (() -> Void)?
  let onReachBottomBoundary: (() -> Void)?
  let onScrollProgress: ((Double) -> Void)?
  @ViewBuilder let content: () -> Content

  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  init(
    _ axes: Axis.Set = .vertical,
    showsIndicators: Bool = true,
    onReachTopBoundary: (() -> Void)? = nil,
    onReachBottomBoundary: (() -> Void)? = nil,
    onScrollProgress: ((Double) -> Void)? = nil,
    @ViewBuilder content: @escaping () -> Content
  ) {
    self.axes = axes
    self.showsIndicator = showsIndicators
    self.onReachTopBoundary = onReachTopBoundary
    self.onReachBottomBoundary = onReachBottomBoundary
    self.onScrollProgress = onScrollProgress
    self.content = content
  }

  var body: some View {
    ScrollView(axes, showsIndicators: false) {
      content()
    }
    .scrollIndicators(.hidden)
    .overlay {
      ForgeScrollOverlayRepresentable(
        thumbColor: theme.scrollThumb.color,
        thumbHoverColor: theme.scrollThumbHover.color,
        showsIndicator: showsIndicator,
        tracksVertical: axes.contains(.vertical),
        reduceMotion: reduceMotion,
        onReachTopBoundary: onReachTopBoundary,
        onReachBottomBoundary: onReachBottomBoundary,
        onScrollProgress: onScrollProgress
      )
    }
  }
}
