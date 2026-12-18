import SwiftUI

/// Quiet single-row empty notice on open canvas (no enclosing box).
struct ForgeInlineEmptyNotice<Trailing: View>: View {
  let text: String
  @ViewBuilder let trailing: Trailing
  @Environment(\.forgeTheme) private var theme

  init(
    _ text: String,
    @ViewBuilder trailing: () -> Trailing = { EmptyView() }
  ) {
    self.text = text
    self.trailing = trailing()
  }

  var body: some View {
    HStack(spacing: 10) {
      Text(text)
        .font(.system(size: 12))
        .foregroundStyle(theme.ink.secondary.color)
      Spacer(minLength: 8)
      trailing
    }
    .padding(.horizontal, 4)
    .padding(.vertical, 8)
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// Compact transient notice bar (borderless tonal strip).
struct ForgeInlineNoticeBanner: View {
  let text: String
  var tone: ForgeNeutralTone = .positive
  let onDismiss: () -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let tint = tone.color(in: theme)
    HStack(spacing: 8) {
      Circle()
        .fill(tint)
        .frame(width: 6, height: 6)
        .accessibilityHidden(true)
      Text(text)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(2)
      Spacer(minLength: 8)
      Button(action: onDismiss) {
        ForgeIcon(.x, size: 12)
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 20, height: 20)
      }
      .buttonStyle(.plain)
      .accessibilityLabel(L10n.t("designSystem.card.dismissNotice"))
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 7)
    .background(tint.opacity(0.09), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
  }
}

/// Optical elevation tiers for Forge cards on the porcelain/graphite canvas.
enum ForgeCardStyle: Equatable, Sendable {
  case standard
  case elevated
  case inset
}

/// Reusable tactile surface container with concentric radii, cool 0.5pt hairline,
/// and ultra-soft ambient lift in light mode (zero heavy borders or muddy grays).
struct ForgeCard<Content: View>: View {
  var style: ForgeCardStyle = .standard
  var horizontalPadding: CGFloat = 14
  var verticalPadding: CGFloat = 12
  var cornerRadius: CGFloat? = nil
  @ViewBuilder let content: Content
  @Environment(\.forgeTheme) private var theme

  init(
    style: ForgeCardStyle = .standard,
    horizontalPadding: CGFloat = 14,
    verticalPadding: CGFloat = 12,
    cornerRadius: CGFloat? = nil,
    @ViewBuilder content: () -> Content
  ) {
    self.style = style
    self.horizontalPadding = horizontalPadding
    self.verticalPadding = verticalPadding
    self.cornerRadius = cornerRadius
    self.content = content()
  }

  private var resolvedRadius: CGFloat {
    if let cornerRadius { return cornerRadius }
    switch style {
    case .standard: return theme.radii.card
    case .elevated: return theme.radii.card + 2
    case .inset: return theme.radii.control
    }
  }

  private var fillColor: Color {
    switch style {
    case .standard: return theme.surfaces.card.color
    case .elevated: return theme.surfaces.cardElevated.color
    case .inset: return theme.surfaces.canvasRecessed.color
    }
  }

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: resolvedRadius, style: .continuous)
    content
      .padding(.horizontal, horizontalPadding)
      .padding(.vertical, verticalPadding)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(fillColor, in: shape)
      .overlay(
        shape.strokeBorder(
          style == .inset
            ? theme.strokes.hairline.color.opacity(0.65)
            : theme.strokes.hairline.color,
          lineWidth: 0.5
        )
      )
      .overlay(alignment: .top) {
        if style == .elevated {
          shape
            .strokeBorder(
              LinearGradient(
                colors: [theme.strokes.innerHighlight.color, .clear],
                startPoint: .top,
                endPoint: .center
              ),
              lineWidth: 0.75
            )
            .allowsHitTesting(false)
        }
      }
      .shadow(
        color: shadowColor,
        radius: shadowRadius,
        x: 0,
        y: shadowY
      )
  }

  private var shadowColor: Color {
    switch style {
    case .inset:
      return .clear
    case .standard:
      return Color.black.opacity(theme.isDark ? 0.16 : 0.032)
    case .elevated:
      return Color.black.opacity(theme.isDark ? 0.28 : 0.06)
    }
  }

  private var shadowRadius: CGFloat {
    switch style {
    case .inset: return 0
    case .standard: return 8
    case .elevated: return 14
    }
  }

  private var shadowY: CGFloat {
    switch style {
    case .inset: return 0
    case .standard: return 2
    case .elevated: return 5
    }
  }
}

