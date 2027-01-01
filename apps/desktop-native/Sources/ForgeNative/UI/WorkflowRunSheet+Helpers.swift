import AppKit
import SwiftUI

extension WorkflowRunSheet {
  var missingRequiredFields: [String] {
    workflow.inputContract.compactMap { field in
      guard field.required else { return nil }
      if field.type == "boolean" { return nil }
      let val = uiState.draftValues[field.key] ?? field.defaultValue
      let str = val?.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return str.isEmpty ? field.title : nil
    }
  }

  func handleOnAppear() {
    uiState.savedPresets = WorkflowInputPresetStore.loadPresets(workflowId: workflow.workflowId)
    if uiState.draftValues.isEmpty && !workflow.inputContract.isEmpty {
      var merged = WorkflowInputPresetStore.loadLastUsed(workflowId: workflow.workflowId)
      for (k, v) in initialDraftValues {
        merged[k] = v
      }
      if !merged.isEmpty {
        uiState.draftValues = merged
      }
    }
    if initialDraftValues.isEmpty {
      uiState.availableInboundHandoff = WorkflowFollowUpHandoff.resolve(
        forTargetWorkflowId: workflow.workflowId
      )
    }
    if let pending = WorkflowRunReceiptStore.loadPendingReconcile(workflowId: workflow.workflowId) {
      uiState.latestReceipt = pending
      uiState.resultBanner = pending.toOutcome()
      uiState.lastExecutedInputsSummary = pending.inputsSummary
      uiState.restoredFromPendingReconcile = true
    } else {
      uiState.latestReceipt = WorkflowRunReceiptStore.loadLatest(workflowId: workflow.workflowId)
    }
  }

  var presetNameAlreadyExists: Bool {
    let trimmed = uiState.newPresetName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    return uiState.savedPresets.contains { $0.name.caseInsensitiveCompare(trimmed) == .orderedSame }
  }

  func saveCurrentPreset() {
    let trimmed = uiState.newPresetName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    uiState.savedPresets = WorkflowInputPresetStore.savePreset(
      workflowId: workflow.workflowId,
      name: trimmed,
      values: uiState.draftValues
    )
    uiState.newPresetName = ""
    uiState.isSavingPreset = false
  }

  var presetMenuButton: some View {
    ForgeFlatMenuTrigger(
      systemName: "slider.horizontal.3",
      helpText: L10n.t("workflow.runSheet.presetsHelp"),
      title: L10n.t("workflow.runSheet.presets")
    ) {
      Button(L10n.t("workflow.runSheet.saveCurrentPreset")) {
        uiState.isSavingPreset = true
      }
      if !uiState.savedPresets.isEmpty {
        Divider()
        ForEach(uiState.savedPresets) { preset in
          Button(preset.name) {
            uiState.draftValues = preset.values.mapValues(\.toConfigValue)
          }
        }
        Divider()
        Menu(L10n.t("workflow.runSheet.deletePreset")) {
          ForEach(uiState.savedPresets) { preset in
            Button(preset.name, role: .destructive) {
              uiState.savedPresets = WorkflowInputPresetStore.deletePreset(
                workflowId: workflow.workflowId,
                presetId: preset.id
              )
            }
          }
        }
      }
    }
  }

