import SwiftUI

/// Canonical #743 task execution states for desktop UI badges & rows.
/// Explicitly separates actively running work from open-but-idle Requirements
/// and never invents fake percentage progress.
enum ForgeTaskStatus: String, CaseIterable, Equatable, Sendable {
  case queued
  case running
  case paused
  case waitingDecision = "waiting_decision"
  case blocked
  case delivered
  case cancelled
  case failed
  case idleRequirement = "idle_requirement"
  case unknown

  var label: String {
    switch self {
    case .queued: return L10n.t("designSystem.status.queued")
    case .running: return L10n.t("designSystem.status.running")
    case .paused: return L10n.t("designSystem.status.paused")
    case .waitingDecision: return L10n.t("designSystem.status.needsDecision")
    case .blocked: return L10n.t("designSystem.status.blocked")
    case .delivered: return L10n.t("enum.activityFilterTab.delivered")
    case .cancelled: return L10n.t("designSystem.status.canceled")
    case .failed: return L10n.t("designSystem.status.failed")
    case .idleRequirement: return L10n.t("designSystem.status.backlog")
    case .unknown: return L10n.t("designSystem.status.unknown")
    }
  }

  var isActuallyRunning: Bool { self == .running }

  func color(in theme: ForgeTheme) -> Color {
    switch self {
    case .queued: return theme.semantic.idle.color
    case .running: return theme.semantic.running.color
    case .paused: return theme.semantic.idle.color
    case .waitingDecision: return theme.semantic.decision.color
    case .blocked: return theme.semantic.decision.color
    case .delivered: return theme.semantic.delivered.color
    case .cancelled: return theme.semantic.idle.color
    case .failed: return theme.semantic.failed.color
    case .idleRequirement: return theme.semantic.idle.color
    case .unknown: return theme.semantic.decision.color
    }
  }
}

/// Crisp status indicator dot with optional subtle halo for actively running tasks.
struct ForgeStatusDot: View {
  let status: ForgeTaskStatus
  var size: CGFloat = 7
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let tint = status.color(in: theme)
    Circle()
      .fill(tint)
      .frame(width: size, height: size)
      .accessibilityHidden(true)
  }
}

/// Compact semantic status pill strictly for execution tasks (never non-task metadata).
struct ForgeStatusPill: View {
  let status: ForgeTaskStatus
  var detail: String? = nil
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let tint = status.color(in: theme)
    HStack(spacing: 5) {
      ForgeStatusDot(status: status, size: 6)
      Text(detail.map { "\(status.label) · \($0)" } ?? status.label)
        .font(.system(size: 10.5, weight: .medium))
        .monospacedDigit()
        .foregroundStyle(tint)
        .lineLimit(1)
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 3)
    .background(tint.opacity(theme.isDark ? 0.16 : 0.095), in: Capsule())
    .overlay(
      Capsule()
        .strokeBorder(tint.opacity(theme.isDark ? 0.24 : 0.18), lineWidth: 0.5)
    )
    .accessibilityElement(children: .combine)
  }
}

/// Neutral semantic tone for non-task metadata badges, counts, and notices.
enum ForgeNeutralTone: Equatable, Sendable {
  case neutral
  case accent
  case positive
  case caution
  case critical

  func color(in theme: ForgeTheme) -> Color {
    switch self {
    case .neutral: return theme.ink.secondary.color
    case .accent: return theme.semantic.accent.color
    case .positive: return theme.semantic.delivered.color
    case .caution: return theme.semantic.decision.color
    case .critical: return theme.semantic.failed.color
    }
  }
}

/// Compact neutral metadata indicator for non-task headers, counts, and catalog items.
struct ForgeMetaBadge: View {
  let text: String
  var tone: ForgeNeutralTone = .neutral
  var showDot: Bool = false
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let tint = tone.color(in: theme)
    HStack(spacing: 5) {
      if showDot {
        Circle()
          .fill(tint)
          .frame(width: 6, height: 6)
          .accessibilityHidden(true)
      }
      Text(text)
        .font(.system(size: 10.5, weight: .medium))
        .monospacedDigit()
        .foregroundStyle(tone == .neutral ? theme.ink.secondary.color : tint)
        .lineLimit(1)
    }
    .padding(.horizontal, 9)
    .padding(.vertical, 3)
    .background(
      tone == .neutral
        ? theme.surfaces.controlSecondary.color
        : tint.opacity(theme.isDark ? 0.15 : 0.095),
      in: Capsule()
    )
    .fixedSize(horizontal: true, vertical: false)
    .accessibilityElement(children: .combine)
  }
}

/// Unified 44pt single-row page shell shared by EVERY destination (including 对话).
/// Guarantees identical header height, baseline alignment, and matte canvas surface across the app.
private struct ForgeSidebarCollapsedKey: EnvironmentKey {
  static let defaultValue = false
}

