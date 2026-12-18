import SwiftUI

/// Compact Bot-switcher popover shared by the sidebar header and Spotlight panel,
/// replacing native macOS NSMenu popups with ForgeTheme-consistent rows and spacing.
struct ForgeCompactBotMenuPopover: View {
  let bots: [ForgeBotProfile]
  let selectedBotId: String
  var runningBotIds: Set<String> = []
  var pendingDecisionCountByBot: [String: Int] = [:]
  let onSelectBot: (String) -> Void
  var onCreateBot: (() -> Void)? = nil
  var onEditActiveBot: (() -> Void)? = nil
  var manageTitle: String = L10n.t("botSpotlight.manageBots")
  let onManageBots: () -> Void
  let onDismiss: () -> Void

  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      ForEach(bots) { bot in
        let isCurrent = bot.id == selectedBotId
        Button {
          onSelectBot(bot.id)
          onDismiss()
        } label: {
          HStack(spacing: 8) {
            ForgeBotMascotView(overrideStyle: bot.mascotStyle, scale: 0.17)
              .frame(width: 18, height: 18)
            Text(bot.name)
              .font(.system(size: 12.5, weight: isCurrent ? .semibold : .regular))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)
            Spacer(minLength: 8)
            let pendingCount = pendingDecisionCountByBot[bot.id] ?? 0
            if pendingCount > 0 {
              Text("\(pendingCount)")
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .foregroundStyle(theme.semantic.decision.color)
                .padding(.horizontal, 5)
                .padding(.vertical, 1)
                .background(theme.semantic.decision.color.opacity(0.14), in: Capsule())
            } else if runningBotIds.contains(bot.id) {
              ForgeStatusDot(status: .running, size: 6)
            }
            if isCurrent {
              ForgeIcon(.check, size: 11.5)
                .foregroundStyle(theme.semantic.accent.color)
            }
          }
          .padding(.horizontal, 8)
          .padding(.vertical, 6)
          .background(
            isCurrent ? theme.surfaces.controlSecondary.color : .clear,
            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
          )
          .forgeHoverFill(cornerRadius: 8)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.65))
        .frame(height: 0.5)
        .padding(.horizontal, 8)
        .padding(.vertical, 4)

      if let onCreateBot {
        menuActionRow(icon: .plus, tint: theme.semantic.accent.color, title: L10n.t("menuPopover.newBot")) {
          onDismiss()
          onCreateBot()
        }
      }
      if let onEditActiveBot {
        menuActionRow(icon: .slidersHorizontal, tint: theme.ink.secondary.color, title: L10n.t("menuPopover.editCurrentBot"))
        {
          onDismiss()
          onEditActiveBot()
        }
      }
      menuActionRow(icon: .sparkles, tint: theme.ink.secondary.color, title: manageTitle) {
        onDismiss()
        onManageBots()
      }
    }
    .padding(6)
    .frame(width: 224)
  }

  private func menuActionRow(
    icon: ForgeLucideIcon, tint: Color, title: String, action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 8) {
        ForgeIcon(icon, size: 13)
          .foregroundStyle(tint)
          .frame(width: 15, height: 15, alignment: .center)
        Text(title)
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 8)
      .padding(.vertical, 6)
      .forgeHoverFill(cornerRadius: 8)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}

/// Clean ForgeTheme single-selection popover replacing native macOS Menu dropdowns.
struct ForgeSelectionMenuPopover<Option: Identifiable>: View {
  let options: [Option]
  let isSelected: (Option) -> Bool
  let title: (Option) -> String
  var width: CGFloat = 152
  let onSelect: (Option) -> Void

  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      ForEach(options) { option in
        let selected = isSelected(option)
        Button {
          onSelect(option)
        } label: {
          HStack(spacing: 8) {
            Text(title(option))
              .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
              .foregroundStyle(theme.ink.primary.color)
            Spacer(minLength: 8)
            if selected {
              ForgeIcon(.check, size: 11.5)
                .foregroundStyle(theme.semantic.accent.color)
            }
          }
          .padding(.horizontal, 8)
          .padding(.vertical, 6)
          .background(
            selected ? theme.surfaces.controlSecondary.color : .clear,
            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
          )
          .forgeHoverFill(cornerRadius: 8)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
    }
    .padding(6)
    .frame(width: width)
  }
}
