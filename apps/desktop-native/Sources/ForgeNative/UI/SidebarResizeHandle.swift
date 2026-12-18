import SwiftUI

struct SidebarResizeHandle: View {
  @Binding var sidebarWidth: Double
  var maxAvailableWidth: Double = ForgePaneWidthSpec.sidebar.maxWidth
  var onCollapse: (() -> Void)? = nil

  var body: some View {
    ForgeSplitHandle(
      width: $sidebarWidth,
      edge: .trailing,
      spec: .sidebar,
      dynamicMaxWidth: maxAvailableWidth,
      showHairline: false,
      tooltipKey: "sidebar.resizeHandle.tooltip",
      onCollapse: onCollapse
    )
  }
}
