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
            HStack(spacing: 4) {
              ForgeIcon(systemName: "plus", size: 10.5)
              Text(L10n.t("settings.specialists.add"))
                .font(.system(size: 11.5, weight: .medium))
            }
            .foregroundStyle(theme.ink.primary.color)
            .padding(.horizontal, 9)
            .frame(height: 26)
            .background(theme.surfaces.controlSecondary.color, in: Capsule())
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
        .accessibilityLabel(L10n.t("settings.specialists.syncHelp"))
        .accessibilityIdentifier("settings.bot.specialists.refresh")
      }

      if let errorMessage = store.errorMessage, !errorMessage.isEmpty {
        ForgeRecoverableErrorBanner(
          message: errorMessage,
          diagnosticDetail: store.errorDiagnostic,
          isLoading: store.isLoading,
          onRetry: { store.refresh() }
        )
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
          onSaveCreate: { draft in createSpecialist(draft) },
          onSaveEdit: { _, _, _, _, _, _ in },
          onDelete: nil
        )
      case .edit(let profile):
        RuntimeSpecialistEditorSheet(
          mode: .edit(profile),
          onSaveCreate: { _ in },
          onSaveEdit: { botId, name, role, instructions, lifecycle, autoRollback in
            updateSpecialist(
              botId: botId,
              name: name,
              roleSummary: role,
              systemInstructions: instructions,
              lifecycle: lifecycle,
              autoRollbackAfterFailures: autoRollback
            )
          },
          onDelete: { botId in deleteSpecialist(botId) }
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
        .accessibilityLabel(L10n.t("settings.specialists.editHelp"))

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
        .accessibilityLabel(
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
        .accessibilityLabel(
          specialist.locked
            ? L10n.t("settings.specialists.unlockHelp")
            : L10n.t("settings.specialists.lockHelp")
        )
      }
    }
  }

  private func createSpecialist(_ draft: RuntimeSpecialistDraft) {
    Task {
      let ok = await store.createSpecialistAsync(draft)
      if ok { editorContext = nil }
    }
  }

  private func updateSpecialist(
    botId: String,
    name: String,
    roleSummary: String,
    systemInstructions: String,
    lifecycle: RuntimeBotLifecycle,
    autoRollbackAfterFailures: Int
  ) {
    Task {
      let ok = await store.updateSpecialistAsync(
        botId: botId,
        name: name,
        roleSummary: roleSummary,
        systemInstructions: systemInstructions,
        lifecycle: lifecycle,
        autoRollbackAfterFailures: autoRollbackAfterFailures
      )
      if ok { editorContext = nil }
    }
  }

  private func deleteSpecialist(_ botId: String) {
    Task {
      let ok = await store.deleteSpecialistAsync(botId: botId)
      if ok { editorContext = nil }
    }
  }
}
