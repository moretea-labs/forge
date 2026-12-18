import SwiftUI

/// Collapsible light-governance panel for Runtime v2 Assistant -> Specialist hierarchy.
struct RuntimeSpecialistHierarchySection: View {
  @StateObject private var store = RuntimeBotControlStore()
  @State private var isExpanded = false
  @State private var showArchived = false
  @State private var editorContext: SpecialistEditorContext?
  @Environment(\.forgeTheme) private var theme

  private enum SpecialistEditorContext: Identifiable {
    case create(parentBotId: String)
    case edit(RuntimeBotProfileSummary)

    var id: String {
      switch self {
      case .create(let parent): return "create:\(parent)"
      case .edit(let profile): return "edit:\(profile.botId)"
      }
    }
  }

  private var totalActiveSpecialists: Int {
    store.groups.reduce(0) { $0 + $1.activeSpecialistCount }
  }

  private var hasAnyArchived: Bool {
    store.groups.contains { group in
      group.specialists.contains { $0.lifecycle == .archived }
    }
  }

  private var defaultParentBotId: String {
    store.groups.first?.assistant.botId ?? "mocha"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 10) {
        Button {
          withAnimation(ForgeTheme.interactiveSpring) {
            isExpanded.toggle()
          }
        } label: {
          HStack(spacing: 6) {
            ForgeIcon(
              systemName: isExpanded ? "chevron.down" : "chevron.right",
              size: 10
            )
            .foregroundStyle(theme.ink.tertiary.color)
            .frame(width: 12)

            Text(L10n.t("settings.specialists.title"))
              .font(.system(size: 13.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)

            ForgeMetaBadge(text: "\(totalActiveSpecialists)", tone: .neutral)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("settings.bot.specialists.toggle")

        Spacer()

        if isExpanded && hasAnyArchived {
          Button(
            showArchived
              ? L10n.t("settings.specialists.hideArchived")
              : L10n.t("settings.specialists.showArchived")
          ) {
            showArchived.toggle()
          }
          .buttonStyle(.forgeGhost)
        }

        if isExpanded {
          Button {
            editorContext = .create(parentBotId: defaultParentBotId)
          } label: {
            ForgeIcon(systemName: "plus", size: 11.5)
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 26, height: 26)
              .forgeHoverFill(cornerRadius: 7)
          }
          .buttonStyle(.plain)
          .help(L10n.t("settings.specialists.addHelp"))
          .accessibilityIdentifier("settings.bot.specialists.add")
        }

        Button {
          store.refresh()
        } label: {
          ForgeIcon(systemName: "arrow.clockwise", size: 11.5)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 26, height: 26)
            .forgeHoverFill(cornerRadius: 7)
        }
        .buttonStyle(.plain)
        .help(L10n.t("settings.specialists.syncHelp"))
        .accessibilityIdentifier("settings.bot.specialists.refresh")
      }

      if let errorMessage = store.errorMessage {
        Text(errorMessage)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.failed.color)
      }

