import SwiftUI

/// Unified 48pt top chrome shared by every primary workspace surface
/// (`Bot`, `Activity`, `Project`, `Inbox`, `Settings`) so the entire app
/// shares one unmistakable Scheme 1 Precision Graphite visual rhythm.
struct ForgeUnifiedPageChrome<Trailing: View, Content: View>: View {
  let breadcrumb: String
  let title: String
  var statusPill: (status: ForgeTaskStatus, detail: String?)? = nil
  @ViewBuilder let trailing: Trailing
  @ViewBuilder let content: Content
  @Environment(\.forgeTheme) private var theme

  init(
    breadcrumb: String,
    title: String,
    statusPill: (status: ForgeTaskStatus, detail: String?)? = nil,
    @ViewBuilder trailing: () -> Trailing = { EmptyView() },
    @ViewBuilder content: () -> Content
  ) {
    self.breadcrumb = breadcrumb
    self.title = title
    self.statusPill = statusPill
    self.trailing = trailing()
    self.content = content()
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 12) {
        VStack(alignment: .leading, spacing: 2) {
          Text(breadcrumb)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(theme.ink.tertiary.color)
          HStack(spacing: 8) {
            Text(title)
              .font(.system(size: 14.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            if let pill = statusPill {
              ForgeStatusPill(status: pill.status, detail: pill.detail)
            }
          }
        }
        Spacer(minLength: 12)
        trailing
      }
      .padding(.horizontal, theme.metrics.canvasPadding)
      .frame(height: 52)

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.75)

      content
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
  }
}
