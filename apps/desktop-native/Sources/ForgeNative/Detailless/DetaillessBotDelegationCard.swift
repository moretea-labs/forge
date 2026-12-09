import SwiftUI

/// Compact Scheme 1 L0/L1 Bot delegation & live status summary card (#649 item 2 & 6).
/// Shown inside the Bot empty state so users can immediately delegate work without
/// being forced to choose a project or model first.
struct DetaillessBotDelegationCard: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject var routingStore: DetaillessRoutingPolicyStore = .shared
  @Environment(\.forgeTheme) private var theme

  private var latestActivity: DetaillessActivityItem? {
    DetaillessActivityProjectionEngine.build(
      records: model.records,
      autopilotStatuses: model.planningAutopilotStatuses,
      projectName: model.semanticProject?.displayName
    ).first
  }

  private var pendingInboxCount: Int {
    DetaillessInboxProjectionEngine.build(from: model.relevantUserRequests).count
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      ForgeSurfaceCard(padding: 14) {
        HStack(spacing: 8) {
          Image(systemName: "sparkles")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.semantic.accent.color)
          Text("零门槛直接委派")
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Spacer(minLength: 8)
          ForgeStatusPill(
            status: .running,
            detail: routingStore.policy.selectionMode == .auto
              ? "Auto · \(routingStore.policy.optimizeFor.label)"
              : routingStore.policy.selectionMode.label
          )
        }
        Text("直接描述目标即可开始，无需预先选择项目或模型；已授权任务会在后台持续推进，关闭窗口或切换会话不会中断。")
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)

        HStack(spacing: 8) {
          quickDelegateChip("整理今日收件箱与待决策项")
          quickDelegateChip("检查当前项目运行态与阻塞项")
          if pendingInboxCount > 0 {
            Spacer(minLength: 4)
            Text("收件箱待处理 \(pendingInboxCount)")
              .font(.system(size: 10.5, weight: .medium).monospacedDigit())
              .foregroundStyle(theme.semantic.decision.color)
          }
        }
      }

      if let latest = latestActivity {
        ForgeSurfaceCard(elevated: false, padding: 14) {
          HStack(spacing: 8) {
            Text("最近任务摘要 · L0 / L1")
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(theme.ink.tertiary.color)
            Spacer(minLength: 6)
            ForgeStatusPill(status: latest.status)
          }
          Text(latest.title)
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          Text(latest.stageSummary)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(2)
        }
      }
    }
    .frame(maxWidth: 640, alignment: .leading)
    .accessibilityIdentifier("forge.detailless.bot.delegation.card")
  }

  private func quickDelegateChip(_ prompt: String) -> some View {
    Button {
      model.draft = prompt
    } label: {
      Text(prompt)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(theme.surfaces.cardElevated.color, in: Capsule())
        .overlay {
          Capsule().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.6)
        }
    }
    .buttonStyle(.plain)
  }
}
