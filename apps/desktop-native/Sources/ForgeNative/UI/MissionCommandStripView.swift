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
  var pendingFlywheelCount: Int = 0
  var desktopComputerUseState: ComputerUseFeedbackProjection.LockState = .idle
  let onSelectBot: (String) -> Void
  let onOpenGoals: () -> Void
  let onOpenFlywheel: () -> Void
  let onToggleBrowserTakeover: () -> Void
  var onOpenDesktopTakeover: (() -> Void)? = nil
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
            .accessibilityLabel(pendingCount > 0 ? "\(bot.name), \(pendingCount)" : bot.name)
            .accessibilityIdentifier("mission.team.bot.\(bot.id)")
          }
        }
        .padding(.horizontal, 2)
      }
      .frame(maxWidth: .infinity)

      // Live Takeover & Core Spaces Quick Bar
      ForgeFlowLayout(alignment: .center, spacing: 6) {
        let signal = MissionTakeoverSignalResolver.resolve(
          browserPendingHandoffCount: browserStore.pendingHandoffCount,
          browserAgentRunningCount: browserStore.agentRunningCount,
          browserTabCount: browserStore.tabs.count,
          desktopLockState: desktopComputerUseState
        )
        MissionQuickPill(
          icon: signal.icon,
          label: signal.compactLabel,
          tint: signal.tint(theme: theme),
          helpText: L10n.t("mission.takeoverHelp"),
          action: signal.routesToDesktopActivity ? (onOpenDesktopTakeover ?? onToggleBrowserTakeover) : onToggleBrowserTakeover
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
          label: pendingFlywheelCount > 0
            ? "\(L10n.t("nav.workflows")) · \(pendingFlywheelCount)"
            : L10n.t("nav.workflows"),
          tint: pendingFlywheelCount > 0 ? theme.semantic.accent.color : nil,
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

/// Compact always-on Mission status ribbon rendered above active conversation streams.
/// Preserves multi-Bot autonomous team presence, live browser/desktop takeover alerts,
/// active goals count, Flywheel jump, and on-demand Inspector access without turning into a SaaS toolbar.
struct MissionLiveStatusRibbon: View {
  let bots: [ForgeBotProfile]
  let selectedBotId: String
  let runningBotIds: Set<String>
  let pendingDecisionCountByBot: [String: Int]
  let activeGoalsCount: Int
  var pendingFlywheelCount: Int = 0
  var desktopComputerUseState: ComputerUseFeedbackProjection.LockState = .idle
  @ObservedObject var activeStreamState: AgentStreamState
  let onSelectBot: (String) -> Void
  let onOpenGoals: () -> Void
  let onOpenFlywheel: () -> Void
  let onToggleBrowserTakeover: () -> Void
  var onOpenDesktopTakeover: (() -> Void)? = nil
  let onToggleInspector: () -> Void

  @ObservedObject private var browserStore = ForgeBrowserStore.shared
  @State private var showBotOverflowPopover = false
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let liveStreamLockState = ComputerUseFeedbackProjection.snapshot(from: activeStreamState.liveActivity?.events).lockState
    let effectiveDesktopState: ComputerUseFeedbackProjection.LockState =
      (liveStreamLockState == .handedOff || liveStreamLockState == .takingOver || liveStreamLockState == .controlling)
        ? liveStreamLockState
        : desktopComputerUseState
    let signal = MissionTakeoverSignalResolver.resolve(
      browserPendingHandoffCount: browserStore.pendingHandoffCount,
      browserAgentRunningCount: browserStore.agentRunningCount,
      browserTabCount: browserStore.tabs.count,
      desktopLockState: effectiveDesktopState
    )
    let runningCount = runningBotIds.count
    let totalPending = pendingDecisionCountByBot.values.reduce(0, +)
    let partitionedBots = MissionLiveStatusRibbonLogic.partitionBots(bots)
    let overflowHasSelection = partitionedBots.overflow.contains { $0.id == selectedBotId }
    let overflowHasRunning = partitionedBots.overflow.contains { runningBotIds.contains($0.id) }

    VStack(spacing: 0) {
      HStack(spacing: 8) {
        // Compact overlapping multi-Bot team cluster + overflow menu when >5 bots exist
        HStack(spacing: -4) {
          ForEach(partitionedBots.visible, id: \.id) { bot in
            let isSelected = bot.id == selectedBotId
            let isRunning = runningBotIds.contains(bot.id)
            Button {
              onSelectBot(bot.id)
            } label: {
              ZStack(alignment: .bottomTrailing) {
                ForgeBotMascotView(
                  isTyping: isRunning,
                  overrideStyle: bot.mascotStyle,
                  scale: 0.17
                )
                .frame(width: 20, height: 20)
                .background(theme.surfaces.canvasOpaque.color, in: Circle())
                .overlay(
                  Circle()
                    .strokeBorder(
                      isSelected ? theme.semantic.accent.color : theme.strokes.hairline.color,
                      lineWidth: isSelected ? 1.25 : 0.6
                    )
                )
                if isRunning {
                  Circle()
                    .fill(theme.semantic.running.color)
                    .frame(width: 5.5, height: 5.5)
                    .overlay(Circle().strokeBorder(theme.surfaces.warmCanvas.color, lineWidth: 1))
                }
              }
              .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .help(bot.name)
            .accessibilityLabel(bot.name)
            .accessibilityIdentifier("mission.ribbon.bot.\(bot.id)")
          }

          if !partitionedBots.overflow.isEmpty {
            Button {
              showBotOverflowPopover.toggle()
            } label: {
              ZStack(alignment: .bottomTrailing) {
                Text("+\(partitionedBots.overflow.count)")
                  .font(.system(size: 9.5, weight: .semibold).monospacedDigit())
                  .foregroundStyle(overflowHasSelection ? theme.semantic.accent.color : theme.ink.secondary.color)
                  .frame(width: 22, height: 20)
                  .background(theme.surfaces.canvasOpaque.color, in: Capsule())
                  .overlay(
                    Capsule()
                      .strokeBorder(
                        overflowHasSelection ? theme.semantic.accent.color : theme.strokes.hairline.color,
                        lineWidth: overflowHasSelection ? 1.25 : 0.6
                      )
                  )
                if overflowHasRunning {
                  Circle()
                    .fill(theme.semantic.running.color)
                    .frame(width: 5.5, height: 5.5)
                    .overlay(Circle().strokeBorder(theme.surfaces.warmCanvas.color, lineWidth: 1))
                }
              }
              .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .padding(.leading, 6)
            .help(L10n.t("botChatHeader.switchOrManageBot"))
            .accessibilityLabel(L10n.t("botChatHeader.switchOrManageBot"))
            .accessibilityIdentifier("mission.ribbon.botOverflow")
            .popover(isPresented: $showBotOverflowPopover, arrowEdge: .bottom) {
              VStack(alignment: .leading, spacing: 2) {
                ForEach(partitionedBots.overflow, id: \.id) { bot in
                  let isSelected = bot.id == selectedBotId
                  let isRunning = runningBotIds.contains(bot.id)
                  let pending = pendingDecisionCountByBot[bot.id] ?? 0
                  Button {
                    showBotOverflowPopover = false
                    onSelectBot(bot.id)
                  } label: {
                    HStack(spacing: 8) {
                      ForgeBotMascotView(
                        isTyping: isRunning,
                        overrideStyle: bot.mascotStyle,
                        scale: 0.17
                      )
                      .frame(width: 18, height: 18)
                      Text(bot.name)
                        .font(.system(size: 12, weight: isSelected ? .semibold : .regular))
                        .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
                        .lineLimit(1)
                      Spacer(minLength: 8)
                      if pending > 0 {
                        Text("\(pending)")
                          .font(.system(size: 10, weight: .semibold).monospacedDigit())
                          .foregroundStyle(theme.ink.primary.color)
                          .padding(.horizontal, 5)
                          .padding(.vertical, 1)
                          .background(theme.semantic.decision.color.opacity(0.22), in: Capsule())
                      } else if isRunning {
                        ForgeStatusDot(status: .running, size: 5.5)
                      }
                      if isSelected {
                        ForgeIcon(.check, size: 11)
                          .foregroundStyle(theme.semantic.accent.color)
                      }
                    }
                    .padding(.horizontal, 8)
                    .frame(height: 28)
                    .background(
                      isSelected ? theme.surfaces.controlSecondary.color : .clear,
                      in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                    )
                    .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                  }
                  .buttonStyle(.plain)
                  .accessibilityIdentifier("mission.ribbon.botOverflow.\(bot.id)")
                }
              }
              .padding(6)
              .frame(minWidth: 190)
            }
          }
        }

        if runningCount > 0 || totalPending > 0 {
          Text(
            runningCount > 0
              ? L10n.t("mission.ribbon.teamActive", "\(runningCount)")
              : L10n.t("mission.ribbon.pendingDecision", "\(totalPending)")
          )
          .font(.system(size: 11, weight: .medium).monospacedDigit())
          .foregroundStyle(runningCount > 0 ? theme.semantic.running.color : theme.semantic.decision.color)
          .lineLimit(1)
        }

        Spacer(minLength: 6)

        let ribbonPills = HStack(spacing: 6) {
            if signal.isUrgentTakeover {
              Button(action: signal.routesToDesktopActivity ? (onOpenDesktopTakeover ?? onToggleBrowserTakeover) : onToggleBrowserTakeover) {
                HStack(spacing: 5) {
                  ForgeIcon(signal.icon, size: 11)
                  Text(signal.ribbonAlertLabel)
                    .font(.system(size: 11, weight: .semibold))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                  if !signal.routesToDesktopActivity {
                    Text(L10n.t("mission.ribbon.takeOverNow"))
                      .font(.system(size: 10.5, weight: .semibold))
                      .fixedSize(horizontal: true, vertical: false)
                      .padding(.horizontal, 6)
                      .padding(.vertical, 2)
                      .background(theme.semantic.decision.color.opacity(0.24), in: Capsule())
                  }
                }
                .foregroundStyle(theme.semantic.decision.color)
                .padding(.horizontal, 8)
                .frame(height: 22)
                .background(theme.semantic.decision.color.opacity(0.11), in: Capsule())
                .overlay(
                  Capsule()
                    .strokeBorder(theme.semantic.decision.color.opacity(0.4), lineWidth: 0.6)
                )
                .contentShape(Capsule())
              }
              .buttonStyle(.plain)
              .help(L10n.t("mission.takeoverHelp"))
              .accessibilityLabel(signal.ribbonAlertLabel)
              .accessibilityIdentifier("mission.ribbon.handoffAlert")
            } else {
              MissionQuickPill(
                icon: signal.icon,
                label: signal.compactLabel,
                tint: signal.tint(theme: theme),
                helpText: L10n.t("mission.takeoverHelp"),
                action: signal.routesToDesktopActivity ? (onOpenDesktopTakeover ?? onToggleBrowserTakeover) : onToggleBrowserTakeover
              )
              .fixedSize(horizontal: true, vertical: false)
              .accessibilityIdentifier("mission.ribbon.takeover")
            }

            MissionQuickPill(
              icon: .layers,
              label: activeGoalsCount > 0
                ? L10n.t("mission.goalsActive", "\(activeGoalsCount)")
                : L10n.t("nav.requirements"),
              tint: activeGoalsCount > 0 ? theme.semantic.accent.color : nil,
              helpText: L10n.t("mission.goalsHelp"),
              action: onOpenGoals
            )
            .fixedSize(horizontal: true, vertical: false)
            .accessibilityIdentifier("mission.ribbon.goals")

            MissionQuickPill(
              icon: .zap,
              label: pendingFlywheelCount > 0
                ? "\(L10n.t("nav.workflows")) · \(pendingFlywheelCount)"
                : L10n.t("nav.workflows"),
              tint: pendingFlywheelCount > 0 ? theme.semantic.accent.color : nil,
              helpText: L10n.t("mission.flywheelHelp"),
              action: onOpenFlywheel
            )
            .fixedSize(horizontal: true, vertical: false)
            .accessibilityIdentifier("mission.ribbon.flywheel")
          }
        ViewThatFits(in: .horizontal) {
          ribbonPills
          ScrollView(.horizontal, showsIndicators: false) {
            ribbonPills
          }
          .fixedSize(horizontal: false, vertical: true)
        }
      }
      .padding(.horizontal, 20)
      .frame(height: 34)
      .background(theme.surfaces.warmCanvas.color.opacity(0.92))

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.55))
        .frame(height: 0.5)
    }
    .accessibilityIdentifier("mission.liveStatusRibbon")
  }
}

/// Concise live outcomes pulse shown on the Mission landing screen when real team work exists.
/// Surfaces running, decision-waiting, and recently completed deliverables without empty chrome.
struct MissionOutcomesPulseView: View {
  let items: [DetaillessActivityItem]
  var summary: MissionOutcomesPulseSummary? = nil
  let onOpenItem: (DetaillessActivityItem) -> Void
  let onViewAllGoals: () -> Void

  @Environment(\.forgeTheme) private var theme

  private func statusTint(for status: ForgeTaskStatus) -> Color {
    switch status {
    case .waitingDecision: return theme.semantic.decision.color
    case .running: return theme.semantic.running.color
    case .delivered: return theme.semantic.delivered.color
    default: return theme.ink.tertiary.color
    }
  }

  var body: some View {
    if !items.isEmpty {
      let resolvedSummary = summary ?? MissionOutcomesPulseLogic.summarize(items)
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          Text(L10n.t("mission.outcomes.title"))
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
          if !resolvedSummary.compactLabel.isEmpty {
            Text(resolvedSummary.compactLabel)
              .font(.system(size: 10.5, weight: .medium).monospacedDigit())
              .foregroundStyle(theme.ink.secondary.color)
              .padding(.horizontal, 6)
              .padding(.vertical, 1.5)
              .background(theme.surfaces.controlSecondary.color.opacity(0.75), in: Capsule())
              .accessibilityIdentifier("mission.outcomes.summary")
          }
          Spacer()
          Button(action: onViewAllGoals) {
            HStack(spacing: 3) {
              Text(L10n.t("mission.outcomes.viewAll"))
                .font(.system(size: 11, weight: .medium))
              ForgeIcon(.chevronRight, size: 10)
            }
            .foregroundStyle(theme.ink.tertiary.color)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("mission.outcomes.viewAll")
        }
        .padding(.horizontal, 4)

        VStack(spacing: 5) {
          ForEach(items.prefix(3)) { item in
            let tint = statusTint(for: item.status)
            let subtitle = MissionOutcomesPulseLogic.subtitle(for: item)
            let isDecision = item.status == .waitingDecision
            Button {
              onOpenItem(item)
            } label: {
              VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 7) {
                  ForgeStatusDot(status: item.status, size: 6)
                  Text(item.title)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  Text(MissionOutcomesPulseLogic.statusLabel(for: item.status))
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(tint)
                    .padding(.horizontal, 5.5)
                    .padding(.vertical, 1)
                    .background(tint.opacity(0.12), in: Capsule())
                  Spacer(minLength: 6)
                  if let projectName = item.projectName, !projectName.isEmpty {
                    Text(projectName)
                      .font(.system(size: 10.5, weight: .medium))
                      .foregroundStyle(theme.ink.tertiary.color)
                      .lineLimit(1)
                  }
                  HStack(spacing: 2) {
                    Text(MissionOutcomesPulseLogic.actionLabel(for: item.status))
                      .font(.system(size: 10.5, weight: .medium))
                    ForgeIcon(.chevronRight, size: 9.5)
                  }
                  .foregroundStyle(isDecision ? tint : theme.ink.secondary.color)
                }
                if subtitle != nil || (item.assignee?.isEmpty == false) {
                  HStack(spacing: 8) {
                    if let subtitle {
                      Text(subtitle)
                        .font(.system(size: 11))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                    }
                    Spacer(minLength: 6)
                    if let assignee = item.assignee, !assignee.isEmpty {
                      Text(assignee)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color.opacity(0.85))
                        .lineLimit(1)
                    }
                  }
                  .padding(.leading, 13)
                }
              }
              .padding(.horizontal, 10)
              .padding(.vertical, 7)
              .background(theme.surfaces.canvasOpaque.color.opacity(0.5), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                  .strokeBorder(
                    isDecision ? tint.opacity(0.38) : theme.strokes.hairline.color.opacity(0.65),
                    lineWidth: isDecision ? 0.8 : 0.5
                  )
              )
              .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(item.title), \(MissionOutcomesPulseLogic.statusLabel(for: item.status))")
            .accessibilityIdentifier("mission.outcomes.item.\(item.id)")
          }
        }
      }
      .accessibilityIdentifier("mission.outcomesPulse")
    }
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
    .accessibilityLabel(label)
    .onHover { hovering = $0 }
  }
}