  @ViewBuilder
  func inputFieldRow(_ field: WorkflowConfigFieldSpec) -> some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 6) {
        Text(field.title)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
        if field.required {
          ForgeMetaBadge(text: L10n.t("workflow.runSheet.required"), tone: .caution)
        }
        Spacer()
        Text(field.type)
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
      }

      if field.type == "boolean" {
        Toggle(
          isOn: Binding(
            get: { (uiState.draftValues[field.key] ?? field.defaultValue)?.boolValue ?? false },
            set: { uiState.draftValues[field.key] = .bool($0) }
          )
        ) {
          Text(L10n.t("activitySchedules.enable")).font(.system(size: 12))
        }
        .toggleStyle(.switch)
      } else {
        TextField(
          field.type == "json"
            ? L10n.t("workflow.runSheet.jsonInputPlaceholder")
            : (field.type == "number"
              ? L10n.t("workflow.runSheet.numberInputPlaceholder")
              : L10n.t("workflow.runSheet.inputPlaceholderFormat", "\(field.key)")),
          text: Binding(
            get: { (uiState.draftValues[field.key] ?? field.defaultValue)?.stringValue ?? "" },
            set: { newValue in
              uiState.draftValues[field.key] =
                field.type == "json" ? .json(newValue) : .string(newValue)
            }
          )
        )
        .textFieldStyle(.plain)
        .font(.system(size: 12, design: field.type == "json" ? .monospaced : .default))
        .padding(.horizontal, 10)
        .frame(height: 30)
        .background(
          theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 7, style: .continuous)
            .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
        )
      }
    }
  }

  func triggerExecute() async {
    uiState.running = true
    uiState.resultBanner = nil
    uiState.savedOutcomeToMemory = false
    defer { uiState.running = false }

    var inputs: [String: Any] = [:]
    var summaryParts: [String] = []
    for field in workflow.inputContract {
      let resolvedVal = uiState.draftValues[field.key] ?? field.defaultValue
      if field.type == "boolean" {
        let b = resolvedVal?.boolValue ?? false
        inputs[field.key] = b
        summaryParts.append("\(field.key)=\(b)")
        continue
      }
      guard let val = resolvedVal else { continue }
      let rawStr = val.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
      if rawStr.isEmpty && !field.required { continue }
      if let converted = val.toAny(forType: field.type) {
        inputs[field.key] = converted
        summaryParts.append("\(field.key)=\(rawStr)")
      } else {
        uiState.resultBanner = WorkflowExecutionOutcome(
          ok: false,
          summary: L10n.t("workflow.runSheet.invalidFieldFormat", "\(field.title)", "\(field.type)")
        )
        return
      }
    }

    if !uiState.draftValues.isEmpty {
      WorkflowInputPresetStore.saveLastUsed(
        workflowId: workflow.workflowId, values: uiState.draftValues)
    }
    uiState.lastExecutedInputsSummary =
      summaryParts.isEmpty ? nil : summaryParts.joined(separator: ", ")

    let outcome = await onExecute(inputs)
    uiState.restoredFromPendingReconcile = false
    uiState.showUnlockReconcileConfirm = false
    uiState.resultBanner = outcome
    uiState.latestReceipt = WorkflowRunReceiptStore.record(
      workflowId: workflow.workflowId,
      outcome: outcome,
      inputsSummary: uiState.lastExecutedInputsSummary,
      handoffInputs: WorkflowFollowUpHandoff.extractHandoffInputs(from: inputs)
    )
    onReceiptChanged?()
  }

  func triggerReconcile(runId: String) async {
    guard let onReconcile else { return }
    uiState.reconciling = true
    defer { uiState.reconciling = false }

    let outcome = await onReconcile(runId)
    uiState.restoredFromPendingReconcile = false
    uiState.showUnlockReconcileConfirm = false
    uiState.resultBanner = outcome
    uiState.latestReceipt = WorkflowRunReceiptStore.recordReconciled(
      workflowId: workflow.workflowId,
      outcome: outcome,
      existing: uiState.latestReceipt,
      inputsSummary: uiState.lastExecutedInputsSummary
    )
    onReceiptChanged?()
  }

  var hasActiveCountdown: Bool {
    if let handoff = uiState.availableInboundHandoff, handoff.dueAt != nil,
      !handoff.isDue(now: uiState.countdownNow)
    {
      return true
    }
    if let receipt = uiState.latestReceipt,
      let handoff = WorkflowFollowUpHandoff.activeFrom(receipt: receipt),
      handoff.dueAt != nil,
      !handoff.isDue(now: uiState.countdownNow)
    {
      return true
    }
    return false
  }

  func activeFollowUpHandoff(for receipt: WorkflowRunReceipt) -> WorkflowFollowUpHandoff? {
    WorkflowFollowUpHandoff.activeFrom(receipt: receipt)
  }

  @ViewBuilder
  func externalReceiptRow(externalId: String?, externalUrl: String?) -> some View {
    let trimmedId = externalId?.trimmingCharacters(in: .whitespacesAndNewlines)
    let hasId = (trimmedId?.isEmpty == false)
    let parsedUrl = WorkflowExecutionOutcome.validatedHTTPURLString(externalUrl).flatMap(
      URL.init(string:))
    if hasId || parsedUrl != nil {
      HStack(spacing: 6) {
        if let id = trimmedId, !id.isEmpty {
          Text(id)
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
            .truncationMode(.middle)
            .textSelection(.enabled)
          Button {
            copyFeedback.copy(id, key: "ext:\(id)")
          } label: {
            ForgeIcon(copyFeedback.isCopied("ext:\(id)") ? .check : .copy, size: 10)
              .foregroundStyle(
                copyFeedback.isCopied("ext:\(id)")
                  ? theme.semantic.delivered.color
                  : theme.ink.tertiary.color
              )
              .frame(width: 20, height: 20)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel(L10n.t("workflow.runSheet.copyExternalId"))
          .accessibilityIdentifier("workflow.runSheet.copyExternalId")
        }
        if let parsedUrl {
          Button {
            NSWorkspace.shared.open(parsedUrl)
          } label: {
            HStack(spacing: 3) {
              ForgeIcon(systemName: "link", size: 10)
              Text(L10n.t("workflow.runSheet.openExternalReceipt"))
                .font(.system(size: 11, weight: .medium))
            }
            .foregroundStyle(theme.semantic.accent.color)
            .padding(.horizontal, 6)
            .frame(height: 20)
            .forgeHoverFill(cornerRadius: 5)
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("workflow.runSheet.openExternalReceipt")
        }
        Spacer(minLength: 0)
      }
    }
  }

  func isFollowUpTargetAvailable(_ targetWorkflowId: String) -> Bool {
    guard let availableWorkflowIds else { return true }
    return availableWorkflowIds.contains(
      targetWorkflowId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    )
  }

  func triggerSyncFirstParty() async {
    guard let onSyncFirstPartyWorkflows, !uiState.syncingFirstParty else { return }
    uiState.syncingFirstParty = true
    defer { uiState.syncingFirstParty = false }
    _ = await onSyncFirstPartyWorkflows()
    onReceiptChanged?()
  }

  @ViewBuilder
  func missingFollowUpTargetView(compact: Bool) -> some View {
    HStack(spacing: 5) {
      ForgeMetaBadge(
        text: L10n.t("workflow.runSheet.followUpTargetMissingShort"),
        tone: .caution
      )
      .accessibilityIdentifier(
        compact
          ? "workflow.runSheet.lastReceiptFollowUpMissing"
          : "workflow.runSheet.followUpTargetMissing"
      )
      if onSyncFirstPartyWorkflows != nil {
        Button {
          Task { await triggerSyncFirstParty() }
        } label: {
          HStack(spacing: 3) {
            if uiState.syncingFirstParty {
              ProgressView().controlSize(.mini).frame(width: 10, height: 10)
            } else {
              ForgeIcon(systemName: "arrow.down.circle", size: 10)
            }
            Text(L10n.t("workflow.runSheet.installBuiltInWorkflows"))
              .font(.system(size: compact ? 10.5 : 11, weight: .medium))
          }
        }
        .buttonStyle(.forgeSecondary(size: .sm))
        .disabled(uiState.syncingFirstParty)
        .help(L10n.t("workflow.runSheet.installBuiltInWorkflowsHelp"))
        .accessibilityIdentifier("workflow.runSheet.installBuiltInWorkflows")
      }
    }
  }

  func followUpButtonTitle(for handoff: WorkflowFollowUpHandoff) -> String {
    if handoff.targetWorkflowId == "x.observe-post-metrics" {
      return L10n.t("workflow.runSheet.openObserveMetrics")
    }
    return L10n.t("workflow.runSheet.openReplyComment")
  }

  func buildBotHandoffPrompt() -> String {
    var parts: [String] = []
    for field in workflow.inputContract {
      if let val = uiState.draftValues[field.key]?.stringValue.trimmingCharacters(
        in: .whitespacesAndNewlines),
        !val.isEmpty
      {
        parts.append("\(field.key)=\(val)")
      }
    }
    if parts.isEmpty {
      return L10n.t(
        "workflow.runSheet.assistRunPrompt", "\(workflow.workflowId)", "\(workflow.displayTitle)")
    }
    return
      L10n.t(
        "workflow.runSheet.runWithParamsPrompt", "\(parts.joined(separator: ", "))",
        "\(workflow.workflowId)", "\(workflow.displayTitle)")
  }

  /// Shared workspace wiring so every `WorkflowRunSheet` entry point inherits
  /// live reconciliation (`onReconcile`), outcome memory capture, receipt refresh,
  /// and follow-up workflow handoff without drifting apart.
  static func forWorkspace(
    workflow: WorkflowCatalogItem,
    model: NativeWorkspace,
    initialDraftValues: [String: WorkflowConfigValue] = [:],
    availableWorkflowIds: Set<String>? = nil,
    onDismiss: @escaping () -> Void,
    onContinueInBot: @escaping (String) -> Void,
    onReceiptChanged: (() -> Void)? = nil,
    onOpenFollowUpWorkflow:
      @escaping (_ targetWorkflowId: String, _ prefill: [String: WorkflowConfigValue]) -> Void
  ) -> WorkflowRunSheet {
    WorkflowRunSheet(
      workflow: workflow,
      onExecute: { inputs in await model.executeWorkflow(workflow, inputs: inputs) },
      onReconcile: { runId in await model.reconcileWorkflow(workflow, runId: runId) },
      onContinueInBot: { prompt in
        onDismiss()
        onContinueInBot(prompt)
      },
      onOpenRun: { runId in
        onDismiss()
        model.openLaunchedBotRun(botId: nil, runId: runId)
      },
      onSaveOutcomeToMemory: { summary, runId, inputsSummary in
        await model.recordWorkflowOutcomeToMemory(
          workflow: workflow,
          runId: runId,
          summary: summary,
          inputsSummary: inputsSummary
        )
      },
      onReceiptChanged: onReceiptChanged,
      initialDraftValues: initialDraftValues,
      availableWorkflowIds: availableWorkflowIds,
      onOpenFollowUpWorkflow: onOpenFollowUpWorkflow,
      onSyncFirstPartyWorkflows: { await model.syncFirstPartyWorkflows().ok }
    )
  }
}
