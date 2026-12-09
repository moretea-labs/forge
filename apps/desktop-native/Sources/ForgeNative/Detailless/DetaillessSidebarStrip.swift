import SwiftUI

/// Scheme 1 compact 4-destination switcher (`Bot · Activity · Project · Inbox`)
/// integrated into the frosted-glass sidebar column with live running dot & Inbox badge.
struct DetaillessSidebarStrip: View {
  let activeDestination: DetaillessDestination
  let runningCount: Int
  let pendingInboxCount: Int
  let onSelect: (DetaillessDestination) -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      ForEach(DetaillessDestination.primaryCases) { destination in
        DetaillessSidebarRow(
          destination: destination,
          selected: activeDestination == destination,
          badgeCount: destination == .inbox ? pendingInboxCount : 0,
          activeDot: destination == .activity && runningCount > 0,
          action: { onSelect(destination) }
        )
      }
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 6)
    .overlay(alignment: .bottom) {
      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)
        .padding(.horizontal, 10)
    }
    .accessibilityIdentifier("forge.detailless.sidebar.strip")
  }
}
