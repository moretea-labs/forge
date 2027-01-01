import SwiftUI

/// Native sheet for creating or editing a structured `workflow.invoke` schedule.
struct ProjectScheduleEditorSheet: View {
  let repoId: String
  let existingSchedule: ProjectScheduleDetail?
  let presetWorkflowId: String?
  let presetProjectId: String?
  let onSave: (
    _ name: String,
    _ workflowId: String,
    _ projectId: String?,
    _ triggerType: String,
    _ everyMinutes: Int?,
    _ cronExpression: String?,
    _ enabled: Bool
  ) async -> String?

  @State private var name: String
  @State private var workflowId: String
  @State private var triggerType: String
  @State private var everyMinutesText: String
  @State private var cronExpression: String
  @State private var enabled: Bool
  @State private var isSaving = false
  @State private var errorMessage: String?

  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme

  init(
    repoId: String,
    existingSchedule: ProjectScheduleDetail? = nil,
    presetWorkflowId: String? = nil,
    presetProjectId: String? = nil,
    onSave: @escaping (
      _ name: String,
      _ workflowId: String,
      _ projectId: String?,
      _ triggerType: String,
      _ everyMinutes: Int?,
      _ cronExpression: String?,
      _ enabled: Bool
    ) async -> String?
  ) {
    self.repoId = repoId
    self.existingSchedule = existingSchedule
    self.presetWorkflowId = presetWorkflowId
    self.presetProjectId = presetProjectId
    self.onSave = onSave
    let initialWf = existingSchedule?.workflowId ?? presetWorkflowId ?? ""
    _name = State(initialValue: existingSchedule?.name ?? (initialWf.isEmpty ? "" : "Workflow: \(initialWf)"))
    _workflowId = State(initialValue: initialWf)
    _triggerType = State(initialValue: existingSchedule?.triggerType ?? "interval")
    _everyMinutesText = State(initialValue: String(existingSchedule?.everyMinutes ?? 60))
    _cronExpression = State(initialValue: existingSchedule?.cronExpression ?? "0 9 * * *")
    _enabled = State(initialValue: existingSchedule?.enabled ?? true)
  }

  static let editableTriggerTypes = ["interval", "cron", "manual"]

  static func canSaveSchedule(
    isWorkflowSchedule: Bool,
    workflowId: String,
    triggerType: String,
    everyMinutesText: String,
    cronExpression: String,
    isSaving: Bool
  ) -> Bool {
    if isSaving { return false }
    if isWorkflowSchedule && workflowId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return false
    }
    if triggerType == "interval" {
      return (Int(everyMinutesText.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0) > 0
    }
    if triggerType == "cron" {
      return !cronExpression.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    return true
  }

  private var isWorkflowSchedule: Bool {
    existingSchedule == nil || existingSchedule?.operation == "workflow.invoke"
  }

  private var canSave: Bool {
    Self.canSaveSchedule(
      isWorkflowSchedule: isWorkflowSchedule,
      workflowId: workflowId,
      triggerType: triggerType,
      everyMinutesText: everyMinutesText,
      cronExpression: cronExpression,
      isSaving: isSaving
    )
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 8) {
        ForgeIcon(.clock, size: 13)
          .foregroundStyle(theme.semantic.accent.color)
        Text(
          existingSchedule == nil
            ? L10n.t("schedule.editor.createTitle")
            : L10n.t("schedule.editor.editTitle")
        )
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
        .help(L10n.t("common.close"))
        .accessibilityLabel(L10n.t("common.close"))
        .keyboardShortcut(.cancelAction)
      }

      Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)

