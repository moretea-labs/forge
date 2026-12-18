import AppKit
import SwiftUI

struct SidebarResizeHandle: View {
  @Binding var sidebarWidth: Double
  @State private var dragStartSidebarWidth: Double?
  @State private var hoveringHandle = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  var body: some View {
    Rectangle()
      .fill(Color.clear)
      .frame(width: 6)
      .contentShape(Rectangle())
      .onHover { hovering in
        if hovering, !hoveringHandle {
          hoveringHandle = true
          NSCursor.resizeLeftRight.push()
        } else if !hovering, hoveringHandle {
          hoveringHandle = false
          NSCursor.pop()
        }
      }
      .onDisappear {
        if hoveringHandle {
          hoveringHandle = false
          NSCursor.pop()
        }
      }
      .gesture(
        DragGesture(minimumDistance: 1, coordinateSpace: .global)
          .onChanged { value in
            let base = dragStartSidebarWidth ?? sidebarWidth
            if dragStartSidebarWidth == nil { dragStartSidebarWidth = base }
            sidebarWidth = min(max(base + value.translation.width, 212), 360)
          }
          .onEnded { _ in dragStartSidebarWidth = nil }
      )
      .onTapGesture(count: 2) {
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
          sidebarWidth = 236
        }
      }
      .help(L10n.t("sidebar.resizeHandle.tooltip"))
  }
}
