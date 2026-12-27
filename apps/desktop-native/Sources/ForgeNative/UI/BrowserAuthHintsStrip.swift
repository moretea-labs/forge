import ForgeBrowserHost
import SwiftUI

/// Compact read-only strip surfacing strictly non-secret `BrowserAuthHints`
/// metadata when the active tab is on a detected auth/login page or has
/// matching origin grants.
struct BrowserAuthHintsStrip: View {
  @Environment(\.forgeTheme) private var theme
  let hints: ForgeBrowserAuthHints
  let onDismiss: () -> Void

  private var statusLabel: String {
    if !hints.matchingGrants.isEmpty {
      return hints.localVaultUnlocked
        ? "\(hints.matchingGrants.count) saved · vault unlocked"
        : "\(hints.matchingGrants.count) saved · vault locked"
    }
    return hints.detectedAuthPage ? "Auth page detected · manual login" : "Origin grant metadata"
  }

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: hints.localVaultUnlocked ? "lock.open.fill" : "lock.shield")
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(
          hints.handoffRecommended ? theme.semantic.decision.color : theme.ink.secondary.color
        )
      Text(hints.originHost)
        .font(.system(size: 11, weight: .semibold, design: .monospaced))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(1)
      Text(statusLabel)
        .font(.system(size: 11))
        .foregroundStyle(theme.ink.secondary.color)
        .lineLimit(1)
      if hints.requiresHumanSubmitConfirmation {
        Text("Confirm submit")
          .font(.system(size: 10, weight: .medium))
          .foregroundStyle(theme.semantic.decision.color)
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(theme.semantic.decision.color.opacity(0.12), in: Capsule())
      }
      Spacer(minLength: 4)
      Button(action: onDismiss) {
        Image(systemName: "xmark")
          .font(.system(size: 9, weight: .semibold))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Dismiss auth hint")
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 5)
    .background(theme.surfaces.controlSecondary.color.opacity(0.45))
  }
}
