import SwiftUI

/// Modal sheet for creating a new canonical Forge requirement from the Requirements workspace.
struct CreateRequirementSheet: View {
  let projects: [ForgeProject]
  let initialRepoId: String
  let onDismiss: () -> Void
  let onSubmit: (_ repoId: String, _ title: String, _ outcome: String, _ criteria: [String], _ priority: String) async -> String?

  @State private var targetRepoId: String
  @State private var title = ""
  @State private var outcome = ""
  @State private var criteriaText = ""
  @State private var priority = "medium"
  @State private var creating = false
  @State private var createError: String?
  @FocusState private var titleFocused: Bool
  @Environment(\.forgeTheme) private var theme

  private let priorities: [(id: String, label: String)] = [
    ("high", "高"),
    ("medium", "中"),
    ("low", "低"),
  ]

  init(
    projects: [ForgeProject],
    initialRepoId: String,
    onDismiss: @escaping () -> Void,
    onSubmit: @escaping (_ repoId: String, _ title: String, _ outcome: String, _ criteria: [String], _ priority: String) async -> String?
  ) {
    self.projects = projects
    self.initialRepoId = initialRepoId
    self.onDismiss = onDismiss
    self.onSubmit = onSubmit
    let resolvedRepoId = initialRepoId.isEmpty ? (projects.first?.repoId ?? "") : initialRepoId
    self._targetRepoId = State(initialValue: resolvedRepoId)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text("新建需求")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        Button("取消") { onDismiss() }
          .buttonStyle(.forgeGhost)
          .keyboardShortcut(.cancelAction)
      }

      if !projects.isEmpty {
        HStack {
          Text("所属项目")
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
          Picker("", selection: $targetRepoId) {
            ForEach(projects) { project in
              Text(project.displayName).tag(project.repoId)
            }
          }
          .labelsHidden()
          .frame(maxWidth: 260)
          Spacer()
        }
      }

      VStack(alignment: .leading, spacing: 5) {
        Text("需求标题")
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        TextField("简明描述要交付的目标", text: $title)
          .textFieldStyle(.plain)
          .focused($titleFocused)
          .font(.system(size: 13))
          .padding(.horizontal, 10)
          .padding(.vertical, 7)
          .background(
            RoundedRectangle(cornerRadius: 7)
              .fill(theme.surfaces.input.color)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 7)
              .stroke(theme.strokes.hairline.color, lineWidth: 0.75)
          )
      }

      VStack(alignment: .leading, spacing: 5) {
        Text("预期结果 (Outcome)")
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        TextEditor(text: $outcome)
          .font(.system(size: 12.5))
          .frame(height: 76)
          .overlay(
            RoundedRectangle(cornerRadius: 7)
              .stroke(theme.strokes.hairline.color, lineWidth: 0.75)
          )
      }

      VStack(alignment: .leading, spacing: 5) {
        Text("验收标准（每行一条，可选）")
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        TextEditor(text: $criteriaText)
          .font(.system(size: 12))
          .frame(height: 64)
          .overlay(
            RoundedRectangle(cornerRadius: 7)
              .stroke(theme.strokes.hairline.color, lineWidth: 0.75)
          )
      }

      HStack(spacing: 10) {
        Text("优先级")
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        HStack(spacing: 4) {
          ForEach(priorities, id: \.id) { item in
            let selected = priority == item.id
            Button {
              priority = item.id
            } label: {
              Text(item.label)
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
        .background(
          RoundedRectangle(cornerRadius: 8)
            .fill(theme.surfaces.input.color)
        )
        Spacer()
      }

      if let createError, !createError.isEmpty {
        Text(createError)
          .font(.system(size: 12))
          .foregroundStyle(theme.semantic.decision.color)
      }

      HStack {
        Spacer()
        Button(creating ? "创建中…" : "创建需求") {
          submit()
        }
        .buttonStyle(.forgePrimary)
        .keyboardShortcut(.return, modifiers: .command)
        .help("创建需求 (⌘↩)")
        .disabled(
          creating
            || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || outcome.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        )
      }
    }
    .padding(22)
    .frame(width: 480)
    .onAppear {
      titleFocused = true
    }
  }

  private func submit() {
    creating = true
    createError = nil
    let repoId = targetRepoId
    let reqTitle = title
    let reqOutcome = outcome
    let criteria = criteriaText
      .components(separatedBy: .newlines)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    let reqPriority = priority
    Task {
      let errorMsg = await onSubmit(repoId, reqTitle, reqOutcome, criteria, reqPriority)
      creating = false
      if let errorMsg {
        createError = errorMsg
      } else {
        onDismiss()
      }
    }
  }
}
