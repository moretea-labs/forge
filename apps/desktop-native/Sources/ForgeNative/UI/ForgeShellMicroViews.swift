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
        Text("返回 \(botName)")
          .font(.system(size: 11.5, weight: .medium))
          .lineLimit(1)
      }
      .foregroundStyle(theme.semantic.accent.color)
      .padding(.horizontal, 9)
      .frame(height: 26)
      .background(theme.semantic.accentSoft.color, in: Capsule())
    }
    .buttonStyle(.plain)
    .help("返回原 Bot 对话锚点")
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
  let totalInboxPending: Int
  let canStartNewThread: Bool
  let hasThreadHistory: Bool
  let onNewThread: () -> Void
  let onOpenThreadHistory: () -> Void
  let onSelectBot: (String) -> Void
  let onEditBot: (ForgeBotProfile) -> Void
  let onCreateBot: () -> Void
  let onManageBots: () -> Void
  let onOpenInbox: () -> Void
  let onSwitchToAgent: () -> Void

  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack {
        Text("Bot 实例")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
        Text("对话与配置隔离")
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
            .help("编辑 Bot 配置")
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

      Rectangle().fill(theme.strokes.hairline.color.opacity(0.65)).frame(height: 0.5).padding(
        .horizontal, 8
      ).padding(.vertical, 4)

      if canStartNewThread {
        popoverActionRow(
          icon: .squarePen, tint: theme.ink.secondary.color, title: "新对话 (⌘N)", action: onNewThread
        )
        .accessibilityIdentifier("bot.header.newThread")
      }
      if hasThreadHistory {
        popoverActionRow(
          icon: .clock, tint: theme.ink.secondary.color, title: "历史对话", action: onOpenThreadHistory
        )
        .accessibilityIdentifier("bot.header.threadHistory")
      }
      if canStartNewThread || hasThreadHistory {
        Rectangle().fill(theme.strokes.hairline.color.opacity(0.65)).frame(height: 0.5).padding(
          .horizontal, 8
        ).padding(.vertical, 4)
      }

      popoverActionRow(
        icon: .plus, tint: theme.semantic.accent.color, title: "新建 Bot", weight: .medium,
        action: onCreateBot
      )
      .accessibilityIdentifier("bot.header.createBot")
      popoverActionRow(
        icon: .slidersHorizontal, tint: theme.ink.secondary.color, title: "管理 Bot 实例",
        action: onManageBots
      )
      .accessibilityIdentifier("bot.header.manageBots")

      Rectangle().fill(theme.strokes.hairline.color.opacity(0.65)).frame(height: 0.5).padding(
        .horizontal, 8
      ).padding(.vertical, 4)

      if totalInboxPending > 0 {
        Button(action: onOpenInbox) {
          HStack(spacing: 8) {
            ForgeIcon(.inbox, size: ForgeRhythm.compactIconSize)
              .foregroundStyle(theme.semantic.decision.color)
              .frame(width: 20, height: 20)
            Text("收件箱 · 待处理")
              .font(.system(size: 12.5, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
            Spacer()
            ForgeMetaBadge(text: "\(totalInboxPending)", tone: .caution)
          }
          .padding(.horizontal, 8).padding(.vertical, 6).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .forgeHoverFill(cornerRadius: 8)
      }

      Button(action: onSwitchToAgent) {
        HStack(spacing: 8) {
          ForgeIcon(.panelLeft, size: ForgeRhythm.compactIconSize)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 20, height: 20)
          Text("切换到 Agent 工作台")
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.primary.color)
          Spacer()
          Text("⌘\\")
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        .padding(.horizontal, 8).padding(.vertical, 6).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .forgeHoverFill(cornerRadius: 8)
      .accessibilityIdentifier("bot.header.switchToAgent")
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

/// Top-trailing activity corner entry with hover preview popover for Agent workbench mode.
struct ForgeShellActivityCornerView: View {
  let items: [DetaillessActivityItem]
  let busy: Bool
  let onSelectItem: (DetaillessActivityItem) -> Void
  let onOpenPanel: () -> Void

  @State private var hoveringIcon = false
  @State private var hoveringCard = false
  @State private var hoverVisible = false
  @Environment(\.forgeTheme) private var theme

  private var hasAttention: Bool {
    busy
      || items.contains {
        $0.actuallyRunning || $0.status == .waitingDecision || $0.status == .blocked
      }
  }

  var body: some View {
    VStack(alignment: .trailing, spacing: 6) {
      Button {
        hoverVisible = false
        onOpenPanel()
      } label: {
        ZStack(alignment: .topTrailing) {
          ForgeIcon(.activity, size: ForgeRhythm.toolbarIconSize)
            .foregroundStyle(
              (hoveringIcon || hoverVisible) ? theme.ink.primary.color : theme.ink.secondary.color
            )
            .frame(width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget)
            .background(
              (hoveringIcon || hoverVisible) ? theme.surfaces.controlSecondary.color : .clear,
              in: Circle()
            )
          if hasAttention {
            Circle()
              .fill(busy ? theme.semantic.running.color : theme.semantic.accent.color)
              .frame(width: 5, height: 5)
              .offset(x: -4, y: 5)
          }
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .onHover { hovering in
        hoveringIcon = hovering
        scheduleHoverUpdate()
      }
      .padding(.top, 6)
      .padding(.trailing, 14)

      if hoverVisible {
        ActivityHoverTaskPopover(
          items: items,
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
  let onNewThread: () -> Void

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
        Text("\(botName) · 最近对话")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
        Button("新对话") { onNewThread() }
          .buttonStyle(.forgeGhost)
      }
      .padding(.horizontal, 6)

      if threads.count > 5 {
        ForgeSearchField(placeholder: "筛选当前 Bot 对话…", text: $query)
      }

      if filtered.isEmpty {
        Text("暂无匹配对话")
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
                  Text(row.title.isEmpty ? "新对话" : row.title)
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
    .help(sidebarCollapsed ? "展开侧栏 (⌘\\)" : "收起侧栏 (⌘\\)")
    .accessibilityIdentifier("forge.shell.modeToggle")
  }
}

struct ShellSidebarHeaderBar: View {
  let backDisabled: Bool
  let forwardDisabled: Bool
  let navigateBack: () -> Void
  let navigateForward: () -> Void
  let onOpenCommandPalette: () -> Void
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
        helpText: "命令面板 (⌘K)",
        action: onOpenCommandPalette
      )
      .accessibilityIdentifier("forge.shell.commandPalette")

      ForgeFlatIconButton(
        systemName: "square.and.pencil",
        helpText: "新对话 (⌘N)",
        action: onNewThread
      )
      .accessibilityIdentifier("forge.shell.newThread")
    }
    .padding(.horizontal, 10)
    .frame(height: 40)
    .padding(.top, 2)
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