      if isExpanded {
        if store.groups.isEmpty {
          Text(
            store.isLoading
              ? L10n.t("settings.specialists.loading")
              : L10n.t("settings.specialists.emptyConfig")
          )
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.tertiary.color)
          .padding(.leading, 18)
        } else {
          VStack(alignment: .leading, spacing: 12) {
            ForEach(store.groups) { group in
              assistantGroupCard(group)
            }
          }
        }
      }
    }
    .onAppear {
      store.refresh()
    }
    .sheet(item: $editorContext) { context in
      switch context {
      case .create(let parentBotId):
        RuntimeSpecialistEditorSheet(
          mode: .create(parentBotId: parentBotId),
          onSaveCreate: { draft in
            Task {
              let ok = await store.createSpecialistAsync(draft)
              if ok { editorContext = nil }
            }
          },
          onSaveEdit: { _, _, _, _, _, _ in },
          onDelete: nil
        )
      case .edit(let profile):
        RuntimeSpecialistEditorSheet(
          mode: .edit(profile),
          onSaveCreate: { _ in },
          onSaveEdit: { botId, name, role, instructions, lifecycle, autoRollback in
            Task {
              let ok = await store.updateSpecialistAsync(
                botId: botId,
                name: name,
                roleSummary: role,
                systemInstructions: instructions,
                lifecycle: lifecycle,
                autoRollbackAfterFailures: autoRollback
              )
              if ok { editorContext = nil }
            }
          },
          onDelete: { botId in
            Task {
              let ok = await store.deleteSpecialistAsync(botId: botId)
              if ok { editorContext = nil }
            }
          }
        )
      }
    }
  }

  @ViewBuilder
  private func assistantGroupCard(_ group: RuntimeAssistantGroup) -> some View {
    let visibleSpecialists = group.specialists.filter {
      showArchived || $0.lifecycle != .archived
    }

    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Text(group.assistant.name)
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        ForgeMetaBadge(
          text: L10n.t("settings.specialists.primaryAssistant"),
          tone: .positive,
          showDot: true
        )
        ForgeMetaBadge(text: group.assistant.lifecycle.label, tone: .neutral)
        Spacer()
        Text(L10n.t("settings.specialists.activeCount", "\(group.activeSpecialistCount)"))
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.tertiary.color)
      }

      if visibleSpecialists.isEmpty {
        Text(L10n.t("settings.specialists.emptyActive"))
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
          .padding(.leading, 4)
      } else {
        ForgeListContainer {
          ForEach(Array(visibleSpecialists.enumerated()), id: \.element.id) { index, specialist in
            specialistRow(specialist, showDivider: index < visibleSpecialists.count - 1)
          }
        }
      }
    }
  }

  private func specialistRow(
    _ specialist: RuntimeBotProfileSummary,
    showDivider: Bool
  ) -> some View {
    ForgeListRow(showDivider: showDivider) {
      HStack(spacing: 10) {
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(specialist.name)
              .font(.system(size: 12.5, weight: .medium))
              .foregroundStyle(
                specialist.lifecycle == .archived
                  ? theme.ink.tertiary.color : theme.ink.primary.color
              )
              .lineLimit(1)

            ForgeMetaBadge(
              text: specialist.lifecycle.label,
              tone: specialist.lifecycle == .pinned ? .positive : .neutral
            )

            if specialist.evolution.hasSilentEvolution {
              ForgeMetaBadge(
                text: "r\(specialist.revision)",
                tone: .positive,
                showDot: true
              )
              .help(
                specialist.evolution.lastEvolutionSummary
                  ?? L10n.t("settings.specialists.silentEvolved")
              )
            }

            if specialist.evolution.uses > 0 {
              let pct = Int((specialist.evolution.passRate * 100).rounded())
              ForgeMetaBadge(
                text: L10n.t("settings.specialists.passRate", "\(pct)"),
                tone: pct >= 70 ? .neutral : .caution
              )
            }

            if specialist.locked {
              ForgeMetaBadge(text: L10n.t("settings.specialists.locked"), tone: .caution)
            }

            if specialist.evolution.consecutiveFailures > 0 {
              ForgeMetaBadge(
                text: L10n.t(
                  "settings.specialists.consecutiveFailures",
                  "\(specialist.evolution.consecutiveFailures)"
                ),
                tone: .caution
              )
            }
          }

          HStack(spacing: 6) {
            Text(specialist.botId)
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
            if !specialist.roleSummary.isEmpty {
              Text("· \(specialist.roleSummary)")
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.tertiary.color)
                .lineLimit(1)
            }
          }
        }

        Spacer(minLength: 8)

        if specialist.canRollback {
          Button {
            store.rollback(botId: specialist.botId)
          } label: {
            Text(L10n.t("settings.specialists.rollback"))
          }
          .buttonStyle(.forgeGhost)
          .disabled(store.isMutating)
          .help(L10n.t("settings.specialists.rollbackHelp"))
        }

        Button {
          editorContext = .edit(specialist)
        } label: {
          ForgeIcon(systemName: "pencil", size: 11.5)
            .foregroundStyle(theme.ink.tertiary.color)
            .frame(width: 26, height: 26)
            .forgeHoverFill(cornerRadius: 7)
        }
        .buttonStyle(.plain)
        .help(L10n.t("settings.specialists.editHelp"))

        Button {
          let next: RuntimeBotLifecycle =
            specialist.lifecycle == .pinned ? .reusable : .pinned
          store.setLifecycle(botId: specialist.botId, lifecycle: next)
        } label: {
          ForgeIcon(
            systemName: specialist.lifecycle == .pinned ? "pin.fill" : "pin",
            size: 11.5
          )
          .foregroundStyle(
            specialist.lifecycle == .pinned
              ? theme.ink.primary.color : theme.ink.tertiary.color
          )
          .frame(width: 26, height: 26)
          .forgeHoverFill(cornerRadius: 7)
        }
        .buttonStyle(.plain)
        .disabled(store.isMutating)
        .help(
          specialist.lifecycle == .pinned
            ? L10n.t("settings.specialists.unpinHelp")
            : L10n.t("settings.specialists.pinHelp")
        )

        Button {
          store.toggleLocked(botId: specialist.botId)
        } label: {
          ForgeIcon(
            systemName: specialist.locked ? "lock.fill" : "lock.open",
            size: 11.5
          )
          .foregroundStyle(
            specialist.locked ? theme.semantic.decision.color : theme.ink.tertiary.color
          )
          .frame(width: 26, height: 26)
          .forgeHoverFill(cornerRadius: 7)
        }
        .buttonStyle(.plain)
        .disabled(store.isMutating)
        .help(
          specialist.locked
            ? L10n.t("settings.specialists.unlockHelp")
            : L10n.t("settings.specialists.lockHelp")
        )
      }
    }
  }
}

private struct RuntimeSpecialistEditorSheet: View {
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
                .background(theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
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
              .background(theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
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
              .background(theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
          }

          VStack(alignment: .leading, spacing: 4) {
            Text(L10n.t("settings.specialists.editor.instructionsLabel"))
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            TextEditor(text: $systemInstructions)
              .font(.system(size: 12))
              .frame(minHeight: 100, maxHeight: 160)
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
        }
      }

      HStack(spacing: 10) {
        if !isCreate, let onDelete {
          if confirmDelete {
            Button(L10n.t("settings.specialists.editor.confirmDelete")) {
              onDelete(botId)
            }
            .buttonStyle(.forgeGhost)
            .foregroundStyle(theme.semantic.failed.color)
          } else {
            Button(L10n.t("settings.specialists.editor.delete")) {
              confirmDelete = true
            }
            .buttonStyle(.forgeGhost)
            .foregroundStyle(theme.semantic.failed.color)
          }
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
        .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (isCreate && botId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
      }
    }
    .padding(20)
    .frame(width: 480, height: 430)
  }
}
