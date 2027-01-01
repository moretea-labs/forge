import SwiftUI

/// Shared row rendering one canonical persistent plugin capability grant with risk ceiling,
/// target scope, expiry, and two-step inline revocation confirmation.
/// Used identically in Settings -> Security and Library -> Plugin Detail (#288).
struct PluginAuthorizationGrantRow: View {
  let grant: PluginAuthorizationItem
  var showPluginBadge: Bool = true
  let isRevoking: Bool
  let isConfirmingRevoke: Bool
  let onRequestRevoke: () -> Void
  let onConfirmRevoke: () -> Void
  let onCancelRevoke: () -> Void
  @Environment(\.forgeTheme) private var theme

  private var targetSummary: String {
    let targetLabel = grant.targetKind.isEmpty
      ? grant.targetId
      : "\(grant.targetKind): \(grant.targetId)"
    let scopesText = grant.scopes.joined(separator: ", ")
    let parts = [targetLabel, scopesText].filter { !$0.isEmpty }
    return parts.joined(separator: " · ")
  }

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 6) {
          if showPluginBadge {
            ForgeMetaBadge(
              text: PluginServiceDirectory.localizedDisplayName(
                pluginId: grant.pluginId, fallback: grant.pluginId
              ),
              tone: .accent
            )
          }
          Text(PluginServiceDirectory.localizedCapabilityLabel(grant.capabilityId))
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          if !grant.riskCeiling.isEmpty {
            ForgeMetaBadge(
              text: grant.riskCeiling,
              tone: grant.isHighRisk ? .caution : .neutral
            )
          }
        }

        if !targetSummary.isEmpty {
          Text(targetSummary)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
            .truncationMode(.middle)
        }

        if !grant.formattedExpiresAt.isEmpty {
          Text(L10n.t("settings.permissions.activeGrants.expiresAt", grant.formattedExpiresAt))
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
        }
      }

      Spacer(minLength: 8)

      if isRevoking {
        ProgressView()
          .controlSize(.small)
      } else if isConfirmingRevoke {
        HStack(spacing: 6) {
          Button(L10n.t("settings.connections.confirmRevoke")) {
            onConfirmRevoke()
          }
          .buttonStyle(.forgeDestructive)
          .accessibilityIdentifier("pluginAuth.confirmRevoke.\(grant.grantId)")

          Button(L10n.t("browser.tab.cancel")) {
            onCancelRevoke()
          }
          .buttonStyle(.forgeGhost)
          .accessibilityIdentifier("pluginAuth.cancelRevoke.\(grant.grantId)")
        }
      } else {
        Button(L10n.t("botInlineCard.revoke")) {
          onRequestRevoke()
        }
        .buttonStyle(.forgeGhost)
        .accessibilityIdentifier("pluginAuth.revoke.\(grant.grantId)")
      }
    }
  }
}

/// Reusable list container for persistent plugin capability grants with shared two-step revoke state.
struct PluginAuthorizationGrantListView: View {
  let items: [PluginAuthorizationItem]
  var showPluginBadge: Bool = true
  let revokingGrantIds: Set<String>
  let onRevoke: (PluginAuthorizationItem) -> Void
  @State private var pendingRevokeGrantId: String?

  var body: some View {
    ForgeListContainer {
      ForEach(Array(items.enumerated()), id: \.element.id) { idx, grant in
        ForgeListRow(showDivider: idx < items.count - 1, verticalPadding: 10) {
          PluginAuthorizationGrantRow(
            grant: grant,
            showPluginBadge: showPluginBadge,
            isRevoking: revokingGrantIds.contains(grant.grantId),
            isConfirmingRevoke: pendingRevokeGrantId == grant.grantId,
            onRequestRevoke: { pendingRevokeGrantId = grant.grantId },
            onConfirmRevoke: {
              pendingRevokeGrantId = nil
              onRevoke(grant)
            },
            onCancelRevoke: { pendingRevokeGrantId = nil }
          )
        }
      }
    }
  }
}
