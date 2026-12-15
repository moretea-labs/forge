import SwiftUI

struct ActivitySchedulesGridView: View {
  let schedules: [ProjectScheduleDetail]
  let schedulesLoading: Bool
  let onTrigger: (ProjectScheduleDetail) -> Void
  let onToggle: (ProjectScheduleDetail) -> Void

  @Environment(\.forgeTheme) private var theme

  var body: some View {
    if schedules.isEmpty {
      ForgeSpatialTile(recessed: true, cornerRadius: 18, horizontalPadding: 20, verticalPadding: 22)
      {
        HStack(spacing: 14) {
          ForgeIconBadge(systemName: "clock.arrow.circlepath", tone: .neutral, size: 34)
          VStack(alignment: .leading, spacing: 3) {
            Text("当前还没有配置定时任务")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            Text("可在工作流中按需添加周期触发或自动化调度。")
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.secondary.color)
          }
          Spacer()
          Button("前往工作流") {
            NotificationCenter.default.post(
              name: .forgeOpenAutomationTab, object: AutomationTab.workflows)
          }
          .buttonStyle(.forgeSecondary)
        }
      }
    } else {
      ForgeSectionHeader("定时调度", count: schedules.count)
      LazyVGrid(
        columns: [GridItem(.adaptive(minimum: 320, maximum: 500), spacing: 14)],
        spacing: 14
      ) {
        ForEach(schedules) { item in
          ForgeSpatialTile(cornerRadius: 16, horizontalPadding: 16, verticalPadding: 15) {
            VStack(alignment: .leading, spacing: 10) {
              HStack(spacing: 8) {
                ForgeIconBadge(
                  systemName: "clock",
                  tone: item.enabled ? .positive : .neutral,
                  size: 28
                )
                VStack(alignment: .leading, spacing: 2) {
                  Text(item.name)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  Text("\(item.trigger) · \(item.operation)")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(theme.ink.secondary.color)
                    .lineLimit(1)
                }
                Spacer()
                ForgeMetaBadge(
                  text: item.enabled ? "已启用" : "已暂停",
                  tone: item.enabled ? .positive : .neutral,
                  showDot: true
                )
              }

              if let next = item.nextEligibleAt ?? item.lastTriggeredAt, !next.isEmpty {
                Text(item.nextEligibleAt != nil ? "下次执行：\(next)" : "最近触发：\(next)")
                  .font(.system(size: 11))
                  .foregroundStyle(theme.ink.tertiary.color)
              }

              HStack(spacing: 8) {
                Spacer()
                Button("立即触发") { onTrigger(item) }
                  .buttonStyle(.forgeGhost)
                  .disabled(schedulesLoading)

                Button(item.enabled ? "暂停" : "恢复") { onToggle(item) }
                  .buttonStyle(.forgeSecondary)
                  .disabled(schedulesLoading)
              }
            }
          }
        }
      }
    }
  }
}

struct AutomationSchedulesSection: View {
  let repoId: String?
  let refresh: () async -> Void
  let control: (ProjectScheduleDetail, ProjectScheduleAction, String) async -> Void
  @ObservedObject var store: AutomationWorkspaceStore
  @ViewBuilder
  var body: some View {
    if let owner = repoId {
      if store.schedulesRepoId != owner
        || ((store.schedulesReadLoading || store.schedulesActionLoading) && store.schedules.isEmpty)
      {
        ProgressView("正在读取定时任务…")
      } else if let problem = store.schedulesError {
        Text(problem).textSelection(.enabled)
        Button("刷新核对") { Task { await refresh() } }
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
      Text("选择工作区后即可查看该仓库的定时任务。")
      Button("选择工作区") {
        NotificationCenter.default.post(
          name: .forgeNavigateDestination, object: DetaillessDestination.project)
      }
    }
  }
}
