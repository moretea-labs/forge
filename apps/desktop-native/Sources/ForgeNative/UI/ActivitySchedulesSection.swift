import SwiftUI

struct ActivitySchedulesGridView: View {
  let schedules: [ProjectScheduleDetail]
  let schedulesLoading: Bool
  let onTrigger: (ProjectScheduleDetail) -> Void
  let onToggle: (ProjectScheduleDetail) -> Void

  @Environment(\.forgeTheme) private var theme

  var body: some View {
    if schedules.isEmpty {
      HStack(spacing: 12) {
        ForgeInlineEmptyNotice("当前还没有配置定时任务，可在工作流中按需添加周期触发或自动化调度。")
        Spacer(minLength: 8)
        Button("前往工作流") {
          ForgeWindowRouter.shared.openAutomation(AutomationTab.workflows)
        }
        .buttonStyle(.forgeSecondary)
      }
    } else {
      VStack(alignment: .leading, spacing: 10) {
        ForgeSectionHeader("定时调度", count: schedules.count)
        ForgeListContainer {
          ForEach(Array(schedules.enumerated()), id: \.element.id) { idx, item in
            ForgeListRow(showDivider: idx < schedules.count - 1, verticalPadding: 11) {
              HStack(alignment: .center, spacing: 12) {
                ForgeIconBadge(
                  systemName: "clock",
                  tone: item.enabled ? .positive : .neutral,
                  size: 28
                )

                VStack(alignment: .leading, spacing: 3) {
                  HStack(spacing: 8) {
                    Text(item.name)
                      .font(.system(size: 13, weight: .semibold))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)

                    ForgeMetaBadge(
                      text: item.enabled ? "已启用" : "已暂停",
                      tone: item.enabled ? .positive : .neutral,
                      showDot: true
                    )
                  }

                  Text("\(item.trigger) · \(item.operation)")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(theme.ink.secondary.color)
                    .lineLimit(1)
                    .truncationMode(.middle)

                  if let metaLine = scheduleMetaLine(for: item) {
                    Text(metaLine)
                      .font(.system(size: 11))
                      .foregroundStyle(theme.ink.tertiary.color)
                      .lineLimit(1)
                  }
                }

                Spacer(minLength: 8)

                HStack(spacing: 6) {
                  Button(item.enabled ? "暂停" : "启用") { onToggle(item) }
                    .buttonStyle(.forgeGhost)
                    .disabled(schedulesLoading)

                  Button("立即触发") { onTrigger(item) }
                    .buttonStyle(.forgeSecondary)
                    .disabled(schedulesLoading || !item.enabled)
                }
              }
            }
          }
        }
      }
    }
  }

  private func scheduleMetaLine(for item: ProjectScheduleDetail) -> String? {
    var parts: [String] = []
    if !item.enabled, let reason = item.pausedReason?.trimmingCharacters(in: .whitespacesAndNewlines),
      !reason.isEmpty
    {
      parts.append("暂停原因：\(reason)")
    }
    if let next = item.nextEligibleAt, !next.isEmpty, item.enabled {
      parts.append("下次执行：\(next)")
    } else if let last = item.lastTriggeredAt, !last.isEmpty {
      parts.append("最近触发：\(last)")
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }
}

struct AutomationSchedulesSection: View {
  let repoId: String?
  let refresh: () async -> Void
  let control: (ProjectScheduleDetail, ProjectScheduleAction, String) async -> Void
  @ObservedObject var store: AutomationWorkspaceStore
  @Environment(\.forgeTheme) private var theme

  @ViewBuilder
  var body: some View {
    if let owner = repoId {
      if store.schedulesRepoId != owner
        || ((store.schedulesReadLoading || store.schedulesActionLoading) && store.schedules.isEmpty)
      {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("正在读取定时任务…")
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.secondary.color)
        }
        .padding(.vertical, 8)
      } else if let problem = store.schedulesError {
        HStack(spacing: 10) {
          ForgeIcon(systemName: "exclamationmark.triangle.fill", size: 11.5)
            .foregroundStyle(theme.semantic.decision.color)
          Text(problem)
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
            .textSelection(.enabled)
          Spacer(minLength: 8)
          Button("重试") { Task { await refresh() } }
            .buttonStyle(.forgeSecondary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        )
      } else {
        ActivitySchedulesGridView(
          schedules: store.schedules,
          schedulesLoading: (store.schedulesReadLoading || store.schedulesActionLoading),
          onTrigger: { item in
            Task { await control(item, .trigger, owner) }
          },
          onToggle: { item in
            Task {
              await control(
                item, item.enabled ? .pause : .resume, owner)
            }
          })
      }
    } else {
      HStack(spacing: 12) {
        ForgeInlineEmptyNotice("选择工作区后即可查看该仓库的定时任务。")
        Spacer(minLength: 8)
        Button("选择工作区") {
          ForgeWindowRouter.shared.navigate(to: DetaillessDestination.project)
        }
        .buttonStyle(.forgeSecondary)
      }
    }
  }
}
