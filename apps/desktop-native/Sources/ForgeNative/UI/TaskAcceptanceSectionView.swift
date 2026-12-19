import AppKit
import SwiftUI

/// Evidence-driven acceptance & completion section for TaskDetailPaneView.
/// Displays structured acceptance criteria, verified Forge evidence refs, and remaining work
/// without silently wiping remaining items.
struct TaskAcceptanceSectionView: View {
  let dimensions: TaskSemanticDimensions
  let detail: RequirementRecordDetail?
  let loading: Bool
  let onCompleteWithEvidence: (_ evidenceRefs: [String], _ clearRemaining: Bool) -> Void

  @Environment(\.forgeTheme) private var theme
  @State private var showAcceptComposer = false
  @State private var newEvidenceInput = ""
  @State private var confirmClearRemaining = false

  static func humanizedEvidenceLabel(for ref: String) -> String {
    let trimmed = ref.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix("PLG-OBS-") {
      let suffix = String(trimmed.dropFirst("PLG-OBS-".count).prefix(6))
      return L10n.t("task.acceptance.evidencePluginObservation", suffix)
    }
    if trimmed.hasPrefix("EVIDENCE-") {
      let suffix = String(trimmed.dropFirst("EVIDENCE-".count).prefix(6))
      return L10n.t("task.acceptance.evidenceVerification", suffix)
    }
    if trimmed.hasPrefix("EV-") {
      let suffix = String(trimmed.dropFirst("EV-".count).prefix(6))
      return L10n.t("task.acceptance.evidenceVerification", suffix)
    }
    if trimmed.hasPrefix("RUN-") {
      let suffix = String(trimmed.dropFirst("RUN-".count).prefix(6))
      return L10n.t("task.acceptance.evidenceExecution", suffix)
    }
    return trimmed
  }

