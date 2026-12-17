import SwiftUI

struct WorkspaceNoticeButton: View {
  @Binding var error: String?
  @State private var noticePopoverShown = false
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    if let error {
      Button {
        noticePopoverShown.toggle()
      } label: {
        Circle()
          .fill(theme.semantic.decision.color)
          .frame(width: 8, height: 8)
          .frame(width: 24, height: 24)
          .forgeHoverFill(cornerRadius: 6)
      }
      .buttonStyle(.plain)
      .help(L10n.t("sidebar.noticeHelp"))
      .popover(isPresented: $noticePopoverShown, arrowEdge: .trailing) {
        VStack(alignment: .leading, spacing: 8) {
          Text(L10n.t("sidebar.noticeTitle"))
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text(error)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .fixedSize(horizontal: false, vertical: true)
          HStack {
            Spacer()
            Button(L10n.t("common.clear")) {
              self.error = nil
              noticePopoverShown = false
            }
            .buttonStyle(.forgeGhost)
          }
        }
        .padding(12)
        .frame(width: 260)
      }
    }
  }
}
