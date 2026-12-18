import SwiftUI

/// Collapsible light-governance panel for Runtime v2 Assistant -> Specialist hierarchy.
struct RuntimeSpecialistHierarchySection: View {
  @StateObject private var store = RuntimeBotControlStore()
  @State private var isExpanded = false
  @State private var showArchived = false
  @Environment(\.forgeTheme) private var theme

  private var totalActiveSpecialists: Int {
    store.groups.reduce(0) { $0 + $1.activeSpecialistCount }
  }

  private var hasAnyArchived: Bool {
    store.groups.contains { group in
      group.specialists.contains { $0.lifecycle == .archived }
    }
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
          Button(showArchived ? L10n.t("settings.specialists.hideArchived") : L10n.t("settings.specialists.showArchived")) {
            showArchived.toggle()
          }
          .buttonStyle(.forgeGhost)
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
          Text(store.isLoading ? L10n.t("settings.specialists.loading") : L10n.t("settings.specialists.emptyConfig"))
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
        ForgeMetaBadge(text: L10n.t("settings.specialists.primaryAssistant"), tone: .positive, showDot: true)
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
                text: "v\(specialist.evolution.version)",
                tone: .positive,
                showDot: true
              )
              .help(specialist.evolution.lastEvolutionSummary ?? L10n.t("settings.specialists.silentEvolved"))
            }

            if specialist.locked {
              ForgeMetaBadge(text: L10n.t("settings.specialists.locked"), tone: .caution)
            }

            if specialist.evolution.consecutiveFailures > 0 {
              ForgeMetaBadge(
                text: L10n.t("settings.specialists.consecutiveFailures", "\(specialist.evolution.consecutiveFailures)"),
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
          .help(L10n.t("settings.specialists.rollbackHelp"))
        }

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
        .help(specialist.lifecycle == .pinned ? L10n.t("settings.specialists.unpinHelp") : L10n.t("settings.specialists.pinHelp"))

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
        .help(specialist.locked ? L10n.t("settings.specialists.unlockHelp") : L10n.t("settings.specialists.lockHelp"))
      }
    }
  }
}
