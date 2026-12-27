import ForgeBrowserHost
import SwiftUI

/// Strictly non-secret presentation model derived from `ForgeBrowserAuthHints`
/// so compact strip badges, expandable grant/guidance metadata, and action cues
/// stay consistent and unit-testable.
struct BrowserAuthHintsPresentation: Equatable {
  let iconSystemName: String
  let statusLabel: String
  let recommendedActionLabel: String
  let shouldHighlightAction: Bool
  let showHandoffAction: Bool
  let handoffReason: String
  let grantSummaries: [String]
  let guidanceText: String?

  var hasDetails: Bool {
    guidanceText != nil || !grantSummaries.isEmpty
  }

  init(hints: ForgeBrowserAuthHints) {
    let hasVaultGrant = hints.matchingGrants.contains { $0.provider == "forge_local_vault" }
    let hasSavedPasswordGrant = hints.matchingGrants.contains { $0.provider == "browser_password_manager" }

    if !hints.matchingGrants.isEmpty {
      let count = hints.matchingGrants.count
      if hasVaultGrant {
        let vaultState = hints.localVaultUnlocked ? "vault unlocked" : "vault locked"
        self.statusLabel = "\(count) saved · \(vaultState)"
        self.iconSystemName = hints.localVaultUnlocked ? "lock.open.fill" : "lock.shield"
      } else if hasSavedPasswordGrant {
        self.statusLabel = "\(count) saved · browser password"
        self.iconSystemName = "key.fill"
      } else {
        self.statusLabel = "\(count) saved"
        self.iconSystemName = "key.horizontal.fill"
      }
    } else {
      self.statusLabel = hints.detectedAuthPage ? "Auth page detected · manual login" : "Origin grant metadata"
      if hints.handoffRecommended || hints.recommendedAction == "request_human_handoff" {
        self.iconSystemName = "person.badge.key.fill"
      } else {
        self.iconSystemName = hints.detectedAuthPage ? "lock.shield" : "shield.lefthalf.filled"
      }
    }

    self.recommendedActionLabel = Self.label(forRecommendedAction: hints.recommendedAction)
    self.shouldHighlightAction =
      hints.handoffRecommended
      || hints.recommendedAction == "unlock_local_vault_or_use_saved_password"
      || hints.recommendedAction == "request_human_handoff"
    self.showHandoffAction =
      hints.handoffRecommended
      || hints.recommendedAction == "request_human_handoff"
    self.handoffReason = Self.defaultHandoffReason(for: hints)

    self.grantSummaries = hints.matchingGrants.map { grant in
      let providerLabel = Self.label(forProvider: grant.provider)
      if let account = grant.account?.trimmingCharacters(in: .whitespacesAndNewlines), !account.isEmpty {
        return "\(providerLabel) · \(account)"
      }
      return providerLabel
    }

    let trimmedGuidance = hints.guidance.trimmingCharacters(in: .whitespacesAndNewlines)
    self.guidanceText = trimmedGuidance.isEmpty ? nil : trimmedGuidance
  }

  static func defaultHandoffReason(for hints: ForgeBrowserAuthHints) -> String {
    let trimmedGuidance = hints.guidance.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmedGuidance.isEmpty {
      return trimmedGuidance
    }
    return "Manual sign-in required on \(hints.originHost)."
  }

  static func label(forRecommendedAction action: String) -> String {
    switch action {
    case "autofill_forge_vault_password":
      return "Vault autofill ready"
    case "autofill_saved_password":
      return "Saved password autofill"
    case "unlock_local_vault_or_use_saved_password":
      return "Unlock vault or use saved"
    case "enroll_or_authorize_credential":
      return "Authorize credential"
    case "request_human_handoff":
      return "Manual sign-in handoff"
    default:
      let humanized = action.replacingOccurrences(of: "_", with: " ")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      return humanized.isEmpty ? "Auth action" : humanized
    }
  }

