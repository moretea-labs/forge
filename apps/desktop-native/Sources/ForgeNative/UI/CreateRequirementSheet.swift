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
  static let maxAcceptanceCriteriaCount = 50
  static let maxAcceptanceCriteriaLength = 500

  let onSubmit:
    (
      _ projectId: String?,
      _ repoId: String?,
      _ title: String,
      _ outcome: String,
      _ criteria: [String],
      _ priority: String,
      _ requirementId: String
    ) async -> String?

  @State private var selectedProjectId: String
  @State private var title = ""
  @State private var outcome = ""
  @State private var criteriaText = ""
  @State private var priority = "normal"
  @State private var showMoreOptions = false
  @State private var creating = false
  @State private var createError: String?
  @State private var pendingRequirementId = NativeWorkspace.semanticRecordId(prefix: "REQ")
  @FocusState private var titleFocused: Bool
  @Environment(\.forgeTheme) private var theme

  private var priorities: [(id: String, label: String)] {
    [
      ("urgent", L10n.t("createRequirement.priorityUrgent")),
      ("high", L10n.t("createRequirement.priorityHigh")),
      ("normal", L10n.t("createRequirement.priorityMedium")),
      ("low", L10n.t("createRequirement.priorityLow")),
    ]
  }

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
        _ priority: String,
        _ requirementId: String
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
        Text(L10n.t("createRequirement.sheetTitle"))
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        Button(L10n.t("browser.tab.cancel")) { onDismiss() }
          .buttonStyle(.forgeGhost)
          .keyboardShortcut(.cancelAction)
          .disabled(creating)
      }

      VStack(alignment: .leading, spacing: 6) {
        Text(L10n.t("createRequirement.titlePrompt"))
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        TextField(L10n.t("createRequirement.titleExample"), text: $title)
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
        Text(L10n.t("createRequirement.linkedProject"))
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        Picker("", selection: $selectedProjectId) {
          Text(L10n.t("createRequirement.noProject")).tag("")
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
          Text(L10n.t("createRequirement.moreOptions"))
            .font(.system(size: 12))
        }
        .foregroundStyle(theme.ink.secondary.color)
      }
      .buttonStyle(.plain)

      if showMoreOptions {
        VStack(alignment: .leading, spacing: 12) {
          VStack(alignment: .leading, spacing: 5) {
            Text(L10n.t("createRequirement.expectedOutcomePlaceholder"))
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
            Text(L10n.t("createRequirement.acceptanceCriteriaPlaceholder"))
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
            Text(L10n.t("createRequirement.priorityLabel"))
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
        Button(
          creating ? L10n.t("createRequirement.creating") : L10n.t("createRequirement.createTask")
        ) {
          submit()
        }
        .buttonStyle(.forgePrimary(size: .md))
        .keyboardShortcut(.return, modifiers: .command)
        .help(L10n.t("createRequirement.createTaskShortcut"))
        .disabled(creating || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }
    .padding(22)
    .frame(width: 480)
    .interactiveDismissDisabled(creating)
    .onAppear {
      titleFocused = true
    }
  }

  static func validateCriteria(_ criteria: [String]) -> String? {
    if criteria.count > maxAcceptanceCriteriaCount {
      return L10n.t("createRequirement.criteriaTooMany", "\(criteria.count)")
    }
    if let idx = criteria.firstIndex(where: { $0.utf8.count > maxAcceptanceCriteriaLength }) {
      return L10n.t("createRequirement.criteriaLineTooLong", "\(idx + 1)")
    }
    return nil
  }

  private func submit() {
    let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedOutcome = outcome.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedOutcome = trimmedOutcome.isEmpty ? trimmedTitle : trimmedOutcome
    let criteria =
      criteriaText
      .components(separatedBy: .newlines)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    if let validationError = Self.validateCriteria(criteria) {
      createError = validationError
      return
    }
    creating = true
    createError = nil
    let matchedProject = projectOptions.first(where: { $0.id == selectedProjectId })
    let projectId: String? = selectedProjectId.isEmpty ? nil : selectedProjectId
    let repoId: String? = matchedProject?.repoId
    let reqPriority = priority
    let reqId = pendingRequirementId
    Task {
      let errorMsg = await onSubmit(
        projectId, repoId, trimmedTitle, resolvedOutcome, criteria, reqPriority, reqId)
      creating = false
      if let errorMsg {
        createError = ForgeBridgeErrorLocalizer.presentableNotice(errorMsg).message
      } else {
        onDismiss()
      }
    }
  }
}
