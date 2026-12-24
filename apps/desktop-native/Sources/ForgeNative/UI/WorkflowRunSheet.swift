import SwiftUI

/// Native structured workflow execution sheet generated from `workflow.inputContract`.
/// Supports direct runtime invocation (`execute_workflow`) with inline receipt display,
/// plus optional handoff to Bot for assisted parameter resolution.
struct WorkflowRunSheet: View {
  let workflow: WorkflowCatalogItem
  let onExecute: ([String: Any]) async -> (ok: Bool, summary: String)
  let onContinueInBot: (String) -> Void

  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme
  @State private var draftValues: [String: WorkflowConfigValue] = [:]
  @State private var running = false
  @State private var resultBanner: (ok: Bool, text: String)?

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

      if let desc = workflow.description, !desc.isEmpty {
        Text(desc)
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)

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
        HStack(spacing: 8) {
          ForgeIcon(banner.ok ? .checkCircle : .alertTriangle, size: 13)
            .foregroundStyle(
              banner.ok ? theme.semantic.delivered.color : theme.semantic.decision.color)
          Text(
            banner.ok
              ? banner.text
              : ForgeBridgeErrorLocalizer.presentableNotice(banner.text).message
          )
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.primary.color)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
          Spacer()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 10, style: .continuous))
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
        .disabled(running || !missingRequiredFields.isEmpty)
        .help(
          missingRequiredFields.isEmpty
            ? L10n.t("workflow.runSheet.triggerDirectly") : L10n.t("workflow.runSheet.fillRequiredFields", "\(missingRequiredFields.joined(separator: "、"))"))
      }
    }
    .padding(18)
    .frame(width: 520)
    .background(theme.surfaces.warmCanvas.color)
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
    defer { running = false }

    var inputs: [String: Any] = [:]
    for field in workflow.inputContract {
      let resolvedVal = draftValues[field.key] ?? field.defaultValue
      if field.type == "boolean" {
        inputs[field.key] = resolvedVal?.boolValue ?? false
        continue
      }
      guard let val = resolvedVal else { continue }
      let rawStr = val.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
      if rawStr.isEmpty && !field.required { continue }
      if let converted = val.toAny(forType: field.type) {
        inputs[field.key] = converted
      } else {
        resultBanner = (false, L10n.t("workflow.runSheet.invalidFieldFormat", "\(field.title)", "\(field.type)"))
        return
      }
    }

    let outcome = await onExecute(inputs)
    resultBanner = (outcome.ok, outcome.summary)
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
