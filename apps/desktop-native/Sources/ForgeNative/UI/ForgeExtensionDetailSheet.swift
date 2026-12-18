import ForgeExtensionHost
import SwiftUI

struct ForgeExtensionDetailSheet: View {
  let entry: ForgeExtensionRegistryEntry
  let component: ForgeComponentManifest?
  let subsystem: ForgeSubsystemManifest?
  let loading: Bool
  let onAskBot: () -> Void
  let onPreview: (() -> Void)?
  let onRevokeCapability: (String) -> Void
  var onRollback: ((Int) async -> Void)? = nil

  @State private var rollingBack = false
  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme

  private var descriptionText: String {
    if let c = component, !c.description.isEmpty { return c.description }
    if let s = subsystem, !s.description.isEmpty { return s.description }
    return L10n.t("extensionDetail.noAdditionalNotes")
  }

  private var versionNodes: [Int] {
    let current = max(1, entry.activeVersion)
    let floorVersion = max(1, current - 4)
    return Array((floorVersion...current).reversed())
  }

  private var formattedUpdatedAt: String {
    let raw = entry.updatedAt.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty else { return L10n.t("extensionDetail.lastUpdated") }
    return raw.replacingOccurrences(of: "T", with: " ").prefix(16).description
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 8) {
        Text(entry.title)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        ForgeMetaBadge(text: "v\(entry.activeVersion)", tone: .neutral)
        ForgeMetaBadge(
          text: entry.pendingRestart ? L10n.t("extensionsHub.restartRequired") : (entry.enabled ? L10n.t("enum.workflowFilterTab.active") : L10n.t("enum.workflowFilterTab.inactive")),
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
          Text(hints.joined(separator: " · "))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.primary.color)
        }
      }

      if let caps = subsystem?.permissions?.allowedCapabilities, !caps.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          Text(L10n.t("extensionDetail.grantedPermissions"))
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
          LazyVGrid(
            columns: [GridItem(.adaptive(minimum: 110), spacing: 6)], alignment: .leading,
            spacing: 6
          ) {
            ForEach(caps, id: \.self) { cap in
              Button {
                onRevokeCapability(cap)
              } label: {
                ForgeMetaBadge(text: "\(cap) ×", tone: .caution)
              }
              .buttonStyle(.forgeGhost)
              .disabled(loading)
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
                Button(rollingBack ? L10n.t("extensionDetail.rollingBack") : L10n.t("extensionDetail.rollbackToVersion")) {
                  rollingBack = true
                  Task {
                    await onRollback(ver)
                    rollingBack = false
                    dismiss()
                  }
                }
                .buttonStyle(.forgeGhost)
                .disabled(loading || rollingBack)
              }
            }
            .padding(.bottom, isLast ? 0 : 10)
          }
        }

        if entry.activeVersion > 5 {
          Text(L10n.t("extensionDetail.earlierVersionsArchived", "\(entry.activeVersion - 5)"))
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
    return version == 1 ? L10n.t("extensionDetail.initialVersion") : L10n.t("extensionDetail.historyNode")
  }
}