private struct ForgeReserveActivityCornerSpaceKey: EnvironmentKey {
  static let defaultValue = false
}

extension EnvironmentValues {
  var forgeSidebarCollapsed: Bool {
    get { self[ForgeSidebarCollapsedKey.self] }
    set { self[ForgeSidebarCollapsedKey.self] = newValue }
  }

  var forgeReserveActivityCornerSpace: Bool {
    get { self[ForgeReserveActivityCornerSpaceKey.self] }
    set { self[ForgeReserveActivityCornerSpaceKey.self] = newValue }
  }
}

struct ForgePageShell<LeadingExtra: View, Trailing: View, Content: View>: View {
  let title: String
  var statusPill: (status: ForgeTaskStatus, detail: String?)? = nil
  var metaBadge: (tone: ForgeNeutralTone, text: String)? = nil
  var showHeaderDivider: Bool = true
  var headerHeight: CGFloat? = nil
  var reserveActivityCornerSpace: Bool? = nil
  var backgroundColor: Color? = nil
  @ViewBuilder let leadingExtra: LeadingExtra
  @ViewBuilder let trailing: Trailing
  @ViewBuilder let content: Content
  @Environment(\.forgeTheme) private var theme
  @Environment(\.forgeSidebarCollapsed) private var sidebarCollapsed
  @Environment(\.forgeReserveActivityCornerSpace) private var envReserveActivityCornerSpace

  init(
    title: String,
    statusPill: (status: ForgeTaskStatus, detail: String?)? = nil,
    metaBadge: (tone: ForgeNeutralTone, text: String)? = nil,
    showHeaderDivider: Bool = true,
    headerHeight: CGFloat? = nil,
    reserveActivityCornerSpace: Bool? = nil,
    backgroundColor: Color? = nil,
    @ViewBuilder leadingExtra: () -> LeadingExtra = { EmptyView() },
    @ViewBuilder trailing: () -> Trailing = { EmptyView() },
    @ViewBuilder content: () -> Content
  ) {
    self.title = title
    self.statusPill = statusPill
    self.metaBadge = metaBadge
    self.showHeaderDivider = showHeaderDivider
    self.headerHeight = headerHeight
    self.reserveActivityCornerSpace = reserveActivityCornerSpace
    self.backgroundColor = backgroundColor
    self.leadingExtra = leadingExtra()
    self.trailing = trailing()
    self.content = content()
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        if sidebarCollapsed {
          Spacer().frame(width: 98)
        }
        leadingExtra
        if !title.isEmpty {
          Text(title)
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
            .truncationMode(.tail)
        }
        if let pill = statusPill {
          ForgeStatusPill(status: pill.status, detail: pill.detail)
        } else if let meta = metaBadge {
          ForgeMetaBadge(text: meta.text, tone: meta.tone, showDot: meta.tone != .neutral)
        }
        Spacer(minLength: 12)
        trailing
        if reserveActivityCornerSpace ?? envReserveActivityCornerSpace {
          Spacer().frame(width: 34)
        }
      }
      .padding(.horizontal, theme.metrics.canvasPadding)
      .frame(height: headerHeight ?? theme.metrics.headerHeight)

      if showHeaderDivider {
        Rectangle()
          .fill(theme.strokes.hairline.color.opacity(0.75))
          .frame(height: 0.5)
      }

      content
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
    .background(backgroundColor ?? theme.surfaces.canvasOpaque.color)
    .overlay(alignment: .leading) {
      if !sidebarCollapsed {
        Rectangle()
          .fill(theme.strokes.hairline.color.opacity(0.65))
          .frame(width: 0.5)
          .allowsHitTesting(false)
      }
    }
  }
}

/// Quiet typographic section header for open-canvas pages.
struct ForgeSectionHeader<Trailing: View>: View {
  let title: String
  var count: Int? = nil
  @ViewBuilder let trailing: Trailing
  @Environment(\.forgeTheme) private var theme

  init(
    _ title: String,
    count: Int? = nil,
    @ViewBuilder trailing: () -> Trailing = { EmptyView() }
  ) {
    self.title = title
    self.count = count
    self.trailing = trailing()
  }

  var body: some View {
    HStack(spacing: 6) {
      Text(title)
        .font(.system(size: 11, weight: .semibold))
        .tracking(0.35)
        .foregroundStyle(theme.ink.secondary.color)
      if let count {
        Text("\(count)")
          .font(.system(size: 10.5, weight: .medium, design: .monospaced))
          .monospacedDigit()
          .foregroundStyle(theme.ink.tertiary.color)
          .padding(.horizontal, 5)
          .padding(.vertical, 1)
          .background(
            theme.surfaces.canvasRecessed.color,
            in: RoundedRectangle(cornerRadius: 4, style: .continuous)
          )
      }
      Spacer(minLength: 8)
      trailing
    }
    .padding(.horizontal, 2)
  }
}

