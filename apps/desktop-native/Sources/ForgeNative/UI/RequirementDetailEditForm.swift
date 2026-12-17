import SwiftUI

struct RequirementDetailEditForm: View {
  @Binding var editTitle: String
  @Binding var editOutcome: String
  @Binding var editCriteriaText: String
  @Binding var editRemainingText: String
  @Binding var editPriority: String

  @Environment(\.forgeTheme) private var theme

  private let priorities: [(id: String, label: String)] = [
    ("high", "高"),
    ("normal", "中"),
    ("low", "低"),
  ]

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      fieldBlock("需求标题") {
        TextField("需求标题", text: $editTitle)
          .textFieldStyle(.plain)
          .font(.system(size: 13))
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
          .background(RoundedRectangle(cornerRadius: 7).fill(theme.surfaces.input.color))
          .overlay(
            RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      }

      fieldBlock("预期结果 (Outcome)") {
        TextEditor(text: $editOutcome)
          .font(.system(size: 12.5))
          .frame(height: 70)
          .overlay(
            RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      }

      fieldBlock("验收标准（每行一条）") {
        TextEditor(text: $editCriteriaText)
          .font(.system(size: 12))
          .frame(height: 64)
          .overlay(
            RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      }

      fieldBlock("剩余工作（每行一条，完成前需清空）") {
        TextEditor(text: $editRemainingText)
          .font(.system(size: 12))
          .frame(height: 54)
          .overlay(
            RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      }

      HStack(spacing: 10) {
        Text("优先级")
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        HStack(spacing: 4) {
          ForEach(priorities, id: \.id) { entry in
            let selected = editPriority == entry.id
            Button {
              editPriority = entry.id
            } label: {
              Text(entry.label)
                .font(.system(size: 12, weight: selected ? .semibold : .regular))
                .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
                .padding(.horizontal, 12)
                .padding(.vertical, 4)
                .background(
                  RoundedRectangle(cornerRadius: 6)
                    .fill(selected ? theme.surfaces.sidebarSelection.color : Color.clear)
                )
            }
            .buttonStyle(.plain)
          }
        }
        .padding(3)
        .background(RoundedRectangle(cornerRadius: 8).fill(theme.surfaces.input.color))
        Spacer()
      }
    }
  }

  private func fieldBlock<Content: View>(_ title: String, @ViewBuilder content: () -> Content)
    -> some View
  {
    VStack(alignment: .leading, spacing: 4) {
      Text(title)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
      content()
    }
  }
}

struct RequirementCompleteEvidenceBox: View {
  let hasRemaining: Bool
  let saving: Bool
  @Binding var evidenceInput: String
  @Binding var confirmClearRemaining: Bool
  let onCancel: () -> Void
  let onConfirm: () -> Void

  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let canConfirm =
      !saving
      && !evidenceInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && (!hasRemaining || confirmClearRemaining)
    return VStack(alignment: .leading, spacing: 8) {
      Text("标记完成 — 验收证据（每行一条，如 commit 或测试结果）")
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
      TextEditor(text: $evidenceInput)
        .font(.system(size: 12, design: .monospaced))
        .frame(height: 56)
        .overlay(
          RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      if hasRemaining {
        Button {
          confirmClearRemaining.toggle()
        } label: {
          HStack(spacing: 6) {
            ForgeIcon(confirmClearRemaining ? .checkCircle : .circle, size: 13)
              .foregroundStyle(
                confirmClearRemaining
                  ? theme.semantic.accent.color
                  : theme.semantic.decision.color
              )
            Text("确认当前剩余工作均已处理，允许清空剩余工作并完成任务")
              .font(.system(size: 11.5))
              .foregroundStyle(theme.semantic.decision.color)
          }
        }
        .buttonStyle(.plain)
      }
      HStack {
        Spacer()
        Button("取消", action: onCancel)
          .buttonStyle(.forgeGhost)
        Button(saving ? "提交中…" : "确认完成", action: onConfirm)
          .buttonStyle(.forgePrimary)
          .disabled(!canConfirm)
      }
    }
    .padding(12)
    .background(RoundedRectangle(cornerRadius: 10).fill(theme.surfaces.controlSecondary.color))
  }
}
