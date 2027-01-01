import AppKit
import SwiftUI

/// Native structured workflow execution sheet generated from `workflow.inputContract`.
/// Supports direct runtime invocation (`execute_workflow`) with structured `runId` receipt,
/// live run jump-to navigation, per-workflow input presets, and optional outcome-to-memory capture.
@MainActor
final class WorkflowRunSheetState: ObservableObject {
  @Published var draftValues: [String: WorkflowConfigValue] = [:]
  @Published var savedPresets: [WorkflowInputPreset] = []
  @Published var isSavingPreset = false
  @Published var newPresetName = ""
  @Published var running = false
  @Published var reconciling = false
  @Published var syncingFirstParty = false
  @Published var resultBanner: WorkflowExecutionOutcome?
  @Published var savedOutcomeToMemory = false
  @Published var lastExecutedInputsSummary: String?
  @Published var latestReceipt: WorkflowRunReceipt?
  @Published var restoredFromPendingReconcile = false
  @Published var showUnlockReconcileConfirm = false
  @Published var availableInboundHandoff: WorkflowFollowUpHandoff?
  @Published var countdownNow = Date()
}

struct WorkflowRunSheet: View {
  let workflow: WorkflowCatalogItem
  let onExecute: ([String: Any]) async -> WorkflowExecutionOutcome
  var onReconcile: ((_ runId: String) async -> WorkflowExecutionOutcome)? = nil
  let onContinueInBot: (String) -> Void
  var onOpenRun: ((_ runId: String) -> Void)? = nil
  var onSaveOutcomeToMemory:
    ((_ summary: String, _ runId: String?, _ inputsSummary: String?) async -> Bool)? = nil
  var onReceiptChanged: (() -> Void)? = nil
  var initialDraftValues: [String: WorkflowConfigValue] = [:]
  var availableWorkflowIds: Set<String>? = nil
  var onOpenFollowUpWorkflow:
    ((_ targetWorkflowId: String, _ prefill: [String: WorkflowConfigValue]) -> Void)? = nil
  var onSyncFirstPartyWorkflows: (() async -> Bool)? = nil

  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) var theme
  @StateObject var copyFeedback = ForgeCopyFeedbackController()
  @StateObject var uiState = WorkflowRunSheetState()
  @State private var savingOutcomeToMemory = false

  private var missingRequiredFields: [String] {
    workflow.inputContract.compactMap { field in
      guard field.required else { return nil }
      if field.type == "boolean" { return nil }
      let val = uiState.draftValues[field.key] ?? field.defaultValue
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
        .accessibilityLabel(L10n.t("workflow.runSheet.closeShortcut"))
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

      if uiState.isSavingPreset {
        VStack(alignment: .leading, spacing: 5) {
          HStack(spacing: 8) {
            TextField(
              L10n.t("workflow.runSheet.presetNamePlaceholder"), text: $uiState.newPresetName
            )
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
            .disabled(uiState.newPresetName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button(L10n.t("browser.tab.cancel")) {
              uiState.newPresetName = ""
              uiState.isSavingPreset = false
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

      if let handoff = uiState.availableInboundHandoff {
        HStack(spacing: 8) {
          ForgeIcon(.clock, size: 11.5)
            .foregroundStyle(
              handoff.isDue(now: uiState.countdownNow)
                ? theme.semantic.delivered.color : theme.semantic.accent.color
            )
          VStack(alignment: .leading, spacing: 1) {
            Text(
              handoff.dueAt != nil
                ? (handoff.isDue(now: uiState.countdownNow)
                  ? L10n.t("workflow.runSheet.followUpDueBanner")
                  : L10n.t(
                    "workflow.runSheet.followUpCountdownBanner",
                    handoff.remainingDurationLabel(now: uiState.countdownNow)))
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
              uiState.draftValues[k] = v
            }
            uiState.availableInboundHandoff = nil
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

      if let banner = uiState.resultBanner {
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
              if uiState.restoredFromPendingReconcile,
                let recordedAt = uiState.latestReceipt?.recordedAt,
                let rel = TaskRelativeTimeFormatter.relativeLabel(
                  for: ISO8601DateFormatter().string(from: recordedAt))
              {
                Text(L10n.t("workflow.runSheet.reconcileRestoredNotice", "\(rel)"))
                  .font(.system(size: 10.5))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .accessibilityIdentifier("workflow.runSheet.reconcileRestoredNotice")
              }
            }
          }

          externalReceiptRow(externalId: banner.externalId, externalUrl: banner.externalUrl)

          if banner.ok, !banner.requiresReconciliation,
            let onOpenFollowUpWorkflow,
            let receipt = uiState.latestReceipt,
            let handoff = activeFollowUpHandoff(for: receipt)
          {
            HStack(spacing: 6) {
              if handoff.dueAt != nil {
                ForgeMetaBadge(
                  text: handoff.isDue(now: uiState.countdownNow)
                    ? L10n.t("workflow.runSheet.followUpDueShort")
                    : L10n.t(
                      "workflow.runSheet.followUpInShort",
                      handoff.remainingDurationLabel(now: uiState.countdownNow)),
                  tone: handoff.isDue(now: uiState.countdownNow) ? .positive : .accent
                )
              }
              Spacer(minLength: 0)
              if isFollowUpTargetAvailable(handoff.targetWorkflowId) {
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
              } else {
                missingFollowUpTargetView(compact: false)
              }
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
                .accessibilityLabel(L10n.t("workflow.runSheet.copyRunId"))
                .help(
                  L10n.t(
                    copyFeedback.isCopied(runId)
                      ? "settings.workflowMemories.copiedRunId"
                      : "settings.workflowMemories.copyRunIdHelp"
                  )
                )
                .accessibilityLabel(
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
                if let runId = banner.runId, !runId.isEmpty, onReconcile != nil {
                  Button {
                    Task { await triggerReconcile(runId: runId) }
                  } label: {
                    HStack(spacing: 4) {
                      if uiState.reconciling {
                        ProgressView().controlSize(.mini).frame(width: 10, height: 10)
                      } else {
                        ForgeIcon(systemName: "arrow.clockwise", size: 10)
                      }
                      Text(L10n.t("workflow.runSheet.reconcileNow"))
                        .font(.system(size: 11, weight: .medium))
                    }
                  }
                  .buttonStyle(.forgePrimary(size: .sm))
                  .disabled(uiState.reconciling || uiState.running)
                  .help(L10n.t("workflow.runSheet.reconcileNowHelp"))
                  .accessibilityIdentifier("workflow.runSheet.reconcileNow")
                }

                Button {
                  uiState.showUnlockReconcileConfirm.toggle()
                } label: {
                  Text(L10n.t("workflow.runSheet.unlockReconcile"))
                    .font(.system(size: 11, weight: .medium))
                }
                .buttonStyle(.forgeGhost)
                .disabled(uiState.reconciling)
                .accessibilityIdentifier("workflow.runSheet.unlockReconcile")

                Button {
                  let prompt = WorkflowExecutionOutcome.reconcileBotPrompt(
                    workflowId: workflow.workflowId,
                    title: workflow.displayTitle,
                    runId: banner.runId,
                    status: banner.status,
                    inputsSummary: uiState.lastExecutedInputsSummary
                      ?? uiState.latestReceipt?.inputsSummary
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
                .buttonStyle(.forgeSecondary(size: .sm))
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
                    inputsSummary: uiState.lastExecutedInputsSummary
                      ?? uiState.latestReceipt?.inputsSummary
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
                      uiState.lastExecutedInputsSummary
                    )
                    savingOutcomeToMemory = false
                    if ok { uiState.savedOutcomeToMemory = true }
                  }
                } label: {
                  HStack(spacing: 4) {
                    if savingOutcomeToMemory {
                      ProgressView()
                        .controlSize(.mini)
                        .frame(width: 10, height: 10)
                    } else {
                      ForgeIcon(uiState.savedOutcomeToMemory ? .check : .bookOpen, size: 10)
                        .foregroundStyle(
                          uiState.savedOutcomeToMemory
                            ? theme.semantic.delivered.color
                            : theme.ink.secondary.color
                        )
                    }
                    Text(
                      L10n.t(
                        uiState.savedOutcomeToMemory
                          ? "workflow.runSheet.savedToMemory"
                          : "workflow.runSheet.saveToMemory"
                      )
                    )
                    .font(.system(size: 11, weight: .medium))
                  }
                }
                .buttonStyle(.forgeGhost)
                .disabled(savingOutcomeToMemory || uiState.savedOutcomeToMemory)
                .help(L10n.t("workflow.runSheet.saveToMemoryHelp"))
                .accessibilityIdentifier("workflow.runSheet.saveToMemory")
              }
            }
          }

          if banner.requiresReconciliation && uiState.showUnlockReconcileConfirm {
            HStack(spacing: 8) {
              Text(L10n.t("workflow.runSheet.unlockReconcileConfirmPrompt"))
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
              Spacer(minLength: 4)
              Button(L10n.t("workflow.runSheet.unlockReconcileConfirmButton")) {
                WorkflowRunReceiptStore.clearPendingReconcile(workflowId: workflow.workflowId)
                uiState.showUnlockReconcileConfirm = false
                uiState.restoredFromPendingReconcile = false
                uiState.resultBanner = nil
                uiState.latestReceipt = WorkflowRunReceiptStore.loadLatest(
                  workflowId: workflow.workflowId)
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

      if uiState.resultBanner == nil, let receipt = uiState.latestReceipt {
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
          if let handoff = activeFollowUpHandoff(for: receipt) {
            if handoff.dueAt != nil {
              ForgeMetaBadge(
                text: handoff.isDue(now: uiState.countdownNow)
                  ? L10n.t("workflow.runSheet.followUpDueShort")
                  : L10n.t(
                    "workflow.runSheet.followUpInShort",
                    handoff.remainingDurationLabel(now: uiState.countdownNow)),
                tone: handoff.isDue(now: uiState.countdownNow) ? .positive : .accent
              )
            }
            if let onOpenFollowUpWorkflow {
              if isFollowUpTargetAvailable(handoff.targetWorkflowId) {
                Button {
                  onOpenFollowUpWorkflow(handoff.targetWorkflowId, handoff.prefillValues)
                } label: {
                  Text(followUpButtonTitle(for: handoff))
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(theme.semantic.accent.color)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("workflow.runSheet.lastReceiptFollowUp")
              } else {
                missingFollowUpTargetView(compact: true)
              }
            }
          }
          if let validExtUrl = WorkflowExecutionOutcome.validatedHTTPURLString(receipt.externalUrl),
            let url = URL(string: validExtUrl)
          {
            Button {
              NSWorkspace.shared.open(url)
            } label: {
              Text(L10n.t("workflow.runSheet.openExternalReceipt"))
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(theme.semantic.accent.color)
            }
            .buttonStyle(.plain)
          }
          if let rel = TaskRelativeTimeFormatter.relativeLabel(
            for: ISO8601DateFormatter().string(from: receipt.recordedAt))
          {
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

        Button(
          uiState.running ? L10n.t("workflow.runSheet.running") : L10n.t("workflow.runSheet.runNow")
        ) {
          Task { await triggerExecute() }
        }
        .buttonStyle(.forgePrimary)
        .keyboardShortcut(.return, modifiers: .command)
        .disabled(
          uiState.running || !missingRequiredFields.isEmpty
            || (uiState.resultBanner?.requiresReconciliation == true)
        )
        .help(
          uiState.resultBanner?.requiresReconciliation == true
            ? L10n.t("workflow.runSheet.reconcileBeforeRerunHelp")
            : (missingRequiredFields.isEmpty
              ? L10n.t("workflow.runSheet.triggerDirectly")
              : L10n.t(
                "workflow.runSheet.fillRequiredFields",
                "\(missingRequiredFields.joined(separator: "、"))")))
      }
    }
    .padding(18)
    .frame(width: 520)
    .background(theme.surfaces.warmCanvas.color)
    .onAppear {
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
      if let pending = WorkflowRunReceiptStore.loadPendingReconcile(workflowId: workflow.workflowId)
      {
        uiState.latestReceipt = pending
        uiState.resultBanner = pending.toOutcome()
        uiState.lastExecutedInputsSummary = pending.inputsSummary
        uiState.restoredFromPendingReconcile = true
      } else {
        uiState.latestReceipt = WorkflowRunReceiptStore.loadLatest(workflowId: workflow.workflowId)
      }
    }
    .task(id: hasActiveCountdown) {
      guard hasActiveCountdown else { return }
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 60_000_000_000)
        guard !Task.isCancelled else { return }
        uiState.countdownNow = Date()
      }
    }
  }
}
