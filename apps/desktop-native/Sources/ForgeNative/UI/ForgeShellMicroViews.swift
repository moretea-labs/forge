import SwiftUI

/// Top-bar capsule shown in Agent Workbench when entered from Bot mode,
/// guaranteeing one-click return to the exact originating Bot, thread, and message anchor.
struct AgentReturnToBotPill: View {
  let botName: String
  let onReturn: () -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    Button(action: onReturn) {
      HStack(spacing: 5) {
        ForgeIcon(.cornerUpLeft, size: 11.5)
        Text(L10n.t("shell.returnToBot", botName))
          .font(.system(size: 11.5, weight: .medium))
          .lineLimit(1)
      }
      .foregroundStyle(theme.semantic.accent.color)
      .padding(.horizontal, 9)
      .frame(height: 26)
      .background(theme.semantic.accentSoft.color, in: Capsule())
    }
    .buttonStyle(.plain)
    .help(L10n.t("shell.returnToBotHelp"))
    .accessibilityIdentifier("agent.header.returnToBot")
  }
}

/// Pure Bot-switcher popover extracted from `BotChatView` (zero `NativeWorkspace` observation).
struct BotSwitcherPopoverView: View {
  struct BotRow: Identifiable {
    let bot: ForgeBotProfile
    let isCurrent: Bool
    let pendingCount: Int
    let threadCount: Int
    var id: String { bot.id }
  }

