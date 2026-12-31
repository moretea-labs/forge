import ForgeExtensionHost
import SwiftUI

/// Floating bottom-center pill shown in `BotChatView` when the user has scrolled away
/// from the live stream tail, surfacing live streaming status and one-click return.
struct BotJumpToLatestPill: View {
  let isStreaming: Bool
  let hiddenAfter: Int
  let onJump: () -> Void

  @State private var hovering = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var labelText: String {
    if isStreaming { return L10n.t("botStream.replyingJumpToLatest") }
    if hiddenAfter > 0 { return L10n.t("botStream.jumpToLatestWithHidden", "\(hiddenAfter)") }
    return L10n.t("botStream.jumpToLatest")
  }

  var body: some View {
    Button(action: onJump) {
      HStack(spacing: 6) {
        if isStreaming {
          Circle().fill(theme.semantic.accent.color).frame(width: 6, height: 6)
        }
        Text(labelText)
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        ForgeIcon(systemName: "arrow.down", size: 10.5)
          .foregroundStyle(theme.ink.secondary.color)
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 6)
      .background(
        hovering ? theme.surfaces.cardElevated.color : theme.surfaces.canvasOpaque.color,
        in: Capsule()
      )
      .overlay(
        Capsule().strokeBorder(
          isStreaming
            ? theme.semantic.accent.color.opacity(0.45)
            : theme.strokes.hairline.color.opacity(0.95),
          lineWidth: 0.75
        )
      )
      .shadow(
        color: theme.elevatedShadow.key.color.color,
        radius: theme.elevatedShadow.key.radius,
        x: 0,
        y: theme.elevatedShadow.key.y
      )
    }
    .buttonStyle(.plain)
    .onHover { hovering = $0 }
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: hovering)
    .accessibilityIdentifier("bot.chat.jumpToLatest")
  }
}

/// Compact single-line task capsule in Bot chat that bridges seamlessly into Agent Workbench
/// while keeping the Bot stream free of engineering logs and telemetry.
struct BotCompactTaskCapsule: View {
  let summary: String?
  let activityId: String
  var isWarning: Bool = false
  let onOpenWorkbench: () -> Void

  @State private var hovering = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    Button(action: onOpenWorkbench) {
      HStack(spacing: 7) {
        Circle()
          .fill(isWarning ? theme.semantic.decision.color : theme.semantic.accent.color)
          .frame(width: 6, height: 6)
        Text(summary ?? L10n.t("botStream.linkedTask"))
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        Text("·")
          .foregroundStyle(theme.ink.tertiary.color)
        Text(L10n.t("botStream.openWorkbench"))
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.semantic.accent.color)
        ForgeIcon(.arrowUpRight, size: 10.5)
          .foregroundStyle(theme.semantic.accent.color)
      }
      .padding(.horizontal, 11)
      .padding(.vertical, 5.5)
      .background(
        hovering
          ? theme.surfaces.controlSecondary.color
          : theme.surfaces.controlSecondary.color.opacity(0.55),
        in: Capsule()
      )
      .overlay(
        Capsule()
          .strokeBorder(theme.strokes.hairline.color.opacity(hovering ? 1.0 : 0.7), lineWidth: 0.5)
      )
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .onHover { hovering = $0 }
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: hovering)
    .help(L10n.t("botStream.openWorkbenchHint", "\(activityId)"))
    .accessibilityIdentifier("bot.message.viewProgress")
  }
}

/// Calm, non-anxious route annotation shown only when automatic model failover occurred.
struct BotFailoverRouteNotice: View {
  let note: String
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    HStack(spacing: 5) {
      ForgeIcon(.zap, size: 10.5)
        .foregroundStyle(theme.semantic.accent.color.opacity(0.85))
      Text(note)
        .font(.system(size: 11))
        .foregroundStyle(theme.ink.tertiary.color)
        .lineLimit(1)
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 3)
    .background(theme.surfaces.controlSecondary.color.opacity(0.45), in: Capsule())
    .help(L10n.t("botStream.routeFailoverNotice"))
  }
}

/// Inline verification strip surfaced right after Bot creates or repairs a component,
/// closing the "repair → preview → verify / rollback" loop without leaving the chat stream.
struct BotUpdatedComponentsStrip: View {
  let entries: [ForgeExtensionRegistryEntry]
  let onPreview: (ForgeExtensionRegistryEntry) -> Void
  let onRollback: (ForgeExtensionRegistryEntry) async throws -> Void

