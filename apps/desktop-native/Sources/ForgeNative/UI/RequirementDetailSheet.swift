import AppKit
import SwiftUI

/// Interactive Requirement detail, inline editor, and state transition inspector sheet.
struct RequirementDetailSheet: View {
  let item: RequirementDisplayItem
  let onOpenActivity: (String) -> Void
  let onContinueInBot: (RequirementDisplayItem) -> Void
  var loadDetail: (() async throws -> RequirementRecordDetail)? = nil
  var onRevise:
    (
      (
        _ expectedRevision: Int, _ title: String, _ outcome: String, _ criteria: [String],
        _ priority: String?, _ remainingWork: [String],
        _ governance: RequirementGovernanceRevisionPatch?
      ) async -> String?
    )? = nil
  var onTransition:
    (
      (
        _ expectedRevision: Int, _ title: String, _ outcome: String, _ criteria: [String],
        _ state: String, _ evidenceRefs: [String]?, _ remainingWork: [String]?
      ) async -> String?
    )? = nil
  var onMarkReconciled: ((_ detail: RequirementRecordDetail) async -> String?)? = nil

  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme

  @State private var detail: RequirementRecordDetail?
  @State private var loadingDetail = false
  @State private var detailError: String?
  @State private var isEditing = false
  @State private var saving = false
  @State private var actionError: String?
  @State private var copiedId = false
  @State private var copyFeedbackTask: Task<Void, Never>?
  @State private var showDiscardEditsDialog = false

  // Inline edit fields
  @State private var editTitle = ""
  @State private var editOutcome = ""
  @State private var editCriteriaText = ""
  @State private var editRemainingText = ""
  @State private var editPriority = "normal"
  @State private var editTriageStage = "ready"
  @State private var editJourneyTag = ""
  @State private var editDeferredUntil = ""
  @State private var editDeferReason = ""

  // Completion evidence prompt
  @State private var completingMode = false
  @State private var evidenceInput = ""
  @State private var confirmClearRemaining = false

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      topHeader
      Divider().overlay(theme.strokes.hairline.color)

      ForgeScrollView {
        LazyVStack(alignment: .leading, spacing: 14) {
          if isEditing {
            RequirementDetailEditForm(
              editTitle: $editTitle,
              editOutcome: $editOutcome,
              editCriteriaText: $editCriteriaText,
              editRemainingText: $editRemainingText,
              editPriority: $editPriority,
              editTriageStage: $editTriageStage,
              editJourneyTag: $editJourneyTag,
              editDeferredUntil: $editDeferredUntil,
              editDeferReason: $editDeferReason
            )
          } else {
            readBody
          }

          if completingMode {
            RequirementCompleteEvidenceBox(
              hasRemaining: !(detail?.remainingWork.isEmpty ?? true),
              saving: saving,
              evidenceInput: $evidenceInput,
              confirmClearRemaining: $confirmClearRemaining,
              onCancel: {
                completingMode = false
                confirmClearRemaining = false
              },
              onConfirm: { submitStateTransition("completed") }
            )
          }

          if let actionError, !actionError.isEmpty {
            Text(ForgeBridgeErrorLocalizer.presentableNotice(actionError).message)
              .font(.system(size: 12))
              .foregroundStyle(theme.semantic.decision.color)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        .padding(.vertical, 2)
      }
      .frame(maxHeight: 380)

      Divider().overlay(theme.strokes.hairline.color)
      footerBar
    }
    .padding(20)
    .frame(width: 540)
    .task(id: item.id) {
      await refreshDetail()
    }
    .onDisappear {
      copyFeedbackTask?.cancel()
      copyFeedbackTask = nil
    }
    .confirmationDialog(
      L10n.t("requirementDetail.discardEditsTitle"),
      isPresented: $showDiscardEditsDialog,
      titleVisibility: .visible
    ) {
      Button(L10n.t("requirementDetail.discardEditsConfirm"), role: .destructive) {
        isEditing = false
        actionError = nil
      }
      Button(L10n.t("requirementDetail.keepEditing"), role: .cancel) {}
    } message: {
      Text(L10n.t("requirementDetail.discardEditsMessage"))
    }
  }

