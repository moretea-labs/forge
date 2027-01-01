import ForgeBrowserHost
import ForgeLocalization
import SwiftUI

/// Strictly non-secret presentation model derived from `ForgeBrowserAuthHints`
/// so compact strip badges, expandable grant/guidance metadata, and action cues
/// stay consistent and unit-testable.
enum BrowserAuthHintsCredentialsAction: Equatable {
  case unlockVault
  case authorizeCredential
  case manageCredentials

  var iconSystemName: String {
    switch self {
    case .unlockVault: return "lock.open.fill"
    case .authorizeCredential: return "key.fill"
    case .manageCredentials: return "key.horizontal.fill"
    }
  }

  var label: String {
    switch self {
    case .unlockVault: return L10n.t("browser.authHints.cta.unlockVault")
    case .authorizeCredential: return L10n.t("browser.authHints.cta.authorizeCredential")
    case .manageCredentials: return L10n.t("browser.authHints.cta.manageCredentials")
    }
  }

  var accessibilityLabel: String {
    switch self {
    case .unlockVault: return L10n.t("browser.authHints.a11y.unlockVault")
    case .authorizeCredential: return L10n.t("browser.authHints.a11y.authorizeCredential")
    case .manageCredentials: return L10n.t("browser.authHints.a11y.manageCredentials")
    }
  }
}

struct BrowserAuthHintsPresentation: Equatable {
  let iconSystemName: String
  let statusLabel: String
  let recommendedActionLabel: String
  let credentialsAction: BrowserAuthHintsCredentialsAction?
  let shouldHighlightAction: Bool
  let showHandoffAction: Bool
  let handoffReason: String
  let grantSummaries: [String]
  let guidanceText: String?

  var hasDetails: Bool {
    guidanceText != nil || !grantSummaries.isEmpty
  }

  static func shouldDisplayStrip(
    for controlState: ForgeBrowserControlState,
    authHints: ForgeBrowserAuthHints?,
    isDismissed: Bool = false
  ) -> Bool {
    guard authHints != nil, !isDismissed else { return false }
    // Keep visible during awaitingHandoff so users can unlock the vault or
    // authorize credentials inline while resolving a manual login wall.
    _ = controlState
    return true
  }

  init(hints: ForgeBrowserAuthHints) {
    let hasVaultGrant = hints.matchingGrants.contains { $0.provider == "forge_local_vault" }
    let hasSavedPasswordGrant = hints.matchingGrants.contains { $0.provider == "browser_password_manager" }

    if !hints.matchingGrants.isEmpty {
      let count = String(hints.matchingGrants.count)
      if hasVaultGrant {
        self.statusLabel = hints.localVaultUnlocked
          ? L10n.t("browser.authHints.status.savedVaultUnlocked", count)
          : L10n.t("browser.authHints.status.savedVaultLocked", count)
        self.iconSystemName = hints.localVaultUnlocked ? "lock.open.fill" : "lock.shield"
      } else if hasSavedPasswordGrant {
        self.statusLabel = L10n.t("browser.authHints.status.savedBrowserPassword", count)
        self.iconSystemName = "key.fill"
      } else {
        self.statusLabel = L10n.t("browser.authHints.status.savedCount", count)
        self.iconSystemName = "key.horizontal.fill"
      }
    } else {
      self.statusLabel = hints.detectedAuthPage
        ? L10n.t("browser.authHints.status.manualLogin")
        : L10n.t("browser.authHints.status.originMetadata")
      if hints.handoffRecommended || hints.recommendedAction == "request_human_handoff" {
        self.iconSystemName = "person.badge.key.fill"
      } else {
        self.iconSystemName = hints.detectedAuthPage ? "lock.shield" : "shield.lefthalf.filled"
      }
    }

    self.recommendedActionLabel = Self.label(forRecommendedAction: hints.recommendedAction)
    self.credentialsAction = Self.credentialsAction(forRecommendedAction: hints.recommendedAction)
    self.shouldHighlightAction =
      hints.handoffRecommended
      || hints.recommendedAction == "unlock_local_vault_or_use_saved_password"
      || hints.recommendedAction == "enroll_or_authorize_credential"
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
    L10n.t("browser.authHints.defaultHandoffReason", hints.originHost)
  }