  @State private var rollingBackIds: Set<String> = []
  @State private var rollbackErrorById: [String: String] = [:]
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    if !entries.isEmpty {
      VStack(alignment: .leading, spacing: 6) {
        ForEach(entries, id: \.id) { entry in
          let isRollingBack = rollingBackIds.contains(entry.id)
          VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
              ForgeIcon(.checkCircle, size: 12.5)
                .foregroundStyle(theme.semantic.delivered.color)
              Text(L10n.t("botStream.componentUpdated", "\(entry.title)"))
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(theme.ink.primary.color)
                .lineLimit(1)
              ForgeMetaBadge(text: "v\(entry.activeVersion)", tone: .positive)
              Spacer(minLength: 4)
              Button(L10n.t("botStream.previewEffect")) {
                onPreview(entry)
              }
              .buttonStyle(.forgePrimary)
              if entry.activeVersion > 1 {
                Button {
                  guard !rollingBackIds.contains(entry.id) else { return }
                  rollingBackIds.insert(entry.id)
                  rollbackErrorById[entry.id] = nil
                  Task { @MainActor in
                    defer { rollingBackIds.remove(entry.id) }
                    do {
                      try await onRollback(entry)
                    } catch {
                      rollbackErrorById[entry.id] =
                        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
                    }
                  }
                } label: {
                  HStack(spacing: 4) {
                    if isRollingBack {
                      ProgressView().controlSize(.mini)
                    }
                    Text(L10n.t("botStream.rollbackVersion", "\(entry.activeVersion - 1)"))
                  }
                }
                .buttonStyle(.forgeGhost)
                .disabled(isRollingBack)
              }
            }
            if let errorMessage = rollbackErrorById[entry.id], !errorMessage.isEmpty {
              Text(errorMessage)
                .font(.system(size: 11))
                .foregroundStyle(theme.semantic.decision.color)
                .lineLimit(2)
            }
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          .background(
            theme.surfaces.cardElevated.color,
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
              .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.75)
          )
        }
      }
    }
  }
}

/// Inline `/model` body with live cooldown countdown and per-route health probing.
struct BotInlineModelSwitcherBody: View {
  let item: BotInlineSystemItem
  let context: BotInlineCardContext

  @ObservedObject private var stabilityRouter = ModelStabilityRouter.shared
  @State private var testingRouteId: String?
  @State private var routeTestNotice: (text: String, isError: Bool)?
  @Environment(\.forgeTheme) private var theme