extension MissionLiveStatusRibbon {
  @MainActor
  static func make(model: NativeWorkspace) -> MissionLiveStatusRibbon {
    let pendingByBot = Dictionary(
      model.bots.map { ($0.id, model.totalPendingDecisionCount(forBot: $0.id)) },
      uniquingKeysWith: { first, _ in first }
    )
    let activeGoalsCount = model.globalActivityStore.cachedItems.filter {
      $0.status == .running || $0.status == .waitingDecision
    }.count
    let pendingFlywheelCount = MissionLiveStatusRibbonLogic.flywheelPendingCount(
      recalled: model.runtimeBotControlStore.recalledWorkflowMemories,
      all: model.runtimeBotControlStore.workflowMemories,
      catalog: model.governanceStore.workflowCatalog
    )
    let activeStreamState = model.executionRegistry.streamState(for: model.selectedThreadId)
    let desktopState = model.executionRegistry.activeComputerUseLockState(
      additionalEvents: activeStreamState.liveActivity?.events
    )
    return MissionLiveStatusRibbon(
      bots: model.bots,
      selectedBotId: model.selectedBotId,
      runningBotIds: model.runningBotIds,
      pendingDecisionCountByBot: pendingByBot,
      activeGoalsCount: activeGoalsCount,
      pendingFlywheelCount: pendingFlywheelCount,
      desktopComputerUseState: desktopState,
      activeStreamState: activeStreamState,
      onSelectBot: { botId in model.selectBot(botId) },
      onOpenGoals: { ForgeWindowRouter.shared.navigate(to: .requirements) },
      onOpenFlywheel: { ForgeWindowRouter.shared.navigate(to: .workflows) },
      onToggleBrowserTakeover: { ForgeWindowRouter.shared.send(.toggleBrowserSplit) },
      onOpenDesktopTakeover: { ForgeWindowRouter.shared.openActivityPanel(itemId: nil) },
      onToggleInspector: { ForgeWindowRouter.shared.send(.toggleInspector) }
    )
  }
}
