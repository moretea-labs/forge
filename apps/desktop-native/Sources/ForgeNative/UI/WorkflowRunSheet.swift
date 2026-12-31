import AppKit
import SwiftUI

/// Native structured workflow execution sheet generated from `workflow.inputContract`.
/// Supports direct runtime invocation (`execute_workflow`) with structured `runId` receipt,
/// live run jump-to navigation, per-workflow input presets, and optional outcome-to-memory capture.
struct WorkflowRunSheet: View {
  let workflow: WorkflowCatalogItem
  let onExecute: ([String: Any]) async -> WorkflowExecutionOutcome
  let onContinueInBot: (String) -> Void
  var onOpenRun: ((_ runId: String) -> Void)? = nil
  var onSaveOutcomeToMemory: ((_ summary: String, _ runId: String?, _ inputsSummary: String?) async -> Bool)? = nil
  var onReceiptChanged: (() -> Void)? = nil
  var initialDraftValues: [String: WorkflowConfigValue] = [:]
  var onOpenFollowUpWorkflow: ((_ targetWorkflowId: String, _ prefill: [String: WorkflowConfigValue]) -> Void)? = nil

  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme
  @State private var draftValues: [String: WorkflowConfigValue] = [:]
  @State private var savedPresets: [WorkflowInputPreset] = []
  @State private var isSavingPreset = false
  @State private var newPresetName = ""
  @State private var running = false
  @State private var resultBanner: WorkflowExecutionOutcome?
  @StateObject private var copyFeedback = ForgeCopyFeedbackController()
  @State private var savingOutcomeToMemory = false
  @State private var savedOutcomeToMemory = false
  @State private var lastExecutedInputsSummary: String?
  @State private var latestReceipt: WorkflowRunReceipt?
  @State private var restoredFromPendingReconcile = false
  @State private var showUnlockReconcileConfirm = false
  @State private var availableInboundHandoff: WorkflowFollowUpHandoff?

