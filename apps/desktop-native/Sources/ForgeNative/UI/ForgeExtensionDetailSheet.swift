import ForgeExtensionHost
import SwiftUI

struct ForgeExtensionDetailSheet: View {
  let entry: ForgeExtensionRegistryEntry
  let component: ForgeComponentManifest?
  let subsystem: ForgeSubsystemManifest?
  let loading: Bool
  let onAskBot: () -> Void
  let onPreview: (() -> Void)?
  let onRevokeCapability: (String) async -> String?
  var onRollback: ((Int) async -> String?)? = nil

  @State private var rollingBack = false
  @State private var confirmingRevokeCap: String?
  @State private var revokingCap: String?
  @State private var actionError: String?
  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme

  private var descriptionText: String {
    if let c = component, !c.description.isEmpty { return c.description }
    if let s = subsystem, !s.description.isEmpty { return s.description }
    return L10n.t("extensionDetail.noAdditionalNotes")
  }

  private var versionNodes: [Int] {
    let current = max(1, entry.activeVersion)
    return current > 1 ? [current, current - 1] : [current]
  }

  static func formatUpdatedAt(_ raw: String, fallback: String? = nil) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return fallback ?? L10n.t("extensionDetail.lastUpdated") }
    let isoWithFraction = ISO8601DateFormatter()
    isoWithFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let isoPlain = ISO8601DateFormatter()
    isoPlain.formatOptions = [.withInternetDateTime]
    if let date = isoWithFraction.date(from: trimmed) ?? isoPlain.date(from: trimmed) {
      let formatter = DateFormatter()
      formatter.dateFormat = "yyyy-MM-dd HH:mm"
      formatter.timeZone = .current
      return formatter.string(from: date)
    }
    return trimmed.replacingOccurrences(of: "T", with: " ").prefix(16).description
  }

  private var formattedUpdatedAt: String {
    Self.formatUpdatedAt(entry.updatedAt)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 8) {
        Text(entry.title)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        ForgeMetaBadge(text: "v\(entry.activeVersion)", tone: .neutral)
        ForgeMetaBadge(
          text: entry.pendingRestart
            ? L10n.t("extensionsHub.restartRequired")
            : (entry.enabled
              ? L10n.t("enum.workflowFilterTab.active")
              : L10n.t("enum.workflowFilterTab.inactive")),
          tone: entry.pendingRestart ? .caution : (entry.enabled ? .positive : .neutral),
          showDot: true
        )
        Spacer()
        Button(L10n.t("botComposerRouting.close")) { dismiss() }
          .buttonStyle(.forgeGhost)
          .keyboardShortcut(.cancelAction)
      }

      Text(entry.id)
        .font(.system(size: 11, design: .monospaced))
        .foregroundStyle(theme.ink.tertiary.color)
        .textSelection(.enabled)

      if let actionError, !actionError.isEmpty {
        HStack(spacing: 6) {
          ForgeIcon(.alertTriangle, size: 11.5)
            .foregroundStyle(theme.semantic.decision.color)
          Text(actionError)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.semantic.decision.color)
            .textSelection(.enabled)
          Spacer(minLength: 4)
          Button(L10n.t("botComposerRouting.close")) {
            self.actionError = nil
          }
          .buttonStyle(.forgeGhost)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
          theme.semantic.decision.color.opacity(0.08),
          in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        )
      }

      Text(descriptionText)
        .font(.system(size: 12.5))
        .foregroundStyle(theme.ink.secondary.color)
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)

      if let hints = component?.triggerHints, !hints.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          Text(L10n.t("extensionDetail.triggers"))
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
          ForgeFlowLayout(alignment: .leading, spacing: 6) {
            ForEach(hints, id: \.self) { hint in
              ForgeMetaBadge(text: hint, tone: .neutral)
            }
          }
        }
      }

      if let actions = subsystem?.actions, !actions.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          Text(L10n.t("extensionDetail.boundActions"))
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
          VStack(alignment: .leading, spacing: 4) {
            ForEach(actions) { act in
              HStack(spacing: 6) {
                Text(act.name)
                  .font(.system(size: 11, weight: .medium, design: .monospaced))
                  .foregroundStyle(theme.ink.primary.color)
                ForgeMetaBadge(
                  text: act.backendKind.uppercased(),
                  tone: act.backendKind == "sql" ? .neutral : .accent
                )
                if act.readOnly {
                  ForgeMetaBadge(text: L10n.t("extensionDetail.readOnlyBadge"), tone: .positive)
                }
                Spacer(minLength: 4)
              }
            }
          }
        }
      }

      if let caps = subsystem?.permissions?.allowedCapabilities, !caps.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          Text(L10n.t("extensionDetail.grantedPermissions"))
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
          ForgeFlowLayout(alignment: .leading, spacing: 6) {
            ForEach(caps, id: \.self) { cap in
              if confirmingRevokeCap == cap {
                HStack(spacing: 4) {
                  Button(L10n.t("extensionDetail.confirmRevoke")) {
                    revokingCap = cap
                    actionError = nil
                    Task {
                      let error = await onRevokeCapability(cap)
                      revokingCap = nil
                      confirmingRevokeCap = nil
                      if let error, !error.isEmpty {
                        actionError = error
                      }
                    }
                  }
                  .buttonStyle(.forgeDestructive)
                  .disabled(loading || revokingCap != nil)
                  Button(L10n.t("browser.tab.cancel")) {
                    confirmingRevokeCap = nil
                  }
                  .buttonStyle(.forgeGhost)
                  .disabled(revokingCap != nil)
                }
              } else {
                Button {
                  actionError = nil
                  confirmingRevokeCap = cap
                } label: {
                  HStack(spacing: 4) {
                    Text(cap)
                    ForgeIcon(.x, size: 9)
                  }
                  .font(.system(size: 10.5, weight: .medium))
                  .foregroundStyle(theme.semantic.decision.color)
                  .padding(.horizontal, 7)
                  .padding(.vertical, 3)
                  .background(theme.semantic.decision.color.opacity(0.10), in: Capsule())
                }
                .buttonStyle(.plain)
                .help(L10n.t("extensionDetail.revokePermissionHelp"))
                .disabled(loading || revokingCap != nil)
              }
            }
          }
        }
      }

      versionTimelineSection

      HStack(spacing: 8) {
        Spacer()
        if let onPreview {
          Button(L10n.t("extensionDetail.syntheticPreview"), action: onPreview)
            .buttonStyle(.forgeSecondary)
        }
        Button(L10n.t("extensionDetail.refineWithBot"), action: onAskBot)
          .buttonStyle(.forgePrimary)
      }
    }
    .padding(18)
    .frame(width: 460)
    .background(theme.surfaces.warmCanvas.color)
  }

  private var versionTimelineSection: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        Text(L10n.t("extensionDetail.versionHistory"))
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
        if entry.activeVersion > 1 {
          Text(L10n.t("extensionDetail.rollbackPreviousOnly"))
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }

      VStack(alignment: .leading, spacing: 0) {
        ForEach(Array(versionNodes.enumerated()), id: \.element) { index, ver in
          let isCurrent = ver == entry.activeVersion
          let isPrevious = ver == entry.activeVersion - 1
          let isLast = index == versionNodes.count - 1

          HStack(alignment: .top, spacing: 10) {
            VStack(spacing: 0) {
              Circle()
                .fill(
                  isCurrent
                    ? theme.semantic.delivered.color : theme.ink.tertiary.color.opacity(0.45)
                )
                .frame(width: 7, height: 7)
                .padding(.top, 5)
              if !isLast {
                Rectangle()
                  .fill(theme.strokes.hairline.color)
                  .frame(width: 1, height: 22)
              }
            }

            HStack(spacing: 8) {
              Text("v\(ver)")
                .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(isCurrent ? theme.ink.primary.color : theme.ink.secondary.color)

              Text(nodeLabel(version: ver, isCurrent: isCurrent, isPrevious: isPrevious))
                .font(.system(size: 11.5))
                .foregroundStyle(isCurrent ? theme.ink.secondary.color : theme.ink.tertiary.color)

              Spacer(minLength: 8)

              if isPrevious, let onRollback {
                Button(
                  rollingBack
                    ? L10n.t("extensionDetail.rollingBack")
                    : L10n.t("extensionDetail.rollbackToVersion")
                ) {
                  rollingBack = true
                  actionError = nil
                  Task {
                    let error = await onRollback(ver)
                    rollingBack = false
                    if let error, !error.isEmpty {
                      actionError = error
                    } else {
                      dismiss()
                    }
                  }
                }
                .buttonStyle(.forgeGhost)
                .disabled(loading || rollingBack || revokingCap != nil)
              }
            }
            .padding(.bottom, isLast ? 0 : 10)
          }
        }

        if entry.activeVersion > 2 {
          Text(L10n.t("extensionDetail.earlierVersionsArchived", "\(entry.activeVersion - 2)"))
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(.top, 6)
            .padding(.leading, 17)
        }
      }
      .padding(10)
      .background(
        theme.surfaces.canvasRecessed.color,
        in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
  }

  private func nodeLabel(version: Int, isCurrent: Bool, isPrevious: Bool) -> String {
    if isCurrent {
      return L10n.t("extensionDetail.activeVersion", "\(formattedUpdatedAt)")
    }
    if isPrevious {
      return L10n.t("extensionDetail.previousSnapshot")
    }
    return version == 1
      ? L10n.t("extensionDetail.initialVersion") : L10n.t("extensionDetail.historyNode")
  }
}
