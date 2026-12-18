import SwiftUI

/// Collapsible light-governance panel for Runtime v2 Assistant -> Specialist hierarchy.
struct RuntimeSpecialistHierarchySection: View {
  @StateObject private var store = RuntimeBotControlStore()
  @State private var isExpanded = false
  @State private var showArchived = false
  @Environment(\.forgeTheme) private var theme

  private var totalActiveSpecialists: Int {
    store.groups.reduce(0) { $0 + $1.activeSpecialistCount }
  }

  private var hasAnyArchived: Bool {
    store.groups.contains { group in
      group.specialists.contains { $0.lifecycle == .archived }
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 10) {
        Button {
          withAnimation(ForgeTheme.interactiveSpring) {
            isExpanded.toggle()
          }
        } label: {
          HStack(spacing: 6) {
            ForgeIcon(
              systemName: isExpanded ? "chevron.down" : "chevron.right",
              size: 10
            )
            .foregroundStyle(theme.ink.tertiary.color)
            .frame(width: 12)

            Text("二级专员治理")
              .font(.system(size: 13.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)

            ForgeMetaBadge(text: "\(totalActiveSpecialists)", tone: .neutral)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("settings.bot.specialists.toggle")

        Spacer()

        if isExpanded && hasAnyArchived {
          Button(showArchived ? "隐藏已归档" : "显示已归档") {
            showArchived.toggle()
          }
          .buttonStyle(.forgeGhost)
        }

        Button {
          store.refresh()
        } label: {
          ForgeIcon(systemName: "arrow.clockwise", size: 11.5)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 26, height: 26)
            .forgeHoverFill(cornerRadius: 7)
        }
        .buttonStyle(.plain)
        .help("同步 Runtime 专员配置")
        .accessibilityIdentifier("settings.bot.specialists.refresh")
      }

      if let errorMessage = store.errorMessage {
        Text(errorMessage)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.failed.color)
      }

      if isExpanded {
        if store.groups.isEmpty {
          Text(store.isLoading ? "正在读取 Runtime 配置…" : "尚未发现 v2 主助手与二级专员配置")
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(.leading, 18)
        } else {
          VStack(alignment: .leading, spacing: 12) {
            ForEach(store.groups) { group in
              assistantGroupCard(group)
            }
          }
        }
      }
    }
    .onAppear {
      store.refresh()
    }
  }

  @ViewBuilder
  private func assistantGroupCard(_ group: RuntimeAssistantGroup) -> some View {
    let visibleSpecialists = group.specialists.filter {
      showArchived || $0.lifecycle != .archived
    }

    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Text(group.assistant.name)
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        ForgeMetaBadge(text: "主助手", tone: .positive, showDot: true)
        ForgeMetaBadge(text: group.assistant.lifecycle.label, tone: .neutral)
        Spacer()
        Text("\(group.activeSpecialistCount) 个活跃专员")
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.tertiary.color)
      }

      if visibleSpecialists.isEmpty {
        Text("暂无活跃二级专员（主助手将按需自动创建并复用）")
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
          .padding(.leading, 4)
      } else {
        ForgeListContainer {
          ForEach(Array(visibleSpecialists.enumerated()), id: \.element.id) { index, specialist in
            specialistRow(specialist, showDivider: index < visibleSpecialists.count - 1)
          }
        }
      }
    }
  }

  private func specialistRow(
    _ specialist: RuntimeBotProfileSummary,
    showDivider: Bool
  ) -> some View {
    ForgeListRow(showDivider: showDivider) {
      HStack(spacing: 10) {
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(specialist.name)
              .font(.system(size: 12.5, weight: .medium))
              .foregroundStyle(
                specialist.lifecycle == .archived
                  ? theme.ink.tertiary.color : theme.ink.primary.color
              )
              .lineLimit(1)

            ForgeMetaBadge(
              text: specialist.lifecycle.label,
              tone: specialist.lifecycle == .pinned ? .positive : .neutral
            )

            if specialist.evolution.hasSilentEvolution {
              ForgeMetaBadge(
                text: "v\(specialist.evolution.version)",
                tone: .positive,
                showDot: true
              )
              .help(specialist.evolution.lastEvolutionSummary ?? "已静默进化")
            }

            if specialist.locked {
              ForgeMetaBadge(text: "已锁定", tone: .caution)
            }

            if specialist.evolution.consecutiveFailures > 0 {
              ForgeMetaBadge(
                text: "连败 \(specialist.evolution.consecutiveFailures)",
                tone: .caution
              )
            }
          }

          HStack(spacing: 6) {
            Text(specialist.botId)
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
            if !specialist.roleSummary.isEmpty {
              Text("· \(specialist.roleSummary)")
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.tertiary.color)
                .lineLimit(1)
            }
          }
        }

        Spacer(minLength: 8)

        if specialist.canRollback {
          Button {
            store.rollback(botId: specialist.botId)
          } label: {
            Text("回滚")
          }
          .buttonStyle(.forgeGhost)
          .help("回滚至最近一次进化快照")
        }

        Button {
          let next: RuntimeBotLifecycle =
            specialist.lifecycle == .pinned ? .reusable : .pinned
          store.setLifecycle(botId: specialist.botId, lifecycle: next)
        } label: {
          ForgeIcon(
            systemName: specialist.lifecycle == .pinned ? "pin.fill" : "pin",
            size: 11.5
          )
          .foregroundStyle(
            specialist.lifecycle == .pinned
              ? theme.ink.primary.color : theme.ink.tertiary.color
          )
          .frame(width: 26, height: 26)
          .forgeHoverFill(cornerRadius: 7)
        }
        .buttonStyle(.plain)
        .help(specialist.lifecycle == .pinned ? "取消常驻（恢复可复用）" : "设为常驻（防自动清理）")

        Button {
          store.toggleLocked(botId: specialist.botId)
        } label: {
          ForgeIcon(
            systemName: specialist.locked ? "lock.fill" : "lock.open",
            size: 11.5
          )
          .foregroundStyle(
            specialist.locked ? theme.semantic.decision.color : theme.ink.tertiary.color
          )
          .frame(width: 26, height: 26)
          .forgeHoverFill(cornerRadius: 7)
        }
        .buttonStyle(.plain)
        .help(specialist.locked ? "解锁（允许静默进化）" : "锁定（冻结当前规则，禁止自动进化）")
      }
    }
  }
}
