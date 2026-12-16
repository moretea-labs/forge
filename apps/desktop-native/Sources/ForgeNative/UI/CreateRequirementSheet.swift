import SwiftUI

/// Modal sheet for creating a new canonical Forge task (Requirement).
/// Decoupled from Project: defaults to standalone ("无") in global scope,
/// and only pre-selects a project when initiated from a specific project scope.
struct CreateRequirementSheet: View {
  struct ProjectOption: Identifiable, Hashable {
    let id: String
    let label: String
    let repoId: String?
  }

  let projectOptions: [ProjectOption]
  let initialProjectId: String?
  let onDismiss: () -> Void
  let onSubmit:
    (
      _ projectId: String?,
      _ repoId: String?,
      _ title: String,
      _ outcome: String,
      _ criteria: [String],
      _ priority: String
    ) async -> String?

  @State private var selectedProjectId: String
  @State private var title = ""
  @State private var outcome = ""
  @State private var criteriaText = ""
  @State private var priority = "normal"
  @State private var showMoreOptions = false
  @State private var creating = false
  @State private var createError: String?
  @FocusState private var titleFocused: Bool
  @Environment(\.forgeTheme) private var theme

  private let priorities: [(id: String, label: String)] = [
    ("high", "高"),
    ("normal", "中"),
    ("low", "低"),
  ]

  init(
    projectOptions: [ProjectOption],
    initialProjectId: String?,
    onDismiss: @escaping () -> Void,
    onSubmit:
      @escaping (
        _ projectId: String?,
        _ repoId: String?,
        _ title: String,
        _ outcome: String,
        _ criteria: [String],
        _ priority: String
      ) async -> String?
  ) {
    self.projectOptions = projectOptions
    self.initialProjectId = initialProjectId
    self.onDismiss = onDismiss
    self.onSubmit = onSubmit
    let validInitial = initialProjectId.flatMap { pid in
      projectOptions.contains(where: { $0.id == pid }) ? pid : nil
    }
    self._selectedProjectId = State(initialValue: validInitial ?? "")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text("新建任务")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        Button("取消") { onDismiss() }
          .buttonStyle(.forgeGhost)
          .keyboardShortcut(.cancelAction)
      }

      VStack(alignment: .leading, spacing: 6) {
        Text("你想完成什么？")
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        TextField("例如：整理本周上线清单、重设计详情页布局、排查构建超时", text: $title)
          .textFieldStyle(.plain)
          .focused($titleFocused)
          .font(.system(size: 13.5))
          .padding(.horizontal, 10)
          .padding(.vertical, 8)
          .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
              .fill(theme.surfaces.input.color)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
              .stroke(theme.strokes.hairline.color, lineWidth: 0.75)
          )
      }

      HStack(spacing: 10) {
        Text("关联项目")
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        Picker("", selection: $selectedProjectId) {
          Text("无（独立任务）").tag("")
          if !projectOptions.isEmpty {
            Divider()
            ForEach(projectOptions) { option in
              Text(option.label).tag(option.id)
            }
          }
        }
        .labelsHidden()
        .frame(maxWidth: 260)
        Spacer()
      }

      Button {
        withAnimation(.easeOut(duration: 0.14)) { showMoreOptions.toggle() }
      } label: {
        HStack(spacing: 5) {
          ForgeIcon(showMoreOptions ? .chevronDown : .chevronRight, size: 11)
          Text("更多选项（目标说明、验收标准、优先级）")
            .font(.system(size: 12))
        }
        .foregroundStyle(theme.ink.secondary.color)
      }
      .buttonStyle(.plain)

      if showMoreOptions {
        VStack(alignment: .leading, spacing: 12) {
          VStack(alignment: .leading, spacing: 5) {
            Text("预期结果（可选，留空默认与标题一致）")
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            TextEditor(text: $outcome)
              .font(.system(size: 12.5))
              .frame(height: 68)
              .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                  .stroke(theme.strokes.hairline.color, lineWidth: 0.75)
              )
          }

          VStack(alignment: .leading, spacing: 5) {
            Text("验收标准（每行一条，可选）")
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            TextEditor(text: $criteriaText)
              .font(.system(size: 12))
              .frame(height: 60)
              .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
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
                    .foregroundStyle(
                      selected ? theme.ink.primary.color : theme.ink.secondary.color
                    )
                    .padding(.horizontal, 12)
                    .padding(.vertical, 4)
                    .background(
                      RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(selected ? theme.surfaces.sidebarSelection.color : Color.clear)
                    )
                }
                .buttonStyle(.plain)
              }
            }
            .padding(3)
            .background(
              RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(theme.surfaces.input.color)
            )
            Spacer()
          }
        }
      }

      if let createError, !createError.isEmpty {
        Text(createError)
          .font(.system(size: 12))
          .foregroundStyle(theme.semantic.decision.color)
      }

      HStack {
        Spacer()
        Button(creating ? "创建中…" : "创建任务") {
          submit()
        }
        .buttonStyle(.forgePrimary(size: .md))
        .keyboardShortcut(.return, modifiers: .command)
        .help("创建任务 (⌘↩)")
        .disabled(creating || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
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
    let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedOutcome = outcome.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedOutcome = trimmedOutcome.isEmpty ? trimmedTitle : trimmedOutcome
    let criteria =
      criteriaText
      .components(separatedBy: .newlines)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    let matchedProject = projectOptions.first(where: { $0.id == selectedProjectId })
    let projectId: String? = selectedProjectId.isEmpty ? nil : selectedProjectId
    let repoId: String? = matchedProject?.repoId
    let reqPriority = priority
    Task {
      let errorMsg = await onSubmit(
        projectId, repoId, trimmedTitle, resolvedOutcome, criteria, reqPriority)
      creating = false
      if let errorMsg {
        createError = errorMsg
      } else {
        onDismiss()
      }
    }
  }
}