  static func label(forProvider provider: String) -> String {
    switch provider {
    case "forge_local_vault":
      return "Forge Vault"
    case "browser_password_manager":
      return "Browser Password"
    default:
      let humanized = provider.replacingOccurrences(of: "_", with: " ")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      return humanized.isEmpty ? "Grant" : humanized
    }
  }
}

/// Compact read-only strip surfacing strictly non-secret `BrowserAuthHints`
/// metadata when the active tab is on a detected auth/login page or has
/// matching origin grants.
struct BrowserAuthHintsStrip: View {
  @Environment(\.forgeTheme) private var theme
  let hints: ForgeBrowserAuthHints
  let onDismiss: () -> Void
  var onRequestHandoff: ((String) -> Void)? = nil
  @State private var isExpanded = false

  private var presentation: BrowserAuthHintsPresentation {
    BrowserAuthHintsPresentation(hints: hints)
  }

  var body: some View {
    let model = presentation
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        HStack(spacing: 8) {
          Image(systemName: model.iconSystemName)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(
              model.shouldHighlightAction ? theme.semantic.decision.color : theme.ink.secondary.color
            )
          Text(hints.originHost)
            .font(.system(size: 11, weight: .semibold, design: .monospaced))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          Text(model.statusLabel)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
          Text(model.recommendedActionLabel)
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(
              model.shouldHighlightAction ? theme.semantic.decision.color : theme.ink.secondary.color
            )
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(
              (model.shouldHighlightAction ? theme.semantic.decision.color : theme.ink.secondary.color)
                .opacity(0.12),
              in: Capsule()
            )
            .lineLimit(1)
          if hints.requiresHumanSubmitConfirmation {
            Text("Confirm submit")
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(theme.semantic.decision.color)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(theme.semantic.decision.color.opacity(0.12), in: Capsule())
              .lineLimit(1)
          }
          Spacer(minLength: 4)
        }
        .contentShape(Rectangle())
        .onTapGesture {
          if model.hasDetails {
            isExpanded.toggle()
          }
        }
        if model.showHandoffAction, let onRequestHandoff {
          Button {
            onRequestHandoff(model.handoffReason)
          } label: {
            HStack(spacing: 4) {
              Image(systemName: "person.badge.key.fill")
                .font(.system(size: 9, weight: .semibold))
              Text("Hand off")
                .font(.system(size: 10, weight: .semibold))
                .lineLimit(1)
            }
            .foregroundStyle(theme.semantic.decision.color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(theme.semantic.decision.color.opacity(0.14), in: Capsule())
            .contentShape(Capsule())
          }
          .buttonStyle(.plain)
          .fixedSize()
          .accessibilityLabel("Start manual sign-in handoff")
        }
        if model.hasDetails {
          Button {
            isExpanded.toggle()
          } label: {
            Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
              .font(.system(size: 9, weight: .semibold))
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(4)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel(isExpanded ? "Collapse auth hint details" : "Expand auth hint details")
        }
        Button(action: onDismiss) {
          Image(systemName: "xmark")
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Dismiss auth hint")
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 5)
      .help(isExpanded ? "" : (model.guidanceText ?? ""))

      if isExpanded, model.hasDetails {
        VStack(alignment: .leading, spacing: 5) {
          if !model.grantSummaries.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
              ForEach(Array(model.grantSummaries.enumerated()), id: \.offset) { _, summary in
                HStack(spacing: 4) {
                  Image(systemName: "key.fill")
                    .font(.system(size: 9, weight: .medium))
                  Text(summary)
                    .font(.system(size: 10, weight: .medium))
                    .lineLimit(1)
                    .truncationMode(.middle)
                }
                .foregroundStyle(theme.ink.secondary.color)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(theme.surfaces.controlSecondary.color.opacity(0.65), in: Capsule())
              }
            }
          }
          if let guidance = model.guidanceText {
            Text(guidance)
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.secondary.color)
              .fixedSize(horizontal: false, vertical: true)
              .textSelection(.enabled)
          }
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 6)
      }
    }
    .background(theme.surfaces.controlSecondary.color.opacity(0.45))
  }
}
