import AppKit
import SwiftUI

/// Reusable draggable split-pane handle for sidebars, drawers, and right-hand rails.
/// Supports smooth cursor feedback, subtle hover affordance, double-click reset,
/// optional drag-to-collapse threshold, and VoiceOver adjustable increments.
struct ForgeSplitHandle: View {
  @Binding var width: Double
  let edge: HorizontalEdge
  let spec: ForgePaneWidthSpec
  let dynamicMaxWidth: Double
  var showHairline: Bool = true
  var tooltipKey: String = "sidebar.resizeHandle.tooltip"
  var onCollapse: (() -> Void)? = nil
  var onDragResetExpanded: (() -> Void)? = nil

  @State private var dragStartWidth: Double?
  @State private var hovering = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var safeUpper: Double {
    max(min(spec.minWidth, dynamicMaxWidth), dynamicMaxWidth)
  }

  private var safeLower: Double {
    min(spec.minWidth, safeUpper)
  }

  var body: some View {
    ZStack {
      if showHairline {
        Rectangle()
          .fill(
            hovering || dragStartWidth != nil
              ? theme.semantic.accent.color.opacity(0.65)
              : theme.strokes.hairline.color
          )
          .frame(width: hovering || dragStartWidth != nil ? 1.5 : 0.5)
      } else if hovering || dragStartWidth != nil {
        Rectangle()
          .fill(theme.semantic.accent.color.opacity(0.55))
          .frame(width: 1.5)
      }
    }
    .frame(width: 6)
    .frame(maxHeight: .infinity)
    .contentShape(Rectangle())
    .onHover { isHovering in
      if isHovering, !hovering {
        hovering = true
        NSCursor.resizeLeftRight.push()
      } else if !isHovering, hovering {
        hovering = false
        NSCursor.pop()
      }
    }
    .onDisappear {
      if hovering {
        hovering = false
        NSCursor.pop()
      }
    }
    .gesture(
      DragGesture(minimumDistance: 1, coordinateSpace: .global)
        .onChanged { value in
          let base = dragStartWidth ?? width
          if dragStartWidth == nil {
            dragStartWidth = base
            onDragResetExpanded?()
          }
          let delta = edge == .trailing ? value.translation.width : -value.translation.width
          let candidate = base + delta
          if let threshold = spec.collapseThreshold, let onCollapse, candidate < threshold {
            dragStartWidth = nil
            onCollapse()
            return
          }
          width = min(max(candidate, safeLower), safeUpper)
        }
        .onEnded { _ in
          dragStartWidth = nil
        }
    )
    .onTapGesture(count: 2) {
      onDragResetExpanded?()
      withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
        width = min(max(spec.defaultWidth, safeLower), safeUpper)
      }
    }
    .accessibilityElement()
    .accessibilityLabel(L10n.t(tooltipKey))
    .accessibilityValue("\(Int(width.rounded()))pt")
    .accessibilityAdjustableAction { direction in
      let step: Double = 24
      switch direction {
      case .increment:
        width = min(width + step, safeUpper)
      case .decrement:
        width = max(width - step, safeLower)
      @unknown default:
        break
      }
    }
    .help(L10n.t(tooltipKey))
  }
}
