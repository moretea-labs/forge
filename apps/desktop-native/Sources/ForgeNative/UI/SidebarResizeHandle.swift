import AppKit
import SwiftUI

struct SidebarResizeHandle: View {
  @Binding var sidebarWidth: Double
  @State private var dragStartSidebarWidth: Double?
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  var body: some View {
    Rectangle()
      .fill(Color.clear)
      .frame(width: 6)
      .contentShape(Rectangle())
      .onHover { hovering in
        if hovering { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() }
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
      .help("拖动调整侧栏宽度，双击恢复默认")
  }
}
