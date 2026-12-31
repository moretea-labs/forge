import SwiftUI

struct RequirementGovernanceRevisionPatch: Equatable, Sendable {
  var triageStage: String? = nil
  var journeyTag: String? = nil
  var clearJourneyTag: Bool = false
  var verificationState: String? = nil
  var deferredUntil: String? = nil
  var clearDeferral: Bool = false
  var deferReason: String? = nil
}

struct RequirementDetailEditForm: View {
  @Binding var editTitle: String
  @Binding var editOutcome: String
  @Binding var editCriteriaText: String
  @Binding var editRemainingText: String
  @Binding var editPriority: String
  @Binding var editTriageStage: String
  @Binding var editJourneyTag: String
  @Binding var editDeferredUntil: String
  @Binding var editDeferReason: String

  @Environment(\.forgeTheme) private var theme

  private var priorities: [(id: String, label: String)] {
    [
      ("urgent", L10n.t("createRequirement.priorityUrgent")),
      ("high", L10n.t("createRequirement.priorityHigh")),
      ("normal", L10n.t("createRequirement.priorityMedium")),
      ("low", L10n.t("createRequirement.priorityLow")),
    ]
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      fieldBlock(L10n.t("requirementEdit.titleLabel")) {
        TextField(L10n.t("requirementEdit.titleLabel"), text: $editTitle)
          .textFieldStyle(.plain)
          .font(.system(size: 13))
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
          .background(RoundedRectangle(cornerRadius: 7).fill(theme.surfaces.input.color))
          .overlay(
            RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      }

      fieldBlock(L10n.t("requirementEdit.expectedOutcome")) {
        TextEditor(text: $editOutcome)
          .font(.system(size: 12.5))
          .frame(height: 70)
          .overlay(
            RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      }

      fieldBlock(L10n.t("requirementEdit.acceptanceCriteriaPrompt")) {
        TextEditor(text: $editCriteriaText)
          .font(.system(size: 12))
          .frame(height: 64)
          .overlay(
            RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      }

      fieldBlock(L10n.t("requirementEdit.remainingWorkPrompt")) {
        TextEditor(text: $editRemainingText)
          .font(.system(size: 12))
          .frame(height: 54)
          .overlay(
            RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      }

      HStack(spacing: 10) {
        Text(L10n.t("createRequirement.priorityLabel"))
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        HStack(spacing: 4) {
          ForEach(priorities, id: \.id) { entry in
            let selected = editPriority == entry.id
            Button {
              editPriority = entry.id
            } label: {
              Text(entry.label)
                .font(.system(size: 12, weight: selected ? .semibold : .regular))
                .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
                .padding(.horizontal, 12)
                .padding(.vertical, 4)
                .background(
                  RoundedRectangle(cornerRadius: 6)
                    .fill(selected ? theme.surfaces.sidebarSelection.color : Color.clear)
                )
            }
            .buttonStyle(.plain)
          }
        }
        .padding(3)
        .background(RoundedRectangle(cornerRadius: 8).fill(theme.surfaces.input.color))
        Spacer()
      }

      HStack(spacing: 10) {
        Text(L10n.t("requirementEdit.triageStageLabel"))
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        HStack(spacing: 4) {
          ForEach(
            [("inbox", L10n.t("funnel.filter.inbox")), ("ready", L10n.t("funnel.filter.ready"))],
            id: \.0
          ) { entry in
            let selected = editTriageStage == entry.0
            Button {
              editTriageStage = entry.0
            } label: {
              Text(entry.1)
                .font(.system(size: 12, weight: selected ? .semibold : .regular))
                .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(
                  RoundedRectangle(cornerRadius: 6)
                    .fill(selected ? theme.surfaces.sidebarSelection.color : Color.clear)
                )
            }
            .buttonStyle(.plain)
          }
        }
        .padding(3)
        .background(RoundedRectangle(cornerRadius: 8).fill(theme.surfaces.input.color))

        TextField(L10n.t("requirementEdit.journeyTagPlaceholder"), text: $editJourneyTag)
          .textFieldStyle(.plain)
          .font(.system(size: 12, design: .monospaced))
          .padding(.horizontal, 8)
          .padding(.vertical, 5)
          .background(RoundedRectangle(cornerRadius: 7).fill(theme.surfaces.input.color))
          .overlay(
            RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      }

      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 10) {
          Text(L10n.t("requirementEdit.deferralLabel"))
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
          HStack(spacing: 4) {
            let isDeferred = !editDeferredUntil.trimmingCharacters(in: .whitespacesAndNewlines)
              .isEmpty
            deferPill(label: L10n.t("requirementEdit.deferActive"), selected: !isDeferred) {
              editDeferredUntil = ""
              editDeferReason = ""
            }
            ForEach([3, 7, 14], id: \.self) { days in
              deferPill(label: "+\(days)d", selected: false) {
                if let target = Calendar.current.date(byAdding: .day, value: days, to: Date()) {
                  let fmt = ISO8601DateFormatter()
                  fmt.formatOptions = [.withInternetDateTime]
                  editDeferredUntil = fmt.string(from: target)
                }
              }
            }
          }
          .padding(3)
          .background(RoundedRectangle(cornerRadius: 8).fill(theme.surfaces.input.color))
          if !editDeferredUntil.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            Text(String(editDeferredUntil.prefix(10)))
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
          }
          Spacer()
        }
        if !editDeferredUntil.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          TextField(L10n.t("requirementEdit.deferReasonPlaceholder"), text: $editDeferReason)
            .textFieldStyle(.plain)
            .font(.system(size: 12))
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(RoundedRectangle(cornerRadius: 7).fill(theme.surfaces.input.color))
            .overlay(
              RoundedRectangle(cornerRadius: 7).stroke(
                theme.strokes.hairline.color, lineWidth: 0.75))
        }
      }
    }
  }

