import ForgeExtensionHost
import SwiftUI

enum WorkflowFilterTab: String, CaseIterable, Identifiable {
  case all = "全部"
  case active = "已启用"
  case inactive = "已停用"
  var id: String { rawValue }
}

struct WorkflowsWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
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

          if !activeAutopilotItems.isEmpty {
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

          registeredWorkflowsSection

          if !model.eventRules.isEmpty {
            eventRulesSection
          }
        }
        .frame(maxWidth: 920, alignment: .leading)
        .padding(theme.metrics.canvasPadding)
      }
      .task {
        await model.loadWorkflowGovernance()
      }
    }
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

  private var quickLinksStrip: some View {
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
        NotificationCenter.default.post(name: .forgeOpenSettingsTab, object: SettingsTab.credentials)
      } label: {
        Label("凭据与连接", systemImage: "key")
      }
      .buttonStyle(.forgeSecondary)

      Button {
        NotificationCenter.default.post(name: .forgeOpenActivityMode, object: ActivityFilterTab.schedules)
      } label: {
        Label("定时调度", systemImage: "clock")
      }
      .buttonStyle(.forgeSecondary)

      Spacer()

      ForgeSearchField(placeholder: "搜索已安装工作流…", text: $searchQuery)
        .frame(width: 220)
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
                tone: wf.boundCount >= wf.bindingsContract.filter(\.required).count ? .positive : .caution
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

private struct WorkflowConfigSheet: View {
  @ObservedObject var model: NativeWorkspace
  let workflow: WorkflowCatalogItem
  let onContinueInBot: (String) -> Void
  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme

