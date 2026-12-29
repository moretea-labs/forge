import AppKit
import SwiftUI

/// Compact, de-SaaS-ified cold-start readiness micro-card shown above the Bot composer
/// only when required model/credential readiness is incomplete. Auto-hides when ready.
struct BotColdStartReadinessCard: View {
  let snapshot: UnifiedColdStartReadinessSnapshot
  let codexLoggingIn: Bool
  let onSignInCodex: () -> Void
  let onConfigureModel: () -> Void
  let onBindWorkspace: () -> Void
  let onOpenPermission: (MacOSPermissionKind) -> Void
  let onOpenPermissionsSettings: () -> Void

  @State private var isExpanded = true
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    if snapshot.shouldShowCard {
      VStack(alignment: .leading, spacing: 0) {
        headerRow
        if isExpanded {
          VStack(spacing: 0) {
            Divider().opacity(0.45)
            providerRow
            Divider().opacity(0.3)
            workspaceRow
            Divider().opacity(0.3)
            permissionsRow
          }
          .padding(.top, 2)
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 8)
      .background(
        theme.surfaces.card.color.opacity(0.65),
        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .strokeBorder(theme.ink.tertiary.color.opacity(0.2), lineWidth: 0.75)
      )
      .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: isExpanded)
    }
  }

  private var headerRow: some View {
    Button {
      isExpanded.toggle()
    } label: {
      HStack(spacing: 8) {
        Circle()
          .fill(theme.semantic.decision.color)
          .frame(width: 6, height: 6)
        Text(L10n.t("coldStart.headerTitle"))
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        ForgeMetaBadge(
          text: "\(snapshot.completedPillarCount)/\(UnifiedColdStartReadinessSnapshot.totalPillarCount)",
          tone: .neutral
        )
        Spacer(minLength: 8)
        ForgeIcon(isExpanded ? .chevronDown : .chevronRight, size: 10)
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }

  private var providerRow: some View {
    rowContainer(
      ready: snapshot.providerReady,
      title: L10n.t("coldStart.modelTitle"),
      detail: providerDetail
    ) {
      if snapshot.providerState == .codexChecking || codexLoggingIn {
        ProgressView()
          .controlSize(.small)
          .scaleEffect(0.75)
      } else if snapshot.providerState == .codexSignedOut {
        compactActionButton(L10n.t("coldStart.actionSignIn"), action: onSignInCodex)
      } else if !snapshot.providerReady {
        compactActionButton(L10n.t("coldStart.actionConfigure"), action: onConfigureModel)
      }
    }
  }

  private var providerDetail: String {
    switch snapshot.providerState {
    case .ready:
      return L10n.t("coldStart.modelReady")
    case .codexChecking:
      return L10n.t("coldStart.codexChecking")
    case .codexSignedOut:
      return L10n.t("coldStart.codexSignedOut")
    case .apiNotConfigured:
      return L10n.t("coldStart.apiMissing")
    }
  }

  private var workspaceRow: some View {
    rowContainer(
      ready: snapshot.workspaceReady,
      title: L10n.t("coldStart.workspaceTitle"),
      detail: snapshot.workspaceName ?? L10n.t("coldStart.workspaceOptional"),
      optional: true
    ) {
      if !snapshot.workspaceReady {
        compactActionButton(L10n.t("coldStart.actionBind"), action: onBindWorkspace)
      }
    }
  }

  private var permissionsRow: some View {
    rowContainer(
      ready: snapshot.permissionsReady,
      title: L10n.t("coldStart.permissionsTitle"),
      detail: snapshot.permissionsReady
        ? L10n.t("coldStart.permissionsReady")
        : L10n.t("coldStart.permissionsMissing", "\(snapshot.missingPermissionCount)"),
      optional: true
    ) {
      if !snapshot.permissionsReady {
        if !snapshot.accessibilityGranted {
          compactActionButton(L10n.t("coldStart.actionGrant")) {
            onOpenPermission(.accessibility)
          }
        } else if !snapshot.screenRecordingGranted {
          compactActionButton(L10n.t("coldStart.actionGrant")) {
            onOpenPermission(.screenRecording)
          }
        } else {
          compactActionButton(L10n.t("coldStart.actionGrant"), action: onOpenPermissionsSettings)
        }
      }
    }
  }

  private func rowContainer<Trailing: View>(
    ready: Bool,
    title: String,
    detail: String,
    optional: Bool = false,
    @ViewBuilder trailing: () -> Trailing
  ) -> some View {
    HStack(spacing: 8) {
      ForgeIcon(ready ? .checkCircle : (optional ? .circle : .alertTriangle), size: 12)
        .foregroundStyle(
          ready
            ? theme.semantic.delivered.color
            : (optional ? theme.ink.tertiary.color : theme.semantic.decision.color)
        )
      Text(title)
        .font(.system(size: 11.5, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
      Text(detail)
        .font(.system(size: 11))
        .foregroundStyle(theme.ink.tertiary.color)
        .lineLimit(1)
        .truncationMode(.tail)
      Spacer(minLength: 8)
      trailing()
    }
    .padding(.vertical, 6)
  }

  private func compactActionButton(_ label: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(label)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
        .padding(.horizontal, 9)
        .padding(.vertical, 3.5)
        .background(
          theme.surfaces.userBubble.color.opacity(0.9),
          in: RoundedRectangle(cornerRadius: 6, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 6, style: .continuous)
            .strokeBorder(theme.ink.tertiary.color.opacity(0.25), lineWidth: 0.5)
        )
    }
    .buttonStyle(.plain)
  }
}
