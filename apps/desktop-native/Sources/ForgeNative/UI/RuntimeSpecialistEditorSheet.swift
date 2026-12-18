import SwiftUI

struct RuntimeSpecialistEditorSheet: View {
  enum Mode {
    case create(parentBotId: String)
    case edit(RuntimeBotProfileSummary)
  }

  let mode: Mode
  let onSaveCreate: (RuntimeSpecialistDraft) -> Void
  let onSaveEdit: (String, String, String, String, RuntimeBotLifecycle, Int) -> Void
  let onDelete: ((String) -> Void)?

  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme

  @State private var botId: String
  @State private var name: String
  @State private var roleSummary: String
  @State private var systemInstructions: String
  @State private var lifecycle: RuntimeBotLifecycle
  @State private var autoRollbackAfterFailures: Int
  @State private var confirmDelete = false

  private var isCreate: Bool {
    if case .create = mode { return true }
    return false
  }

  private var parentBotId: String {
    switch mode {
    case .create(let parent): return parent
    case .edit(let profile): return profile.parentBotId ?? "mocha"
    }
  }

  init(
    mode: Mode,
    onSaveCreate: @escaping (RuntimeSpecialistDraft) -> Void,
    onSaveEdit: @escaping (String, String, String, String, RuntimeBotLifecycle, Int) -> Void,
    onDelete: ((String) -> Void)?
  ) {
    self.mode = mode
    self.onSaveCreate = onSaveCreate
    self.onSaveEdit = onSaveEdit
    self.onDelete = onDelete
    switch mode {
    case .create:
      _botId = State(initialValue: "")
      _name = State(initialValue: "")
      _roleSummary = State(initialValue: "")
      _systemInstructions = State(initialValue: "")
      _lifecycle = State(initialValue: .reusable)
      _autoRollbackAfterFailures = State(initialValue: 2)
    case .edit(let profile):
      _botId = State(initialValue: profile.botId)
      _name = State(initialValue: profile.name)
      _roleSummary = State(initialValue: profile.roleSummary)
      _systemInstructions = State(initialValue: profile.systemInstructions)
      _lifecycle = State(initialValue: profile.lifecycle)
      _autoRollbackAfterFailures = State(
        initialValue: profile.evolution.policy?.autoRollbackAfterFailures ?? 2
      )
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text(
          isCreate
            ? L10n.t("settings.specialists.editor.createTitle")
            : L10n.t("settings.specialists.editor.editTitle", name)
        )
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
        Spacer()
      }

      ForgeScrollView {
        VStack(alignment: .leading, spacing: 12) {
          if isCreate {
            VStack(alignment: .leading, spacing: 4) {
              Text(L10n.t("settings.specialists.editor.idLabel"))
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
              TextField(L10n.t("settings.specialists.editor.idPlaceholder"), text: $botId)
                .textFieldStyle(.plain)
                .font(.system(size: 12.5, design: .monospaced))
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(
                  theme.surfaces.input.color,
                  in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
                .overlay(
                  RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
                )
            }
          }

          VStack(alignment: .leading, spacing: 4) {
            Text(L10n.t("settings.specialists.editor.nameLabel"))
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            TextField(L10n.t("settings.specialists.editor.namePlaceholder"), text: $name)
              .textFieldStyle(.plain)
              .font(.system(size: 12.5))
              .padding(.horizontal, 10)
              .padding(.vertical, 7)
              .background(
                theme.surfaces.input.color,
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                  .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
              )
          }

          VStack(alignment: .leading, spacing: 4) {
            Text(L10n.t("settings.specialists.editor.roleLabel"))
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            TextField(L10n.t("settings.specialists.editor.rolePlaceholder"), text: $roleSummary)
              .textFieldStyle(.plain)
              .font(.system(size: 12.5))
              .padding(.horizontal, 10)
              .padding(.vertical, 7)
              .background(
                theme.surfaces.input.color,
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                  .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
              )
          }

          VStack(alignment: .leading, spacing: 4) {
            Text(L10n.t("settings.specialists.editor.instructionsLabel"))
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            TextEditor(text: $systemInstructions)
              .font(.system(size: 12))
              .frame(minHeight: 150, maxHeight: 195)
              .padding(6)
              .background(Color.primary.opacity(0.04))
              .clipShape(RoundedRectangle(cornerRadius: 8))
          }

          HStack(spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
              Text(L10n.t("settings.specialists.editor.lifecycleLabel"))
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
              Picker("", selection: $lifecycle) {
                ForEach(RuntimeBotLifecycle.allCases, id: \.self) { item in
                  Text(item.label).tag(item)
                }
              }
              .labelsHidden()
              .frame(width: 140)
            }

            VStack(alignment: .leading, spacing: 4) {
              Text(L10n.t("settings.specialists.editor.autoRollbackLabel"))
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
              Stepper(value: $autoRollbackAfterFailures, in: 0...10) {
                Text("\(autoRollbackAfterFailures)")
                  .font(.system(size: 12.5, design: .monospaced))
              }
            }
          }
          .padding(.bottom, 4)
        }
      }

      HStack(spacing: 10) {
        if !isCreate, let onDelete {
          Button {
            if confirmDelete {
              onDelete(botId)
            } else {
              confirmDelete = true
            }
          } label: {
            Text(
              confirmDelete
                ? L10n.t("settings.specialists.editor.confirmDelete")
                : L10n.t("settings.specialists.editor.delete")
            )
            .font(.system(size: 12.5, weight: confirmDelete ? .semibold : .medium))
            .foregroundStyle(theme.semantic.failed.color)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
              confirmDelete ? theme.semantic.failed.color.opacity(0.12) : .clear,
              in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
          }
          .buttonStyle(.plain)
          .forgeHoverFill(cornerRadius: 7)
        }

        Spacer()

        Button(L10n.t("settings.specialists.editor.cancel")) {
          dismiss()
        }
        .buttonStyle(.forgeGhost)

        Button(
          isCreate
            ? L10n.t("settings.specialists.editor.create")
            : L10n.t("settings.specialists.editor.save")
        ) {
          if isCreate {
            onSaveCreate(
              RuntimeSpecialistDraft(
                botId: botId,
                name: name,
                parentBotId: parentBotId,
                roleSummary: roleSummary,
                systemInstructions: systemInstructions,
                lifecycle: lifecycle,
                autoRollbackAfterFailures: autoRollbackAfterFailures
              )
            )
          } else {
            onSaveEdit(
              botId,
              name,
              roleSummary,
              systemInstructions,
              lifecycle,
              autoRollbackAfterFailures
            )
          }
        }
        .buttonStyle(.forgePrimary)
        .disabled(
          name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || (isCreate && botId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        )
      }
    }
    .padding(20)
    .frame(width: 560, height: 560)
  }
}
