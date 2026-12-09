import SwiftUI

enum ForgeWorkflowFilter: String, CaseIterable, Identifiable {
  case all = "全部"
  case active = "已启用"
  case inactive = "已停用"
  case blueprints = "蓝图"

  var id: String { rawValue }
}

/// First-class Workflows & Automations Hub inside Activity.
/// Surfaces live registered Forge Workflows (with lifecycle activate/deactivate),
/// active project autopilot workflows, reusable automation blueprints
/// (with live persisted auto-login & external-write policy badges), search/filter,
/// and direct deep-links to Authorizations, Credentials Vault, and Schedules.
struct ForgeWorkflowsHubView: View {
  @ObservedObject var model: NativeWorkspace
  var onOpenSchedules: (() -> Void)? = nil
  let onLaunchWorkflowInBot: (String) -> Void
  @Environment(\.forgeTheme) private var theme
  @State private var togglingWorkflowId: String?
  @State private var searchQuery = ""
  @State private var filter: ForgeWorkflowFilter = .all

  private var activeAutopilotItems: [DetaillessActivityItem] {
    DetaillessActivityProjectionEngine.build(
      records: model.records,
      autopilotStatuses: model.planningAutopilotStatuses,
      projectName: model.semanticProject?.displayName ?? model.project?.displayName
    )
    .filter { $0.actuallyRunning || $0.status == .waitingDecision }
  }

  private var filteredRegisteredWorkflows: [WorkflowCatalogItem] {
    guard filter != .blueprints else { return [] }
    let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    return model.workflowCatalog.filter { wf in
      let matchesStatus: Bool = {
        switch filter {
        case .all: return true
        case .active: return wf.isActive
        case .inactive: return !wf.isActive
        case .blueprints: return false
        }
      }()
      guard matchesStatus else { return false }
      guard !trimmed.isEmpty else { return true }
      return wf.displayTitle.localizedCaseInsensitiveContains(trimmed)
        || wf.workflowId.localizedCaseInsensitiveContains(trimmed)
        || (wf.description?.localizedCaseInsensitiveContains(trimmed) ?? false)
    }
  }

