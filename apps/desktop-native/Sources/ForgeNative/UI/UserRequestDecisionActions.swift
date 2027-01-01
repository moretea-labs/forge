import AppKit
import SwiftUI

/// Compact provenance strip displaying canonical `requestId` (copyable) and optional target scope/requirement.
struct UserRequestProvenanceStrip: View {
  let request: UserRequestDetail
  @State private var copied = false
  @Environment(\.forgeTheme) private var theme

  static func shortRequestId(_ requestId: String) -> String {
    let trimmed = requestId.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.count <= 14 { return trimmed }
    return String(trimmed.prefix(12)) + "…"
  }

  var body: some View {
    HStack(spacing: 6) {
      Button {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(request.requestId, forType: .string)
        copied = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
          copied = false
        }
      } label: {
        HStack(spacing: 4) {
          ForgeIcon(copied ? .check : .copy, size: 9.5)
            .foregroundStyle(copied ? theme.semantic.delivered.color : theme.ink.tertiary.color)
          Text(copied ? L10n.t("userRequest.provenance.copied") : Self.shortRequestId(request.requestId))
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 5, style: .continuous)
        )
        .forgeHoverFill(cornerRadius: 5)
      }
      .buttonStyle(.plain)
      .help(L10n.t("userRequest.provenance.copyRequestIdHelp"))
      .accessibilityLabel(L10n.t("userRequest.provenance.copyRequestIdHelp"))
      .accessibilityIdentifier("userRequest.provenance.copyId.\(request.requestId)")

      if let reqId = request.targetRequirementId, !reqId.isEmpty {
        ForgeMetaBadge(text: reqId, tone: .neutral)
      } else if let scopeKind = request.targetScopeKind, !scopeKind.isEmpty {
        ForgeMetaBadge(text: scopeKind, tone: .neutral)
      }
    }
  }
}

/// Shared presentation of canonical UserRequest actions.
/// Recording a product decision is not a permission grant or delivery acceptance.
struct UserRequestDecisionActions: View {
  let request: UserRequestDetail
  let isBusy: Bool
  var compact: Bool = false
  var onOpenSettings: ((SettingsTab) -> Void)? = nil
  let onDecision: (String) -> Void
  @State private var showNoteField = false
  @State private var decisionNote = ""
  @Environment(\.forgeTheme) private var theme

  static func formattedDecision(base: String, note: String) -> String {
    let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return base }
    return "\(base): \(trimmed)"
  }

  private func openSettings(_ tab: SettingsTab) {
    if let onOpenSettings {
      onOpenSettings(tab)
    } else {
      ForgeWindowRouter.shared.openSettings(tab)
    }
  }

  private func submit(_ base: String) {
    let formatted = Self.formattedDecision(base: base, note: decisionNote)
    decisionNote = ""
    showNoteField = false
    onDecision(formatted)
  }

  var body: some View {
    if request.status == "pending" {
      if request.supportsGenericDecision {
        VStack(alignment: .leading, spacing: 6) {
          HStack(spacing: 8) {
            Button(isBusy ? L10n.t("botActivityStrip.processing") : L10n.t("userRequest.decision.approve")) {
              if decisionNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                showNoteField = false
                onDecision("approved")
              } else {
                submit("approved")
              }
            }
            .buttonStyle(.forgePrimary(size: compact ? .sm : .md))
            .disabled(isBusy)
            .accessibilityIdentifier("userRequest.decision.approve")

            Button(L10n.t("userRequest.decision.reject")) {
              if decisionNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                showNoteField = false
                onDecision("rejected")
              } else {
                submit("rejected")
              }
            }
            .buttonStyle(.forgeSecondary)
            .disabled(isBusy)
            .accessibilityIdentifier("userRequest.decision.reject")

            if !compact {
              Button {
                showNoteField.toggle()
              } label: {
                HStack(spacing: 4) {
                  ForgeIcon(.fileText, size: 10.5)
                  Text(L10n.t("userRequest.decision.addNote"))
                }
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(showNoteField ? theme.semantic.accent.color : theme.ink.secondary.color)
                .padding(.horizontal, 7)
                .padding(.vertical, 4)
                .forgeHoverFill(cornerRadius: 6)
              }
              .buttonStyle(.plain)
              .disabled(isBusy)
              .help(L10n.t("userRequest.decision.notePlaceholder"))
              .accessibilityIdentifier("userRequest.decision.toggleNote")
            }
          }

          if !compact && showNoteField {
            TextField(L10n.t("userRequest.decision.notePlaceholder"), text: $decisionNote)
              .textFieldStyle(.plain)
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.primary.color)
              .padding(.horizontal, 9)
              .padding(.vertical, 6)
              .background(
                theme.surfaces.canvasRecessed.color,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
              )
              .accessibilityIdentifier("userRequest.decision.noteField")
          }
        }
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
