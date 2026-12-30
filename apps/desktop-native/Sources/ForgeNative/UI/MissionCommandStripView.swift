import ForgeBrowserHost
import SwiftUI

/// Differentiated Mission Command Center landing strip rendered above the hero & composer.
/// Immediately surfaces Forge's multi-Bot autonomous team, live browser/desktop takeover state,
/// active goals count, and Flywheel automation jump without adding SaaS card walls.
struct MissionCommandStripView: View {
  let bots: [ForgeBotProfile]
  let selectedBotId: String
  let runningBotIds: Set<String>
  let pendingDecisionCountByBot: [String: Int]
  let activeGoalsCount: Int
  let onSelectBot: (String) -> Void
  let onOpenGoals: () -> Void
  let onOpenFlywheel: () -> Void
  let onToggleBrowserTakeover: () -> Void
  let onToggleInspector: () -> Void

  @ObservedObject private var browserStore = ForgeBrowserStore.shared
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(spacing: 8) {
      // Multi-Bot Autonomous Team Row
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          ForEach(bots, id: \.id) { bot in
            let isSelected = bot.id == selectedBotId
            let isRunning = runningBotIds.contains(bot.id)
            let pendingCount = pendingDecisionCountByBot[bot.id] ?? 0
            Button {
              onSelectBot(bot.id)
            } label: {
              HStack(spacing: 6) {
                ForgeBotMascotView(
                  isTyping: isRunning,
                  overrideStyle: bot.mascotStyle,
                  scale: 0.19
                )
                .frame(width: 18, height: 18)

                Text(bot.name)
                  .font(.system(size: 12, weight: isSelected ? .semibold : .medium))
                  .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
                  .lineLimit(1)

                if pendingCount > 0 {
                  Text("\(pendingCount)")
                    .font(.system(size: 10, weight: .semibold).monospacedDigit())
                    .foregroundStyle(theme.ink.primary.color)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(theme.semantic.decision.color.opacity(0.22), in: Capsule())
                } else if isRunning {
                  ForgeStatusDot(status: .running, size: 5.5)
                }
              }
              .padding(.horizontal, 10)
              .frame(height: 28)
              .background(
                isSelected ? theme.surfaces.controlSecondary.color : theme.surfaces.canvasOpaque.color.opacity(0.5),
                in: Capsule()
              )
              .overlay(
                Capsule()
                  .strokeBorder(
                    isSelected
                      ? theme.semantic.accent.color.opacity(0.45)
                      : theme.strokes.hairline.color.opacity(0.85),
                    lineWidth: isSelected ? 0.9 : 0.5
                  )
              )
              .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .help((bot.roleSummary?.isEmpty == false ? bot.roleSummary : nil) ?? bot.name)
            .accessibilityIdentifier("mission.team.bot.\(bot.id)")
          }
        }
        .padding(.horizontal, 2)
      }
      .frame(maxWidth: .infinity)

      // Live Takeover & Core Spaces Quick Bar
      ForgeFlowLayout(alignment: .center, spacing: 6) {
        let handoffCount = browserStore.pendingHandoffCount
        let tabCount = browserStore.tabs.count
        MissionQuickPill(
          icon: .globe,
          label: handoffCount > 0
            ? L10n.t("mission.takeoverPending", "\(handoffCount)")
            : (tabCount > 0
              ? L10n.t("mission.takeoverTabs", "\(tabCount)")
              : L10n.t("mission.takeoverReady")),
          tint: handoffCount > 0 ? theme.semantic.decision.color : (tabCount > 0 ? theme.semantic.running.color : nil),
          helpText: L10n.t("mission.takeoverHelp"),
          action: onToggleBrowserTakeover
        )
        .accessibilityIdentifier("mission.quick.takeover")

        MissionQuickPill(
          icon: .layers,
          label: activeGoalsCount > 0
            ? L10n.t("mission.goalsActive", "\(activeGoalsCount)")
            : L10n.t("nav.requirements"),
          tint: activeGoalsCount > 0 ? theme.semantic.accent.color : nil,
          helpText: L10n.t("mission.goalsHelp"),
          action: onOpenGoals
        )
        .accessibilityIdentifier("mission.quick.goals")

        MissionQuickPill(
          icon: .zap,
          label: L10n.t("nav.workflows"),
          tint: nil,
          helpText: L10n.t("mission.flywheelHelp"),
          action: onOpenFlywheel
        )
        .accessibilityIdentifier("mission.quick.flywheel")

        MissionQuickPill(
          icon: .panelRight,
          label: L10n.t("mission.inspector"),
          tint: nil,
          helpText: L10n.t("mission.inspectorHelp"),
          action: onToggleInspector
        )
        .accessibilityIdentifier("mission.quick.inspector")
      }
    }
    .padding(.vertical, 6)
    .accessibilityIdentifier("mission.commandStrip")
  }
}

private struct MissionQuickPill: View {
  let icon: ForgeLucideIcon
  let label: String
  let tint: Color?
  let helpText: String
  let action: () -> Void

  @State private var hovering = false
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    Button(action: action) {
      HStack(spacing: 5) {
        ForgeIcon(icon, size: 11.5)
          .foregroundStyle(tint ?? (hovering ? theme.ink.primary.color : theme.ink.tertiary.color))
        Text(label)
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(hovering ? theme.ink.primary.color : theme.ink.secondary.color)
          .lineLimit(1)
      }
      .padding(.horizontal, 9)
      .frame(height: 24)
      .background(
        hovering ? theme.surfaces.controlSecondary.color : .clear,
        in: Capsule()
      )
      .overlay(
        Capsule()
          .strokeBorder(
            tint?.opacity(0.42) ?? theme.strokes.hairline.color.opacity(hovering ? 1.1 : 0.7),
            lineWidth: 0.5
          )
      )
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .help(helpText)
    .onHover { hovering = $0 }
  }
}
