import SwiftUI

struct AgentInlineActivityStrip: View {
  @ObservedObject var model: NativeWorkspace
  let activeAutopilotItems: [DetaillessActivityItem]
  @Binding var expanded: Bool
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        if model.busy {
          ProgressView().controlSize(.small)
        } else {
          ForgeStatusDot(status: activeAutopilotItems.first?.status ?? .running)
        }
        Text(
          model.liveActivity?.lastActivity
            ?? model.liveActivity?.phase
            ?? activeAutopilotItems.first?.title
            ?? "后台任务推进中"
        )
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(1)

        if let count = model.liveActivity?.toolActivityCount, count > 0 {
          ForgeMetaBadge(text: "\(count) 步", tone: .neutral)
        } else if let firstTask = activeAutopilotItems.first {
          ForgeMetaBadge(text: firstTask.taskRef, tone: .neutral)
          if activeAutopilotItems.count > 1 {
            ForgeMetaBadge(text: "共 \(activeAutopilotItems.count) 项", tone: .positive)
          }
        }

        Spacer()

        if let firstTask = activeAutopilotItems.first {
          Button("前往活动") {
            NotificationCenter.default.post(name: .forgeOpenActivityItem, object: firstTask.id)
          }
          .buttonStyle(.forgeGhost)
        }

        if let events = model.liveActivity?.events, !events.isEmpty {
          Button(expanded ? "收起" : "展开") {
            withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
              expanded.toggle()
            }
          }
          .buttonStyle(.forgeGhost)
        }

        Button("查看活动") {
          NotificationCenter.default.post(
            name: .forgeOpenActivityPanel, object: activeAutopilotItems.first?.id)
        }
        .buttonStyle(.forgeGhost)
      }

      if expanded, let events = model.liveActivity?.events, !events.isEmpty {
        AgentRecentEvents(events: events)
          .padding(.top, 2)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 9)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
  }
}
