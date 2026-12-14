import ForgeExtensionHost
import SwiftUI

enum ActivityFilterTab: String, CaseIterable, Identifiable {
  case all = "全部"
  case running = "推进中"
  case decision = "待确认"
  case schedules = "定时任务"
  case delivered = "已交付"
  var id: String { rawValue }
}

enum ActivityDetailMode: String, CaseIterable, Identifiable {
  case timeline = "时间轴"
  case tree = "执行树"
  var id: String { rawValue }
}

/// Global Activity Mission Control:
/// Left open-canvas activity list + 0.5pt hairline + full-height right detail pane
/// supporting both longitudinal Timeline and on-demand Execution Tree views.
struct ActivityWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var sidebarCollapsed: Bool
  @Binding var filter: ActivityFilterTab
  @Binding var selectedItemId: String?
  let onContinueInBot: (String) -> Void
  @State private var detailMode: ActivityDetailMode = .timeline
  @State private var searchQuery = ""
  @State private var controllingRequirementId: String?
  @Environment(\.forgeTheme) private var theme

  @State private var detail: RequirementRecordDetail?
  @State private var detailError: String?
  @State private var detailGeneration = 0

  private func matchingItems(_ allItems: [DetaillessActivityItem]) -> [DetaillessActivityItem] {
    let base: [DetaillessActivityItem] = {
      switch filter {
      case .all:
        return allItems
      case .running:
        return allItems.filter { $0.actuallyRunning }
      case .decision:
        return allItems.filter {
          $0.status == .waitingDecision || $0.status == .blocked || $0.status == .failed
        }
      case .delivered:
        return allItems.filter { $0.status == .delivered }
      case .schedules:
        return []
      }
    }()
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return base }
    return base.filter {
      $0.title.localizedCaseInsensitiveContains(q)
        || $0.taskRef.localizedCaseInsensitiveContains(q)
        || $0.stageSummary.localizedCaseInsensitiveContains(q)
        || ($0.blocker?.localizedCaseInsensitiveContains(q) ?? false)
    }
  }

  var body: some View {
    let allItems = filter == .schedules ? [] : model.globalActivityItems
    let filteredItems = matchingItems(allItems)
    let selectedItem = filteredItems.first { $0.id == selectedItemId } ?? filteredItems.first
    let runningCount = allItems.filter(\.actuallyRunning).count
    ForgePageShell(
      title: "活动",
      statusPill: runningCount > 0 ? (.running, "\(runningCount) 项推进中") : nil,
      leadingExtra: {
        if sidebarCollapsed {
          ForgeFlatIconButton(systemName: "sidebar.left", helpText: "展开侧栏 (⌘\\)") {
            sidebarCollapsed = false
          }
        }
      },
      trailing: {
        HStack(spacing: 8) {
          ForgeInlineTabBar(
            options: ActivityFilterTab.allCases,
            selection: $filter,
            title: { $0.rawValue }
          )
          Button("工作流") {
            NotificationCenter.default.post(
              name: .forgeNavigateDestination, object: DetaillessDestination.workflows)
          }
          .buttonStyle(.forgeGhost)
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: "刷新活动",
            isLoading: filter == .schedules ? model.schedulesLoading : model.globalActivityLoading
          ) {
            Task {
              await reloadActiveTab()
              if let id = detail?.requirementId, filter != .schedules {
                await readDetail(id)
              }
            }
          }
        }
      },
      content: {
        if filter == .schedules {
          ScrollView {
            VStack(alignment: .leading, spacing: 16) {
              schedulesSection
            }
            .frame(maxWidth: 920, alignment: .leading)
            .padding(theme.metrics.canvasPadding)
          }
        } else {
          HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 0) {
              HStack(spacing: 8) {
                ForgeSearchField(placeholder: "筛选活动标题、编号或阻塞原因…", text: $searchQuery)
                if !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                  ForgeMetaBadge(text: "\(filteredItems.count) / \(allItems.count)", tone: .neutral)
                }
              }
              .padding(.horizontal, theme.metrics.canvasPadding)
              .padding(.top, 14)
              .padding(.bottom, 8)

              if let problem = model.globalActivityError {
                Text("活动未能更新。" + problem).font(.caption).textSelection(.enabled)
              }
              if model.globalActivityLoading && allItems.isEmpty {
                ProgressView("正在读取全部任务…")
              } else if filteredItems.isEmpty && model.globalActivityError == nil {
                ScrollView {
                  let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
                  if !trimmed.isEmpty {
                    ForgeInlineEmptyNotice("未找到与「\(trimmed)」匹配的活动记录。") {
                      Button("清空搜索") {
                        searchQuery = ""
                      }
                      .buttonStyle(.forgeSecondary)
                    }
                    .padding(.horizontal, theme.metrics.canvasPadding)
                    .padding(.vertical, 8)
                  } else {
                    ForgeInlineEmptyNotice("当前筛选下没有活动记录。") {
                      Button("在对话中交代新任务") {
                        onContinueInBot("")
                      }
                      .buttonStyle(.forgeSecondary)
                    }
                    .padding(.horizontal, theme.metrics.canvasPadding)
                    .padding(.vertical, 8)
                  }
                }
              } else {
                ScrollView {
                  ForgeListContainer {
                    ForEach(Array(filteredItems.enumerated()), id: \.element.id) { idx, item in
                      let isSelected = selectedItem?.id == item.id
                      Button {
                        selectedItemId = item.id
                      } label: {
                        ForgeListRow(
                          showDivider: idx < filteredItems.count - 1,
                          selected: isSelected,
                          verticalPadding: 10
                        ) {
                          HStack(spacing: 10) {
                            ForgeStatusDot(status: item.status)
                            VStack(alignment: .leading, spacing: 2) {
                              Text(item.title)
                                .font(.system(size: 12.5, weight: isSelected ? .semibold : .medium))
                                .foregroundStyle(theme.ink.primary.color)
                                .lineLimit(1)
                              Text(item.blocker ?? item.stageSummary)
                                .font(.system(size: 11.5))
                                .foregroundStyle(
                                  item.blocker != nil
                                    ? theme.semantic.decision.color : theme.ink.secondary.color
                                )
                                .lineLimit(1)
                            }
                            Spacer(minLength: 8)
                            ForgeStatusPill(status: item.status)
                          }
                        }
                      }
                      .buttonStyle(.plain)
                    }
                  }
                  .padding(.horizontal, theme.metrics.canvasPadding)
                  .padding(.vertical, 8)
                }
              }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if let detail = selectedItem {
              Rectangle()
                .fill(theme.strokes.hairline.color)
                .frame(width: 0.5)
              activityDetailPane(detail)
                .task(id: detail.requirementId) {
                  await readDetail(detail.requirementId)
                }
                .frame(width: 390)
                .frame(maxHeight: .infinity)
            }
          }
        }
      }
    )
    .task(id: filter == .schedules) { await reloadActiveTab() }
  }

  private func readDetail(_ id: String) async {
    detailGeneration += 1
    let generation = detailGeneration
    detail = nil
    detailError = nil
    do {
      let result = try await model.readGlobalRequirementDetail(id)
      guard !Task.isCancelled, detailGeneration == generation else { return }
      detail = result
    } catch {
      if !Task.isCancelled && detailGeneration == generation {
        detailError = error.localizedDescription
      }
    }
  }

  private func activityDetailPane(_ item: DetaillessActivityItem) -> some View {
    VStack(spacing: 0) {
      HStack(spacing: 8) {
        Text(item.title)
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        Spacer()
        ForgeInlineTabBar(
          options: ActivityDetailMode.allCases,
          selection: $detailMode,
          title: { $0.rawValue }
        )
      }
      .padding(.horizontal, 14)
      .frame(height: 40)

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          HStack(spacing: 8) {
            ForgeStatusPill(status: item.status)
            Text(item.taskRef)
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
          }

          if let detail, detail.requirementId == item.requirementId {
            if !detail.outcomeStatement.isEmpty {
              Text("目标").font(.headline)
              Text(detail.outcomeStatement).textSelection(.enabled)
            }
            if !detail.progressSummary.isEmpty {
              Text("当前进展").font(.headline)
              Text(detail.progressSummary).textSelection(.enabled)
            }
            if !detail.blockingDependencyIds.isEmpty {
              Text("等待任务 " + detail.blockingDependencyIds.joined(separator: "、"))
            }
            if !detail.remainingWork.isEmpty {
              DisclosureGroup("尚待完成") {
                Text(detail.remainingWork.joined(separator: "\n")).textSelection(.enabled)
              }
            }
            if !detail.acceptedEvidenceRefs.isEmpty {
              Text("已验收成果").font(.headline)
              Text(detail.acceptedEvidenceRefs.joined(separator: "\n")).textSelection(.enabled)
            }
          } else if let detailError {
            Text(detailError).textSelection(.enabled)
            Button("重新读取详情") { Task { await readDetail(item.requirementId) } }
          } else {
            ProgressView("正在核对任务…")
          }

          if detailMode == .tree {
            activityTreeView(item)
          } else {
            activityTimelineView(item)
          }

          Rectangle()
            .fill(theme.strokes.hairline.color)
            .frame(height: 0.5)

          VStack(alignment: .leading, spacing: 8) {
            if let projectName = item.projectName { detailLine("工作区", projectName) }
            ForgeContentRenderView(
              text: item.stageSummary,
              style: .from(theme, compact: true),
              componentResolver: { componentId in
                model.extensionHost.resolveActiveComponent(id: componentId)
              },
              onComponentAction: { action, payload in
                model.handleExtensionAction(action: action, payload: payload)
              },
              onComponentInvoke: { action, payload in
                try await model.invokeExtensionHostBridge(actionName: action, params: payload)
              }
            )
            if let blocker = item.blocker { detailLine("阻塞", blocker) }
          }

          if model.autopilotOutcomeUnknown(for: item.requirementId) {
            HStack(spacing: 8) {
              Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.semantic.decision.color)
              Text("上次控制操作结果未确认，请先核对状态，切勿盲目重试。")
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
              Spacer()
              Button("核对状态") {
                Task { _ = await model.loadAutopilotStatus(item.requirementId) }
              }
              .buttonStyle(.forgeSecondary)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(
              theme.surfaces.canvasOpaque.color,
              in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
            )
          }

          ForgeDisclosureRow(showDivider: false) {
            HStack(spacing: 6) {
              Image(systemName: "doc.text.magnifyingglass")
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
              Text("执行与证据详情（按需展开）")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              if item.evidenceCount > 0 {
                ForgeMetaBadge(text: "\(item.evidenceCount) 条证据", tone: .neutral)
              }
            }
          } detail: {
            let autopilot = model.planningAutopilotStatuses[item.requirementId]
            VStack(alignment: .leading, spacing: 5) {
              detailLine("来源", autopilot != nil ? "Forge Autopilot" : "项目需求状态")
              if let planId = item.currentPlanId { detailLine("计划", planId) }
              if let opId = autopilot?.pendingProcessId ?? autopilot?.pendingCommandRequestId
                ?? item.runId
              {
                detailLine("操作", opId)
              }
              if let usedModel = item.model, !usedModel.isEmpty { detailLine("模型", usedModel) }
              if let reqRev = autopilot?.requirementRevision {
                let approvedText = autopilot?.approvedRevision.map { " / 已批 r\($0)" } ?? ""
                detailLine("版本", "r\(reqRev)\(approvedText)")
              }
              if let stopReason = autopilot?.stopReason, !stopReason.isEmpty {
                detailLine("原因", stopReason)
              }
              detailLine("轮次", "\(item.turns) 轮")
              if let autopilot, autopilot.toolCalls > 0 || autopilot.totalTokens > 0 {
                let toolCap = autopilot.maxToolCalls.map { "/\($0)" } ?? ""
                let tokenCap = autopilot.maxTotalTokens.map { "/\($0)" } ?? ""
                detailLine(
                  "调用",
                  "\(autopilot.toolCalls)\(toolCap) 次 · \(autopilot.totalTokens)\(tokenCap) tok")
              }
              detailLine("证据", "\(item.evidenceCount) 条")
              detailLine(
                "观测",
                (autopilot?.updatedAt ?? item.updatedAt).flatMap { $0.isEmpty ? nil : $0 }
                  ?? "未知 (Stale)"
              )
            }
          }
        }
        .padding(14)
      }

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      HStack(spacing: 6) {
        let isBusy =
          model.planningAutopilotStatuses[item.requirementId] == nil
          || model.globalActivityError != nil || controllingRequirementId == item.requirementId
          || model.autopilotLoading
        let outcomeUnknown = model.autopilotOutcomeUnknown(for: item.requirementId)
        if item.actuallyRunning && !outcomeUnknown {
          Button("暂停") {
            runAutopilotControl(item, operation: "pause")
          }
          .buttonStyle(.forgeSecondary)
          .disabled(isBusy)
        } else if item.status == .paused && !outcomeUnknown {
          Button("恢复") {
            runAutopilotControl(item, operation: "resume")
          }
          .buttonStyle(.forgeSecondary)
          .disabled(isBusy)
        }
        if (item.actuallyRunning || item.status == .waitingDecision) && !outcomeUnknown {
          Button("撤销") {
            runAutopilotControl(item, operation: "revoke")
          }
          .buttonStyle(.forgeDestructive)
          .disabled(isBusy)
        }
        Spacer()
        if item.status == .waitingDecision {
          Button("待我确认") {
            NotificationCenter.default.post(
              name: .forgeNavigateDestination, object: DetaillessDestination.inbox)
          }
          .buttonStyle(.forgeGhost)
        }
        if item.requirementActive {
          Button("继续对话 →") {
            onContinueInBot(item.requirementId)
          }
          .buttonStyle(.forgePrimary)
          .disabled(model.busy)
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)
    }
    .background(theme.surfaces.canvasRecessed.color)
  }

  private func runAutopilotControl(_ item: DetaillessActivityItem, operation: String) {
    controllingRequirementId = item.requirementId
    Task {
      defer { controllingRequirementId = nil }
      guard let detail = model.planningAutopilotStatuses[item.requirementId],
        model.globalActivityError == nil,
        !model.autopilotOutcomeUnknown(for: item.requirementId)
      else { return }
      _ = await model.controlAutopilot(
        requirementId: item.requirementId,
        operation: operation,
        expectedRequirementRevision: detail.requirementRevision
      )
      await model.loadGlobalActivity()
    }
  }

  private func activityTimelineView(_ item: DetaillessActivityItem) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      timelineStepRow(
        title: "1. 任务受理与上下文解析",
        subtitle: item.projectName.map { "绑定工作区：\($0)" } ?? "个人助手上下文就绪",
        done: true
      )
      timelineStepRow(
        title: "2. 阶段推进",
        subtitle: item.stageSummary,
        done: item.status == .delivered,
        active: item.actuallyRunning
      )
      if let blocker = item.blocker, !blocker.isEmpty {
        timelineStepRow(
          title: "3. 等待决策 / 阻塞点",
          subtitle: blocker,
          done: false,
          warning: true
        )
      } else {
        timelineStepRow(
          title: item.status == .delivered ? "3. 已交付结果" : "3. 交付与归档",
          subtitle: item.status == .delivered ? "已完成输出并同步状态" : "待当前阶段完成后进入",
          done: item.status == .delivered
        )
      }
    }
  }

  private func timelineStepRow(
    title: String,
    subtitle: String,
    done: Bool,
    active: Bool = false,
    warning: Bool = false
  ) -> some View {
    HStack(alignment: .top, spacing: 10) {
      Circle()
        .fill(
          warning
            ? theme.semantic.decision.color
            : (done
              ? theme.semantic.delivered.color
              : (active ? theme.semantic.accent.color : theme.ink.tertiary.color))
        )
        .frame(width: 7, height: 7)
        .padding(.top, 5)
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
        Text(subtitle)
          .font(.system(size: 11.5))
          .foregroundStyle(warning ? theme.semantic.decision.color : theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  private func activityTreeView(_ item: DetaillessActivityItem) -> some View {
    VStack(spacing: 10) {
      treeNodeBox(
        title: item.title,
        meta: item.taskRef,
        tone: .accent
      )
      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(width: 1, height: 12)
      HStack(spacing: 8) {
        treeNodeBox(
          title: "上下文与计划",
          meta: item.currentPlanId ?? "自动规划",
          tone: .positive
        )
        treeNodeBox(
          title: "当前阶段",
          meta: item.actuallyRunning ? "运行中" : item.status.label,
          tone: item.blocker != nil ? .caution : .neutral
        )
      }
      if let blocker = item.blocker, !blocker.isEmpty {
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(width: 1, height: 12)
        treeNodeBox(
          title: "人工确认 / 阻塞门禁",
          meta: blocker,
          tone: .caution
        )
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity)
    .background(
      theme.surfaces.canvasOpaque.color,
      in: RoundedRectangle(cornerRadius: 8, style: .continuous)
    )
  }

  private func treeNodeBox(title: String, meta: String, tone: ForgeNeutralTone) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(title)
        .font(.system(size: 11.5, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(1)
      Text(meta)
        .font(.system(size: 10.5, design: .monospaced))
        .foregroundStyle(
          tone == .caution ? theme.semantic.decision.color : theme.ink.tertiary.color
        )
        .lineLimit(2)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 8)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 6, style: .continuous)
    )
  }

  private func reloadActiveTab() async {
    if filter == .schedules {
      model.page = .schedule
      await model.loadSchedulePage()
    } else {
      model.page = .requirement
      async let statuses: Void = model.refreshPlanningAutopilotStatuses()
      await model.loadGlobalActivity()
      await statuses
    }
  }

  @ViewBuilder
  private var schedulesSection: some View {
    if model.schedules.isEmpty {
      ForgeInlineEmptyNotice("当前还没有配置定时任务。") {
        Button("前往工作流配置") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.workflows)
        }
        .buttonStyle(.forgeSecondary)
      }
    } else {
      ForgeSectionHeader("定时任务", count: model.schedules.count)
      ForgeListContainer {
        ForEach(Array(model.schedules.enumerated()), id: \.element.id) { idx, item in
          ForgeListRow(showDivider: idx < model.schedules.count - 1, verticalPadding: 10) {
            HStack(spacing: 12) {
              VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                  Text(item.name)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(theme.ink.primary.color)
                  ForgeMetaBadge(
                    text: item.enabled ? "已启用" : "已暂停",
                    tone: item.enabled ? .positive : .neutral,
                    showDot: true
                  )
                }
                Text("\(item.trigger) · \(item.operation)")
                  .font(.system(size: 11, design: .monospaced))
                  .foregroundStyle(theme.ink.secondary.color)
                if let next = item.nextEligibleAt ?? item.lastTriggeredAt, !next.isEmpty {
                  Text(item.nextEligibleAt != nil ? "下次执行：\(next)" : "最近触发：\(next)")
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
              }
              Spacer()
              HStack(spacing: 6) {
                Button("立即触发") {
                  model.page = .schedule
                  Task { await model.controlSchedule(item, action: .trigger) }
                }
                .buttonStyle(.forgeGhost)
                .disabled(model.schedulesLoading)

                Button(item.enabled ? "暂停" : "恢复") {
                  model.page = .schedule
                  Task {
                    await model.controlSchedule(item, action: item.enabled ? .pause : .resume)
                  }
                }
                .buttonStyle(.forgeSecondary)
                .disabled(model.schedulesLoading)
              }
            }
          }
        }
      }
    }
  }

  private func detailLine(_ label: String, _ value: String) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(label)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.tertiary.color)
        .frame(width: 44, alignment: .leading)
      Text(value)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)
        .textSelection(.enabled)
    }
  }
}