  @State private var loading = true
  @State private var saving = false
  @State private var detail: WorkflowConfigDetail?
  @State private var draftValues: [String: WorkflowConfigValue] = [:]
  @State private var draftBindings: [String: String] = [:]
  @State private var errorNotice: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack(alignment: .top) {
        VStack(alignment: .leading, spacing: 4) {
          Text("配置工作流：\(workflow.displayTitle)")
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text("\(workflow.workflowId) · v\(workflow.version)")
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        Button("关闭") { dismiss() }
          .buttonStyle(.forgeGhost)
      }

      if let errorNotice, !errorNotice.isEmpty {
        Text(errorNotice)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
      }

      if loading {
        ProgressView("正在加载工作流声明与配置…")
          .frame(maxWidth: .infinity, minHeight: 160)
      } else {
        ScrollView {
          VStack(alignment: .leading, spacing: 18) {
            if let sduiRaw = detail?.configUiJSON ?? workflow.configUiJSON,
              let sduiDoc = ForgeSDUIDocument.parse(payloadJSON: sduiRaw)
            {
              ForgeOpenSection("工作流声明面板 (SDUI)") {
                ForgeSDUIRenderView(
                  document: sduiDoc,
                  onAction: { action, _ in
                    onContinueInBot("针对工作流 `\(workflow.workflowId)` 执行面板动作：\(action)")
                  },
                  onInvoke: { _, _ in nil }
                )
              }
            }

            let schema = detail?.configSchema ?? workflow.configSchema
            if !schema.isEmpty {
              ForgeOpenSection("动态参数配置") {
                ForgeListContainer {
                  ForEach(Array(schema.enumerated()), id: \.element.id) { idx, field in
                    ForgeListRow(showDivider: idx < schema.count - 1, verticalPadding: 10) {
                      configFieldRow(field)
                    }
                  }
                }
              }
            }

            let bindingsContract = detail?.bindingsContract ?? workflow.bindingsContract
            if !bindingsContract.isEmpty {
              ForgeOpenSection("凭据与资源绑定", subtitle: "将工作流声明的抽象绑定映射到受管凭据或能力 ID。") {
                ForgeListContainer {
                  ForEach(Array(bindingsContract.enumerated()), id: \.element.id) { idx, spec in
                    ForgeListRow(showDivider: idx < bindingsContract.count - 1, verticalPadding: 10) {
                      bindingFieldRow(spec)
                    }
                  }
                }
              }
            }

            let perms = detail?.permissions ?? workflow.permissions
            if !perms.isEmpty {
              ForgeOpenSection("声明权限", showTopDivider: true) {
                HStack(spacing: 6) {
                  ForEach(perms, id: \.self) { perm in
                    ForgeMetaBadge(text: perm, tone: .neutral)
                  }
                }
              }
            }

            if schema.isEmpty && bindingsContract.isEmpty && perms.isEmpty
              && (detail?.configUiJSON ?? workflow.configUiJSON) == nil
            {
              ForgeInlineEmptyNotice("该工作流包未声明额外的动态参数、绑定或权限项。")
            }
          }
          .padding(.vertical, 4)
        }
        .frame(maxHeight: 420)
      }

      HStack {
        Button("让 Bot 协助配置") {
          onContinueInBot("请检查并协助配置工作流 `\(workflow.workflowId)` 的参数、凭据绑定与权限。")
        }
        .buttonStyle(.forgeGhost)

        Spacer()

        Button(saving ? "保存中…" : "保存配置") {
          Task { await save() }
        }
        .buttonStyle(.forgePrimary)
        .disabled(loading || saving)
      }
    }
    .padding(20)
    .frame(width: 580)
    .task {
      await load()
    }
  }

  @ViewBuilder
  private func configFieldRow(_ field: WorkflowConfigFieldSpec) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Text(field.title)
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
        Text(field.key)
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
        if field.required {
          ForgeMetaBadge(text: "必填", tone: .caution)
        }
        Spacer()
        Text(field.type)
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
      }

      if let desc = field.description, !desc.isEmpty {
        Text(desc)
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.secondary.color)
      }

      if field.type == "boolean" {
        Toggle(
          isOn: Binding(
            get: { (draftValues[field.key] ?? field.defaultValue)?.boolValue ?? false },
            set: { draftValues[field.key] = .bool($0) }
          )
        ) {
          Text("启用")
            .font(.system(size: 12))
        }
        .toggleStyle(.switch)
      } else if !field.enumOptions.isEmpty {
        Picker(
          "",
          selection: Binding(
            get: { (draftValues[field.key] ?? field.defaultValue)?.stringValue ?? field.enumOptions.first ?? "" },
            set: { draftValues[field.key] = .string($0) }
          )
        ) {
          ForEach(field.enumOptions, id: \.self) { opt in
            Text(opt).tag(opt)
          }
        }
        .labelsHidden()
      } else if field.secret {
        SecureField(
          "输入敏感值…",
          text: Binding(
            get: { (draftValues[field.key] ?? field.defaultValue)?.stringValue ?? "" },
            set: { draftValues[field.key] = .string($0) }
          )
        )
        .textFieldStyle(.roundedBorder)
      } else {
        TextField(
          field.type == "number" ? "输入数字…" : "输入值…",
          text: Binding(
            get: { (draftValues[field.key] ?? field.defaultValue)?.stringValue ?? "" },
            set: { newValue in
              if field.type == "json" {
                draftValues[field.key] = .json(newValue)
              } else {
                draftValues[field.key] = .string(newValue)
              }
            }
          )
        )
        .textFieldStyle(.roundedBorder)
      }
    }
  }

  @ViewBuilder
  private func bindingFieldRow(_ spec: WorkflowBindingSpec) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Text(spec.title)
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
        ForgeMetaBadge(text: spec.kind, tone: .neutral)
        if spec.required {
          ForgeMetaBadge(text: "必需", tone: .caution)
        }
        if let cap = spec.capability, !cap.isEmpty {
          Text(cap)
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }
      if let desc = spec.description, !desc.isEmpty {
        Text(desc)
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.secondary.color)
      }
      TextField(
        "输入绑定的凭据 / 连接 / 资源 ID…",
        text: Binding(
          get: { draftBindings[spec.key] ?? "" },
          set: { draftBindings[spec.key] = $0 }
        )
      )
      .textFieldStyle(.roundedBorder)
    }
  }

  private func load() async {
    loading = true
    defer { loading = false }
    if let loaded = await model.readWorkflowConfig(workflowId: workflow.workflowId) {
      detail = loaded
      draftValues = loaded.config.values
      draftBindings = loaded.config.bindings
    } else if let existing = workflow.config {
      draftValues = existing.values
      draftBindings = existing.bindings
    }
  }

  private func save() async {
    saving = true
    defer { saving = false }
    let schema = detail?.configSchema ?? workflow.configSchema
    var payloadValues: [String: Any] = [:]
    for field in schema {
      if let val = draftValues[field.key] ?? field.defaultValue,
        let converted = val.toAny(forType: field.type)
      {
        payloadValues[field.key] = converted
      }
    }
    let cleanedBindings = draftBindings.mapValues {
      $0.trimmingCharacters(in: .whitespacesAndNewlines)
    }.filter { !$0.value.isEmpty }

    let ok = await model.saveWorkflowConfig(
      workflowId: workflow.workflowId,
      values: payloadValues.isEmpty ? nil : payloadValues,
      bindings: cleanedBindings.isEmpty ? nil : cleanedBindings
    )
    if ok {
      dismiss()
    } else {
      errorNotice = model.workflowGovernanceError ?? "保存失败"
    }
  }
}

private struct InstallWorkflowPackageSheet: View {
  @ObservedObject var model: NativeWorkspace
  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme
  @State private var bundleJSON = ""
  @State private var installing = false
  @State private var errorMessage: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text("安装工作流包 (JSON)")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        Button("关闭") { dismiss() }
          .buttonStyle(.forgeGhost)
      }

      Text("粘贴符合 Forge Workflow Package 规范的 JSON 包，安装后默认处于停用状态，需显式启用。")
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)

      TextEditor(text: $bundleJSON)
        .font(.system(size: 11.5, design: .monospaced))
        .frame(height: 240)
        .overlay(
          RoundedRectangle(cornerRadius: 6, style: .continuous)
            .stroke(theme.strokes.hairline.color, lineWidth: 1)
        )

      if let errorMessage, !errorMessage.isEmpty {
        Text(errorMessage)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
      }

      HStack {
        Spacer()
        Button(installing ? "安装中…" : "安装工作流包") {
          Task { await install() }
        }
        .buttonStyle(.forgePrimary)
        .disabled(installing || bundleJSON.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }
    .padding(20)
    .frame(width: 540)
  }

  private func install() async {
    installing = true
    defer { installing = false }
    guard let data = bundleJSON.data(using: .utf8),
      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else {
      errorMessage = "JSON 格式无效：需要顶层 JSON 对象。"
      return
    }
    let ok = await model.installWorkflowPackage(bundle: obj)
    if ok {
      dismiss()
    } else {
      errorMessage = model.workflowGovernanceError ?? "安装失败"
    }
  }
}