  /// Returns an updated non-secret `ForgeBrowserAuthHints` snapshot after inline
  /// vault unlock or credential authorization so the parent strip updates live
  /// without waiting for a page reload.
  static func updatingHints(
    _ hints: ForgeBrowserAuthHints,
    vaultAttached: Bool,
    vaultUnlocked: Bool,
    authorizedAccount: String? = nil,
    grantExpiresAt: String? = nil
  ) -> ForgeBrowserAuthHints {
    var grants = hints.matchingGrants
    if let rawAccount = authorizedAccount?.trimmingCharacters(in: .whitespacesAndNewlines),
      !rawAccount.isEmpty
    {
      let alreadyPresent = grants.contains {
        $0.provider == "forge_local_vault"
          && ($0.account?.caseInsensitiveCompare(rawAccount) == .orderedSame)
      }
      if !alreadyPresent {
        let fallbackExpiry = ForgeBrowserISO8601.string(from: Date().addingTimeInterval(3600))
        grants.append(
          ForgeBrowserAuthHintGrant(
            provider: "forge_local_vault",
            accountBound: true,
            account: rawAccount,
            expiresAt: grantExpiresAt ?? fallbackExpiry
          )
        )
      }
    }

    let hasVaultGrant = grants.contains { $0.provider == "forge_local_vault" }
    let hasBrowserPasswordGrant = grants.contains { $0.provider == "browser_password_manager" }
    let nextRecommendedAction: String
    if hasVaultGrant {
      nextRecommendedAction =
        vaultUnlocked
        ? "autofill_forge_vault_password"
        : "unlock_local_vault_or_use_saved_password"
    } else if hasBrowserPasswordGrant {
      nextRecommendedAction = "autofill_saved_password"
    } else {
      nextRecommendedAction = hints.recommendedAction
    }

    let nextHandoffRecommended =
      hasVaultGrant && vaultUnlocked ? false : hints.handoffRecommended

    return ForgeBrowserAuthHints(
      detectedAuthPage: hints.detectedAuthPage,
      origin: hints.origin,
      browserProvider: hints.browserProvider,
      localVaultAttached: vaultAttached,
      localVaultUnlocked: vaultUnlocked,
      matchingGrants: grants,
      recommendedAction: nextRecommendedAction,
      requiresHumanSubmitConfirmation: hints.requiresHumanSubmitConfirmation,
      handoffRecommended: nextHandoffRecommended,
      guidance: hints.guidance
    )
  }

  static func credentialsAction(forRecommendedAction action: String) -> BrowserAuthHintsCredentialsAction? {
    switch action {
    case "unlock_local_vault_or_use_saved_password":
      return .unlockVault
    case "enroll_or_authorize_credential":
      return .authorizeCredential
    case "autofill_forge_vault_password", "autofill_saved_password":
      return .manageCredentials
    default:
      return nil
    }
  }

  static func label(forRecommendedAction action: String) -> String {
    switch action {
    case "autofill_forge_vault_password":
      return L10n.t("browser.authHints.action.vaultAutofillReady")
    case "autofill_saved_password":
      return L10n.t("browser.authHints.action.savedPasswordAutofill")
    case "unlock_local_vault_or_use_saved_password":
      return L10n.t("browser.authHints.action.unlockVaultOrUseSaved")
    case "enroll_or_authorize_credential":
      return L10n.t("browser.authHints.action.authorizeCredential")
    case "request_human_handoff":
      return L10n.t("browser.authHints.action.manualHandoff")
    default:
      let humanized = action.replacingOccurrences(of: "_", with: " ")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      return humanized.isEmpty ? L10n.t("browser.authHints.action.generic") : humanized
    }
  }

