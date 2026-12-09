import AppKit
import SwiftUI

/// Geometry shared by the shell and conversation; visual tokens remain in ForgeClientDesign.
extension ForgeClientDesign.Shell {
  static let workspaceHeaderHeight: CGFloat = 36
  static let conversationHeaderHeight: CGFloat = 36
  static let workspaceStatusSlotWidth: CGFloat = 28
  static let composerTextHeight: CGFloat = 38
  static let readingGutter: CGFloat = 20
  static let composerControlInset: CGFloat = 13
  static let composerControlHeight: CGFloat = 30

  /// Zen and Agent/Bot own top-bar window toolbar controls (e.g. the top-right inspector toggle).
  /// The shell must never add a second Back action to a Zen surface.
  static func shouldShowWindowToolbar(
    canNavigateBack: Bool,
    isAgentPage: Bool,
    inspectorVisible: Bool,
    isZenWorkbench: Bool = false
  ) -> Bool {
    isZenWorkbench
      || isAgentPage
      || shouldShowShellBackAction(
        canNavigateBack: canNavigateBack,
        isAgentPage: isAgentPage,
        inspectorVisible: inspectorVisible,
        isZenWorkbench: isZenWorkbench
      )
  }

  static func shouldShowShellBackAction(
    canNavigateBack: Bool,
    isAgentPage: Bool,
    inspectorVisible: Bool,
    isZenWorkbench: Bool
  ) -> Bool {
    canNavigateBack && !isZenWorkbench && !(isAgentPage && inspectorVisible)
  }

  // The reading cap and gutters determine the actual Composer width.
  static func composerUsesTwoControlRows(conversationWidth: CGFloat) -> Bool {
    let width = min(readingColumn, max(0, conversationWidth - 2 * readingGutter))
    return width - 2 * composerControlInset < 564
  }

  /// A 52pt icon rail and 176pt contextual list remain readable at compact widths.
  /// The shell grows continuously to its 288pt desktop cap without breakpoint jumps.
  static func sidebarWidth(windowWidth: CGFloat, showsListColumn: Bool = true) -> CGFloat {
    guard showsListColumn else { return iconRailWidth }
    return min(sidebarIdeal, max(sidebarMin, windowWidth * 0.21))
  }

  /// Clamps a user-dragged sidebar width to readable bounds while allowing reset (<= 0).
  static func resolvedSidebarWidth(
    preferredWidth: Double,
    windowWidth: CGFloat,
    showsListColumn: Bool = true
  ) -> CGFloat {
    guard showsListColumn else { return iconRailWidth }
    let upperBound = min(360, max(sidebarMin, windowWidth * 0.34))
    if preferredWidth > 0 {
      return min(upperBound, max(sidebarMin, CGFloat(preferredWidth)))
    }
    return sidebarWidth(windowWidth: windowWidth, showsListColumn: true)
  }
}

/// Subtle, Leafspan-style vertical resize handle between peer-level glass/canvas panes.
/// Drag horizontally to resize; double-click to reset to the default responsive width.
struct ForgePaneResizeHandle: View {
  let onDragChanged: (CGFloat) -> Void
  let onDragEnded: () -> Void
  let onReset: () -> Void

  @Environment(\.forgeTheme) private var theme
  @State private var hovering = false
  @State private var dragging = false

  var body: some View {
    ZStack {
      Color.clear
      Capsule()
        .fill(
          dragging
            ? theme.semantic.accent.color.opacity(0.65)
            : (hovering ? theme.ink.tertiary.color.opacity(0.45) : Color.clear)
        )
        .frame(width: dragging ? 3 : 2.5, height: dragging ? 42 : 28)
    }
    .frame(width: 8)
    .frame(maxHeight: .infinity)
    .contentShape(Rectangle())
    .onHover { inside in
      hovering = inside
      if inside {
        NSCursor.resizeLeftRight.push()
      } else {
        NSCursor.pop()
      }
    }
    .gesture(
      DragGesture(minimumDistance: 2, coordinateSpace: .global)
        .onChanged { value in
          dragging = true
          onDragChanged(value.translation.width)
        }
        .onEnded { _ in
          dragging = false
          onDragEnded()
        }
    )
    .onTapGesture(count: 2) {
      onReset()
    }
    .help("拖拽调整栏宽，双击恢复默认宽度")
    .accessibilityHidden(true)
  }
}

extension View {
  /// Both transcript and composer use the same width cap, centering and gutter.
  func forgeConversationColumn() -> some View {
    self
      .frame(maxWidth: ForgeClientDesign.Shell.readingColumn, alignment: .leading)
      .frame(maxWidth: .infinity, alignment: .center)
      .padding(.horizontal, ForgeClientDesign.Shell.readingGutter)
  }
}
