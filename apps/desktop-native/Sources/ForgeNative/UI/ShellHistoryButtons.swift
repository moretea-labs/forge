import SwiftUI

struct ShellHistoryButtons: View {
  let backDisabled: Bool
  let forwardDisabled: Bool
  let navigateBack: () -> Void
  let navigateForward: () -> Void
  let backID: String
  let forwardID: String
  @Environment(\.forgeTheme) private var theme
  var body: some View {
    Button(action: navigateBack) {
      ForgeIcon(.chevronLeft, size: 12)
        .foregroundStyle(
          backDisabled
            ? theme.ink.tertiary.color.opacity(0.4) : theme.ink.secondary.color
        )
        .frame(width: 22, height: 26)
        .forgeHoverFill(cornerRadius: 6)
    }
    .buttonStyle(.plain)
    .disabled(backDisabled)
    .help("返回上一视图")
    .accessibilityIdentifier(backID)

    Button(action: navigateForward) {
      ForgeIcon(.chevronRight, size: 12)
        .foregroundStyle(
          forwardDisabled
            ? theme.ink.tertiary.color.opacity(0.4) : theme.ink.secondary.color
        )
        .frame(width: 22, height: 26)
        .forgeHoverFill(cornerRadius: 6)
    }
    .buttonStyle(.plain)
    .disabled(forwardDisabled)
    .help("前进下一视图")
    .accessibilityIdentifier(forwardID)
  }
}
