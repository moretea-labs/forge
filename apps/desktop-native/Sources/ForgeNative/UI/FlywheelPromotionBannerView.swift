import SwiftUI

/// Top-of-page Flywheel promotion strip surfaced in `WorkflowsWorkspaceView` (List & Canvas modes)
/// whenever unpromoted high-value workflow memories are waiting to be crystallized into reusable workflows.
struct FlywheelPromotionBannerView: View {
  let candidates: [WorkflowMemoryPromotionLookup.Candidate]
  let onPromote: (RuntimeBotWorkflowMemoryItem) -> Void
  let onViewAllMemories: () -> Void

  @State private var isExpanded = true
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    if !candidates.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 8) {
          Button {
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
              isExpanded.toggle()
            }
          } label: {
            HStack(spacing: 6) {
              ForgeIcon(.zap, size: 12.5)
                .foregroundStyle(theme.semantic.accent.color)
              Text(L10n.t("flywheel.banner.title", "\(candidates.count)"))
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
                .lineLimit(1)
              ForgeIcon(isExpanded ? .chevronDown : .chevronRight, size: 9.5)
                .foregroundStyle(theme.ink.tertiary.color)
            }
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("flywheel.banner.toggle")

          Spacer(minLength: 8)

          Button(action: onViewAllMemories) {
            HStack(spacing: 3) {
              Text(L10n.t("flywheel.banner.viewAll"))
                .font(.system(size: 11.5, weight: .medium))
              ForgeIcon(.chevronRight, size: 10)
            }
            .foregroundStyle(theme.ink.secondary.color)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("flywheel.banner.viewAll")
        }

        if isExpanded {
          VStack(spacing: 6) {
            ForEach(candidates.prefix(3)) { candidate in
              FlywheelPromotionCandidateRow(
                candidate: candidate,
                onPromote: { onPromote(candidate.item) }
              )
            }
          }
        }
      }
      .padding(12)
      .background(
        theme.surfaces.canvasOpaque.color.opacity(0.65),
        in: RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
          .strokeBorder(theme.semantic.accent.color.opacity(0.28), lineWidth: 0.75)
      )
      .accessibilityIdentifier("flywheel.promotionBanner")
    }
  }
}

private struct FlywheelPromotionCandidateRow: View {
  let candidate: WorkflowMemoryPromotionLookup.Candidate
  let onPromote: () -> Void

  @State private var hovering = false
  @Environment(\.forgeTheme) private var theme

  private var summaryLine: String? {
    let raw = (candidate.item.memory.displaySummary ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty else { return nil }
    let title = candidate.item.memory.displayTitle.trimmingCharacters(in: .whitespacesAndNewlines)
    return raw == title ? nil : raw
  }

  var body: some View {
    HStack(alignment: .center, spacing: 10) {
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          if candidate.isRecalled {
            Text(L10n.t("flywheel.banner.recalledTag"))
              .font(.system(size: 10, weight: .semibold))
              .foregroundStyle(theme.semantic.accent.color)
              .padding(.horizontal, 5)
              .padding(.vertical, 1)
              .background(theme.semantic.accent.color.opacity(0.12), in: Capsule())
          }
          Text(candidate.item.memory.displayTitle)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
        }
        if let summaryLine {
          Text(summaryLine)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
        }
      }
      Spacer(minLength: 8)
      Button(action: onPromote) {
        HStack(spacing: 4) {
          ForgeIcon(.sparkles, size: 11)
          Text(L10n.t("flywheel.banner.promoteAction"))
            .font(.system(size: 11.5, weight: .medium))
        }
        .foregroundStyle(theme.semantic.accent.color)
        .padding(.horizontal, 9)
        .frame(height: 24)
        .background(
          theme.semantic.accent.color.opacity(hovering ? 0.16 : 0.1),
          in: Capsule()
        )
        .overlay(
          Capsule()
            .strokeBorder(theme.semantic.accent.color.opacity(0.32), lineWidth: 0.5)
        )
        .contentShape(Capsule())
      }
      .buttonStyle(.plain)
      .onHover { hovering = $0 }
      .accessibilityIdentifier("flywheel.banner.promote.\(candidate.id)")
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .background(
      theme.surfaces.controlSecondary.color.opacity(0.45),
      in: RoundedRectangle(cornerRadius: 8, style: .continuous)
    )
  }
}
