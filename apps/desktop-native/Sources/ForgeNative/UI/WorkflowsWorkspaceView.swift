import SwiftUI

enum WorkflowFilterTab: String, CaseIterable, Identifiable {
  case all = "全部"
  case active = "已启用"
  case inactive = "已停用"
  case blueprints = "蓝图"
  var id: String { rawValue }
}

private struct WorkflowBlueprintItem: Identifiable {
  let id: String
  let workflowId: String
  let title: String
  let symbol: String
  let summary: String
  let prompt: String
}

/// First-class open-canvas Workflows & Automations workspace.
/// Restores registered workflow catalog, lifecycle activate/deactivate, event automation rules,
/// reusable workflow blueprints with live policy badges, and direct deep-links to security/credentials/schedules.
struct WorkflowsWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var sidebarCollapsed: Bool
  let onContinueInBot: (String) -> Void
  @State private var filter: WorkflowFilterTab = .all
  @State private var searchQuery = ""
  @State private var togglingWorkflowId: String?
  @Environment(\.forgeTheme) private var theme

  private let blueprints: [WorkflowBlueprintItem] = [
    WorkflowBlueprintItem(
      id: "bp-content-publish",
      workflowId: "content-publish",
      title: "内容发布与跨平台同步",
      symbol: "paperplane",
      summary: "草稿校验、素材整理与多渠道发布；默认启用外发前人工确认门禁。",
      prompt: "帮我配置或运行「content-publish」工作流：先检查待发布内容与外发确认策略，再生成执行计划。"
    ),
    WorkflowBlueprintItem(
      id: "bp-daily-inbox-brief",
      workflowId: "daily-inbox-brief",
      title: "每日收件箱与待办晨报",
      symbol: "envelope.badge",
      summary: "定时拉取未读邮件与待决策事项，按优先级整理摘要并输出今日行动清单。",
      prompt: "帮我创建并启用「daily-inbox-brief」工作流，每天早晨汇总邮件与收件箱待决策事项。"
    ),
    WorkflowBlueprintItem(
      id: "bp-repo-review-verify",
      workflowId: "repo-review-verify",
      title: "代码改动审查与自动化验证",
      symbol: "checkmark.shield",
      summary: "监听仓库改动或手动触发，自动执行测试、风险检查并输出结构化审查结论。",
      prompt: "帮我配置「repo-review-verify」工作流，对当前项目的关键改动执行自动化审查与回归验证。"
    ),
  ]

  private var activeCount: Int {
    model.workflowCatalog.filter(\.isActive).count
  }

  private var activeAutopilotItems: [DetaillessActivityItem] {
    DetaillessActivityProjectionEngine.build(
      records: model.records,
      autopilotStatuses: model.planningAutopilotStatuses,
      projectName: model.semanticProject?.displayName ?? model.project?.displayName
    )
    .filter { $0.actuallyRunning || $0.status == .waitingDecision }
  }

  private var filteredWorkflows: [WorkflowCatalogItem] {
    guard filter != .blueprints else { return [] }
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    return model.workflowCatalog.filter { wf in
      let matchesFilter: Bool = {
        switch filter {
        case .all: return true
        case .active: return wf.isActive
        case .inactive: return !wf.isActive
        case .blueprints: return false
        }
      }()
      guard matchesFilter else { return false }
      guard !q.isEmpty else { return true }
      return wf.displayTitle.localizedCaseInsensitiveContains(q)
        || wf.workflowId.localizedCaseInsensitiveContains(q)
        || (wf.description?.localizedCaseInsensitiveContains(q) ?? false)
    }
  }

  private var filteredBlueprints: [WorkflowBlueprintItem] {
    guard filter == .all || filter == .blueprints else { return [] }
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return blueprints }
    return blueprints.filter {
      $0.title.localizedCaseInsensitiveContains(q)
        || $0.workflowId.localizedCaseInsensitiveContains(q)
        || $0.summary.localizedCaseInsensitiveContains(q)
    }
  }

  var body: some View {
    ForgePageShell(
      title: "工作流",
      metaBadge: (
        activeCount > 0 ? .positive : .neutral,
        "\(activeCount) / \(model.workflowCatalog.count) 已启用"
      ),
      leadingExtra: {
        if sidebarCollapsed {
          ForgeFlatIconButton(systemName: "sidebar.left", helpText: "展开侧栏 (⌘\\)") {
            sidebarCollapsed = false
          }
        }
      },
      trailing: {
        HStack(spacing: 8) {
          ForgeSearchField(placeholder: "搜索工作流或蓝图…", text: $searchQuery)
            .frame(width: 190)
          ForgeInlineTabBar(
            options: WorkflowFilterTab.allCases,
            selection: $filter,
            title: { $0.rawValue }
          )
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: "刷新工作流目录",
            isLoading: model.workflowGovernanceLoading
          ) {
            Task { await model.loadWorkflowGovernance() }
          }
        }
      }
    ) {
      ScrollView {
        VStack(alignment: .leading, spacing: 22) {
          quickLinksStrip

          if let err = model.workflowGovernanceError, !err.isEmpty {
            HStack(spacing: 8) {
              Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.semantic.decision.color)
              Text(err)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
            )
          }

          if !activeAutopilotItems.isEmpty && filter != .blueprints {
            ForgeOpenSection("进行中的项目自治流", subtitle: "当前正在执行或等待确认的任务工作流。") {
              ForgeListContainer {
                ForEach(Array(activeAutopilotItems.enumerated()), id: \.element.id) { idx, item in
                  ForgeListRow(showDivider: idx < activeAutopilotItems.count - 1, verticalPadding: 9) {
                    HStack(spacing: 10) {
                      ForgeStatusDot(status: item.status)
                      VStack(alignment: .leading, spacing: 2) {
                        Text(item.title)
                          .font(.system(size: 12.5, weight: .medium))
                          .foregroundStyle(theme.ink.primary.color)
                          .lineLimit(1)
                        Text(item.blocker ?? item.stageSummary)
                          .font(.system(size: 11.5))
                          .foregroundStyle(theme.ink.secondary.color)
                          .lineLimit(1)
                      }
                      Spacer()
                      ForgeStatusPill(status: item.status)
                      Button("继续") {
                        onContinueInBot("继续跟进工作流任务 \(item.title) (\(item.taskRef))")
                      }
                      .buttonStyle(.forgeGhost)
                    }
                  }
                }
              }
            }
          }

          if filter != .blueprints {
            registeredWorkflowsSection
          }

          if !model.eventRules.isEmpty && filter != .blueprints {
            eventRulesSection
          }

          if !filteredBlueprints.isEmpty {
            blueprintsSection
          }
        }
        .frame(maxWidth: 920, alignment: .leading)
        .padding(theme.metrics.canvasPadding)
      }
      .task {
        await model.loadWorkflowGovernance()
      }
    }
    .accessibilityIdentifier("forge.unified.workflows.hub")
  }

  private var quickLinksStrip: some View {
    HStack(spacing: 8) {
      Button {
        NotificationCenter.default.post(name: .forgeOpenSettingsTab, object: SettingsTab.security)
      } label: {
        Label("授权策略矩阵", systemImage: "checkmark.shield")
      }
      .buttonStyle(.forgeSecondary)

      Button {
        NotificationCenter.default.post(name: .forgeOpenSettingsTab, object: SettingsTab.credentials)
      } label: {
        Label("凭据与密钥库", systemImage: "key")
      }
      .buttonStyle(.forgeSecondary)

      Button {
        NotificationCenter.default.post(name: .forgeOpenActivityMode, object: ActivityFilterTab.schedules)
      } label: {
        Label("定时调度", systemImage: "clock")
      }
      .buttonStyle(.forgeSecondary)

      Spacer()
    }
  }

  private var registeredWorkflowsSection: some View {
    ForgeOpenSection(
      "已注册工作流",
      subtitle: "由 Forge Runtime 托管的持久化工作流定义，支持启停生命周期与外发安全策略。"
    ) {
      if filteredWorkflows.isEmpty {
        ForgeInlineEmptyNotice(
          model.workflowCatalog.isEmpty
            ? "当前尚未注册持久化工作流。可直接从下方蓝图创建，或在对话中让 Forge 生成。"
            : "当前筛选条件下没有匹配的工作流。"
        )
      } else {
        ForgeListContainer {
          ForEach(Array(filteredWorkflows.enumerated()), id: \.element.id) { idx, wf in
            registeredWorkflowRow(wf, showDivider: idx < filteredWorkflows.count - 1)
          }
        }
      }
    }
  }

  private func registeredWorkflowRow(_ wf: WorkflowCatalogItem, showDivider: Bool) -> some View {
    let policy = model.workflowPolicy(for: wf.workflowId)
    let isBusy = togglingWorkflowId == wf.workflowId || model.workflowGovernanceLoading
    return ForgeListRow(showDivider: showDivider, verticalPadding: 11) {
      HStack(alignment: .top, spacing: 12) {
        VStack(alignment: .leading, spacing: 5) {
          HStack(spacing: 8) {
            Text(wf.displayTitle)
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            ForgeMetaBadge(
              text: wf.isActive ? "已启用" : "已停用",
              tone: wf.isActive ? .positive : .neutral,
              showDot: true
            )
            ForgeMetaBadge(text: wf.scopeLabel, tone: .neutral)
          }

          HStack(spacing: 8) {
            Text("\(wf.workflowId) · v\(wf.version) · \(wf.engine)")
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
            if !wf.capabilityDependencies.isEmpty {
              Text("依赖：\(wf.capabilityDependencies.joined(separator: ", "))")
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.secondary.color)
                .lineLimit(1)
            }
          }

          if let desc = wf.description, !desc.isEmpty {
            Text(desc)
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .fixedSize(horizontal: false, vertical: true)
          }

          if wf.hasMissingDependencies {
            let missing = (wf.missingCapabilityBindings + wf.missingChildWorkflows)
              .joined(separator: ", ")
            Label("缺少绑定依赖：\(missing)", systemImage: "exclamationmark.triangle")
              .font(.system(size: 11))
              .foregroundStyle(theme.semantic.decision.color)
          }

          HStack(spacing: 6) {
            Button {
              togglingWorkflowId = wf.workflowId
              Task {
                await model.saveWorkflowPolicy(
                  workflowId: wf.workflowId,
                  allowAutoLogin: !policy.allowAutoLogin,
                  requireApprovalBeforeExternalWrite: policy.requireApprovalBeforeExternalWrite,
                  notes: policy.notes
                )
                togglingWorkflowId = nil
              }
            } label: {
              ForgeMetaBadge(
                text: policy.allowAutoLogin ? "允许自动登录" : "禁止自动登录",
                tone: policy.allowAutoLogin ? .caution : .neutral
              )
            }
            .buttonStyle(.forgeGhost)
            .disabled(isBusy)
            .help("点击切换是否允许此工作流自动登录")

            Button {
              togglingWorkflowId = wf.workflowId
              Task {
                await model.saveWorkflowPolicy(
                  workflowId: wf.workflowId,
                  allowAutoLogin: policy.allowAutoLogin,
                  requireApprovalBeforeExternalWrite: !policy.requireApprovalBeforeExternalWrite,
                  notes: policy.notes
                )
                togglingWorkflowId = nil
              }
            } label: {
              ForgeMetaBadge(
                text: policy.requireApprovalBeforeExternalWrite ? "外发前人工确认" : "外发免确认",
                tone: policy.requireApprovalBeforeExternalWrite ? .positive : .caution
              )
            }
            .buttonStyle(.forgeGhost)
            .disabled(isBusy)
            .help("点击切换外发写操作前是否需要人工确认")
          }
        }

        Spacer(minLength: 8)

        HStack(spacing: 6) {
          Button("运行") {
            onContinueInBot("请按当前策略执行工作流 `\(wf.workflowId)`（\(wf.displayTitle)）并汇报结果。")
          }
          .buttonStyle(.forgeGhost)

          Button(wf.isActive ? "停用" : "启用") {
            togglingWorkflowId = wf.workflowId
            Task {
              await model.setWorkflowLifecycle(
                workflowId: wf.workflowId,
                action: wf.isActive ? "deactivate" : "activate",
                expectedRevision: wf.revision
              )
              togglingWorkflowId = nil
            }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(isBusy)
        }
      }
    }
  }

  private var eventRulesSection: some View {
    ForgeOpenSection("事件自动触发规则", subtitle: "监听系统与仓库事件并自动派发对应工作流。", showTopDivider: true) {
      ForgeListContainer {
        ForEach(Array(model.eventRules.enumerated()), id: \.element.id) { idx, rule in
          ForgeListRow(showDivider: idx < model.eventRules.count - 1, verticalPadding: 9) {
            HStack(spacing: 10) {
              VStack(alignment: .leading, spacing: 2) {
                Text(rule.name)
                  .font(.system(size: 12.5, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                HStack(spacing: 6) {
                  Text(rule.eventType)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                  if let target = rule.targetSummary, !target.isEmpty {
                    Text("→ \(target)")
                      .font(.system(size: 11))
                      .foregroundStyle(theme.ink.secondary.color)
                      .lineLimit(1)
                  }
                }
              }
              Spacer()
              ForgeMetaBadge(
                text: rule.enabled ? "已启用" : "已停用",
                tone: rule.enabled ? .positive : .neutral,
                showDot: true
              )
            }
          }
        }
      }
    }
  }

  private var blueprintsSection: some View {
    ForgeOpenSection("可复用工作流蓝图", subtitle: "直接交给 Forge 在对话中按当前项目上下文创建并绑定策略。", showTopDivider: filter == .all) {
      ForgeListContainer {
        ForEach(Array(filteredBlueprints.enumerated()), id: \.element.id) { idx, bp in
          let policy = model.workflowPolicy(for: bp.workflowId)
          ForgeListRow(showDivider: idx < filteredBlueprints.count - 1, verticalPadding: 11) {
            HStack(alignment: .top, spacing: 12) {
              Image(systemName: bp.symbol)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(theme.semantic.accent.color)
                .frame(width: 28, height: 28)
                .background(
                  theme.semantic.accentSoft.color,
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )

              VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                  Text(bp.title)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(theme.ink.primary.color)
                  Text(bp.workflowId)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
                Text(bp.summary)
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.secondary.color)
                  .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                  ForgeMetaBadge(
                    text: policy.allowAutoLogin ? "允许自动登录" : "禁止自动登录",
                    tone: policy.allowAutoLogin ? .caution : .neutral
                  )
                  ForgeMetaBadge(
                    text: policy.requireApprovalBeforeExternalWrite ? "外发前人工确认" : "外发免确认",
                    tone: policy.requireApprovalBeforeExternalWrite ? .positive : .caution
                  )
                }
                .padding(.top, 2)
              }

              Spacer(minLength: 8)

              Button("在对话中创建") {
                onContinueInBot(bp.prompt)
              }
              .buttonStyle(.forgeSecondary)
            }
          }
        }
      }
    }
  }
}