  private var hasUnsavedEdits: Bool {
    guard let detail else { return false }
    let basePriorityRaw = (detail.priority ?? "normal").lowercased()
    let basePriority = basePriorityRaw == "medium" ? "normal" : basePriorityRaw
    return editTitle != detail.title
      || editOutcome != detail.outcomeStatement
      || editCriteriaText != detail.acceptanceCriteria.joined(separator: "\n")
      || editRemainingText != detail.remainingWork.joined(separator: "\n")
      || editPriority != basePriority
      || editTriageStage != (detail.triageStage ?? "ready")
      || editJourneyTag.trimmingCharacters(in: .whitespacesAndNewlines) != (detail.journeyTag ?? "")
      || editDeferredUntil.trimmingCharacters(in: .whitespacesAndNewlines)
        != (detail.deferredUntil ?? "")
      || editDeferReason.trimmingCharacters(in: .whitespacesAndNewlines)
        != (detail.deferReason ?? "")
  }

  static func resolveCompletionRemainingWork(
    targetState: String,
    confirmClearRemaining: Bool
  ) -> [String]? {
    guard targetState == "completed" else { return nil }
    return confirmClearRemaining ? [] : nil
  }

  private var liveStatus: ForgeTaskStatus {
    switch detail?.state.lowercased() {
    case "completed": return .delivered
    case "cancelled": return .cancelled
    case "open":
      return (item.status == .delivered || item.status == .cancelled)
        ? .idleRequirement : item.status
    default: return item.status
    }
  }

