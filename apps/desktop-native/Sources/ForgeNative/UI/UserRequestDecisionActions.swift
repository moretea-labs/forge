import SwiftUI

/// Shared presentation of canonical UserRequest actions.
/// Recording a product decision is not a permission grant or delivery acceptance.
struct UserRequestDecisionActions: View {
  let request: UserRequestDetail
  let isBusy: Bool
  var compact: Bool = false
  var onOpenSettings: ((SettingsTab) -> Void)? = nil
  let onDecision: (String) -> Void
  @Environment(\.forgeTheme) private var theme

  private func openSettings(_ tab: SettingsTab) {
    if let onOpenSettings {
      onOpenSettings(tab)
    } else {
      ForgeWindowRouter.shared.openSettings(tab)
    }
  }

  var body: some View {
    if request.status == "pending" {
      if request.supportsGenericDecision {
        Button(isBusy ? L10n.t("botActivityStrip.processing") : L10n.t("userRequest.decision.approve")) {
          onDecision("approved")
        }
        .buttonStyle(.forgePrimary(size: compact ? .sm : .md))
        .disabled(isBusy)
        .accessibilityIdentifier("userRequest.decision.approve")

        Button(L10n.t("userRequest.decision.reject")) {
          onDecision("rejected")
        }
        .buttonStyle(.forgeSecondary)
        .disabled(isBusy)
        .accessibilityIdentifier("userRequest.decision.reject")
      } else {
        switch request.actionRequired {
        case "login":
          Button(L10n.t("userRequest.decision.openConnectionSettings")) {
            openSettings(SettingsTab.credentials)
          }
          .buttonStyle(.forgeSecondary)
        case "grant_permission":
          Button(L10n.t("userRequest.decision.openPermissionSettings")) {
            openSettings(SettingsTab.security)
          }
          .buttonStyle(.forgeSecondary)
        case "confirm_destructive":
          Text(L10n.t("userRequest.decision.verifyInOriginalAction"))
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
        default:
          Text(L10n.t("userRequest.decision.handleInTrustedSurface"))
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
        }
      }
    }
  }
}