  private var anyRouteCooling: Bool {
    context.modelOptions.contains { stabilityRouter.isInCooldown($0.providerId) }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if context.modelOptions.isEmpty {
        BotInlineProviderSetupBody(item: item, context: context)
      } else {
        if anyRouteCooling {
          TimelineView(.periodic(from: .now, by: 1.0)) { timeline in
            modelOptionsList(now: timeline.date)
          }
        } else {
          modelOptionsList(now: Date())
        }
        if let notice = routeTestNotice {
          Text(
            notice.isError
              ? ForgeBridgeErrorLocalizer.presentableNotice(notice.text).message
              : notice.text
          )
            .font(.system(size: 11.5))
            .foregroundStyle(
              notice.isError ? theme.semantic.decision.color : theme.semantic.delivered.color)
        }
        Button(L10n.t("botStream.modelRoutingSettings")) { context.onOpenSettingsModels() }
          .buttonStyle(.forgeSecondary)
      }
    }
    .task {
      if context.codexStatus == nil {
        await context.onCheckCodexStatus()
      }
    }
  }

  @ViewBuilder
  private func modelOptionsList(now: Date) -> some View {
          VStack(spacing: 5) {
            ForEach(context.modelOptions) { option in
              let liveCooldown = stabilityRouter.cooldownRemainingSeconds(
                for: option.providerId, now: now)
              HStack(spacing: 8) {
                Button {
                  context.onSelectModelRoute(option)
                } label: {
                  HStack(spacing: 8) {
                    Circle()
                      .fill(
                        liveCooldown != nil
                          ? theme.semantic.decision.color
                          : (option.isActive
                            ? theme.semantic.delivered.color
                            : theme.ink.tertiary.color.opacity(0.45))
                      )
                      .frame(width: 7, height: 7)
                    VStack(alignment: .leading, spacing: 1) {
                      Text(option.title)
                        .font(.system(size: 12.5, weight: option.isActive ? .semibold : .medium))
                        .foregroundStyle(theme.ink.primary.color)
                      Text(option.subtitle)
                        .font(.system(size: 11))
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                    Spacer()
                    if let cooldown = liveCooldown {
                      ForgeMetaBadge(text: L10n.t("botStream.cooldownSeconds", "\(cooldown)"), tone: .caution)
                    } else if option.isActive {
                      ForgeMetaBadge(text: L10n.t("common.current"), tone: .positive)
                    }
                  }
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Button(testingRouteId == option.providerId ? L10n.t("botStream.healthChecking") : L10n.t("botStream.healthCheck")) {
                  testingRouteId = option.providerId
                  Task {
                    let err = await context.onTestProvider(option.providerId)
                    testingRouteId = nil
                    routeTestNotice =
                      err.map { ($0, true) }
                      ?? (L10n.t("botStream.routeRecovered", "\(option.title)"), false)
                  }
                }
                .buttonStyle(.forgeGhost)
                .disabled(testingRouteId != nil)
              }
              .padding(.horizontal, 10)
              .padding(.vertical, 7)
              .background(
                option.isActive
                  ? theme.semantic.accentSoft.color : theme.surfaces.canvasRecessed.color,
                in: RoundedRectangle(cornerRadius: 10, style: .continuous)
              )
            }
          }
  }
}

/// Inline `/theme` body for theme & primary button color presets with explicit settle action.
struct BotInlineAppearanceBody: View {
  let onMarkResolved: (String) -> Void
  @ObservedObject private var appearanceStore = ForgeAppearanceStore.shared
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        ForEach(ForgeButtonColorPreset.allCases.filter { $0 != .custom }) { preset in
          let swatch = preset.swatchSpec(
            isDark: theme.isDark, customHex: appearanceStore.customButtonColorHex
          ).color
          let selected = appearanceStore.buttonColorPreset == preset
          Button {
            appearanceStore.buttonColorPreset = preset
          } label: {
            Circle()
              .fill(swatch)
              .frame(width: 22, height: 22)
              .overlay(
                Circle().strokeBorder(
                  selected ? theme.ink.primary.color : theme.strokes.hairline.color,
                  lineWidth: selected ? 2 : 0.75
                )
              )
          }
          .buttonStyle(.plain)
          .help(preset.title)
        }
      }

      HStack(spacing: 6) {
        ForEach(ForgeAppearanceMode.allCases) { mode in
          let selected = appearanceStore.mode == mode
          Button(mode.title) {
            appearanceStore.mode = mode
          }
          .buttonStyle(selected ? .forgePrimary : .forgeSecondary)
        }
        Spacer()
        Button(L10n.t("botStream.done")) {
          onMarkResolved(
            L10n.t("botStream.themeApplied", "\(appearanceStore.mode.title)", "\(appearanceStore.buttonColorPreset.title)"))
        }
        .buttonStyle(.forgeGhost)
      }
    }
  }
}