  private var topHeader: some View {
    HStack(alignment: .top, spacing: 10) {
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          ForgeStatusPill(status: liveStatus)
          RequirementFunnelBadges(
            origin: detail?.origin ?? item.record.origin,
            triageStage: detail?.triageStage ?? item.record.triageStage,
            journeyTag: detail?.journeyTag ?? item.record.journeyTag,
            verificationState: detail?.verificationState ?? item.record.verificationState,
            deferredUntil: detail?.deferredUntil ?? item.record.deferredUntil,
            deferReason: detail?.deferReason ?? item.record.deferReason
          )
          if let priority = (detail?.priority ?? item.record.priority), !priority.isEmpty {
            ForgeMetaBadge(
              text: RequirementDisplayItem.localizedPriorityLabel(priority), tone: .neutral)
          }
          if let assignee = (detail?.assignee ?? item.record.assignee), !assignee.isEmpty {
            ForgeMetaBadge(text: assignee, tone: .neutral)
          }
          if let rev = detail?.revision {
            ForgeMetaBadge(text: "rev \(rev)", tone: .neutral)
          }
          if let specRev = detail?.specRevision ?? item.record.specRevision {
            ForgeMetaBadge(
              text: L10n.t("requirementDetail.specBadge", "\(specRev)"), tone: .neutral)
          }
          if detail?.reconcileRequired == true || item.record.reconcileRequired {
            ForgeMetaBadge(text: L10n.t("requirementDetail.reconcileBadge"), tone: .caution)
          }
          Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(item.record.recordId, forType: .string)
            copiedId = true
            copyFeedbackTask?.cancel()
            copyFeedbackTask = Task {
              try? await Task.sleep(nanoseconds: 1_400_000_000)
              guard !Task.isCancelled else { return }
              copiedId = false
            }
          } label: {
            Text(copiedId ? L10n.t("requirementDetail.idCopied") : item.record.recordId)
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          .buttonStyle(.plain)
          .help(L10n.t("requirementDetail.clickToCopyId"))
        }
        Text(detail?.title ?? item.record.title)
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer()
      if onRevise != nil, detail != nil, !isEditing {
        Button(L10n.t("requirementDetail.edit")) { beginEditing() }
          .buttonStyle(.forgeSecondary)
      }
      Button(L10n.t("botComposerRouting.close")) { dismiss() }
        .buttonStyle(.forgeGhost)
        .keyboardShortcut(.cancelAction)
    }
  }

  @ViewBuilder
  private var readBody: some View {
    if loadingDetail && detail == nil {
      HStack(spacing: 8) {
        ProgressView().controlSize(.small)
        Text(L10n.t("requirementDetail.loadingDetails"))
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .padding(.vertical, 6)
    } else if let detailError, detail == nil {
      HStack(spacing: 8) {
        Text(
          L10n.t(
            "requirementDetail.loadFailed",
            detailError
          )
        )
        .font(.system(size: 12))
        .foregroundStyle(theme.semantic.decision.color)
        Spacer()
        Button(L10n.t("task.action.retry")) { Task { await refreshDetail() } }
          .buttonStyle(.forgeSecondary)
      }
    }

    if let detail {
      if let repo = item.record.repositoryId, !repo.isEmpty, onRevise != nil {
        ReleaseSprintControl(
          repo: repo, requirement: detail.requirementId,
          canStart: (detail.taskStatus ?? detail.state) == "active" && !detail.reconcileRequired
            && !detail.acceptanceCriteria.isEmpty
        )
        .id(detail.requirementId)
      }
      if detail.state == "open", onRevise != nil,
        (detail.triageStage ?? "ready") == "inbox"
          || RequirementFunnelFilter.isDeferred(detail.deferredUntil)
      {
        HStack(spacing: 8) {
          if (detail.triageStage ?? "ready") == "inbox" {
            Button(L10n.t("requirementDetail.promoteToReady")) {
              applyQuickGovernance(RequirementGovernanceRevisionPatch(triageStage: "ready"))
            }
            .buttonStyle(.forgePrimary(size: .sm))
            .disabled(saving)
          }
          if RequirementFunnelFilter.isDeferred(detail.deferredUntil) {
            Button(L10n.t("requirementDetail.clearDeferral")) {
              applyQuickGovernance(RequirementGovernanceRevisionPatch(clearDeferral: true))
            }
            .buttonStyle(.forgeSecondary(size: .sm))
            .disabled(saving)
          }
          Spacer()
        }
      }
      if detail.reconcileRequired {
        let sourceDesc: String = {
          if let srcId = detail.reconcileSourceRequirementId {
            if let srcSpec = detail.reconcileSourceSpecRevision {
              return "\(srcId) (spec \(srcSpec))"
            }
            return srcId
          }
          return detail.requirementId
        }()
        HStack(alignment: .center, spacing: 8) {
          ForgeIcon(.rotateCw, size: 12)
            .foregroundStyle(theme.semantic.decision.color)
          Text(L10n.t("requirementDetail.reconcileRequiredBanner", "\(sourceDesc)"))
            .font(.system(size: 12))
            .foregroundStyle(theme.semantic.decision.color)
            .fixedSize(horizontal: false, vertical: true)
          Spacer(minLength: 8)
          if let onMarkReconciled {
            Button(L10n.t("requirementDetail.markReconciled")) {
              saving = true
              actionError = nil
              Task {
                let err = await onMarkReconciled(detail)
                saving = false
                if let err {
                  actionError = err
                } else {
                  await refreshDetail()
                }
              }
            }
            .buttonStyle(.forgeSecondary(size: .sm))
            .disabled(saving)
          }
        }
        .padding(.vertical, 6)
        .padding(.horizontal, 10)
        .background(
          theme.semantic.decision.color.opacity(0.10), in: RoundedRectangle(cornerRadius: 8))
      }

      if !detail.outcomeStatement.isEmpty {
        detailSection(L10n.t("requirementEdit.expectedOutcome")) {
          Text(detail.outcomeStatement)
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.primary.color)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      if !detail.progressSummary.isEmpty {
        detailSection(L10n.t("requirementDetail.currentProgress")) {
          Text(detail.progressSummary)
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.secondary.color)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      if !detail.acceptanceCriteria.isEmpty {
        detailSection(
          L10n.t("requirementDetail.acceptanceCriteriaCount", "\(detail.acceptanceCriteria.count)")
        ) {
          ForEach(Array(detail.acceptanceCriteria.enumerated()), id: \.offset) { _, criterion in
            HStack(alignment: .top, spacing: 6) {
              Text("•")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(theme.ink.tertiary.color)
              Text(criterion)
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
        }
      }

      if !detail.remainingWork.isEmpty {
        detailSection(
          L10n.t("requirementDetail.remainingWorkCount", "\(detail.remainingWork.count)")
        ) {
          ForEach(Array(detail.remainingWork.enumerated()), id: \.offset) { _, work in
            HStack(alignment: .top, spacing: 6) {
              Text("◦")
                .font(.system(size: 12))
                .foregroundStyle(theme.semantic.decision.color)
              Text(work)
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
        }
      }

      if !detail.acceptedEvidenceRefs.isEmpty {
        detailSection(
          L10n.t("requirementDetail.acceptedEvidenceCount", "\(detail.acceptedEvidenceRefs.count)")
        ) {
          ForEach(Array(detail.acceptedEvidenceRefs.enumerated()), id: \.offset) { _, ref in
            let displayLabel = TaskAcceptanceSectionView.humanizedEvidenceLabel(for: ref)
            let isHumanized = displayLabel != ref.trimmingCharacters(in: .whitespacesAndNewlines)
            HStack(alignment: .top, spacing: 6) {
              ForgeIcon(.checkCircle, size: 12)
                .foregroundStyle(theme.semantic.delivered.color)
                .padding(.top, 2)
              Text(displayLabel)
                .font(isHumanized ? .system(size: 12) : .system(size: 11.5, design: .monospaced))
                .foregroundStyle(theme.ink.secondary.color)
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
      }
    } else if !item.summaryText.isEmpty {
      Text(item.summaryText)
        .font(.system(size: 12.5))
        .foregroundStyle(theme.ink.secondary.color)
        .fixedSize(horizontal: false, vertical: true)
    }

    HStack(spacing: 14) {
      if item.childCount > 0 {
        Text(L10n.t("requirementDetail.subRequirement", "\(item.childCount)"))
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      if item.planCount > 0 {
        Text(L10n.t("requirementDetail.linkedPlan", "\(item.planCount)"))
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      if let state = detail?.state, !state.isEmpty {
        Text(L10n.t("requirementDetail.statusValue", "\(state)"))
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      Spacer()
    }
  }

  private var footerBar: some View {
    HStack(spacing: 8) {
      if isEditing {
        Button(L10n.t("requirementDetail.cancelEditing")) {
          if hasUnsavedEdits {
            showDiscardEditsDialog = true
          } else {
            isEditing = false
            actionError = nil
          }
        }
        .buttonStyle(.forgeGhost)
        Spacer()
        Button(saving ? L10n.t("botProviderSetup.saving") : L10n.t("requirementDetail.saveChanges"))
        { saveRevision() }
        .buttonStyle(.forgePrimary)
        .keyboardShortcut(.return, modifiers: .command)
        .disabled(
          saving
            || editTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || editOutcome.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        )
      } else {
        Button(L10n.t("agentActivityStrip.viewActivity")) {
          dismiss()
          onOpenActivity(item.activity?.id ?? item.record.recordId)
        }
        .buttonStyle(.forgeSecondary)

        if onTransition != nil, let detail {
          ForgeFlatMenuTrigger(
            systemName: nil,
            helpText: L10n.t("requirementDetail.changeStatus"),
            title: L10n.t("requirementDetail.status")
          ) {
            if detail.state != "completed" {
              Button(L10n.t("requirementDetail.markAsCompleted")) {
                evidenceInput = detail.acceptedEvidenceRefs.joined(separator: "\n")
                confirmClearRemaining = detail.remainingWork.isEmpty
                completingMode = true
                actionError = nil
              }
            }
            if detail.state != "open" {
              Button(L10n.t("task.action.reopen")) { submitStateTransition("open") }
            }
            if detail.state != "cancelled" {
              Button(L10n.t("requirementDetail.cancelRequirement")) {
                submitStateTransition("cancelled")
              }
            }
          }
          .disabled(saving)
        }

        Spacer()
        Button(L10n.t("requirementBoard.advanceWithBot")) {
          dismiss()
          onContinueInBot(item)
        }
        .buttonStyle(.forgePrimary)
      }
    }
  }

  private func detailSection<Content: View>(_ title: String, @ViewBuilder content: () -> Content)
    -> some View
  {
    VStack(alignment: .leading, spacing: 5) {
      Text(title)
        .font(.system(size: 11.5, weight: .semibold))
        .foregroundStyle(theme.ink.tertiary.color)
      content()
    }
  }

  private func beginEditing() {
    guard let detail else { return }
    editTitle = detail.title
    editOutcome = detail.outcomeStatement
    editCriteriaText = detail.acceptanceCriteria.joined(separator: "\n")
    editRemainingText = detail.remainingWork.joined(separator: "\n")
    let rawPriority = (detail.priority ?? "normal").lowercased()
    editPriority = rawPriority == "medium" ? "normal" : rawPriority
    editTriageStage = (detail.triageStage ?? "ready") == "inbox" ? "inbox" : "ready"
    editJourneyTag = detail.journeyTag ?? ""
    editDeferredUntil = detail.deferredUntil ?? ""
    editDeferReason = detail.deferReason ?? ""
    actionError = nil
    completingMode = false
    isEditing = true
  }

  private func refreshDetail() async {
    guard let loadDetail else { return }
    loadingDetail = true
    detailError = nil
    defer { loadingDetail = false }
    do {
      detail = try await loadDetail()
    } catch {
      detailError =
        ForgeBridgeErrorLocalizer.contextualNotice(
          error.localizedDescription, fallbackKey: "bridge.error.generic"
        ).message
    }
  }

  private func parsedLines(_ text: String) -> [String] {
    text.components(separatedBy: .newlines)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
  }

  private func saveRevision() {
    guard let detail, let onRevise else { return }
    let criteria = parsedLines(editCriteriaText)
    if let validationError = CreateRequirementSheet.validateCriteria(criteria) {
      actionError = validationError
      return
    }
    saving = true
    actionError = nil
    let remaining = parsedLines(editRemainingText)
    let trimmedTag = editJourneyTag.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedUntil = editDeferredUntil.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedReason = editDeferReason.trimmingCharacters(in: .whitespacesAndNewlines)
    let patch = RequirementGovernanceRevisionPatch(
      triageStage: editTriageStage,
      journeyTag: trimmedTag.isEmpty ? nil : trimmedTag,
      clearJourneyTag: trimmedTag.isEmpty && (detail.journeyTag?.isEmpty == false),
      deferredUntil: trimmedUntil.isEmpty ? nil : trimmedUntil,
      clearDeferral: trimmedUntil.isEmpty && (detail.deferredUntil?.isEmpty == false),
      deferReason: trimmedUntil.isEmpty ? nil : (trimmedReason.isEmpty ? nil : trimmedReason)
    )
    Task {
      let err = await onRevise(
        detail.revision, editTitle, editOutcome, criteria, editPriority, remaining, patch)
      saving = false
      if let err {
        actionError = err
      } else {
        isEditing = false
        await refreshDetail()
      }
    }
  }

  private func applyQuickGovernance(_ patch: RequirementGovernanceRevisionPatch) {
    guard let detail, let onRevise else { return }
    saving = true
    actionError = nil
    Task {
      let err = await onRevise(
        detail.revision, detail.title, detail.outcomeStatement, detail.acceptanceCriteria,
        detail.priority, detail.remainingWork, patch
      )
      saving = false
      if let err { actionError = err } else { await refreshDetail() }
    }
  }

  private func submitStateTransition(_ targetState: String) {
    guard let detail, let onTransition else { return }
    saving = true
    actionError = nil
    let refs: [String]? = targetState == "completed" ? parsedLines(evidenceInput) : nil
    let remaining: [String]? = Self.resolveCompletionRemainingWork(
      targetState: targetState,
      confirmClearRemaining: confirmClearRemaining
    )
    Task {
      let err = await onTransition(
        detail.revision, detail.title, detail.outcomeStatement, detail.acceptanceCriteria,
        targetState, refs, remaining)
      saving = false
      if let err {
        actionError = err
      } else {
        completingMode = false
        await refreshDetail()
      }
    }
  }
}
