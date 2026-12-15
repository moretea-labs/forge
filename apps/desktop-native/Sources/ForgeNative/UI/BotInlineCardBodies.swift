import ForgeExtensionHost
import SwiftUI

struct BotInlineScheduleBody: View {
  let context: BotInlineCardContext

  @State private var busyScheduleId: String?
  @State private var notice: String?
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if context.schedulesLoading && context.schedules.isEmpty {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("正在读取定时任务…")
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
      } else if context.schedules.isEmpty {
        Text("当前项目下暂无定时任务（Schedule）。")
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
      } else {
        VStack(spacing: 6) {
          ForEach(context.schedules.prefix(5)) { schedule in
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                  Text(schedule.name)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  ForgeMetaBadge(
                    text: schedule.enabled ? "运行中" : "已暂停",
                    tone: schedule.enabled ? .positive : .neutral,
                    showDot: true
                  )
                }
                Text("\(schedule.trigger) · \(schedule.operation)")
                  .font(.system(size: 11))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
              }
              Spacer(minLength: 4)
              Button(schedule.enabled ? "暂停" : "恢复") {
                busyScheduleId = schedule.scheduleId
                Task {
                  let err = await context.onControlSchedule(
                    schedule, schedule.enabled ? .pause : .resume)
                  busyScheduleId = nil
                  if let err {
                    notice = err
                  } else {
                    context.onMarkResolved(
                      "\(schedule.enabled ? "已暂停" : "已恢复")定时任务「\(schedule.name)」")
                  }
                }
              }
              .buttonStyle(.forgeSecondary)
              .disabled(busyScheduleId != nil)

              Button("执行") {
                busyScheduleId = schedule.scheduleId
                Task {
                  let err = await context.onControlSchedule(schedule, .trigger)
                  busyScheduleId = nil
                  if let err {
                    notice = err
                  } else {
                    context.onMarkResolved("已触发定时任务「\(schedule.name)」")
                  }
                }
              }
              .buttonStyle(.forgeGhost)
              .disabled(busyScheduleId != nil || !schedule.enabled)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )
          }
        }
      }

      if let notice {
        Text(notice)
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.secondary.color)
      }

      HStack(spacing: 8) {
        Button("刷新") {
          Task { await context.onRefreshSchedules() }
        }
        .buttonStyle(.forgeSecondary)

        Button("打开 Schedule 页面 →") {
          context.onOpenSchedules()
        }
        .buttonStyle(.forgePrimary)
      }
    }
    .task {
      if context.schedules.isEmpty {
        await context.onRefreshSchedules()
      }
    }
  }
}

struct BotInlineWorkflowBody: View {
  let context: BotInlineCardContext
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if context.workflows.isEmpty {
        Text("当前暂无可用工作流，可前往工作流画布创建或安装工作流包。")
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
      } else {
        VStack(spacing: 6) {
          ForEach(context.workflows.prefix(5)) { wf in
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                  Text(wf.title ?? wf.workflowId)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  ForgeMetaBadge(
                    text: "v\(wf.version)",
                    tone: wf.isActive ? .positive : .neutral
                  )
                }
                let subCount = wf.childWorkflowDependencies.count
                Text(
                  subCount > 0
                    ? "含 \(subCount) 个子工作流 · 点击画布可展开对照"
                    : (wf.description ?? wf.workflowId)
                )
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.tertiary.color)
                .lineLimit(1)
              }
              Spacer(minLength: 4)
              Button("执行") {
                context.onRunWorkflowInBot(wf)
              }
              .buttonStyle(.forgeSecondary)

              Button("画布") {
                context.onOpenWorkflow(wf.workflowId)
              }
              .buttonStyle(.forgeGhost)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )
          }
        }
      }

      Button("打开工作流画布 →") {
        context.onOpenWorkflow(nil)
      }
      .buttonStyle(.forgePrimary)
    }
  }
}

struct BotInlineCredentialBody: View {
  let context: BotInlineCardContext
  @State private var togglingRef: String?
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if context.managedCredentials.isEmpty {
        Text("当前尚未登记受管凭据。")
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
      } else {
        VStack(spacing: 5) {
          ForEach(context.managedCredentials.prefix(5), id: \.credentialRef) { cred in
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                  Text(cred.label)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  ForgeMetaBadge(
                    text: cred.authorized ? "已授权" : "未授权",
                    tone: cred.authorized ? .positive : .neutral,
                    showDot: true
                  )
                }
                Text(cred.endpoint)
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
                  .truncationMode(.middle)
              }
              Spacer(minLength: 4)
              Button(cred.authorized ? "撤销" : "授权") {
                togglingRef = cred.credentialRef
                Task {
                  await context.onToggleCredentialAuth(cred.credentialRef, !cred.authorized)
                  togglingRef = nil
                  context.onMarkResolved("\(cred.authorized ? "已撤销" : "已授权")凭据「\(cred.label)」")
                }
              }
              .buttonStyle(.forgeSecondary)
              .disabled(togglingRef != nil)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )
          }
        }
      }

      Button("打开凭据管理面板 →") { context.onOpenCredentialVault() }
        .buttonStyle(.forgePrimary)
    }
  }
}

struct BotInlineExtensionBody: View {
  let context: BotInlineCardContext
  @State private var busyId: String?
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if context.extensions.isEmpty {
        Text("当前尚未安装扩展组件或子系统。")
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
      } else {
        VStack(spacing: 5) {
          ForEach(context.extensions.prefix(5), id: \.id) { ext in
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                  Text(ext.title)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  ForgeMetaBadge(
                    text: "v\(ext.activeVersion)",
                    tone: ext.enabled ? .positive : .neutral
                  )
                }
                Text(ext.kind == .component ? "消息流组件" : "内嵌子系统")
                  .font(.system(size: 10.5))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
              Spacer(minLength: 4)
              if ext.kind == .subsystem && ext.enabled {
                Button("打开") {
                  NotificationCenter.default.post(name: .forgeOpenSubsystem, object: ext.id)
                }
                .buttonStyle(.forgePrimary)
              }
              Button(ext.enabled ? "停用" : "启用") {
                busyId = ext.id
                Task {
                  await context.onToggleExtension(ext)
                  busyId = nil
                }
              }
              .buttonStyle(.forgeSecondary)
              .disabled(busyId != nil)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )
          }
        }
      }

      Button("打开扩展中心 →") { context.onOpenExtensions() }
        .buttonStyle(.forgePrimary)
    }
  }
}

struct BotInlineUsageBody: View {
  let context: BotInlineCardContext
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        statPill(title: "可用模型", value: "\(context.modelOptions.count)")
        statPill(title: "工作流", value: "\(context.workflows.count)")
        statPill(title: "Schedule", value: "\(context.schedules.count)")
        statPill(title: "扩展组件", value: "\(context.extensions.count)")
      }
      Button("查看详细用量与统计 →") { context.onOpenUsage() }
        .buttonStyle(.forgePrimary)
    }
  }

  private func statPill(title: String, value: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(value)
        .font(.system(size: 14, weight: .semibold, design: .monospaced))
        .foregroundStyle(theme.ink.primary.color)
      Text(title)
        .font(.system(size: 10.5))
        .foregroundStyle(theme.ink.tertiary.color)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 10, style: .continuous)
    )
  }
}
