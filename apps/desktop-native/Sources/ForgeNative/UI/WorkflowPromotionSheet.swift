import SwiftUI

private struct WorkflowPromotionReceipt: Equatable {
  let workflowId: String
  let title: String
  let activated: Bool
  let activationWarning: String?
  let scheduleAttached: Bool
  let scheduleNote: String?
}

/// Compact promotion sheet turning a Cognitive Knowledge memory or verified
/// Runtime Workflow memory into a persisted, active, schedulable Workflow Catalog item
/// while preserving bidirectional `originMemoryId` / `originRunId` lineage.
struct WorkflowPromotionSheet: View {
  let model: NativeWorkspace
  @State private var draft: WorkflowPromotionDraft
  let onPromoteInBot: (String) -> Void
  let onOpenExistingCanvas: ((String) -> Void)?
  let onPromoted: ((String, Bool) -> Void)?

  @State private var submitting = false
  @State private var errorMessage: String?
  @State private var receipt: WorkflowPromotionReceipt?

  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme

  private static let cadencePresets: [(labelKey: String, value: String)] = [
    ("workflow.promotion.cadenceOnDemand", ""),
    ("workflow.promotion.cadenceHourly", "hourly"),
    ("workflow.promotion.cadenceDaily", "daily 09:00"),
    ("workflow.promotion.cadenceWeekly", "weekly mon 09:00"),
  ]

  init(
    model: NativeWorkspace,
    draft: WorkflowPromotionDraft,
    onPromoteInBot: @escaping (String) -> Void,
    onOpenExistingCanvas: ((String) -> Void)? = nil,
    onPromoted: ((String, Bool) -> Void)? = nil
  ) {
    self.model = model
    self._draft = State(initialValue: draft)
    self.onPromoteInBot = onPromoteInBot
    self.onOpenExistingCanvas = onOpenExistingCanvas
    self.onPromoted = onPromoted
  }

  private var matchingCatalogItem: WorkflowCatalogItem? {
    let targetId = draft.workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !targetId.isEmpty else { return nil }
    return model.workflowCatalog.first {
      $0.workflowId.caseInsensitiveCompare(targetId) == .orderedSame
    }
  }