      VStack(alignment: .leading, spacing: 11) {
        labeledField(L10n.t("schedule.editor.nameLabel")) {
          TextField(L10n.t("schedule.editor.namePlaceholder"), text: $name)
            .textFieldStyle(.plain)
            .font(.system(size: 12.5))
            .padding(.horizontal, 10)
            .frame(height: 30)
            .background(theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
        }

        if isWorkflowSchedule {
          labeledField(L10n.t("schedule.editor.workflowIdLabel")) {
            TextField("memory.my-workflow", text: $workflowId)
              .textFieldStyle(.plain)
              .font(.system(size: 12, design: .monospaced))
              .padding(.horizontal, 10)
              .frame(height: 30)
              .background(theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
              .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
          }
        } else if let operation = existingSchedule?.operation, !operation.isEmpty {
          labeledField(L10n.t("activitySchedules.inspector.operation")) {
            Text(operation)
              .font(.system(size: 12, design: .monospaced))
              .foregroundStyle(theme.ink.secondary.color)
              .padding(.horizontal, 10)
              .frame(maxWidth: .infinity, minHeight: 30, alignment: .leading)
              .background(theme.surfaces.input.color.opacity(0.6), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
              .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
          }
        }

        labeledField(L10n.t("schedule.editor.triggerLabel")) {
          ForgeSegmentedControl(
            options: ["interval", "cron", "manual"],
            selection: $triggerType,
            title: { option in
              switch option {
              case "interval": L10n.t("automation.schedule.trigger.interval")
              case "cron": "Cron"
              default: L10n.t("automation.schedule.trigger.manual")
              }
            }
          )
        }

        if triggerType == "interval" {
          labeledField(L10n.t("schedule.editor.everyMinutesLabel")) {
            TextField("60", text: $everyMinutesText)
              .textFieldStyle(.plain)
              .font(.system(size: 12, design: .monospaced))
              .padding(.horizontal, 10)
              .frame(height: 30)
              .background(theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
              .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
          }
        } else if triggerType == "cron" {
          labeledField(L10n.t("schedule.editor.cronLabel")) {
            TextField("0 9 * * *", text: $cronExpression)
              .textFieldStyle(.plain)
              .font(.system(size: 12, design: .monospaced))
              .padding(.horizontal, 10)
              .frame(height: 30)
              .background(theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
              .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
          }
        }

        Toggle(L10n.t("activitySchedules.enable"), isOn: $enabled)
          .toggleStyle(.switch)
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.secondary.color)
      }

      if let errorMessage, !errorMessage.isEmpty {
        Text(errorMessage)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      HStack(spacing: 8) {
        Spacer()
        Button(L10n.t("browser.tab.cancel")) { dismiss() }
          .buttonStyle(.forgeSecondary)
          .disabled(isSaving)
        Button(
          isSaving
            ? L10n.t("common.saving")
            : L10n.t("schedule.editor.save")
        ) {
          save()
        }
        .buttonStyle(.forgePrimary)
        .keyboardShortcut(.return, modifiers: .command)
        .disabled(!canSave)
      }
    }
    .padding(18)
    .frame(width: 440)
    .background(theme.surfaces.warmCanvas.color)
  }

  private func labeledField<Content: View>(
    _ label: String,
    @ViewBuilder content: () -> Content
  ) -> some View {
    VStack(alignment: .leading, spacing: 5) {
      Text(label)
        .font(.system(size: 11.5, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
      content()
    }
  }

  private func save() {
    isSaving = true
    errorMessage = nil
    let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanWf = isWorkflowSchedule ? workflowId.trimmingCharacters(in: .whitespacesAndNewlines) : ""
    let effectiveTriggerType = Self.editableTriggerTypes.contains(triggerType) ? triggerType : ""
    let mins = effectiveTriggerType == "interval" ? Int(everyMinutesText.trimmingCharacters(in: .whitespacesAndNewlines)) : nil
    let cron = effectiveTriggerType == "cron" ? cronExpression.trimmingCharacters(in: .whitespacesAndNewlines) : nil
    let proj = isWorkflowSchedule ? (existingSchedule?.projectId ?? presetProjectId) : nil
    Task {
      let err = await onSave(cleanName, cleanWf, proj, effectiveTriggerType, mins, cron, enabled)
      await MainActor.run {
        isSaving = false
        if let err, !err.isEmpty {
          errorMessage = err
        } else {
          dismiss()
        }
      }
    }
  }
}