  static func label(forProvider provider: String) -> String {
    switch provider {
    case "forge_local_vault":
      return L10n.t("browser.authHints.provider.forgeVault")
    case "browser_password_manager":
      return L10n.t("browser.authHints.provider.browserPassword")
    default:
      let humanized = provider.replacingOccurrences(of: "_", with: " ")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      return humanized.isEmpty ? L10n.t("browser.authHints.provider.generic") : humanized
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
  var onOpenCredentials: (() -> Void)? = nil
  var onCredentialsAction: ((BrowserAuthHintsCredentialsAction) -> Void)? = nil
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
          ForgeIcon(systemName: model.iconSystemName, size: 11)
            .foregroundStyle(
              model.shouldHighlightAction ? theme.semantic.decision.color : theme.ink.secondary.color
            )
          Text(hints.originHost)
            .font(.system(size: 11, weight: .semibold, design: .monospaced))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
            .truncationMode(.middle)
            .layoutPriority(1)
          Text(model.statusLabel)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
            .truncationMode(.tail)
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
            .truncationMode(.tail)
          if hints.requiresHumanSubmitConfirmation {
            Text(L10n.t("browser.authHints.confirmSubmit"))
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(theme.semantic.decision.color)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(theme.semantic.decision.color.opacity(0.12), in: Capsule())
              .lineLimit(1)
              .fixedSize(horizontal: true, vertical: false)
          }
          Spacer(minLength: 4)
        }
        .contentShape(Rectangle())
        .onTapGesture {
          if model.hasDetails {
            isExpanded.toggle()
          }
        }
        if let credentialsAction = model.credentialsAction, (onCredentialsAction != nil || onOpenCredentials != nil) {
          Button {
            if let onCredentialsAction {
              onCredentialsAction(credentialsAction)
            } else {
              onOpenCredentials?()
            }
          } label: {
            HStack(spacing: 4) {
              ForgeIcon(systemName: credentialsAction.iconSystemName, size: 9.5)
              Text(credentialsAction.label)
                .font(.system(size: 10, weight: .semibold))
                .lineLimit(1)
            }
            .foregroundStyle(
              model.shouldHighlightAction && !model.showHandoffAction
                ? theme.semantic.decision.color
                : theme.ink.secondary.color
            )
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(
              (model.shouldHighlightAction && !model.showHandoffAction
                ? theme.semantic.decision.color
                : theme.surfaces.controlSecondary.color)
                .opacity(model.shouldHighlightAction && !model.showHandoffAction ? 0.14 : 0.9),
              in: Capsule()
            )
            .contentShape(Capsule())
          }
          .buttonStyle(.plain)
          .fixedSize()
          .layoutPriority(2)
          .accessibilityLabel(credentialsAction.accessibilityLabel)
        }
        if model.showHandoffAction, let onRequestHandoff {
          Button {
            onRequestHandoff(model.handoffReason)
          } label: {
            HStack(spacing: 4) {
              ForgeIcon(systemName: "person.badge.key.fill", size: 9.5)
              Text(L10n.t("browser.authHints.handOff"))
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
          .layoutPriority(2)
          .accessibilityLabel(L10n.t("browser.authHints.a11y.handOff"))
        }
        if model.hasDetails {
          Button {
            isExpanded.toggle()
          } label: {
            ForgeIcon(systemName: isExpanded ? "chevron.up" : "chevron.down", size: 9.5)
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(4)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel(
            isExpanded
              ? L10n.t("browser.authHints.a11y.collapse")
              : L10n.t("browser.authHints.a11y.expand")
          )
        }
        Button(action: onDismiss) {
          ForgeIcon(systemName: "xmark", size: 9.5)
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(L10n.t("browser.authHints.a11y.dismiss"))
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
                  ForgeIcon(systemName: "key.fill", size: 9.5)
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