  private var formInvalid: Bool {
    draft.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || draft.workflowId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 8) {
        ForgeIcon(receipt != nil ? .checkCircle : .sparkles, size: 13)
          .foregroundStyle(receipt != nil ? theme.semantic.delivered.color : theme.semantic.accent.color)
        Text(receipt != nil ? L10n.t("workflow.promotion.successTitle") : L10n.t("workflow.promotion.sheetTitle"))
          .font(.system(size: 14.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        Button {
          dismiss()
        } label: {
          ForgeIcon(.x, size: 11.5)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 26, height: 26)
            .forgeHoverFill(cornerRadius: 6)
        }
        .buttonStyle(.plain)
        .keyboardShortcut(.cancelAction)
        .help(L10n.t("workflow.runSheet.closeShortcut"))
        .accessibilityLabel(L10n.t("workflow.runSheet.closeShortcut"))
      }

      if let receipt {
        receiptView(receipt)
      } else {
        editorBody
      }
    }
    .padding(18)
    .frame(width: 520)
    .background(theme.surfaces.warmCanvas.color)
  }

  private var editorBody: some View {
    VStack(alignment: .leading, spacing: 14) {
      if draft.originMemoryId != nil || draft.originRunId != nil || draft.originBotId != nil {
        HStack(spacing: 6) {
          if let memoryId = draft.originMemoryId, !memoryId.isEmpty {
            ForgeMetaBadge(text: memoryId, tone: .neutral)
              .help(L10n.t("workflow.promotion.originMemoryHelp"))
          }
          if let runId = draft.originRunId, !runId.isEmpty {
            ForgeMetaBadge(text: runId, tone: .neutral)
              .help(L10n.t("workflow.promotion.originRunHelp"))
          }
          if let botId = draft.originBotId, !botId.isEmpty {
            ForgeMetaBadge(text: botId, tone: .accent)
          }
          Spacer(minLength: 0)
        }
      }

      Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)

      ForgeScrollView {
        VStack(alignment: .leading, spacing: 12) {
          fieldBlock(label: L10n.t("workflow.promotion.titleLabel")) {
            TextField(L10n.t("workflow.promotion.titlePlaceholder"), text: $draft.title)
              .textFieldStyle(.plain)
              .font(.system(size: 12.5))
              .padding(.horizontal, 10)
              .frame(height: 30)
              .background(
                theme.surfaces.input.color,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                  .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
              )
          }

          fieldBlock(label: L10n.t("workflow.promotion.workflowIdLabel")) {
            TextField("memory.my-workflow", text: $draft.workflowId)
              .textFieldStyle(.plain)
              .font(.system(size: 12, design: .monospaced))
              .padding(.horizontal, 10)
              .frame(height: 30)
              .background(
                theme.surfaces.input.color,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                  .strokeBorder(
                    matchingCatalogItem != nil
                      ? theme.semantic.decision.color.opacity(0.7)
                      : theme.strokes.hairline.color,
                    lineWidth: matchingCatalogItem != nil ? 1.0 : 0.5
                  )
              )
            if let existing = matchingCatalogItem {
              HStack(spacing: 5) {
                ForgeIcon(.alertTriangle, size: 11)
                  .foregroundStyle(theme.semantic.decision.color)
                Text(L10n.t("workflow.promotion.duplicateIdWarning", existing.title ?? existing.workflowId))
                  .font(.system(size: 11))
                  .foregroundStyle(theme.semantic.decision.color)
                  .fixedSize(horizontal: false, vertical: true)
              }
              .padding(.top, 2)
              .accessibilityIdentifier("workflow.promotion.duplicateWarning")
            }
          }

          fieldBlock(label: L10n.t("workflow.promotion.parametersLabel")) {
            TextField(
              L10n.t("workflow.promotion.parametersPlaceholder"),
              text: $draft.parameterSummary
            )
            .textFieldStyle(.plain)
            .font(.system(size: 12))
            .padding(.horizontal, 10)
            .frame(height: 30)
            .background(
              theme.surfaces.input.color,
              in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .overlay(
              RoundedRectangle(cornerRadius: 7, style: .continuous)
                .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
            )
          }

          fieldBlock(label: L10n.t("workflow.promotion.scheduleLabel")) {
            HStack(spacing: 6) {
              ForEach(Self.cadencePresets, id: \.value) { preset in
                let active = draft.scheduleCadence == preset.value
                Button(L10n.t(preset.labelKey)) {
                  draft.scheduleCadence = preset.value
                }
                .buttonStyle(active ? .forgePrimary(size: .sm) : .forgeSecondary(size: .sm))
              }
              Spacer(minLength: 0)
            }
          }

          fieldBlock(label: L10n.t("workflow.promotion.procedureLabel")) {
            TextEditor(text: $draft.description)
              .font(.system(size: 12))
              .scrollContentBackground(.hidden)
              .padding(8)
              .frame(minHeight: 84, maxHeight: 130)
              .background(
                theme.surfaces.input.color,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                  .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
              )
          }
        }
        .padding(.vertical, 2)
      }
      .frame(maxHeight: 360)

      if let errorMessage, !errorMessage.isEmpty {
        HStack(alignment: .top, spacing: 6) {
          ForgeIcon(.alertTriangle, size: 11.5)
            .foregroundStyle(theme.semantic.decision.color)
            .padding(.top, 1)
          Text(errorMessage)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.semantic.decision.color)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      HStack(spacing: 8) {
        if let existing = matchingCatalogItem {
          Button(L10n.t("workflow.promotion.openExistingCanvas")) {
            openCanvas(existing.workflowId)
          }
          .buttonStyle(.forgeGhost)
        }

        Button(L10n.t("workflow.promotion.refineInBot")) {
          let prompt = draft.buildBotPromotionPrompt()
          dismiss()
          onPromoteInBot(prompt)
        }
        .buttonStyle(.forgeGhost)
        .disabled(submitting || formInvalid)

        Spacer()

        Button(L10n.t("browser.tab.cancel")) { dismiss() }
          .buttonStyle(.forgeSecondary)
          .disabled(submitting)

        Button(
          submitting
            ? L10n.t("workflow.promotion.activating")
            : L10n.t("workflow.promotion.confirmPromoteAndActivate")
        ) {
          Task { await promoteAndActivate() }
        }
        .buttonStyle(.forgePrimary)
        .keyboardShortcut(.return, modifiers: .command)
        .disabled(submitting || formInvalid)
      }
    }
  }

  private func receiptView(_ receipt: WorkflowPromotionReceipt) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)

      HStack(spacing: 8) {
        Text(receipt.title)
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        ForgeMetaBadge(text: receipt.workflowId, tone: .neutral)
      }

      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          ForgeIcon(receipt.activated ? .checkCircle : .alertTriangle, size: 12)
            .foregroundStyle(receipt.activated ? theme.semantic.delivered.color : theme.semantic.decision.color)
          Text(
            receipt.activated
              ? L10n.t("workflow.promotion.successActivated")
              : (receipt.activationWarning ?? L10n.t("workflow.promotion.activateFailed"))
          )
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.primary.color)
        }

        if let scheduleNote = receipt.scheduleNote {
          HStack(spacing: 6) {
            ForgeIcon(receipt.scheduleAttached ? .clock : .info, size: 12)
              .foregroundStyle(receipt.scheduleAttached ? theme.semantic.accent.color : theme.ink.secondary.color)
            Text(scheduleNote)
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.secondary.color)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(
        theme.surfaces.input.color,
        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 8, style: .continuous)
          .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
      )

      HStack(spacing: 8) {
        Spacer()
        Button(L10n.t("workflow.promotion.done")) {
          dismiss()
        }
        .buttonStyle(.forgeSecondary)

        Button(L10n.t("workflow.promotion.openExistingCanvas")) {
          openCanvas(receipt.workflowId)
        }
        .buttonStyle(.forgePrimary)
        .keyboardShortcut(.return, modifiers: .command)
      }
    }
  }

  private func openCanvas(_ workflowId: String) {
    dismiss()
    if let onOpenExistingCanvas {
      onOpenExistingCanvas(workflowId)
    } else {
      ForgeWindowRouter.shared.openWorkflowCanvas(workflowId: workflowId)
    }
  }

  @MainActor
  private func promoteAndActivate() async {
    submitting = true
    errorMessage = nil
    defer { submitting = false }

    let wfId = draft.workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanTitle = draft.title.trimmingCharacters(in: .whitespacesAndNewlines)
    let bundle = draft.buildInstallBundle()

    let installed = await model.installWorkflowPackage(bundle: bundle)
    if !installed {
      errorMessage = model.workflowGovernanceError.map {
        ForgeBridgeErrorLocalizer.presentableNotice($0).message
      } ?? L10n.t("workflow.promotion.installFailed")
      return
    }

    var catalogItem = model.workflowCatalog.first {
      $0.workflowId.caseInsensitiveCompare(wfId) == .orderedSame
    }
    var activated = catalogItem?.status == "active"
    var activationWarning: String?
    if !activated {
      await model.setWorkflowLifecycle(
        workflowId: wfId,
        action: "activate",
        expectedRevision: catalogItem?.revision
      )
      catalogItem = model.workflowCatalog.first {
        $0.workflowId.caseInsensitiveCompare(wfId) == .orderedSame
      }
      activated = catalogItem?.status == "active"
      if !activated {
        activationWarning = model.workflowGovernanceError.map {
          ForgeBridgeErrorLocalizer.presentableNotice($0).message
        } ?? L10n.t("workflow.promotion.activateFailed")
      }
    }

    var scheduleAttached = false
    var scheduleNote: String?
    if let spec = draft.resolvedScheduleSpec() {
      let targetRepoId = model.repoId?.trimmingCharacters(in: .whitespacesAndNewlines)
      if let targetRepoId, !targetRepoId.isEmpty {
        var args: [String: Any] = [
          "repoId": targetRepoId,
          "name": cleanTitle,
          "workflowId": wfId,
          "triggerType": spec.triggerType,
          "enabled": true,
        ]
        if let projectId = model.project?.id, !projectId.isEmpty {
          args["projectId"] = projectId
        }
        if let everyMinutes = spec.everyMinutes, everyMinutes > 0 {
          args["everyMinutes"] = everyMinutes
        }
        if let cronExpression = spec.cronExpression, !cronExpression.isEmpty {
          args["cronExpression"] = cronExpression
        }
        do {
          _ = try await ForgeBridge.request("create_project_schedule", args)
          scheduleAttached = true
          scheduleNote = L10n.t("workflow.promotion.successScheduled", draft.scheduleCadence)
        } catch {
          let msg = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
          scheduleNote = L10n.t("workflow.promotion.successScheduleWarning", msg)
        }
      } else {
        scheduleNote = L10n.t("workflow.promotion.successScheduleSkippedNoRepo")
      }
    }

    onPromoted?(wfId, scheduleAttached)
    receipt = WorkflowPromotionReceipt(
      workflowId: wfId,
      title: cleanTitle,
      activated: activated,
      activationWarning: activationWarning,
      scheduleAttached: scheduleAttached,
      scheduleNote: scheduleNote
    )
  }

  private func fieldBlock<Content: View>(
    label: String,
    @ViewBuilder content: () -> Content
  ) -> some View {
    VStack(alignment: .leading, spacing: 5) {
      Text(label)
        .font(.system(size: 11.5, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
      content()
    }
  }
}
