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
    case .queued: return "排队中"
    case .running: return "运行中"
    case .paused: return "已暂停"
    case .waitingDecision: return "待决策"
    case .blocked: return "受阻"
    case .delivered: return "已交付"
    case .cancelled: return "已取消"
    case .failed: return "失败"
    case .idleRequirement: return "待办需求"
    case .unknown: return "状态未知"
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
        .foregroundStyle(tint)
        .lineLimit(1)
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 3)
    .background(tint.opacity(0.11), in: Capsule())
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
        .foregroundStyle(tone == .neutral ? theme.ink.secondary.color : tint)
        .lineLimit(1)
    }
    .padding(.horizontal, 6)
    .padding(.vertical, 2)
    .background(
      tone == .neutral ? theme.surfaces.controlSecondary.color : tint.opacity(0.10),
      in: RoundedRectangle(cornerRadius: 5, style: .continuous)
    )
    .accessibilityElement(children: .combine)
  }
}

/// Unified 44pt single-row page shell shared by EVERY destination (including 对话).
/// Guarantees identical header height, baseline alignment, and matte canvas surface across the app.
private struct ForgeSidebarCollapsedKey: EnvironmentKey {
  static let defaultValue = false
}

extension EnvironmentValues {
  var forgeSidebarCollapsed: Bool {
    get { self[ForgeSidebarCollapsedKey.self] }
    set { self[ForgeSidebarCollapsedKey.self] = newValue }
  }
}

struct ForgePageShell<LeadingExtra: View, Trailing: View, Content: View>: View {
  let title: String
  var statusPill: (status: ForgeTaskStatus, detail: String?)? = nil
  var metaBadge: (tone: ForgeNeutralTone, text: String)? = nil
  var showHeaderDivider: Bool = true
  @ViewBuilder let leadingExtra: LeadingExtra
  @ViewBuilder let trailing: Trailing
  @ViewBuilder let content: Content
  @Environment(\.forgeTheme) private var theme
  @Environment(\.forgeSidebarCollapsed) private var sidebarCollapsed

  init(
    title: String,
    statusPill: (status: ForgeTaskStatus, detail: String?)? = nil,
    metaBadge: (tone: ForgeNeutralTone, text: String)? = nil,
    showHeaderDivider: Bool = true,
    @ViewBuilder leadingExtra: () -> LeadingExtra = { EmptyView() },
    @ViewBuilder trailing: () -> Trailing = { EmptyView() },
    @ViewBuilder content: () -> Content
  ) {
    self.title = title
    self.statusPill = statusPill
    self.metaBadge = metaBadge
    self.showHeaderDivider = showHeaderDivider
    self.leadingExtra = leadingExtra()
    self.trailing = trailing()
    self.content = content()
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        if sidebarCollapsed {
          Spacer().frame(width: 68)
        }
        leadingExtra
        Text(title)
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
          .truncationMode(.tail)
        if let pill = statusPill {
          ForgeStatusPill(status: pill.status, detail: pill.detail)
        } else if let meta = metaBadge {
          ForgeMetaBadge(text: meta.text, tone: meta.tone, showDot: meta.tone != .neutral)
        }
        Spacer(minLength: 12)
        trailing
        Spacer().frame(width: 34)
      }
      .padding(.horizontal, theme.metrics.canvasPadding)
      .frame(height: 40)

      if showHeaderDivider {
        Rectangle()
          .fill(theme.strokes.hairline.color.opacity(0.75))
          .frame(height: 0.5)
      }

      content
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
    .background(theme.surfaces.canvasOpaque.color)
    .overlay(alignment: .leading) {
      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.65))
        .frame(width: 0.5)
        .allowsHitTesting(false)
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
        .font(.system(size: 11.5, weight: .semibold))
        .foregroundStyle(theme.ink.secondary.color)
      if let count {
        Text("\(count)")
          .font(.system(size: 10.5, weight: .medium, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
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
  var showDivider: Bool = true
  var expandLabel: String = "详情"
  var collapseLabel: String = "收起"
  @State private var expanded = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @ViewBuilder let summary: Summary
  @ViewBuilder let detail: Detail

  init(
    showDivider: Bool = true,
    expandLabel: String = "详情",
    collapseLabel: String = "收起",
    @ViewBuilder summary: () -> Summary,
    @ViewBuilder detail: () -> Detail
  ) {
    self.showDivider = showDivider
    self.expandLabel = expandLabel
    self.collapseLabel = collapseLabel
    self.summary = summary()
    self.detail = detail()
  }

  var body: some View {
    ForgeListRow(showDivider: showDivider, verticalPadding: 10) {
      VStack(alignment: .leading, spacing: 8) {
        HStack(alignment: .center, spacing: 10) {
          summary
            .frame(maxWidth: .infinity, alignment: .leading)
          Button {
            if reduceMotion {
              expanded.toggle()
            } else {
              withAnimation(.easeOut(duration: 0.14)) { expanded.toggle() }
            }
          } label: {
            HStack(spacing: 4) {
              Text(expanded ? collapseLabel : expandLabel)
              Image(systemName: expanded ? "chevron.up" : "chevron.down")
                .font(.system(size: 8.5, weight: .semibold))
            }
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .forgeHoverFill(cornerRadius: 6)
          }
          .buttonStyle(.plain)
        }

        if expanded {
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
        Image(systemName: "xmark")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 20, height: 20)
      }
      .buttonStyle(.plain)
      .accessibilityLabel("关闭提示")
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 7)
    .background(tint.opacity(0.09), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
  }
}
