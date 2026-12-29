import SwiftUI

/// Compact promotion sheet turning a Cognitive Knowledge memory or verified
/// Runtime Workflow memory into a parameterized, schedulable Workflow Catalog item
/// while preserving bidirectional `originMemoryId` / `originRunId` lineage.
struct WorkflowPromotionSheet: View {
  let model: NativeWorkspace
  @State private var draft: WorkflowPromotionDraft
  let onPromoteInBot: (String) -> Void
  let onOpenExistingCanvas: ((String) -> Void)?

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
    onOpenExistingCanvas: ((String) -> Void)? = nil
  ) {
    self.model = model
    self._draft = State(initialValue: draft)
    self.onPromoteInBot = onPromoteInBot
    self.onOpenExistingCanvas = onOpenExistingCanvas
  }

  private var matchingCatalogItem: WorkflowCatalogItem? {
    let targetId = draft.workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !targetId.isEmpty else { return nil }
    return model.workflowCatalog.first {
      $0.workflowId.caseInsensitiveCompare(targetId) == .orderedSame
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 8) {
        ForgeIcon(.sparkles, size: 13)
          .foregroundStyle(theme.semantic.accent.color)
        Text(L10n.t("workflow.promotion.sheetTitle"))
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
      }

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

      HStack(spacing: 8) {
        if let existing = matchingCatalogItem {
          Button(L10n.t("workflow.promotion.openExistingCanvas")) {
            let wfId = existing.workflowId
            dismiss()
            if let onOpenExistingCanvas {
              onOpenExistingCanvas(wfId)
            } else {
              ForgeWindowRouter.shared.openWorkflowCanvas(workflowId: wfId)
            }
          }
          .buttonStyle(.forgeGhost)
        }

        Spacer()

        Button(L10n.t("browser.tab.cancel")) { dismiss() }
          .buttonStyle(.forgeSecondary)

        Button(
          matchingCatalogItem != nil
            ? L10n.t("workflow.promotion.confirmUpdateExisting")
            : L10n.t("workflow.promotion.confirmPromote")
        ) {
          let prompt = draft.buildBotPromotionPrompt()
          let targetWfId = draft.workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
          dismiss()
          onPromoteInBot(prompt)
          if !targetWfId.isEmpty, matchingCatalogItem != nil {
            ForgeWindowRouter.shared.openWorkflowCanvas(workflowId: targetWfId)
          }
        }
        .buttonStyle(.forgePrimary)
        .keyboardShortcut(.return, modifiers: .command)
        .disabled(
          draft.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || draft.workflowId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        )
      }
    }
    .padding(18)
    .frame(width: 510)
    .background(theme.surfaces.warmCanvas.color)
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
