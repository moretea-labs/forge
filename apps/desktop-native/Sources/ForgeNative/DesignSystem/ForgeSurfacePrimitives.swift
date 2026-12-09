import SwiftUI

/// Canonical #743 task execution states for desktop UI badges & rows.
/// Explicitly separates actively running work from open-but-idle Requirements
/// and never invents fake percentage progress.
enum ForgeTaskStatus: String, CaseIterable, Equatable, Sendable {
  case running
  case waitingDecision = "waiting_decision"
  case blocked
  case delivered
  case failed
  case idleRequirement = "idle_requirement"

  var label: String {
    switch self {
    case .running: return "运行中"
    case .waitingDecision: return "待决策"
    case .blocked: return "受阻"
    case .delivered: return "已交付"
    case .failed: return "失败"
    case .idleRequirement: return "待办需求"
    }
  }

  var isActuallyRunning: Bool { self == .running }

  func color(in theme: ForgeTheme) -> Color {
    switch self {
    case .running: return theme.semantic.running.color
    case .waitingDecision: return theme.semantic.decision.color
    case .blocked: return theme.semantic.decision.color
    case .delivered: return theme.semantic.delivered.color
    case .failed: return theme.semantic.failed.color
    case .idleRequirement: return theme.semantic.idle.color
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
      .shadow(color: status.isActuallyRunning ? tint.opacity(0.55) : .clear, radius: 4)
      .accessibilityHidden(true)
  }
}

/// Compact semantic status pill used in headers, Activity rows, and L0/L1 summaries.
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
    .padding(.vertical, 3.5)
    .background(tint.opacity(0.12), in: Capsule())
    .overlay {
      Capsule().strokeBorder(tint.opacity(0.24), lineWidth: 0.6)
    }
    .accessibilityElement(children: .combine)
  }
}

/// Linear-style 1px inner top specular highlight + hairline border for opaque graphite panels.
struct ForgeSpecularEdgeOverlay: View {
  let cornerRadius: CGFloat
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
      .strokeBorder(
        LinearGradient(
          colors: [
            theme.strokes.topHighlight.color,
            theme.strokes.hairline.color,
            theme.strokes.hairline.color.opacity(0.55),
          ],
          startPoint: .top,
          endPoint: .bottom
        ),
        lineWidth: 0.75
      )
      .allowsHitTesting(false)
  }
}

/// Reusable opaque deep-graphite card surface (`#1B1F27`) with 1px top highlight.
struct ForgeSurfaceCard<Content: View>: View {
  var elevated: Bool = false
  var padding: CGFloat? = nil
  @Environment(\.forgeTheme) private var theme
  @ViewBuilder let content: Content

  var body: some View {
    let radius = theme.radii.card
    let fill = elevated ? theme.surfaces.cardElevated.color : theme.surfaces.card.color
    VStack(alignment: .leading, spacing: theme.metrics.rowGap) {
      content
    }
    .padding(padding ?? theme.metrics.cardPadding)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(fill, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
    .overlay {
      ForgeSpecularEdgeOverlay(cornerRadius: radius)
    }
    .shadow(
      color: theme.isDark ? Color.black.opacity(0.16) : Color.black.opacity(0.032),
      radius: theme.isDark ? 6 : 4,
      y: 1
    )
  }
}

/// Progressive disclosure container: renders concise L0/L1 summary by default and
/// reveals deeper L2-L4 plan/timeline/diagnostics only when explicitly expanded.
struct ForgeDisclosureCard<Summary: View, Detail: View>: View {
  let expandLabel: String
  let collapseLabel: String
  @State private var expanded: Bool = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.forgeTheme) private var theme
  @ViewBuilder let summary: Summary
  @ViewBuilder let detail: Detail

  init(
    expandLabel: String = "查看详情",
    collapseLabel: String = "收起详情",
    initiallyExpanded: Bool = false,
    @ViewBuilder summary: () -> Summary,
    @ViewBuilder detail: () -> Detail
  ) {
    self.expandLabel = expandLabel
    self.collapseLabel = collapseLabel
    self._expanded = State(initialValue: initiallyExpanded)
    self.summary = summary()
    self.detail = detail()
  }

  var body: some View {
    ForgeSurfaceCard {
      summary
      HStack {
        Button {
          if reduceMotion {
            expanded.toggle()
          } else {
            withAnimation(.easeOut(duration: 0.16)) { expanded.toggle() }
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
        Spacer(minLength: 0)
      }
      if expanded {
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.75)
        detail
      }
    }
  }
}

extension View {
  /// Scheme 1 Canvas-on-Glass main workspace container:
  /// opaque deep graphite (`#14171C`) rounded floating panel with 1px inner top highlight
  /// sitting beside the translucent dark frosted glass sidebar.
  func forgeWorkspaceCanvas(cornerRadius: CGFloat = ForgeTheme.precisionGraphite.radii.shell) -> some View {
    modifier(ForgeWorkspaceCanvasModifier(cornerRadius: cornerRadius))
  }
}

private struct ForgeWorkspaceCanvasModifier: ViewModifier {
  let cornerRadius: CGFloat
  @Environment(\.forgeTheme) private var theme

  func body(content: Content) -> some View {
    content
      .background(
        theme.surfaces.canvasOpaque.color,
        in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
      )
      .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
      .overlay {
        ForgeSpecularEdgeOverlay(cornerRadius: cornerRadius)
      }
      .shadow(color: theme.isDark ? Color.black.opacity(0.28) : Color(red: 0.06, green: 0.09, blue: 0.16, opacity: 0.07), radius: theme.isDark ? 14 : 10, y: theme.isDark ? 6 : 3)
  }
}