  var body: some View {
    let criteria = detail?.acceptanceCriteria ?? []
    let evidence = detail?.acceptedEvidenceRefs ?? []
    let remaining = detail?.remainingWork ?? []

    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text(L10n.t("task.acceptance.sectionTitle"))
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(theme.ink.secondary.color)
        Spacer(minLength: 6)
        if !criteria.isEmpty {
          Text(L10n.t("task.acceptance.evidenceCriteriaCount", "\(evidence.count)", "\(criteria.count)"))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }

      if loading && detail == nil {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text(L10n.t("task.acceptance.loadingCriteriaAndEvidence"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
      } else {
        if !criteria.isEmpty {
          VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(criteria.enumerated()), id: \.offset) { _, line in
              HStack(alignment: .top, spacing: 7) {
                ForgeIcon(
                  dimensions.goalLifecycle == .completed ? .checkCircle : .circle,
                  size: 13
                )
                .foregroundStyle(
                  dimensions.goalLifecycle == .completed
                    ? theme.semantic.delivered.color
                    : theme.ink.tertiary.color
                )
                .padding(.top, 2)
                Text(line)
                  .font(.system(size: 12.5))
                  .foregroundStyle(theme.ink.primary.color)
                  .fixedSize(horizontal: false, vertical: true)
                  .textSelection(.enabled)
              }
            }
          }
        }

        if !evidence.isEmpty {
          VStack(alignment: .leading, spacing: 5) {
            Text(L10n.t("task.acceptance.recordedEvidence"))
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            ForEach(Array(evidence.enumerated()), id: \.offset) { _, ref in
              let displayLabel = Self.humanizedEvidenceLabel(for: ref)
              let isHumanized = displayLabel != ref.trimmingCharacters(in: .whitespacesAndNewlines)
              HStack(alignment: .top, spacing: 6) {
                ForgeIcon(.checkCircle, size: 12)
                  .foregroundStyle(theme.semantic.delivered.color)
                  .padding(.top, 2)
                Text(displayLabel)
                  .font(isHumanized ? .system(size: 12) : .system(size: 11.5, design: .monospaced))
                  .foregroundStyle(theme.ink.primary.color)
                  .fixedSize(horizontal: false, vertical: true)
                  .textSelection(.enabled)
                  .help(ref)
              }
              .contextMenu {
                Button(L10n.t("task.acceptance.copyEvidenceRef")) {
                  NSPasteboard.general.clearContents()
                  NSPasteboard.general.setString(ref, forType: .string)
                }
              }
            }
          }
          .padding(8)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(
            theme.surfaces.controlSecondary.color.opacity(0.45),
            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
          )
        }

        if !remaining.isEmpty {
          VStack(alignment: .leading, spacing: 4) {
            Text(L10n.t("task.acceptance.incompleteItemsHeader", "\(remaining.count)"))
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.semantic.decision.color)
            ForEach(Array(remaining.enumerated()), id: \.offset) { _, work in
              Text("• \(work)")
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            }
          }
        }

        if criteria.isEmpty && evidence.isEmpty && remaining.isEmpty {
          Text(L10n.t("task.acceptance.noStructuredCriteria"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.tertiary.color)
        }

        if dimensions.goalLifecycle == .active && detail != nil {
          acceptanceCompletionControls(existingEvidence: evidence, remaining: remaining)
        }
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      theme.surfaces.controlSecondary.color.opacity(0.32),
      in: RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 1)
    )
  }

  @ViewBuilder
  private func acceptanceCompletionControls(
    existingEvidence: [String],
    remaining: [String]
  ) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      if !showAcceptComposer {
        Button(L10n.t("task.acceptance.confirmAndComplete")) {
          confirmClearRemaining = remaining.isEmpty
          showAcceptComposer = true
        }
        .buttonStyle(.forgeSecondary(size: .sm))
      } else {
        VStack(alignment: .leading, spacing: 8) {
          Text(L10n.t("task.acceptance.reviewEvidencePrompt"))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
          TextField(L10n.t("task.acceptance.evidenceInputPlaceholder"), text: $newEvidenceInput)
            .textFieldStyle(.plain)
            .font(.system(size: 12.5))
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
              theme.surfaces.input.color,
              in: RoundedRectangle(cornerRadius: 6, style: .continuous)
            )

          if !remaining.isEmpty {
            Button {
              confirmClearRemaining.toggle()
            } label: {
              HStack(spacing: 6) {
                ForgeIcon(confirmClearRemaining ? .checkCircle : .circle, size: 13)
                  .foregroundStyle(
                    confirmClearRemaining
                      ? theme.semantic.accent.color
                      : theme.ink.tertiary.color)
                Text(L10n.t("task.acceptance.confirmRemainingItemsResolved", "\(remaining.count)"))
                  .font(.system(size: 12))
                  .foregroundStyle(theme.ink.primary.color)
              }
            }
            .buttonStyle(.plain)
          }

          HStack(spacing: 8) {
            let trimmedNew = newEvidenceInput.trimmingCharacters(in: .whitespacesAndNewlines)
            let mergedEvidence =
              trimmedNew.isEmpty ? existingEvidence : (existingEvidence + [trimmedNew])
            let canSubmit = !mergedEvidence.isEmpty && (remaining.isEmpty || confirmClearRemaining)
            Button(L10n.t("task.acceptance.submitAcceptance")) {
              onCompleteWithEvidence(mergedEvidence, confirmClearRemaining)
              showAcceptComposer = false
              newEvidenceInput = ""
            }
            .buttonStyle(.forgePrimary(size: .sm))
            .disabled(!canSubmit)

            Button(L10n.t("browser.tab.cancel")) {
              showAcceptComposer = false
              newEvidenceInput = ""
            }
            .buttonStyle(.forgeSecondary(size: .sm))
          }
        }
        .padding(10)
        .background(
          theme.surfaces.controlSecondary.color.opacity(0.4),
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
      }
    }
  }
}