/// Open-canvas form/settings section with zero enclosing card box.
struct ForgeOpenSection<Content: View>: View {
  let title: String
  var subtitle: String? = nil
  var showTopDivider: Bool = false
  @ViewBuilder let content: Content
  @Environment(\.forgeTheme) private var theme

  init(
    _ title: String,
    subtitle: String? = nil,
    showTopDivider: Bool = false,
    @ViewBuilder content: () -> Content
  ) {
    self.title = title
    self.subtitle = subtitle
    self.showTopDivider = showTopDivider
    self.content = content()
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if showTopDivider {
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)
          .padding(.bottom, 4)
      }
      VStack(alignment: .leading, spacing: 3) {
        Text(title)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        if let subtitle, !subtitle.isEmpty {
          Text(subtitle)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      content
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// Linear-style open-canvas list container: borderless, shadow-free, hairline-separated rows.
struct ForgeListContainer<Content: View>: View {
  @ViewBuilder let content: Content

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      content
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// Flat high-density row inside `ForgeListContainer` with quiet hover wash and optional hairline.
struct ForgeListRow<Content: View>: View {
  var showDivider: Bool = true
  var selected: Bool = false
  var horizontalPadding: CGFloat = 12
  var verticalPadding: CGFloat = 10
  @ViewBuilder let content: Content
  @Environment(\.forgeTheme) private var theme
  @State private var hovering = false

  var body: some View {
    VStack(spacing: 0) {
      content
        .padding(.horizontal, horizontalPadding)
        .padding(.vertical, verticalPadding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
          rowBackground,
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
        .contentShape(Rectangle())
        .onHover { hovering = $0 }

      if showDivider {
        Rectangle()
          .fill(theme.strokes.hairline.color.opacity(0.65))
          .frame(height: 0.5)
          .padding(.horizontal, horizontalPadding)
      }
    }
  }

  private var rowBackground: Color {
    if selected { return theme.surfaces.sidebarSelection.color }
    if hovering { return theme.surfaces.controlSecondary.color.opacity(0.75) }
    return .clear
  }
}

/// True #743 L0/L1 -> L2-L4 progressive disclosure row (no enclosing card box).
struct ForgeDisclosureRow<Summary: View, Detail: View>: View {
  var externalExpanded: Binding<Bool>? = nil
  var showDivider: Bool = true
  var expandLabel: String = L10n.t("designSystem.action.details")
  var collapseLabel: String = L10n.t("designSystem.action.collapse")
  @State private var internalExpanded = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @ViewBuilder let summary: Summary
  @ViewBuilder let detail: Detail

  init(
    isExpanded: Binding<Bool>? = nil,
    showDivider: Bool = true,
    expandLabel: String = L10n.t("designSystem.action.details"),
    collapseLabel: String = L10n.t("designSystem.action.collapse"),
    @ViewBuilder summary: () -> Summary,
    @ViewBuilder detail: () -> Detail
  ) {
    self.externalExpanded = isExpanded
    self.showDivider = showDivider
    self.expandLabel = expandLabel
    self.collapseLabel = collapseLabel
    self.summary = summary()
    self.detail = detail()
  }

  private var isExpanded: Bool {
    externalExpanded?.wrappedValue ?? internalExpanded
  }

  private func toggleExpanded() {
    if let externalExpanded {
      externalExpanded.wrappedValue.toggle()
    } else {
      internalExpanded.toggle()
    }
  }

  var body: some View {
    ForgeListRow(showDivider: showDivider, verticalPadding: 10) {
      VStack(alignment: .leading, spacing: 8) {
        HStack(alignment: .center, spacing: 10) {
          summary
            .frame(maxWidth: .infinity, alignment: .leading)
          Button {
            if reduceMotion {
              toggleExpanded()
            } else {
              withAnimation(.easeOut(duration: 0.14)) { toggleExpanded() }
            }
          } label: {
            HStack(alignment: .center, spacing: 4) {
              Text(isExpanded ? collapseLabel : expandLabel)
              ForgeIcon(isExpanded ? .chevronUp : .chevronDown, size: ForgeRhythm.chevronSize)
            }
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .forgeHoverFill(cornerRadius: 6)
          }
          .buttonStyle(.plain)
        }

        if isExpanded {
          VStack(alignment: .leading, spacing: 6) {
            detail
          }
          .padding(.leading, 14)
          .padding(.top, 2)
        }
      }
    }
  }
}
