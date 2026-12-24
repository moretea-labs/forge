import AppKit
import SwiftUI

struct WorkspaceNoticeButton: View {
  @Binding var error: String?
  @State private var noticePopoverShown = false
  @State private var showDiagnostics = false
  @State private var copiedDiagnostics = false
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    if let error {
      let notice = ForgeBridgeErrorLocalizer.presentableNotice(error)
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
          Text(notice.message)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .fixedSize(horizontal: false, vertical: true)
          if let diagnosticDetail = notice.diagnosticDetail, !diagnosticDetail.isEmpty {
            DisclosureGroup(isExpanded: $showDiagnostics) {
              Text(diagnosticDetail)
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 4)
            } label: {
              Text(L10n.t("notice.technicalDetails"))
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(theme.ink.tertiary.color)
            }
          }
          HStack(spacing: 8) {
            if notice.diagnosticDetail != nil {
              Button(L10n.t(copiedDiagnostics ? "notice.copied" : "notice.copyDiagnostics")) {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(error, forType: .string)
                copiedDiagnostics = true
              }
              .buttonStyle(.forgeGhost)
            }
            Spacer()
            Button(L10n.t("common.clear")) {
              self.error = nil
              showDiagnostics = false
              copiedDiagnostics = false
              noticePopoverShown = false
            }
            .buttonStyle(.forgeGhost)
          }
        }
        .padding(12)
        .frame(width: 280)
      }
    }
  }
}