/// Keyboard-navigable slash & command suggestion bar for `BotComposerPanel`.
struct BotComposerSuggestionsBar: View {
  let builtInSpecs: [BotSlashCommandSpec]
  let customCommands: [AgentCommandExtensionItem]
  let highlightedIndex: Int
  let onSelectBuiltIn: (BotSlashCommandSpec) -> Void
  let onSelectCustom: (AgentCommandExtensionItem) -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      ForEach(Array(builtInSpecs.enumerated()), id: \.element.id) { idx, spec in
        let isHighlighted = idx == highlightedIndex
        Button {
          onSelectBuiltIn(spec)
        } label: {
          HStack(spacing: 8) {
            Text(spec.command)
              .font(.system(size: 12, weight: .semibold, design: .monospaced))
              .foregroundStyle(theme.semantic.accent.color)
            Text(spec.description)
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .lineLimit(1)
            Spacer()
            ForgeMetaBadge(text: L10n.t("botStream.local"), tone: .accent)
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
          .background(
            isHighlighted ? theme.surfaces.controlSecondary.color : .clear,
            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
          )
          .forgeHoverFill(cornerRadius: 6)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
      ForEach(Array(customCommands.enumerated()), id: \.element.id) { offset, cmd in
        let idx = builtInSpecs.count + offset
        let isHighlighted = idx == highlightedIndex
        Button {
          onSelectCustom(cmd)
        } label: {
          HStack(spacing: 8) {
            Text(cmd.name)
              .font(.system(size: 12, weight: .medium, design: .monospaced))
              .foregroundStyle(theme.semantic.accent.color)
            if let desc = cmd.description, !desc.isEmpty {
              Text(desc)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
                .lineLimit(1)
            }
            Spacer()
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
          .background(
            isHighlighted ? theme.surfaces.controlSecondary.color : .clear,
            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
          )
          .forgeHoverFill(cornerRadius: 6)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
      HStack(spacing: 10) {
        Spacer()
        Text(L10n.t("botStream.commandHints"))
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .padding(.horizontal, 10)
      .padding(.top, 3)
      .padding(.bottom, 2)
    }
    .padding(5)
    .forgeGlassOverlay(cornerRadius: 12, material: .popover)
  }
}

/// Shared interactive queued follow-up bubble rendered in both `BotChatView` and `BotSpotlightView`.
/// Lets users immediately edit (pull back to composer) or cancel a queued prompt before it fires.
struct BotQueuedFollowUpRow: View {
  let item: ForgeBotFollowUpItem
  var compact: Bool = false
  let onEdit: () -> Void
  let onCancel: () -> Void

  @State private var isHovering = false
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .trailing, spacing: 4) {
      HStack {
        Spacer(minLength: compact ? 40 : 56)
        Text(item.text)
          .font(.system(size: compact ? 13 : 14))
          .lineSpacing(compact ? 2 : 3)
          .foregroundStyle(theme.ink.primary.color.opacity(0.86))
          .padding(.horizontal, compact ? 13 : 16)
          .padding(.vertical, compact ? 8 : 11)
          .background(
            theme.surfaces.userBubble.color.opacity(0.75),
            in: RoundedRectangle(cornerRadius: 18, style: .continuous)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
              .strokeBorder(
                theme.semantic.accent.color.opacity(theme.isDark ? 0.24 : 0.16),
                lineWidth: 0.75
              )
          )
      }

      HStack(spacing: 6) {
        Spacer()
        Circle()
          .fill(theme.semantic.accent.color.opacity(0.75))
          .frame(width: 5, height: 5)
        Text(L10n.t("agentSession.queuedAfterReply"))
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(theme.ink.tertiary.color)

        HStack(spacing: 3) {
          Button(action: onEdit) {
            HStack(spacing: 3) {
              ForgeIcon(systemName: "pencil", size: 9.5)
              Text(L10n.t("common.edit"))
                .font(.system(size: 10.5, weight: .medium))
            }
            .foregroundStyle(theme.ink.secondary.color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .forgeHoverFill(cornerRadius: 5)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .help(L10n.t("agentSession.editQueued"))
          .accessibilityLabel(L10n.t("agentSession.editQueued"))
          .accessibilityIdentifier("bot.queued.edit")

          Button(action: onCancel) {
            ForgeIcon(.x, size: 9.5)
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: 18, height: 18)
              .forgeHoverFill(cornerRadius: 5)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .help(L10n.t("agentSession.cancelQueued"))
          .accessibilityLabel(L10n.t("agentSession.cancelQueued"))
          .accessibilityIdentifier("bot.queued.cancel")
        }
        .opacity(isHovering ? 1.0 : 0.75)
      }
    }
    .onHover { isHovering = $0 }
  }
}

extension View {
  @ViewBuilder
  func forgeSlashKeyboardNavigation(
    enabled: Bool,
    onMoveUp: @escaping () -> Void,
    onMoveDown: @escaping () -> Void,
    onTabComplete: @escaping () -> Bool,
    onDismiss: @escaping () -> Void
  ) -> some View {
    if #available(macOS 14.0, *) {
      self
        .onKeyPress(.upArrow) {
          guard enabled else { return .ignored }
          onMoveUp()
          return .handled
        }
        .onKeyPress(.downArrow) {
          guard enabled else { return .ignored }
          onMoveDown()
          return .handled
        }
        .onKeyPress(.tab) {
          guard enabled, onTabComplete() else { return .ignored }
          return .handled
        }
        .onKeyPress(.escape) {
          guard enabled else { return .ignored }
          onDismiss()
          return .handled
        }
    } else {
      self.onExitCommand {
        if enabled { onDismiss() }
      }
    }
  }
}
