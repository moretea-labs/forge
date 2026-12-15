import SwiftUI

struct AgentRecentEvents: View {
  let events: [AgentLiveActivityEvent]
  @Environment(\.forgeTheme) private var theme
  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      ForEach(events.suffix(4)) { ev in
        HStack(spacing: 8) {
          Circle()
            .fill(
              ev.status == "completed"
                ? theme.semantic.delivered.color
                : (ev.status == "failed"
                  ? theme.semantic.decision.color : theme.semantic.accent.color)
            )
            .frame(width: 5, height: 5)
          Text(ev.displayTitle)
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          if let duration = ev.durationLabel {
            Text(duration)
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
          }
          Spacer()
          Text(ev.statusLabel)
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.secondary.color)
        }
      }
    }
  }
}