  private var filteredBlueprints: [WorkflowBlueprint] {
    guard filter == .all || filter == .blueprints else { return [] }
    let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return blueprints }
    return blueprints.filter { bp in
      bp.title.localizedCaseInsensitiveContains(trimmed)
        || bp.summary.localizedCaseInsensitiveContains(trimmed)
        || bp.triggerLabel.localizedCaseInsensitiveContains(trimmed)
        || bp.authBoundary.localizedCaseInsensitiveContains(trimmed)
    }
  }

  private struct WorkflowBlueprint: Identifiable {
    let id: String
    let title: String
    let symbol: String
    let triggerLabel: String
    let authBoundary: String
    let summary: String
    let prompt: String
  }

  private let blueprints: [WorkflowBlueprint] = [
    WorkflowBlueprint(
      id: "content-publish",
      title: "内容发布工作流（如小红书 / 社交平台）",
      symbol: "paperplane.circle",
      triggerLabel: "手动触发 / 定时发布",
      authBoundary: "需要浏览器登录态授权 · 发布前可设为人工确认",
      summary: "整理图文草稿、打开目标创作后台、核对排版与标签并提交发布。",
      prompt: "帮我设计并配置一个内容发布 Workflow（例如小红书发布）：明确所需浏览器登录态、自动登录权限边界、发布前人工确认节点以及失败回执格式。"
    ),
    WorkflowBlueprint(
      id: "daily-inbox-brief",
      title: "每日收件箱与待办巡检",
      symbol: "envelope.badge.shield.half.filled",
      triggerLabel: "每日定时 · 仅只读汇总",
      authBoundary: "Gmail / Calendar / Tasks 只读授权",
      summary: "汇总当日重要邮件与日程冲突，将高优先级待拍板事项推送至 Forge Inbox。",
      prompt: "帮我创建一个每日定时巡检 Workflow：读取今日重要邮件与日历安排，筛选需要决策的事项并汇总到 Inbox，不自动执行删除或外发。"
    ),
    WorkflowBlueprint(
      id: "repo-review-verify",
      title: "代码改动审查与自动化验证",
      symbol: "checkmark.seal",
      triggerLabel: "按需触发 / 合并前检查",
      authBoundary: "当前授权仓库 + Worktree 隔离",
      summary: "检查未提交改动、运行项目测试与安全扫描，输出可复核的验收证据。",
      prompt: "帮我建立一个当前项目的代码审查与验证 Workflow：检查 git diff、运行关键测试与 forge security scan，并整理验收摘要。"
    ),
  ]

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: theme.metrics.sectionGap) {
        // Overview header card
        ForgeSurfaceCard {
          HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
              HStack(spacing: 8) {
                Text("自动化工作流（Workflows）")
                  .font(.system(size: 13.5, weight: .semibold))
                  .foregroundStyle(theme.ink.primary.color)
                ForgeStatusPill(
                  status: model.workflowCatalog.isEmpty ? .idleRequirement : .delivered,
                  detail: "已注册 \(model.workflowCatalog.count) 项"
                )
              }
              Text("将高频多步任务沉淀为可复用、权限边界清晰的 Workflow；定时触发规则可在「定时任务」页签统一启停。")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 10)
            HStack(spacing: 8) {
              Button {
                Task { await model.loadWorkflowGovernance() }
              } label: {
                if model.workflowGovernanceLoading {
                  ProgressView().controlSize(.small)
                } else {
                  Label("刷新", systemImage: "arrow.clockwise")
                }
              }
              .buttonStyle(.forgeSecondary)
              .disabled(model.workflowGovernanceLoading)

              Button("凭据库") {
                NotificationCenter.default.post(
                  name: .forgeOpenSettingsTab,
                  object: ForgeSettingsHubTab.credentials
                )
              }
              .buttonStyle(.forgeSecondary)

              Button("授权策略") {
                NotificationCenter.default.post(
                  name: .forgeOpenSettingsTab,
                  object: ForgeSettingsHubTab.authorizations
                )
              }
              .buttonStyle(.forgeSecondary)

              Button("新建 Workflow") {
                onLaunchWorkflowInBot(
                  "帮我规划一个新的 Forge Workflow：先确认触发方式（手动/定时）、涉及的工具或网站、所需凭据与授权边界，再落盘为可执行计划。"
                )
              }
              .buttonStyle(.forgePrimary)
            }
          }

          if let error = model.workflowGovernanceError, !error.isEmpty {
            HStack(spacing: 6) {
              Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 11))
                .foregroundStyle(theme.semantic.decision.color)
              Text(error)
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.secondary.color)
                .lineLimit(2)
            }
            .padding(.top, 4)
          }
        }

        // Search & Filter Bar
        HStack(spacing: 10) {
          HStack(spacing: 7) {
            Image(systemName: "magnifyingglass")
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
            TextField("筛选工作流名称、ID 或蓝图…", text: $searchQuery)
              .textFieldStyle(.plain)
              .font(.system(size: 12))
            if !searchQuery.isEmpty {
              Button { searchQuery = "" } label: {
                Image(systemName: "xmark.circle.fill")
                  .font(.system(size: 11))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
              .buttonStyle(.plain)
            }
          }
          .padding(.horizontal, 10)
          .frame(height: 30)
          .background(theme.surfaces.card.color, in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous))
          .overlay {
            RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
              .strokeBorder(theme.strokes.cardBorder.color, lineWidth: 0.75)
          }
          .frame(maxWidth: 280)

          ForgeSegmentedControl(
            options: ForgeWorkflowFilter.allCases,
            selection: $filter,
            title: { $0.rawValue }
          )

          Spacer(minLength: 8)

          if let onOpenSchedules {
            Button {
              onOpenSchedules()
            } label: {
              HStack(spacing: 5) {
                Image(systemName: "calendar.badge.clock")
                  .font(.system(size: 10.5))
                Text("定时任务 \(model.schedules.count)")
                  .font(.system(size: 11, weight: .medium).monospacedDigit())
              }
              .foregroundStyle(theme.ink.secondary.color)
              .padding(.horizontal, 9)
              .frame(height: 28)
              .background(theme.surfaces.card.color, in: Capsule())
              .overlay {
                Capsule().strokeBorder(theme.strokes.cardBorder.color, lineWidth: 0.75)
              }
            }
            .buttonStyle(.plain)
            .help("切换到定时任务管理")
          }
        }

        // Registered Forge Runtime Workflows
        if filter != .blueprints {
          VStack(alignment: .leading, spacing: 8) {
            HStack {
              Text("已注册 Workflows")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              Text(
                "事件规则 \(model.eventRules.count) 项 · 定时任务 \(model.schedules.count) 项 · 活跃流 \(activeAutopilotItems.count) 项"
              )
              .font(.system(size: 10.5).monospacedDigit())
              .foregroundStyle(theme.ink.tertiary.color)
            }

            if filteredRegisteredWorkflows.isEmpty {
              ForgeSurfaceCard {
                HStack(spacing: 10) {
                  Image(systemName: "square.stack.3d.up")
                    .font(.system(size: 15))
                    .foregroundStyle(theme.ink.tertiary.color)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(
                      model.workflowCatalog.isEmpty
                        ? (model.workflowGovernanceLoading ? "正在读取已注册 Workflow…" : "尚未在 Forge Runtime 注册 Workflow")
                        : "当前筛选条件下没有匹配的 Workflow"
                    )
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(theme.ink.primary.color)
                    Text(
                      model.workflowCatalog.isEmpty
                        ? "可以从下方蓝图一键在 Bot 中生成并注册，或在「设置 → 授权与安全」预先配置自动登录边界。"
                        : "可以清空搜索关键词或切换为「全部」查看全部工作流。"
                    )
                    .font(.system(size: 11.5))
                    .foregroundStyle(theme.ink.secondary.color)
                  }
                }
              }
            } else {
              ForEach(filteredRegisteredWorkflows) { wf in
                registeredWorkflowCard(wf)
              }
            }
          }
        }

        // Live active autopilot & scheduled pipelines
        if !activeAutopilotItems.isEmpty && filter == .all && searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          VStack(alignment: .leading, spacing: 8) {
            Text("当前运行中的自动化流程")
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(theme.ink.secondary.color)

            ForEach(activeAutopilotItems) { item in
              ForgeSurfaceCard(padding: 13) {
                HStack(alignment: .top, spacing: 10) {
                  VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                      Text(item.title)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(theme.ink.primary.color)
                      ForgeStatusPill(status: item.status)
                    }
                    Text(item.stageSummary)
                      .font(.system(size: 11.5))
                      .foregroundStyle(theme.ink.secondary.color)
                  }
                  Spacer(minLength: 8)
                  Button("在 Bot 中接管") {
                    onLaunchWorkflowInBot("查看并继续推进自动化任务：\(item.title) (\(item.taskRef))")
                  }
                  .buttonStyle(.forgeSecondary)
                }
              }
            }
          }
        }

        // Reusable Workflow Blueprints
        if !filteredBlueprints.isEmpty {
          VStack(alignment: .leading, spacing: 8) {
            Text("常用 Workflow 蓝图")
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(theme.ink.secondary.color)

            ForEach(filteredBlueprints) { bp in
              let policy = model.workflowPolicy(for: bp.id)
              ForgeSurfaceCard(padding: 14) {
                HStack(alignment: .top, spacing: 12) {
                  Image(systemName: bp.symbol)
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(theme.semantic.accent.color)
                    .frame(width: 24, height: 24)
                    .padding(.top, 1)
                  VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 8) {
                      Text(bp.title)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(theme.ink.primary.color)
                      Text(bp.triggerLabel)
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(theme.ink.secondary.color)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(theme.surfaces.cardElevated.color, in: Capsule())
                    }
                    Text(bp.summary)
                      .font(.system(size: 11.5))
                      .foregroundStyle(theme.ink.secondary.color)
                      .fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 8) {
                      Label(bp.authBoundary, systemImage: "checkmark.shield")
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.ink.tertiary.color)
                      policyBadge(
                        policy.allowAutoLogin ? "已允许自动登录" : "禁止自动登录",
                        highlighted: policy.allowAutoLogin
                      )
                      policyBadge(
                        policy.requireApprovalBeforeExternalWrite ? "外发前人工确认" : "外发免确认",
                        highlighted: !policy.requireApprovalBeforeExternalWrite
                      )
                    }
                  }
                  Spacer(minLength: 8)
                  Button("在 Bot 中创建") {
                    onLaunchWorkflowInBot(bp.prompt)
                  }
                  .buttonStyle(.forgeSecondary)
                }
              }
            }
          }
        }
      }
      .padding(theme.metrics.canvasPadding)
      .frame(maxWidth: 920, alignment: .leading)
      .frame(maxWidth: .infinity, alignment: .center)
    }
    .task {
      await model.loadWorkflowGovernance()
    }
    .accessibilityIdentifier("forge.unified.workflows.hub")
  }

  private func registeredWorkflowCard(_ wf: WorkflowCatalogItem) -> some View {
    let policy = model.workflowPolicy(for: wf.workflowId)
    let isBusy = togglingWorkflowId == wf.workflowId || model.workflowGovernanceLoading
    return ForgeSurfaceCard(padding: 13) {
      HStack(alignment: .top, spacing: 12) {
        VStack(alignment: .leading, spacing: 5) {
          HStack(spacing: 8) {
            Text(wf.displayTitle)
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            ForgeStatusPill(
              status: wf.isActive ? .delivered : .idleRequirement,
              detail: wf.isActive ? "已启用" : "已停用"
            )
            Text(wf.scopeLabel)
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
              .padding(.horizontal, 7)
              .padding(.vertical, 2)
              .background(theme.surfaces.cardElevated.color, in: Capsule())
          }

          HStack(spacing: 8) {
            Text("\(wf.workflowId) · v\(wf.version) · \(wf.engine)")
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
            if !wf.capabilityDependencies.isEmpty {
              Text("依赖能力：\(wf.capabilityDependencies.joined(separator: ", "))")
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.secondary.color)
                .lineLimit(1)
            }
          }

          if let description = wf.description, !description.isEmpty {
            Text(description)
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .fixedSize(horizontal: false, vertical: true)
          }

          if wf.hasMissingDependencies {
            let missing = (wf.missingCapabilityBindings + wf.missingChildWorkflows).joined(separator: ", ")
            Label("缺少绑定依赖：\(missing)", systemImage: "exclamationmark.triangle")
              .font(.system(size: 10.5))
              .foregroundStyle(theme.semantic.decision.color)
          }

          HStack(spacing: 8) {
            policyBadge(
              policy.allowAutoLogin ? "已允许自动登录" : "禁止自动登录",
              highlighted: policy.allowAutoLogin
            )
            policyBadge(
              policy.requireApprovalBeforeExternalWrite ? "外发前人工确认" : "外发免确认",
              highlighted: !policy.requireApprovalBeforeExternalWrite
            )
          }
        }

        Spacer(minLength: 8)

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

  private func policyBadge(_ text: String, highlighted: Bool) -> some View {
    Text(text)
      .font(.system(size: 10, weight: .medium))
      .foregroundStyle(highlighted ? theme.semantic.accent.color : theme.ink.secondary.color)
      .padding(.horizontal, 7)
      .padding(.vertical, 2)
      .background(
        highlighted ? theme.semantic.accentSoft.color : theme.surfaces.cardElevated.color,
        in: Capsule()
      )
  }
}
