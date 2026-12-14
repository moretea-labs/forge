import ForgeExtensionHost
import SwiftUI

enum AutomationTab: String, CaseIterable, Identifiable {
  case workflows = "工作流"
  case schedules = "定时任务"
  var id: String { rawValue }
}

enum WorkflowFilterTab: String, CaseIterable, Identifiable {
  case all = "全部"
  case active = "已启用"
  case inactive = "已停用"
  var id: String { rawValue }
}

struct WorkflowsWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var tab: AutomationTab
  @Binding var sidebarCollapsed: Bool
  let onContinueInBot: (String) -> Void
  @State private var filter: WorkflowFilterTab = .all
  @State private var searchQuery = ""
  @State private var togglingWorkflowId: String?
  @State private var configuringWorkflow: WorkflowCatalogItem?
  @State private var showInstallSheet = false
  @Environment(\.forgeTheme) private var theme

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
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    return model.workflowCatalog.filter { wf in
      let matchesFilter: Bool = {
        switch filter {
        case .all: return true
        case .active: return wf.isActive
        case .inactive: return !wf.isActive
        }
      }()
      guard matchesFilter else { return false }
      guard !q.isEmpty else { return true }
      return wf.displayTitle.localizedCaseInsensitiveContains(q)
        || wf.workflowId.localizedCaseInsensitiveContains(q)
        || (wf.description?.localizedCaseInsensitiveContains(q) ?? false)
        || wf.tags.contains(where: { $0.localizedCaseInsensitiveContains(q) })
    }
  }

  var body: some View {
    ForgePageShell(
      title: "自动化",
      metaBadge: tab == .schedules
        ? nil
        : (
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
          ForgeInlineTabBar(
            options: AutomationTab.allCases,
            selection: $tab,
            title: { $0.rawValue }
          )
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: "刷新" + tab.rawValue,
            isLoading: tab == .schedules ? model.schedulesLoading : model.workflowGovernanceLoading
          ) {
            Task { await reload() }
          }
        }
      },
      content: {
        ScrollView {
          VStack(alignment: .leading, spacing: 22) {
            if tab == .schedules {
              schedulesSection
            } else {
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

              if !activeAutopilotItems.isEmpty {
                ForgeOpenSection("进行中的项目自治流", subtitle: "当前正在执行或等待确认的任务工作流。") {
                  ForgeListContainer {
                    ForEach(Array(activeAutopilotItems.enumerated()), id: \.element.id) {
                      idx, item in
                      ForgeListRow(
                        showDivider: idx < activeAutopilotItems.count - 1, verticalPadding: 9
                      ) {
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

              registeredWorkflowsSection

              if !model.eventRules.isEmpty {
                eventRulesSection
              }
            }
          }
          .frame(maxWidth: 920, alignment: .leading)
          .padding(theme.metrics.canvasPadding)
        }
        .task(id: [tab.rawValue, model.repoId ?? ""]) { await reload() }
      }
    )
    .sheet(item: $configuringWorkflow) { wf in
      WorkflowConfigSheet(
        model: model,
        workflow: wf,
        onContinueInBot: { prompt in
          configuringWorkflow = nil
          onContinueInBot(prompt)
        }
      )
    }
    .sheet(isPresented: $showInstallSheet) {
      InstallWorkflowPackageSheet(model: model)
    }
    .accessibilityIdentifier("forge.unified.workflows.hub")
  }

  private func reload() async {
    switch tab {
    case .workflows:
      await model.loadWorkflowGovernance()
    case .schedules:
      model.page = .schedule
      await model.loadSchedulePage()
    }
  }

  @ViewBuilder
  private var schedulesSection: some View {
    if model.repoId == nil {
      ForgeInlineEmptyNotice("选择工作区后即可查看该仓库的定时任务。") {
        Button("选择工作区") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.project)
        }
      }
    } else if model.schedulesRepoId != model.repoId
      || (model.schedulesLoading && model.schedules.isEmpty)
    {
      ProgressView("正在读取定时任务…")
    } else if let problem = model.schedulesError {
      Text(problem).textSelection(.enabled)
      Button("刷新核对") { Task { await reload() } }
    } else if model.schedules.isEmpty {
      ForgeInlineEmptyNotice("当前工作区还没有定时任务。") {
        Button("查看工作流") { tab = .workflows }
      }
    } else {
      let owner = model.schedulesRepoId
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
                  guard let owner else { return }
                  Task {
                    await model.controlSchedule(item, action: .trigger, expectedRepoId: owner)
                  }
                }
                .buttonStyle(.forgeGhost)
                .disabled(model.schedulesLoading)

                Button(item.enabled ? "暂停" : "恢复") {
                  guard let owner else { return }
                  Task {
                    await model.controlSchedule(
                      item, action: item.enabled ? .pause : .resume, expectedRepoId: owner)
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

  private var quickLinksStrip: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Button {
          onContinueInBot("请根据我当前的项目或需求，帮我设计、安装并配置一个新的工作流。")
        } label: {
          Label("让 Bot 创建工作流", systemImage: "sparkles")
        }
        .buttonStyle(.forgePrimary)

        Button {
          showInstallSheet = true
        } label: {
          Label("安装工作流包", systemImage: "square.and.arrow.down")
        }
        .buttonStyle(.forgeSecondary)

        Button {
          NotificationCenter.default.post(
            name: .forgeOpenSettingsTab, object: SettingsTab.credentials)
        } label: {
          Label("凭据与连接", systemImage: "key")
        }
        .buttonStyle(.forgeSecondary)

      }
      HStack(spacing: 8) {
        Picker("筛选工作流", selection: $filter) {
          ForEach(WorkflowFilterTab.allCases) { option in
            Text(option.rawValue).tag(option)
          }
        }
        .labelsHidden()
        .pickerStyle(.menu)
        .fixedSize()

        Spacer()

        ForgeSearchField(placeholder: "搜索已安装工作流…", text: $searchQuery)
          .frame(maxWidth: 280)
      }
    }
  }

  private var registeredWorkflowsSection: some View {
    ForgeOpenSection(
      "已安装工作流",
      subtitle: "工作流作为独立可插拔资产由 Runtime 托管；支持显式安装、动态参数与凭据绑定、启停及彻底卸载。"
    ) {
      if filteredWorkflows.isEmpty {
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasActiveFilter = !trimmed.isEmpty || filter != .all
        ForgeInlineEmptyNotice(
          model.workflowCatalog.isEmpty
            ? "当前尚未安装任何工作流。你可以让 Bot 按需沉淀并安装新工作流，或手动导入工作流包 JSON。"
            : (trimmed.isEmpty
              ? "当前筛选条件下没有匹配的工作流。"
              : "未找到与「\(trimmed)」匹配的已安装工作流。")
        ) {
          if hasActiveFilter {
            Button("清空搜索") {
              searchQuery = ""
              filter = .all
            }
            .buttonStyle(.forgeSecondary)
          }
        }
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
            if let risk = wf.riskLevel, !risk.isEmpty {
              ForgeMetaBadge(
                text: wf.requiresApproval ? "\(risk) · 需审批" : risk,
                tone: wf.requiresApproval ? .caution : .neutral
              )
            }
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
            if !wf.configSchema.isEmpty {
              let configuredCount = wf.config?.values.count ?? 0
              ForgeMetaBadge(
                text: "参数 \(configuredCount)/\(wf.configSchema.count)",
                tone: configuredCount > 0 ? .positive : .neutral
              )
            }
            if !wf.bindingsContract.isEmpty {
              ForgeMetaBadge(
                text: "绑定 \(wf.boundCount)/\(wf.bindingsContract.count)",
                tone: wf.boundCount >= wf.bindingsContract.filter(\.required).count
                  ? .positive : .caution
              )
            }
            ForEach(wf.permissions.prefix(3), id: \.self) { perm in
              ForgeMetaBadge(text: perm, tone: .neutral)
            }
            if wf.permissions.count > 3 {
              ForgeMetaBadge(text: "+\(wf.permissions.count - 3) 权限", tone: .neutral)
            }
          }
        }

        Spacer(minLength: 8)

        HStack(spacing: 6) {
          Button("配置") {
            configuringWorkflow = wf
          }
          .buttonStyle(.forgeGhost)

          Button("运行") {
            onContinueInBot("请按当前配置执行工作流 `\(wf.workflowId)`（\(wf.displayTitle)）并汇报结果。")
          }
          .buttonStyle(.forgeGhost)
          .disabled(!wf.isActive)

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

          if !wf.isActive {
            Button("卸载") {
              togglingWorkflowId = wf.workflowId
              Task {
                _ = await model.uninstallWorkflow(
                  workflowId: wf.workflowId,
                  expectedRevision: wf.revision
                )
                togglingWorkflowId = nil
              }
            }
            .buttonStyle(.forgeDestructive)
            .disabled(isBusy)
          }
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
}