/// Open-canvas cardless item inspired by ChatGPT / Codex Apps & Plugins directory:
/// zero outer box, zero drop shadow, crisp icon anchor + clean title & 1-line subtitle + quiet trailing control.
struct ForgeOpenGridItem<Trailing: View>: View {
  let title: String
  var subtitle: String? = nil
  let symbol: String
  var tone: ForgeNeutralTone = .neutral
  var badge: (text: String, tone: ForgeNeutralTone)? = nil
  @ViewBuilder let trailing: Trailing
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var hovering = false

  init(
    title: String,
    subtitle: String? = nil,
    symbol: String,
    tone: ForgeNeutralTone = .neutral,
    badge: (text: String, tone: ForgeNeutralTone)? = nil,
    @ViewBuilder trailing: () -> Trailing = { EmptyView() }
  ) {
    self.title = title
    self.subtitle = subtitle
    self.symbol = symbol
    self.tone = tone
    self.badge = badge
    self.trailing = trailing()
  }

  var body: some View {
    HStack(alignment: .center, spacing: 12) {
      ForgeIconBadge(systemName: symbol, tone: tone, size: ForgeRhythm.gridBadgeBox)

      VStack(alignment: .leading, spacing: 2.5) {
        HStack(alignment: .center, spacing: 6) {
          Text(title)
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          if let badge {
            ForgeMetaBadge(text: badge.text, tone: badge.tone, showDot: badge.tone != .neutral)
          }
        }
        if let subtitle, !subtitle.isEmpty {
          Text(subtitle)
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
        }
      }

      Spacer(minLength: 8)

      trailing
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
    .background(
      hovering ? theme.surfaces.controlSecondary.color.opacity(0.6) : .clear,
      in: RoundedRectangle(cornerRadius: 14, style: .continuous)
    )
    .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    .onHover { hovering = $0 }
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: hovering)
  }
}

/// Spacious architectural surface tile for non-SaaS spatial layouts (Bento grids,
/// Requirement tree nodes, Decision canvases, Workflow studio cards, and Memory cards).
/// Zero heavy table dividers; uses tonal separation + subtle selection accent + gentle hover lift.
struct ForgeSpatialTile<Content: View>: View {
  var selected: Bool = false
  var recessed: Bool = false
  var cornerRadius: CGFloat = 16
  var horizontalPadding: CGFloat = 16
  var verticalPadding: CGFloat = 14
  @ViewBuilder let content: Content
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var hovering = false

  init(
    selected: Bool = false,
    recessed: Bool = false,
    cornerRadius: CGFloat = 16,
    horizontalPadding: CGFloat = 16,
    verticalPadding: CGFloat = 14,
    @ViewBuilder content: () -> Content
  ) {
    self.selected = selected
    self.recessed = recessed
    self.cornerRadius = cornerRadius
    self.horizontalPadding = horizontalPadding
    self.verticalPadding = verticalPadding
    self.content = content()
  }

  private var fillColor: Color {
    if selected {
      return theme.surfaces.cardElevated.color
    }
    if recessed {
      return theme.surfaces.canvasRecessed.color
    }
    return hovering ? theme.surfaces.cardElevated.color : theme.surfaces.card.color
  }

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
    content
      .padding(.horizontal, horizontalPadding)
      .padding(.vertical, verticalPadding)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(fillColor, in: shape)
      .overlay(
        shape.strokeBorder(
          selected
            ? theme.semantic.accent.color.opacity(theme.isDark ? 0.45 : 0.35)
            : theme.strokes.hairline.color.opacity(hovering ? 1.15 : 0.72),
          lineWidth: selected ? 1.0 : 0.5
        )
      )
      .overlay(alignment: .top) {
        if !recessed {
          shape
            .strokeBorder(
              LinearGradient(
                colors: [
                  theme.strokes.innerHighlight.color.opacity(selected ? 1.0 : 0.65), .clear,
                ],
                startPoint: .top,
                endPoint: .center
              ),
              lineWidth: 0.75
            )
            .allowsHitTesting(false)
        }
      }
      .shadow(
        color: selected
          ? theme.elevatedShadow.ambient.color.color
          : Color.black.opacity(theme.isDark ? 0.14 : 0.028),
        radius: selected ? 14 : 6,
        x: 0,
        y: selected ? 4 : 2
      )
      .onHover { hovering = $0 }
      .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: hovering)
      .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: selected)
  }
}