  let rows: [BotRow]
  var specialists: [RuntimeBotProfileSummary] = []
  let totalPendingDecisions: Int
  let canStartNewThread: Bool
  let hasThreadHistory: Bool
  let onNewThread: () -> Void
  let onOpenThreadHistory: () -> Void
  let onSelectBot: (String) -> Void
  let onEditBot: (ForgeBotProfile) -> Void
  var onSummonSpecialist: ((RuntimeBotProfileSummary) -> Void)? = nil
  let onCreateBot: () -> Void
  let onManageBots: () -> Void
  let onOpenDecisions: () -> Void

  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack {
        Text(L10n.t("shell.botInstances"))
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
        Text(L10n.t("shell.botIsolationHint"))
          .font(.system(size: 10.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .padding(.horizontal, 8)
      .padding(.top, 2)
      .padding(.bottom, 6)

      VStack(spacing: 2) {
        ForEach(rows) { row in
          HStack(spacing: 8) {
            Button {
              onSelectBot(row.bot.id)
            } label: {
              HStack(spacing: 8) {
                ForgeBotMascotView(overrideStyle: row.bot.mascotStyle, scale: 0.21)
                  .frame(width: 20, height: 20)
                HStack(spacing: 5) {
                  Text(row.bot.name)
                    .font(.system(size: 12.5, weight: row.isCurrent ? .semibold : .regular))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  if let role = row.bot.roleSummary, !role.isEmpty {
                    ForgeMetaBadge(text: role, tone: .neutral)
                  }
                }
                Spacer(minLength: 4)
                if row.pendingCount > 0 {
                  ForgeMetaBadge(text: "\(row.pendingCount)", tone: .caution)
                } else if row.threadCount > 0 {
                  Text("\(row.threadCount)")
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
                if row.isCurrent {
                  ForgeIcon(.check, size: 12)
                    .foregroundStyle(theme.semantic.accent.color)
                }
              }
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button {
              onEditBot(row.bot)
            } label: {
              ForgeIcon(.slidersHorizontal, size: 11.5)
                .foregroundStyle(theme.ink.tertiary.color)
                .frame(width: 20, height: 20)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(L10n.t("shell.editBotHelp"))
          }
          .padding(.horizontal, 8)
          .padding(.vertical, 6)
          .background(
            row.isCurrent ? theme.surfaces.controlSecondary.color : .clear,
            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
          )
          .forgeHoverFill(cornerRadius: 8)
        }
      }

      if !specialists.isEmpty {
        Rectangle().fill(theme.strokes.hairline.color.opacity(0.65)).frame(height: 0.5).padding(
          .horizontal, 8
        ).padding(.vertical, 4)
        HStack(spacing: 6) {
          Text(L10n.t("shell.specialistsSection"))
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
          Text("\(specialists.count)")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
          Spacer()
          Button(L10n.t("shell.manageSpecialists"), action: onManageBots)
            .buttonStyle(.plain)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(theme.semantic.accent.color)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        VStack(spacing: 2) {
          ForEach(specialists.prefix(6)) { specialist in
            Button {
              onSummonSpecialist?(specialist)
            } label: {
              HStack(spacing: 6) {
                ForgeIcon(.sparkles, size: 11)
                  .foregroundStyle(theme.semantic.accent.color)
                  .frame(width: 16, height: 16)
                Text(specialist.name)
                  .font(.system(size: 12, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                  .lineLimit(1)
                Spacer(minLength: 4)
                Text("@\(specialist.botId)")
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 5)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .forgeHoverFill(cornerRadius: 7)
            .help(specialist.roleSummary)
            .accessibilityIdentifier("bot.header.specialist.\(specialist.botId)")
          }
        }
      }

      Rectangle().fill(theme.strokes.hairline.color.opacity(0.65)).frame(height: 0.5).padding(
        .horizontal, 8
      ).padding(.vertical, 4)

      if canStartNewThread {
        popoverActionRow(
          icon: .squarePen, tint: theme.ink.secondary.color, title: L10n.t("nav.newChatShortcut"), action: onNewThread
        )
        .accessibilityIdentifier("bot.header.newThread")
      }
      if hasThreadHistory {
        popoverActionRow(
          icon: .clock, tint: theme.ink.secondary.color, title: L10n.t("shell.threadHistory"), action: onOpenThreadHistory
        )
        .accessibilityIdentifier("bot.header.threadHistory")
      }
      if canStartNewThread || hasThreadHistory {
        Rectangle().fill(theme.strokes.hairline.color.opacity(0.65)).frame(height: 0.5).padding(
          .horizontal, 8
        ).padding(.vertical, 4)
      }

      popoverActionRow(
        icon: .plus, tint: theme.semantic.accent.color, title: L10n.t("sidebar.createBot"), weight: .medium,
        action: onCreateBot
      )
      .accessibilityIdentifier("bot.header.createBot")
      popoverActionRow(
        icon: .slidersHorizontal, tint: theme.ink.secondary.color, title: L10n.t("sidebar.manageBots"),
        action: onManageBots
      )
      .accessibilityIdentifier("bot.header.manageBots")

      if totalPendingDecisions > 0 {
        Rectangle().fill(theme.strokes.hairline.color.opacity(0.65)).frame(height: 0.5).padding(
          .horizontal, 8
        ).padding(.vertical, 4)
        Button(action: onOpenDecisions) {
          HStack(spacing: 8) {
            ForgeIcon(.inbox, size: ForgeRhythm.compactIconSize)
              .foregroundStyle(theme.semantic.decision.color)
              .frame(width: 20, height: 20)
            Text(L10n.t("shell.pendingDecisions"))
              .font(.system(size: 12.5, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
            Spacer()
            ForgeMetaBadge(text: "\(totalPendingDecisions)", tone: .caution)
          }
          .padding(.horizontal, 8).padding(.vertical, 6).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .forgeHoverFill(cornerRadius: 8)
      }
    }
    .padding(8)
    .frame(width: 276)
  }

  private func popoverActionRow(
    icon: ForgeLucideIcon,
    tint: Color,
    title: String,
    weight: Font.Weight = .regular,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 8) {
        ForgeIcon(icon, size: icon == .plus ? 13 : ForgeRhythm.compactIconSize)
          .foregroundStyle(tint)
          .frame(width: 20, height: 20)
        Text(title)
          .font(.system(size: 12.5, weight: weight))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
      }
      .padding(.horizontal, 8).padding(.vertical, 6).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .forgeHoverFill(cornerRadius: 8)
  }
}

/// Top-trailing activity corner entry with hover preview popover showing currently executing tasks.
struct ForgeShellActivityCornerView: View {
  let items: [DetaillessActivityItem]
  let busy: Bool
  var liveActivityTitle: String? = nil
  let onSelectItem: (DetaillessActivityItem) -> Void
  let onOpenPanel: () -> Void

  @State private var hoveringIcon = false
  @State private var hoveringCard = false
  @State private var hoverVisible = false
  @Environment(\.forgeTheme) private var theme

  private var hasAttention: Bool {
    busy || !items.isEmpty
  }

  private var activeCount: Int {
    items.count + (busy ? 1 : 0)
  }

  var body: some View {
    VStack(alignment: .trailing, spacing: 6) {
      Button {
        hoverVisible = false
        onOpenPanel()
      } label: {
        Group {
          if hasAttention {
            HStack(spacing: 5) {
              Circle()
                .fill(busy ? theme.semantic.running.color : theme.semantic.accent.color)
                .frame(width: 6, height: 6)
              ForgeIcon(.activity, size: 12.5)
                .foregroundStyle(theme.ink.primary.color)
              Text("\(activeCount)")
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(theme.ink.primary.color)
            }
            .padding(.horizontal, 9)
            .frame(height: 26)
            .background(
              (hoveringIcon || hoverVisible)
                ? theme.semantic.accentSoft.color
                : theme.surfaces.controlSecondary.color,
              in: Capsule()
            )
            .overlay(
              Capsule()
                .strokeBorder(
                  (busy ? theme.semantic.running.color : theme.semantic.accent.color).opacity(0.32),
                  lineWidth: 0.75
                )
            )
          } else {
            ForgeIcon(.activity, size: ForgeRhythm.toolbarIconSize)
              .foregroundStyle(
                (hoveringIcon || hoverVisible) ? theme.ink.primary.color : theme.ink.tertiary.color
              )
              .frame(width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget)
              .background(
                (hoveringIcon || hoverVisible) ? theme.surfaces.controlSecondary.color : .clear,
                in: Circle()
              )
          }
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .help(L10n.t("agentActivityStrip.viewActivity"))
      .accessibilityIdentifier("forge.shell.activityCorner")
      .onHover { hovering in
        hoveringIcon = hovering
        scheduleHoverUpdate()
      }
      .padding(.top, hasAttention ? 9 : 6)
      .padding(.trailing, 14)

      if hoverVisible {
        ActivityHoverTaskPopover(
          items: items,
          isBusy: busy,
          liveActivityTitle: liveActivityTitle,
          onSelectItem: { item in
            hoverVisible = false
            hoveringIcon = false
            hoveringCard = false
            onSelectItem(item)
          },
          onOpenPanel: {
            hoverVisible = false
            hoveringIcon = false
            hoveringCard = false
            onOpenPanel()
          }
        )
        .padding(.trailing, 14)
        .onHover { hovering in
          hoveringCard = hovering
          scheduleHoverUpdate()
        }
        .transition(.opacity.combined(with: .scale(scale: 0.98, anchor: .topTrailing)))
      }
    }
    .animation(.easeOut(duration: 0.12), value: hoverVisible)
  }

  private func scheduleHoverUpdate() {
    if hoveringIcon || hoveringCard {
      hoverVisible = true
    } else {
      Task { @MainActor in
        try? await Task.sleep(nanoseconds: 180_000_000)
        if !hoveringIcon && !hoveringCard {
          hoverVisible = false
        }
      }
    }
  }
}

/// Quick in-place history thread switcher for Bot mode so users can switch between
/// the active Bot's conversations without expanding the full Agent sidebar.
struct BotThreadHistoryPopover: View {
  struct ThreadRow: Identifiable {
    let id: String
    let title: String
    let messageCount: Int
    let isCurrent: Bool
    let isPinned: Bool
  }

  let botName: String
  let threads: [ThreadRow]
  let onSelectThread: (String) -> Void
  var onNewThread: (() -> Void)? = nil

  @State private var query = ""
  @Environment(\.forgeTheme) private var theme

  private var filtered: [ThreadRow] {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let sorted = threads.sorted { lhs, rhs in
      if lhs.isPinned != rhs.isPinned { return lhs.isPinned }
      return false
    }
    guard !q.isEmpty else { return sorted }
    return sorted.filter { $0.title.localizedCaseInsensitiveContains(q) }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text(L10n.t("shell.recentChatsForBot", botName))
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
        if let onNewThread {
          Button(L10n.t("nav.newChat")) { onNewThread() }
            .buttonStyle(.forgeGhost)
        }
      }
      .padding(.horizontal, 6)

      if threads.count > 5 {
        ForgeSearchField(placeholder: L10n.t("shell.filterBotChatsPlaceholder"), text: $query)
      }

      if filtered.isEmpty {
        Text(L10n.t("shell.noMatchingChats"))
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.tertiary.color)
          .padding(.horizontal, 8)
          .padding(.vertical, 10)
      } else {
        ForgeScrollView {
          LazyVStack(alignment: .leading, spacing: 2) {
            ForEach(filtered.prefix(20)) { row in
              Button {
                onSelectThread(row.id)
              } label: {
                HStack(spacing: 8) {
                  ForgeIcon(row.isPinned ? .sparkles : .bubble, size: 11.5)
                    .foregroundStyle(
                      row.isCurrent ? theme.semantic.accent.color : theme.ink.tertiary.color
                    )
                    .frame(width: 16, height: 16, alignment: .center)
                  Text(row.title.isEmpty ? L10n.t("nav.newChat") : row.title)
                    .font(.system(size: 12.5, weight: row.isCurrent ? .semibold : .regular))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  Spacer(minLength: 4)
                  Text("\(row.messageCount)")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                  if row.isCurrent {
                    ForgeIcon(.check, size: 11.5)
                      .foregroundStyle(theme.semantic.accent.color)
                  }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .background(
                  row.isCurrent ? theme.surfaces.controlSecondary.color : .clear,
                  in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
                .forgeHoverFill(cornerRadius: 8)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
          }
        }
        .frame(maxHeight: 280)
      }
    }
    .padding(10)
    .frame(width: 280)
  }
}

struct SidebarModeToggleButton: View {
  let sidebarCollapsed: Bool
  let hasIndicator: Bool
  let action: () -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    Button(action: action) {
      ZStack(alignment: .topTrailing) {
        ForgeIcon(
          sidebarCollapsed ? .panelLeftOpen : .panelLeftClose,
          size: ForgeRhythm.toolbarIconSize
        )
        .foregroundStyle(theme.ink.secondary.color)
        .frame(width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget)
        .contentShape(Rectangle())

        if hasIndicator {
          Circle()
            .fill(theme.semantic.accent.color)
            .frame(width: 6, height: 6)
            .offset(x: -4, y: 4)
        }
      }
    }
    .buttonStyle(.plain)
    .help(sidebarCollapsed ? L10n.t("nav.expandSidebarHelp") : L10n.t("nav.collapseSidebarHelp"))
    .accessibilityIdentifier("forge.shell.modeToggle")
  }
}

struct ShellSidebarHeaderBar: View {
  let backDisabled: Bool
  let forwardDisabled: Bool
  let navigateBack: () -> Void
  let navigateForward: () -> Void
  let onOpenCommandPalette: () -> Void
  var showNewThread: Bool = true
  let onNewThread: () -> Void

  var body: some View {
    HStack(spacing: 2) {
      Spacer().frame(width: 68)
      Spacer().frame(width: 28)

      ShellHistoryButtons(
        backDisabled: backDisabled, forwardDisabled: forwardDisabled,
        navigateBack: navigateBack, navigateForward: navigateForward,
        backID: "forge.shell.navBack", forwardID: "forge.shell.navForward")
      Spacer(minLength: 2)

      ForgeFlatIconButton(
        systemName: "magnifyingglass",
        helpText: L10n.t("nav.commandPaletteShortcut"),
        action: onOpenCommandPalette
      )
      .accessibilityIdentifier("forge.shell.commandPalette")

      if showNewThread {
        ForgeFlatIconButton(
          systemName: "square.and.pencil",
          helpText: L10n.t("nav.newChatShortcut"),
          action: onNewThread
        )
        .accessibilityIdentifier("forge.shell.newThread")
      }
    }
    .padding(.horizontal, 10)
    .frame(height: 44)
  }
}

struct ShellSidebarSettingsFooter: View {
  let isSettingsSurface: Bool
  @Binding var error: String?
  let onSelectSettings: () -> Void

  var body: some View {
    HStack(spacing: 6) {
      DetaillessSidebarRow(
        destination: .settings,
        selected: isSettingsSurface,
        action: onSelectSettings
      )
      WorkspaceNoticeButton(error: $error)
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 8)
  }
}