  private func deferPill(label: String, selected: Bool, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(label)
        .font(.system(size: 11.5, weight: selected ? .semibold : .regular))
        .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
        .padding(.horizontal, 9)
        .padding(.vertical, 4)
        .background(
          RoundedRectangle(cornerRadius: 6)
            .fill(selected ? theme.surfaces.sidebarSelection.color : Color.clear)
        )
    }
    .buttonStyle(.plain)
  }

  private func fieldBlock<Content: View>(_ title: String, @ViewBuilder content: () -> Content)
    -> some View
  {
    VStack(alignment: .leading, spacing: 4) {
      Text(title)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
      content()
    }
  }
}

struct RequirementCompleteEvidenceBox: View {
  let hasRemaining: Bool
  let saving: Bool
  @Binding var evidenceInput: String
  @Binding var confirmClearRemaining: Bool
  let onCancel: () -> Void
  let onConfirm: () -> Void

  @Environment(\.forgeTheme) private var theme

  static func completionDisabledReason(
    hasEvidence: Bool,
    hasRemaining: Bool,
    confirmClearRemaining: Bool
  ) -> String? {
    let needsEvidence = !hasEvidence
    let needsConfirm = hasRemaining && !confirmClearRemaining
    if needsEvidence && needsConfirm {
      return L10n.t("requirementEdit.completeHintBoth")
    }
    if needsEvidence {
      return L10n.t("requirementEdit.completeHintMissingEvidence")
    }
    if needsConfirm {
      return L10n.t("requirementEdit.completeHintConfirmRemaining")
    }
    return nil
  }

  var body: some View {
    let hasEvidence = !evidenceInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    let disabledReason = Self.completionDisabledReason(
      hasEvidence: hasEvidence,
      hasRemaining: hasRemaining,
      confirmClearRemaining: confirmClearRemaining
    )
    let canConfirm = !saving && disabledReason == nil
    return VStack(alignment: .leading, spacing: 8) {
      Text(L10n.t("requirementEdit.completionEvidencePrompt"))
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
      TextEditor(text: $evidenceInput)
        .font(.system(size: 12, design: .monospaced))
        .frame(height: 56)
        .overlay(
          RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      if hasRemaining {
        Button {
          confirmClearRemaining.toggle()
        } label: {
          HStack(spacing: 6) {
            ForgeIcon(confirmClearRemaining ? .checkCircle : .circle, size: 13)
              .foregroundStyle(
                confirmClearRemaining
                  ? theme.semantic.accent.color
                  : theme.semantic.decision.color
              )
            Text(L10n.t("requirementEdit.confirmClearRemainingWork"))
              .font(.system(size: 11.5))
              .foregroundStyle(theme.semantic.decision.color)
          }
        }
        .buttonStyle(.plain)
      }
      HStack(spacing: 8) {
        if let disabledReason, !saving {
          Text(disabledReason)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer()
        Button(L10n.t("browser.tab.cancel"), action: onCancel)
          .buttonStyle(.forgeGhost)
        Button(
          saving ? L10n.t("extension.sdui.submitting") : L10n.t("requirementEdit.confirmComplete"),
          action: onConfirm
        )
        .buttonStyle(.forgePrimary)
        .disabled(!canConfirm)
        .help(disabledReason ?? "")
      }
    }
    .padding(12)
    .background(RoundedRectangle(cornerRadius: 10).fill(theme.surfaces.controlSecondary.color))
  }
}
