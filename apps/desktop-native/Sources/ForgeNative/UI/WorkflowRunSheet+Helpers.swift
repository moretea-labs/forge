import AppKit
import SwiftUI

extension WorkflowRunSheet {
  var presetNameAlreadyExists: Bool {
    let trimmed = newPresetName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    return savedPresets.contains { $0.name.caseInsensitiveCompare(trimmed) == .orderedSame }
  }

  func saveCurrentPreset() {
    let trimmed = newPresetName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    savedPresets = WorkflowInputPresetStore.savePreset(
      workflowId: workflow.workflowId,
      name: trimmed,
      values: draftValues
    )
    newPresetName = ""
    isSavingPreset = false
  }

  var presetMenuButton: some View {
    ForgeFlatMenuTrigger(
      systemName: "slider.horizontal.3",
      helpText: L10n.t("workflow.runSheet.presetsHelp"),
      title: L10n.t("workflow.runSheet.presets")
    ) {
      Button(L10n.t("workflow.runSheet.saveCurrentPreset")) {
        isSavingPreset = true
      }
      if !savedPresets.isEmpty {
        Divider()
        ForEach(savedPresets) { preset in
          Button(preset.name) {
            draftValues = preset.values.mapValues(\.toConfigValue)
          }
        }
        Divider()
        Menu(L10n.t("workflow.runSheet.deletePreset")) {
          ForEach(savedPresets) { preset in
            Button(preset.name, role: .destructive) {
              savedPresets = WorkflowInputPresetStore.deletePreset(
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
            get: { (draftValues[field.key] ?? field.defaultValue)?.boolValue ?? false },
            set: { draftValues[field.key] = .bool($0) }
          )
        ) {
          Text(L10n.t("activitySchedules.enable")).font(.system(size: 12))
        }
        .toggleStyle(.switch)
      } else {
        TextField(
          field.type == "json"
            ? L10n.t("workflow.runSheet.jsonInputPlaceholder") : (field.type == "number" ? L10n.t("workflow.runSheet.numberInputPlaceholder") : L10n.t("workflow.runSheet.inputPlaceholderFormat", "\(field.key)")),
          text: Binding(
            get: { (draftValues[field.key] ?? field.defaultValue)?.stringValue ?? "" },
            set: { newValue in
              draftValues[field.key] = field.type == "json" ? .json(newValue) : .string(newValue)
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
    running = true
    resultBanner = nil
    savedOutcomeToMemory = false
    defer { running = false }

    var inputs: [String: Any] = [:]
    var summaryParts: [String] = []
    for field in workflow.inputContract {
      let resolvedVal = draftValues[field.key] ?? field.defaultValue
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
        resultBanner = WorkflowExecutionOutcome(
          ok: false,
          summary: L10n.t("workflow.runSheet.invalidFieldFormat", "\(field.title)", "\(field.type)")
        )
        return
      }
    }

    if !draftValues.isEmpty {
      WorkflowInputPresetStore.saveLastUsed(workflowId: workflow.workflowId, values: draftValues)
    }
    lastExecutedInputsSummary = summaryParts.isEmpty ? nil : summaryParts.joined(separator: ", ")

    let outcome = await onExecute(inputs)
    restoredFromPendingReconcile = false
    showUnlockReconcileConfirm = false
    resultBanner = outcome
    latestReceipt = WorkflowRunReceiptStore.record(
      workflowId: workflow.workflowId,
      outcome: outcome,
      inputsSummary: lastExecutedInputsSummary,
      handoffInputs: WorkflowFollowUpHandoff.extractHandoffInputs(from: inputs)
    )
    onReceiptChanged?()
  }

  func triggerReconcile(runId: String) async {
    guard let onReconcile else { return }
    reconciling = true
    defer { reconciling = false }

    let outcome = await onReconcile(runId)
    restoredFromPendingReconcile = false
    showUnlockReconcileConfirm = false
    resultBanner = outcome
    latestReceipt = WorkflowRunReceiptStore.recordReconciled(
      workflowId: workflow.workflowId,
      outcome: outcome,
      existing: latestReceipt,
      inputsSummary: lastExecutedInputsSummary
    )
    onReceiptChanged?()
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
      if let val = draftValues[field.key]?.stringValue.trimmingCharacters(
        in: .whitespacesAndNewlines),
        !val.isEmpty
      {
        parts.append("\(field.key)=\(val)")
      }
    }
    if parts.isEmpty {
      return L10n.t("workflow.runSheet.assistRunPrompt", "\(workflow.workflowId)", "\(workflow.displayTitle)")
    }
    return
      L10n.t("workflow.runSheet.runWithParamsPrompt", "\(parts.joined(separator: ", "))", "\(workflow.workflowId)", "\(workflow.displayTitle)")
  }

  /// Shared workspace wiring so every `WorkflowRunSheet` entry point inherits
  /// live reconciliation (`onReconcile`), outcome memory capture, receipt refresh,
  /// and follow-up workflow handoff without drifting apart.
  static func forWorkspace(
    workflow: WorkflowCatalogItem,
    model: NativeWorkspace,
    initialDraftValues: [String: WorkflowConfigValue] = [:],
    onDismiss: @escaping () -> Void,
    onContinueInBot: @escaping (String) -> Void,
    onReceiptChanged: (() -> Void)? = nil,
    onOpenFollowUpWorkflow: @escaping (_ targetWorkflowId: String, _ prefill: [String: WorkflowConfigValue]) -> Void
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
      onOpenFollowUpWorkflow: onOpenFollowUpWorkflow
    )
  }
}