  private var missingRequiredFields: [String] {
    workflow.inputContract.compactMap { field in
      guard field.required else { return nil }
      if field.type == "boolean" { return nil }
      let val = draftValues[field.key] ?? field.defaultValue
      let str = val?.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return str.isEmpty ? field.title : nil
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 8) {
        ForgeIcon(.play, size: 13)
          .foregroundStyle(theme.semantic.accent.color)
        Text(workflow.displayTitle)
          .font(.system(size: 14.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        ForgeMetaBadge(text: "v\(workflow.version)", tone: .neutral)
        ForgeMetaBadge(text: workflow.scopeLabel, tone: .neutral)
        Spacer()
        if !workflow.inputContract.isEmpty {
          presetMenuButton
        }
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
      }

      if let desc = workflow.localizedDescription, !desc.isEmpty {
        Text(desc)
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      if workflow.isRemoteWriteEffectWorkflow {
        HStack(alignment: .top, spacing: 7) {
          ForgeIcon(.alertTriangle, size: 11.5)
            .foregroundStyle(theme.semantic.decision.color)
            .padding(.top, 1.5)
          Text(L10n.t("workflow.runSheet.remoteWriteSafetyHint"))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.primary.color)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
          theme.semantic.decision.color.opacity(theme.isDark ? 0.12 : 0.08),
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
        .accessibilityIdentifier("workflow.runSheet.remoteWriteSafetyHint")
      }

      Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)

      if isSavingPreset {
        VStack(alignment: .leading, spacing: 5) {
          HStack(spacing: 8) {
            TextField(L10n.t("workflow.runSheet.presetNamePlaceholder"), text: $newPresetName)
              .textFieldStyle(.plain)
              .font(.system(size: 12))
              .padding(.horizontal, 10)
              .frame(height: 28)
              .background(
                theme.surfaces.input.color,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                  .strokeBorder(
                    presetNameAlreadyExists
                      ? theme.semantic.decision.color.opacity(0.7)
                      : theme.strokes.hairline.color,
                    lineWidth: presetNameAlreadyExists ? 1.0 : 0.5
                  )
              )
              .onSubmit {
                saveCurrentPreset()
              }
            Button(
              presetNameAlreadyExists
                ? L10n.t("workflow.runSheet.presetOverwriteAction")
                : L10n.t("knowledgeWorkspace.save")
            ) {
              saveCurrentPreset()
            }
            .buttonStyle(.forgePrimary(size: .sm))
            .disabled(newPresetName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button(L10n.t("browser.tab.cancel")) {
              newPresetName = ""
              isSavingPreset = false
            }
            .buttonStyle(.forgeGhost)
          }
          if presetNameAlreadyExists {
            HStack(spacing: 5) {
              ForgeIcon(.alertTriangle, size: 10.5)
                .foregroundStyle(theme.semantic.decision.color)
              Text(L10n.t("workflow.runSheet.presetOverwriteWarning"))
                .font(.system(size: 11))
                .foregroundStyle(theme.semantic.decision.color)
            }
            .accessibilityIdentifier("workflow.runSheet.presetOverwriteWarning")
          }
        }
      }

      if let handoff = availableInboundHandoff {
        HStack(spacing: 8) {
          ForgeIcon(.clock, size: 11.5)
            .foregroundStyle(
              handoff.isDue() ? theme.semantic.delivered.color : theme.semantic.accent.color
            )
          VStack(alignment: .leading, spacing: 1) {
            Text(
              handoff.dueAt != nil
                ? (handoff.isDue()
                  ? L10n.t("workflow.runSheet.followUpDueBanner")
                  : L10n.t("workflow.runSheet.followUpCountdownBanner", handoff.remainingDurationLabel()))
                : L10n.t("workflow.runSheet.inboundReceiptBanner")
            )
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
            Text(handoff.postId ?? handoff.postUrl)
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          Spacer(minLength: 4)
          Button(L10n.t("workflow.runSheet.fillFromReceipt")) {
            for (k, v) in handoff.prefillValues {
              draftValues[k] = v
            }
            availableInboundHandoff = nil
          }
          .buttonStyle(.forgeSecondary(size: .sm))
          .accessibilityIdentifier("workflow.runSheet.fillFromReceipt")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
          theme.semantic.accent.color.opacity(theme.isDark ? 0.12 : 0.07),
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
        .accessibilityIdentifier("workflow.runSheet.inboundHandoffBanner")
      }

      if workflow.inputContract.isEmpty {
        ForgeInlineEmptyNotice(L10n.t("workflow.runSheet.noInputsNeeded"))
      } else {
        ForgeScrollView {
          LazyVStack(alignment: .leading, spacing: 12) {
            ForEach(workflow.inputContract) { field in
              inputFieldRow(field)
            }
          }
          .padding(.vertical, 2)
        }
        .frame(maxHeight: 340)
      }

      if let banner = resultBanner {
        VStack(alignment: .leading, spacing: 8) {
          HStack(spacing: 8) {
            ForgeIcon(banner.ok ? .checkCircle : .alertTriangle, size: 13)
              .foregroundStyle(
                banner.ok ? theme.semantic.delivered.color : theme.semantic.decision.color)
            Text(
              (banner.ok || banner.requiresReconciliation)
                ? banner.summary
                : ForgeBridgeErrorLocalizer.presentableNotice(banner.summary).message
            )
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.primary.color)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
          }

          if banner.requiresReconciliation {
            VStack(alignment: .leading, spacing: 5) {
              Text(L10n.t("workflow.runSheet.reconcileOutcomeHint"))
                .font(.system(size: 11))
                .foregroundStyle(theme.semantic.decision.color)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("workflow.runSheet.reconcileOutcomeHint")
              if restoredFromPendingReconcile,
                let recordedAt = latestReceipt?.recordedAt,
                let rel = TaskRelativeTimeFormatter.relativeLabel(for: ISO8601DateFormatter().string(from: recordedAt))
              {
                Text(L10n.t("workflow.runSheet.reconcileRestoredNotice", "\(rel)"))
                  .font(.system(size: 10.5))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .accessibilityIdentifier("workflow.runSheet.reconcileRestoredNotice")
              }
            }
          }

          if let externalUrl = banner.externalUrl, let parsedUrl = URL(string: externalUrl) {
            HStack(spacing: 6) {
              if let externalId = banner.externalId, !externalId.isEmpty {
                Text(externalId)
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.secondary.color)
                  .lineLimit(1)
                  .truncationMode(.middle)
                  .textSelection(.enabled)
                Button {
                  copyFeedback.copy(externalId, key: "ext:\(externalId)")
                } label: {
                  ForgeIcon(
                    copyFeedback.isCopied("ext:\(externalId)") ? .check : .copy, size: 10
                  )
                  .foregroundStyle(
                    copyFeedback.isCopied("ext:\(externalId)")
                      ? theme.semantic.delivered.color
                      : theme.ink.tertiary.color
                  )
                  .frame(width: 20, height: 20)
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("workflow.runSheet.copyExternalId")
              }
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
              Spacer(minLength: 0)
            }
          }

          if banner.ok, !banner.requiresReconciliation,
            let onOpenFollowUpWorkflow,
            let receipt = latestReceipt,
            let handoff = WorkflowFollowUpHandoff.from(receipt: receipt)
          {
            HStack(spacing: 6) {
              if handoff.dueAt != nil {
                ForgeMetaBadge(
                  text: handoff.isDue()
                    ? L10n.t("workflow.runSheet.followUpDueShort")
                    : L10n.t("workflow.runSheet.followUpInShort", handoff.remainingDurationLabel()),
                  tone: handoff.isDue() ? .positive : .accent
                )
              }
              Spacer(minLength: 0)
              Button {
                onOpenFollowUpWorkflow(handoff.targetWorkflowId, handoff.prefillValues)
              } label: {
                HStack(spacing: 3) {
                  ForgeIcon(.arrowUpRight, size: 10)
                  Text(followUpButtonTitle(for: handoff))
                    .font(.system(size: 11, weight: .medium))
                }
              }
              .buttonStyle(.forgeSecondary(size: .sm))
              .accessibilityIdentifier("workflow.runSheet.openFollowUpWorkflow")
            }
          }

          if banner.runId != nil || banner.requiresReconciliation || !banner.ok
            || (banner.ok && onSaveOutcomeToMemory != nil)
          {
            HStack(spacing: 6) {
              if let runId = banner.runId, !runId.isEmpty {
                Text(runId)
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
                  .truncationMode(.middle)
                  .textSelection(.enabled)

                Button {
                  copyFeedback.copy(runId, key: runId)
                } label: {
                  ForgeIcon(copyFeedback.isCopied(runId) ? .check : .copy, size: 10)
                    .foregroundStyle(
                      copyFeedback.isCopied(runId)
                        ? theme.semantic.delivered.color
                        : theme.ink.tertiary.color
                    )
                    .frame(width: 20, height: 20)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(
                  L10n.t(
                    copyFeedback.isCopied(runId)
                      ? "settings.workflowMemories.copiedRunId"
                      : "settings.workflowMemories.copyRunIdHelp"
                  )
                )
                .accessibilityIdentifier("workflow.runSheet.copyRunId")

                Button {
                  if let onOpenRun {
                    onOpenRun(runId)
                  } else {
                    dismiss()
                    ForgeWindowRouter.shared.navigate(to: .bot)
                    ForgeWindowRouter.shared.openActivityPanel(itemId: runId)
                  }
                } label: {
                  HStack(spacing: 3) {
                    ForgeIcon(systemName: "arrow.up.right.square", size: 10)
                    Text(L10n.t("settings.workflowMemories.openRun"))
                      .font(.system(size: 11, weight: .medium))
                  }
                  .foregroundStyle(theme.ink.secondary.color)
                  .padding(.horizontal, 6)
                  .frame(height: 20)
                  .forgeHoverFill(cornerRadius: 5)
                }
                .buttonStyle(.plain)
                .help(L10n.t("settings.workflowMemories.openRunHelp"))
                .accessibilityIdentifier("workflow.runSheet.openLiveRun")
              }

              Spacer(minLength: 4)

              if banner.requiresReconciliation {
                Button {
                  showUnlockReconcileConfirm.toggle()
                } label: {
                  Text(L10n.t("workflow.runSheet.unlockReconcile"))
                    .font(.system(size: 11, weight: .medium))
                }
                .buttonStyle(.forgeGhost)
                .accessibilityIdentifier("workflow.runSheet.unlockReconcile")

                Button {
                  let prompt = WorkflowExecutionOutcome.reconcileBotPrompt(
                    workflowId: workflow.workflowId,
                    title: workflow.displayTitle,
                    runId: banner.runId,
                    status: banner.status,
                    inputsSummary: lastExecutedInputsSummary ?? latestReceipt?.inputsSummary
                  )
                  dismiss()
                  onContinueInBot(prompt)
                } label: {
                  HStack(spacing: 3) {
                    ForgeIcon(.sparkles, size: 10)
                    Text(L10n.t("workflow.runSheet.reconcileInBot"))
                      .font(.system(size: 11, weight: .medium))
                  }
                }
                .buttonStyle(.forgePrimary(size: .sm))
                .help(L10n.t("workflow.runSheet.reconcileInBotHelp"))
                .accessibilityIdentifier("workflow.runSheet.reconcileInBot")
              } else if !banner.ok {
                Button {
                  let prompt = WorkflowExecutionOutcome.diagnoseBotPrompt(
                    workflowId: workflow.workflowId,
                    title: workflow.displayTitle,
                    runId: banner.runId,
                    status: banner.status,
                    summary: banner.summary,
                    inputsSummary: lastExecutedInputsSummary ?? latestReceipt?.inputsSummary
                  )
                  dismiss()
                  onContinueInBot(prompt)
                } label: {
                  HStack(spacing: 3) {
                    ForgeIcon(.sparkles, size: 10)
                    Text(L10n.t("workflow.runSheet.diagnoseInBot"))
                      .font(.system(size: 11, weight: .medium))
                  }
                }
                .buttonStyle(.forgeSecondary(size: .sm))
                .help(L10n.t("workflow.runSheet.diagnoseInBotHelp"))
                .accessibilityIdentifier("workflow.runSheet.diagnoseInBot")
              } else if let onSaveOutcomeToMemory {
                Button {
                  savingOutcomeToMemory = true
                  Task {
                    let ok = await onSaveOutcomeToMemory(
                      banner.summary,
                      banner.runId,
                      lastExecutedInputsSummary
                    )
                    savingOutcomeToMemory = false
                    if ok { savedOutcomeToMemory = true }
                  }
                } label: {
                  HStack(spacing: 4) {
                    if savingOutcomeToMemory {
                      ProgressView()
                        .controlSize(.mini)
                        .frame(width: 10, height: 10)
                    } else {
                      ForgeIcon(savedOutcomeToMemory ? .check : .bookOpen, size: 10)
                        .foregroundStyle(
                          savedOutcomeToMemory
                            ? theme.semantic.delivered.color
                            : theme.ink.secondary.color
                        )
                    }
                    Text(
                      L10n.t(
                        savedOutcomeToMemory
                          ? "workflow.runSheet.savedToMemory"
                          : "workflow.runSheet.saveToMemory"
                      )
                    )
                    .font(.system(size: 11, weight: .medium))
                  }
                }
                .buttonStyle(.forgeGhost)
                .disabled(savingOutcomeToMemory || savedOutcomeToMemory)
                .help(L10n.t("workflow.runSheet.saveToMemoryHelp"))
                .accessibilityIdentifier("workflow.runSheet.saveToMemory")
              }
            }
          }

          if banner.requiresReconciliation && showUnlockReconcileConfirm {
            HStack(spacing: 8) {
              Text(L10n.t("workflow.runSheet.unlockReconcileConfirmPrompt"))
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
              Spacer(minLength: 4)
              Button(L10n.t("workflow.runSheet.unlockReconcileConfirmButton")) {
                WorkflowRunReceiptStore.clearPendingReconcile(workflowId: workflow.workflowId)
                showUnlockReconcileConfirm = false
                restoredFromPendingReconcile = false
                resultBanner = nil
                latestReceipt = WorkflowRunReceiptStore.loadLatest(workflowId: workflow.workflowId)
                onReceiptChanged?()
              }
              .buttonStyle(.forgeSecondary(size: .sm))
              .accessibilityIdentifier("workflow.runSheet.unlockReconcileConfirmButton")
            }
            .padding(.top, 2)
          }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      }

      if resultBanner == nil, let receipt = latestReceipt {
        HStack(spacing: 6) {
          ForgeIcon(receipt.ok ? .checkCircle : .alertTriangle, size: 11)
            .foregroundStyle(
              receipt.ok ? theme.semantic.delivered.color : theme.semantic.decision.color
            )
          Text(L10n.t("workflow.runSheet.lastReceiptLabel"))
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
          Text(receipt.externalId ?? receipt.runId ?? receipt.status ?? "—")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
            .truncationMode(.middle)
          Spacer(minLength: 4)
          if let handoff = WorkflowFollowUpHandoff.from(receipt: receipt) {
            if handoff.dueAt != nil {
              ForgeMetaBadge(
                text: handoff.isDue()
                  ? L10n.t("workflow.runSheet.followUpDueShort")
                  : L10n.t("workflow.runSheet.followUpInShort", handoff.remainingDurationLabel()),
                tone: handoff.isDue() ? .positive : .accent
              )
            }
            if let onOpenFollowUpWorkflow {
              Button {
                onOpenFollowUpWorkflow(handoff.targetWorkflowId, handoff.prefillValues)
              } label: {
                Text(followUpButtonTitle(for: handoff))
                  .font(.system(size: 10.5, weight: .medium))
                  .foregroundStyle(theme.semantic.accent.color)
              }
              .buttonStyle(.plain)
              .accessibilityIdentifier("workflow.runSheet.lastReceiptFollowUp")
            }
          }
          if let extUrl = receipt.externalUrl, let url = URL(string: extUrl) {
            Button {
              NSWorkspace.shared.open(url)
            } label: {
              Text(L10n.t("workflow.runSheet.openExternalReceipt"))
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(theme.semantic.accent.color)
            }
            .buttonStyle(.plain)
          }
          if let rel = TaskRelativeTimeFormatter.relativeLabel(for: ISO8601DateFormatter().string(from: receipt.recordedAt)) {
            Text(rel)
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.tertiary.color)
          }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
        .accessibilityIdentifier("workflow.runSheet.lastReceiptStrip")
      }

      HStack(spacing: 8) {
        Button(L10n.t("workflow.runSheet.delegateToBot")) {
          let summary = buildBotHandoffPrompt()
          dismiss()
          onContinueInBot(summary)
        }
        .buttonStyle(.forgeGhost)

        Spacer()

        Button(L10n.t("browser.tab.cancel")) { dismiss() }
          .buttonStyle(.forgeSecondary)

        Button(running ? L10n.t("workflow.runSheet.running") : L10n.t("workflow.runSheet.runNow")) {
          Task { await triggerExecute() }
        }
        .buttonStyle(.forgePrimary)
        .keyboardShortcut(.return, modifiers: .command)
        .disabled(running || !missingRequiredFields.isEmpty || (resultBanner?.requiresReconciliation == true))
        .help(
          resultBanner?.requiresReconciliation == true
            ? L10n.t("workflow.runSheet.reconcileBeforeRerunHelp")
            : (missingRequiredFields.isEmpty
              ? L10n.t("workflow.runSheet.triggerDirectly")
              : L10n.t("workflow.runSheet.fillRequiredFields", "\(missingRequiredFields.joined(separator: "、"))")))
      }
    }
    .padding(18)
    .frame(width: 520)
    .background(theme.surfaces.warmCanvas.color)
    .onAppear {
      savedPresets = WorkflowInputPresetStore.loadPresets(workflowId: workflow.workflowId)
      if draftValues.isEmpty && !workflow.inputContract.isEmpty {
        var merged = WorkflowInputPresetStore.loadLastUsed(workflowId: workflow.workflowId)
        for (k, v) in initialDraftValues {
          merged[k] = v
        }
        if !merged.isEmpty {
          draftValues = merged
        }
      }
      if initialDraftValues.isEmpty {
        availableInboundHandoff = WorkflowFollowUpHandoff.resolve(
          forTargetWorkflowId: workflow.workflowId
        )
      }
      if let pending = WorkflowRunReceiptStore.loadPendingReconcile(workflowId: workflow.workflowId) {
        latestReceipt = pending
        resultBanner = pending.toOutcome()
        lastExecutedInputsSummary = pending.inputsSummary
        restoredFromPendingReconcile = true
      } else {
        latestReceipt = WorkflowRunReceiptStore.loadLatest(workflowId: workflow.workflowId)
      }
    }
  }

  private var presetNameAlreadyExists: Bool {
    let trimmed = newPresetName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    return savedPresets.contains { $0.name.caseInsensitiveCompare(trimmed) == .orderedSame }
  }

  private func saveCurrentPreset() {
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

  private var presetMenuButton: some View {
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
  private func inputFieldRow(_ field: WorkflowConfigFieldSpec) -> some View {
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

  private func triggerExecute() async {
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

  private func followUpButtonTitle(for handoff: WorkflowFollowUpHandoff) -> String {
    if handoff.targetWorkflowId == "x.observe-post-metrics" {
      return L10n.t("workflow.runSheet.openObserveMetrics")
    }
    return L10n.t("workflow.runSheet.openReplyComment")
  }

  private func buildBotHandoffPrompt() -> String {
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
}
