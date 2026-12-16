import AppKit
import SwiftUI

/// High-signal 2-line task row following the refactored information hierarchy:
/// Line 1: Title (priority) + concise status label (no duplicate dot+pill).
/// Line 2: Project · latest meaningful progress (omitted if none) + relative time.
/// Secondary actions appear only on hover or selection; internal ID moves to detail/context menu.
struct TaskListRowView: View {
  let item: DetaillessActivityItem
  let isSelected: Bool
  let showProjectLabel: Bool
  let onSelect: () -> Void
  let onOpenActivity: () -> Void
  let onTriggerPrimary: () -> Void

  @Environment(\.forgeTheme) private var theme
  @State private var hovering = false

  private var dimensions: TaskSemanticDimensions { item.dimensions }
  private var actionPlan: TaskActionPlan { TaskActionPlan.forDimensions(dimensions) }

  private var subtitleText: String {
    var parts: [String] = []
    if showProjectLabel {
      if let project = item.projectName, !project.isEmpty {
        parts.append(project)
      } else if item.isStandalone {
        parts.append("独立任务")
      }
    }
    let summary = item.stageSummary.trimmingCharacters(in: .whitespacesAndNewlines)
    if !summary.isEmpty {
      parts.append(summary)
    }
    return parts.joined(separator: " · ")
  }

  private var relativeTimeText: String? {
    TaskRelativeTimeFormatter.relativeLabel(for: item.updatedAt)
  }

  var body: some View {
    Button(action: onSelect) {
      VStack(alignment: .leading, spacing: 5) {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
          Text(item.title)
            .font(.system(size: 13.5, weight: isSelected ? .semibold : .medium))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(2)
            .multilineTextAlignment(.leading)
            .layoutPriority(2)

          Spacer(minLength: 8)

          if hovering || isSelected {
            hoverActionButtons
          }

          statusLabel
        }

        if !subtitleText.isEmpty || relativeTimeText != nil {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            if !subtitleText.isEmpty {
              Text(subtitleText)
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
                .lineLimit(1)
            }
            Spacer(minLength: 8)
            if let time = relativeTimeText {
              Text(time)
                .font(.system(size: 11.5).monospacedDigit())
                .foregroundStyle(theme.ink.tertiary.color)
                .lineLimit(1)
            }
          }
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 10)
      .background(
        rowBackground,
        in: RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
          .strokeBorder(
            isSelected
              ? theme.semantic.accent.color.opacity(0.35)
              : (hovering ? theme.strokes.hairline.color : Color.clear),
            lineWidth: 1
          )
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { hovering = $0 }
    .animation(.easeOut(duration: 0.12), value: hovering)
    .contextMenu {
      Button(actionPlan.primary.title, action: onTriggerPrimary)
      Button("查看实时活动", action: onOpenActivity)
      Divider()
      Button("复制任务编号") {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(item.requirementId, forType: .string)
      }
    }
    .accessibilityIdentifier("forge.task.row.\(item.requirementId)")
  }

  private var rowBackground: Color {
    if isSelected {
      return theme.surfaces.sidebarSelection.color
    }
    if hovering {
      return theme.surfaces.controlSecondary.color.opacity(0.45)
    }
    return .clear
  }

  private var statusLabel: some View {
    let tone = dimensions.toneColor(in: theme)
    return Text(dimensions.primaryStatusLabel)
      .font(.system(size: 11.5, weight: .medium))
      .foregroundStyle(tone)
      .padding(.horizontal, 7)
      .padding(.vertical, 2)
      .background(tone.opacity(0.11), in: Capsule())
      .lineLimit(1)
  }

  private var hoverActionButtons: some View {
    HStack(spacing: 4) {
      Button(action: onOpenActivity) {
        ForgeIcon(.activity, size: 12.5)
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 24, height: 24)
          .background(
            theme.surfaces.controlSecondary.color,
            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
          )
      }
      .buttonStyle(.plain)
      .help("查看实时活动")

      Button(action: onTriggerPrimary) {
        ForgeIcon(actionPlan.primary.icon, size: 12.5)
          .foregroundStyle(theme.ink.primary.color)
          .frame(width: 24, height: 24)
          .background(
            theme.surfaces.controlSecondary.color,
            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
          )
      }
      .buttonStyle(.plain)
      .help(actionPlan.primary.title)
    }
  }
}
