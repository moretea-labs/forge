import SwiftUI

extension ZenWorkspacePane {
    func acceptanceSheet(_ item:ForgeRecord) -> some View {
        VStack(alignment:.leading,spacing:ForgeClientDesign.Spacing.section) {
            Text("完成 Requirement").font(ForgeClientDesign.Typography.sheetTitle)
            Text("终态不可重开。请先核查验收标准和交付证据；这里只登记已经存在的证据引用，不创建或伪造证据。")
                .font(.system(size:11)).foregroundStyle(.secondary)
            if case .requirement(let detail) = model.recordDetail,
               detail.requirementId == item.recordId {
                Text(detail.title).font(.system(size:12,weight:.semibold))
                if !detail.acceptanceCriteria.isEmpty {
                    Text("验收标准").font(.system(size:11,weight:.semibold))
                    ScrollView {
                        VStack(alignment:.leading,spacing:ForgeClientDesign.Spacing.row) {
                            ForEach(detail.acceptanceCriteria,id:\.self) { criterion in
                                Label(criterion,systemImage:"checkmark.circle")
                                    .font(.system(size:11))
                            }
                        }
                    }
                    .frame(maxHeight:ForgeClientDesign.Size.acceptanceCriteriaMaxHeight)
                    .scrollIndicators(.hidden)
                    .accessibilityIdentifier("zen.acceptance.criteria")
                }
                if !Self.nonEmptyLines(acceptanceRemainingWork).isEmpty {
                    Text("还有 \(Self.nonEmptyLines(acceptanceRemainingWork).count) 项剩余工作，清空后才能完成。")
                        .font(.system(size:11)).foregroundStyle(.orange)
                }
                ForgeClientFormField(label: "剩余工作") {
                    TextField("每行一项；清空后可完成",text:$acceptanceRemainingWork,axis:.vertical)
                        .lineLimit(3...6)
                        .forgeInputSurface(cornerRadius:8)
                        .accessibilityIdentifier("zen.acceptance.remainingWork")
                }
                ForgeClientFormField(label: "验收证据引用") {
                    TextField("每行一条真实证据",text:$acceptanceReferences,axis:.vertical)
                        .lineLimit(4...6)
                        .forgeInputSurface(cornerRadius:8)
                        .accessibilityIdentifier("zen.acceptance.references")
                }
                Toggle("验收标准均已核对，证据引用真实可复查",isOn:$acceptanceAcknowledged)
                    .font(.system(size:11))
                    .toggleStyle(.switch)
                    .controlSize(.small)
                    .accessibilityIdentifier("zen.acceptance.acknowledgement")
                HStack {
                    Spacer()
                    Button("返回") { pendingAcceptanceRecord=nil }
                        .buttonStyle(.forgeSecondary)
                        .accessibilityIdentifier("zen.acceptance.cancel")
                    Button(saving ? "提交中…" : "确认完成") {
                        saving=true
                        Task {
                            let ok=await model.transitionRequirement(
                                id:detail.requirementId,expectedRevision:detail.revision,
                                title:detail.title,outcome:detail.outcomeStatement,
                                acceptanceCriteria:detail.acceptanceCriteria,state:"completed",
                                acceptedEvidenceRefs:acceptanceReferences.components(separatedBy:.newlines),
                                remainingWork:Self.nonEmptyLines(acceptanceRemainingWork)
                            )
                            saving=false
                            if ok { pendingAcceptanceRecord=nil }
                        }
                    }
                    .buttonStyle(.forgePrimary)
                    .accessibilityIdentifier("zen.acceptance.confirm")
                    .disabled(saving || !acceptanceAcknowledged
                              || !Self.nonEmptyLines(acceptanceRemainingWork).isEmpty
                              || acceptanceReferences.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty)
                }
            } else {
                Text("无法确认当前 Requirement，请返回刷新。")
                    .font(.system(size:11)).foregroundStyle(.orange)
                Button("关闭") { pendingAcceptanceRecord=nil }
                    .buttonStyle(.forgeSecondary)
            }
            if let error=model.error {
                Text(error).font(.system(size:10)).foregroundStyle(.orange)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("zen.acceptance.error")
            }
        }
        .padding(ForgeClientDesign.Spacing.sheetPadding)
        .frame(width:ForgeClientDesign.Size.taskAcceptanceSheet)
    }

    func beginEdit(_ item:ForgeRecord) {
        guard let detail=model.recordDetail else { return }
        switch detail {
        case .requirement(let value) where item.kind == .requirement:
            editRevision=value.revision
            editTitle=value.title
            editOutcome=value.outcomeStatement
            editCriteria=value.acceptanceCriteria.joined(separator:"\n")
            editTaskStatus=value.taskStatus
            editTaskStatusOptions=Self.editableTaskStatuses(from:value.taskStatus)
            editPriority=value.priority ?? "unset"
            editAssignee=value.assignee ?? ""
            editRemainingWork=value.remainingWork.joined(separator:"\n")
            editDependencyRequirementIds=value.dependencyRequirementIds
            editDependencyDetails=value.dependencyRequirements
            editBlockingDependencyIds=value.blockingDependencyIds
            editDependencyIdDraft=""

        case .plan(let value) where item.kind == .plan:
            editRevision=value.revision
            editTitle=value.goal
        default:
            return
        }
        model.error = nil
        editingRecord=item
    }

    func editSheet(for item:ForgeRecord) -> some View {
        VStack(alignment:.leading,spacing:ForgeClientDesign.Spacing.section) {
            Text(item.kind == .requirement ? "编辑任务" : "编辑计划")
                .font(ForgeClientDesign.Typography.sheetTitle)
            Text(item.recordId + " · v\(editRevision)")
                .font(.system(size:10,design:.monospaced))
                .foregroundStyle(.secondary)

            ScrollView {
                if item.kind == .requirement {
                ForgeClientFormField(label: "名称") {
                    TextField("任务名称",text:$editTitle)
                        .forgeInputSurface(cornerRadius:8)
                        .accessibilityIdentifier("zen.record.edit.title")
                }
                ForgeClientFormField(label: "预期结果") {
                    TextField("预期结果",text:$editOutcome,axis:.vertical).lineLimit(3...6)
                        .forgeInputSurface(cornerRadius:8)
                        .accessibilityIdentifier("zen.record.edit.outcome")
                }
                ForgeClientFormField(label: "验收标准") {
                    TextField("每行一项",text:$editCriteria,axis:.vertical).lineLimit(3...7)
                        .forgeInputSurface(cornerRadius:8)
                        .accessibilityIdentifier("zen.record.edit.acceptance-criteria")
                }
                HStack(alignment:.top,spacing:ForgeClientDesign.Spacing.row) {
                    ForgeClientFormField(label:"状态") {
                        Menu {
                            ForEach(editTaskStatusOptions,id:\.self) { status in
                                Button {
                                    editTaskStatus = status == "unset" ? nil : status
                                } label: {
                                    let title = status == "unset" ? "未设置" : (Self.taskStatusLabel(status) ?? status)
                                    if (editTaskStatus ?? "unset") == status {
                                        Label(title,systemImage:"checkmark")
                                    } else {
                                        Text(title)
                                    }
                                }
                            }
                        } label: {
                            ForgeMenuTriggerLabel(
                                title:editTaskStatus.map { Self.taskStatusLabel($0) ?? $0 } ?? "未设置",
                                systemImage:"circle.dashed"
                            )
                        }
                        .menuStyle(.borderlessButton)
                        .menuIndicator(.hidden)
                        .accessibilityLabel("状态")
                        .accessibilityIdentifier("zen.record.edit.status")
                    }
                    ForgeClientFormField(label:"优先级") {
                        Menu {
                            if editPriority == "unset" {
                                Button("未设置") { editPriority = "unset" }
                            }
                            ForEach(["low","normal","high","urgent"] as [String],id:\.self) { priority in
                                Button {
                                    editPriority = priority
                                } label: {
                                    if editPriority == priority {
                                        Label(Self.priorityLabel(priority) ?? priority,systemImage:"checkmark")
                                    } else {
                                        Text(Self.priorityLabel(priority) ?? priority)
                                    }
                                }
                            }
                        } label: {
                            ForgeMenuTriggerLabel(
                                title:editPriority == "unset" ? "未设置" : (Self.priorityLabel(editPriority) ?? editPriority),
                                systemImage:"flag"
                            )
                        }
                        .menuStyle(.borderlessButton)
                        .menuIndicator(.hidden)
                        .accessibilityLabel("优先级")
                        .accessibilityIdentifier("zen.record.edit.priority")
                    }
                }
                 ForgeClientFormField(label: "负责人") {
                     TextField("留空表示未指派",text:$editAssignee)
                         .forgeInputSurface(cornerRadius:8)
                         .accessibilityIdentifier("zen.record.edit.assignee")
                 }
                  dependencyEditor(
                      selection:$editDependencyRequirementIds,excluding:item.recordId,
                      details:editDependencyDetails,blockingIds:editBlockingDependencyIds,
                      idDraft:$editDependencyIdDraft
                  )
                  ForgeClientFormField(label: "剩余工作") {
                      TextField("每行一项",text:$editRemainingWork,axis:.vertical).lineLimit(2...5)
                          .forgeInputSurface(cornerRadius:8)
                          .accessibilityIdentifier("zen.record.edit.remaining-work")
                  }
            } else {
                ForgeClientFormField(label: "计划目标") {
                    TextField("计划目标",text:$editTitle,axis:.vertical).lineLimit(3...6)
                        .forgeInputSurface(cornerRadius:8)
                        .accessibilityIdentifier("zen.record.edit.plan-title")
                }
                }
            }
            .frame(maxHeight:ForgeClientDesign.Size.taskFormContentMaxHeight)

            if let problem=model.error {
                Text(problem)
                    .font(.system(size:11))
                    .foregroundStyle(.orange)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("zen.record.edit.error")
            }
            HStack {
                Spacer()
                Button("取消") { editingRecord=nil }
                    .buttonStyle(.forgeSecondary)
                Button(saving ? "保存中…" : "保存修改") {
                    model.error = nil
                    saving=true
                    Task {
                        let ok:Bool
                        if item.kind == .requirement {
                            ok=await model.reviseRequirement(
                                id:item.recordId,expectedRevision:editRevision,
                                title:editTitle,outcome:editOutcome,
                                acceptanceCriteria:editCriteria.components(separatedBy:.newlines),
                                 taskStatus:editTaskStatus,
                                 priority:editPriority == "unset" ? nil : editPriority,
                                 assignee:editAssignee,
                                  dependencyRequirementIds:editDependencyRequirementIds,
                                  remainingWork:Self.nonEmptyLines(editRemainingWork)
                            )
                        } else {
                            ok=await model.revisePlan(
                                id:item.recordId,expectedRevision:editRevision,objective:editTitle
                            )
                        }
                        saving=false
                        if ok { editingRecord=nil }
                    }
                }
                .buttonStyle(.forgePrimary)
                .disabled(saving || editTitle.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
                          || (item.kind == .requirement
                              && (editOutcome.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty || editAssignee.utf16.count > 160)))
            }
        }
        .padding(ForgeClientDesign.Spacing.sheetPadding)
        .frame(width:ForgeClientDesign.Size.taskEditSheet)
    }



    struct ReviewableProposal {
        let threadId: String
        let threadTitle: String
        let proposal: ZenChangeProposal

        var menuLabel: String {
            let subject=proposal.title ?? proposal.objective ?? proposal.targetId
                ?? proposal.requirementId ?? "未命名"
            return "\(proposal.operation.displayName) · \(subject.prefix(36)) · \(threadTitle.prefix(24))"
        }
    }

    // Candidates must be final assistant replies from a read-only conversation
    // bound to this Project/Repo/Checkout. Superseded ACCEPTs never reappear.
    static func reviewableProposals(
        threads:[ChatThread],repoId:String?,checkoutId:String?,projectId:String? = nil
    ) -> [ReviewableProposal] {
        threads.sorted(by:{$0.updatedAt > $1.updatedAt}).compactMap { thread in
            guard NativeWorkspace.readOnlyThreadMatchesContext(
                thread,repoId:repoId,checkoutId:checkoutId,projectId:projectId
            ),let response=thread.messages.last,
              response.role == "assistant",response.incomplete != true,
              let proposal=try? ZenChangeProposal.parse(response.text),
              proposal.matchesAnalysisContext(requirementId:thread.requirementId,planId:thread.planId)
            else { return nil }
            return ReviewableProposal(threadId:thread.id,threadTitle:thread.title,proposal:proposal)
        }
    }

    static func latestReviewableProposal(
        threads:[ChatThread],repoId:String?,checkoutId:String?,projectId:String? = nil
    ) -> ZenChangeProposal? {
        reviewableProposals(
            threads:threads,repoId:repoId,checkoutId:checkoutId,projectId:projectId
        ).first?.proposal
    }

    var reviewableProposals: [ReviewableProposal] {
        Self.reviewableProposals(
            threads:model.threads,repoId:model.repoId,checkoutId:model.checkoutId,
            projectId:model.selectedProjectId
        )
    }

    func reviewLatestProposal() {
        reviewProposal(threadId:reviewableProposals.first?.threadId)
    }

    func reviewProposal(threadId:String?) {
        guard let projectId=model.selectedProjectId,!model.busy else { return }
        guard model.repoId == nil || model.projectRepositoryId == model.repoId else {
            proposalProblem="当前仓库不属于所选项目，请重新选择项目或仓库后再审阅。"
            showingProposalProblem=true
            return
        }
        guard let candidate=reviewableProposals.first(where:{$0.threadId == threadId}) else {
            proposalProblem="当前项目没有可审阅的最终 ACCEPT。请先在只读 Agent 分析会话完成精化。"
            showingProposalProblem=true
            return
        }
        proposalSourceProjectId=projectId
        proposalSourceRepoId=model.repoId
        proposalSourceCheckoutId=model.checkoutId
        pendingProposal=candidate.proposal
    }

    var goalSheet: some View {
        VStack(alignment:.leading,spacing:14) {
            Text("描述你的目标").font(.system(size:17,weight:.semibold))
            Text("分析过程为只读；多轮澄清后生成提案，只有你批准后才会修改记录。")
                .font(.system(size:11)).foregroundStyle(.secondary)
            ForgeClientFormField(label:"目标描述") {
                TextField("希望解决什么问题？",text:$goalDraft,axis:.vertical)
                    .lineLimit(5...8)
                    .forgeInputSurface(cornerRadius:8)
                    .accessibilityLabel("目标描述")
                    .accessibilityIdentifier("zen.goal.input")
            }
            HStack {
                Spacer()
                Button("取消") { showingGoalSheet=false }
                    .buttonStyle(.forgeSecondary)
                    .accessibilityIdentifier("zen.goal.cancel")
                Button("分析需求") {
                    let description=goalDraft.trimmingCharacters(in:.whitespacesAndNewlines)
                    showingGoalSheet=false
                    onDraftGoal(description)
                }
                .buttonStyle(.forgePrimary)
                .accessibilityIdentifier("zen.goal.analyze")
                .disabled(goalDraft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
                    || model.busy || model.zenRefinementActive)
                .help(model.zenRefinementActive ? "自动精化进行中，请先按 Esc 停止" : "分析目标描述")
            }
        }
        .padding(22).frame(width:475)
    }

    @ViewBuilder
    func zenExecutionSection(_ item:ForgeRecord) -> some View {
        Divider()
        VStack(alignment:.leading,spacing:10) {
            HStack(alignment:.firstTextBaseline) {
                VStack(alignment:.leading,spacing:2) {
                    Text("需求推进").font(.system(size:12,weight:.semibold))
                    Text("Forge Autopilot · 独立 Agent Loop")
                        .font(.system(size:10))
                        .foregroundStyle(.secondary)
                }
                Spacer()
                if model.autopilotLoading { ProgressView().controlSize(.small) }
            }
            if let status=model.planningAutopilotStatuses[item.recordId] {
                HStack(spacing:7) {
                    Circle()
                        .fill(status.runtimeActive ? Color.accentColor : Color.secondary.opacity(0.55))
                        .frame(width:6,height:6)
                    Text(Self.executionStageLabel(status))
                        .font(.system(size:11,weight:.medium))
                        .foregroundStyle(status.runStatus == "failed" ? Color.red : Color.secondary)
                }
                if let providerHint=Self.executionProviderHint(status) {
                    Label(providerHint,systemImage:"exclamationmark.triangle")
                        .font(.system(size:10))
                        .foregroundStyle(.orange)
                        .fixedSize(horizontal:false,vertical:true)
                        .accessibilityIdentifier("zen.execution.provider-unavailable")
                }
                if let loopSummary=Self.executionLoopSummary(status) {
                    Text(loopSummary)
                        .font(.system(size:10,design:.monospaced))
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("zen.execution.loop-metrics")
                }
                if status.runStatus == "completed" {
                    Label("本轮实现已完成；Requirement 仍需按验收标准与证据确认后才能完成。",
                          systemImage:"checkmark.circle")
                        .font(.system(size:10))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal:false,vertical:true)
                        .accessibilityIdentifier("zen.execution.requirement-still-open")
                }
                if let summary=status.lastSummary,!summary.isEmpty {
                    Text(summary).font(.system(size:11)).textSelection(.enabled)
                }
                if let reason=Self.executionStopReasonLabel(status) {
                    Text(reason).font(.system(size:10))
                        .foregroundStyle(.secondary).textSelection(.enabled)
                        .help(status.stopReason ?? reason)
                }
                if let processId=status.pendingProcessId {
                    Label("等待 Process 终态回执",systemImage:"hourglass")
                        .font(.system(size:10)).foregroundStyle(.orange)
                    Text(processId).font(.system(size:9.5,design:.monospaced))
                        .foregroundStyle(.secondary).textSelection(.enabled)
                }
                if let requestId=status.pendingCommandRequestId {
                    Label(status.pendingProcessId == nil ? "命令受理结果待核对" : "原始请求 ID",systemImage:"arrow.triangle.2.circlepath")
                        .font(.system(size:10)).foregroundStyle(.orange)
                    Text(requestId).font(.system(size:9.5,design:.monospaced))
                        .foregroundStyle(.secondary).textSelection(.enabled)
                }
                if let recoverySummary=status.pendingProcessRecoverySummary {
                    Text(recoverySummary)
                        .font(.system(size:10)).foregroundStyle(.secondary)
                }
                if let plan=status.currentPlanId,!plan.isEmpty {
                    Text("当前 Plan · \(plan)").font(.system(size:10,design:.monospaced))
                        .foregroundStyle(.secondary)
                }
                if !status.hasPendingProcessRecovery && (!status.authorized || status.requiresReapproval) {
                    Label("需要明确批准后才能进入独立推进",systemImage:"lock")
                        .font(.system(size:10)).foregroundStyle(.secondary)
                }
            } else {
                Text("先在 Zen 中只读精化 Requirement / Plan；明确批准后，Runtime 会以独立 Agent Loop 持续推进，关闭 Client 也不会把当前 Run 当作完成或重新执行。")
                    .font(.system(size:10))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal:false,vertical:true)
            }
            if model.autopilotOutcomeUnknown(for:item.recordId) {
                Text("操作结果未确认。请先刷新执行状态，不要重复提交。")
                    .font(.system(size:10)).foregroundStyle(.orange)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("zen.execution.outcome-unknown")
            }
            if let issue=model.planningAutopilotStatusError {
                Text(issue).font(.system(size:10)).foregroundStyle(.orange)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("zen.execution.error")
            }
            if Self.requirementAllowsActions(item.state) {
                HStack(spacing:9) {
                    if Self.executionReadyForRequirementAcceptance(
                        model.planningAutopilotStatuses[item.recordId],
                        outcomeUnknown:model.autopilotOutcomeUnknown(for:item.recordId)
                    ) {
                        Button("进入 Requirement 验收") {
                            handleNodeAction(item,.complete)
                        }
                        .buttonStyle(.forgePrimary)
                        .disabled(model.autopilotLoading || model.autopilotControlPending)
                        .accessibilityIdentifier("zen.execution.accept-requirement")
                    } else if let operation=Self.executionOperation(
                        status:model.planningAutopilotStatuses[item.recordId],
                        outcomeUnknown:model.autopilotOutcomeUnknown(for:item.recordId)
                    ) {
                        Button(Self.executionLabel(
                            operation:operation,
                            runStatus:model.planningAutopilotStatuses[item.recordId]?.runStatus,
                            needsBudgetRenewal:model.planningAutopilotStatuses[item.recordId]?.needsBudgetRenewal == true,
                            hasPendingProcessRecovery:model.planningAutopilotStatuses[item.recordId]?.hasPendingProcessRecovery == true
                        )) {
                            handleNodeAction(item,operation == "authorize" ? .executionSettings : .toggleExecution)
                        }
                        .buttonStyle(.forgePrimary)
                        .disabled(model.autopilotLoading || model.autopilotControlPending)
                        .accessibilityIdentifier("zen.execution.primary")
                    }
                    Button {
                        Task { await model.loadAutopilotStatus(item.recordId) }
                    } label: {
                        Label("刷新执行状态",systemImage:"arrow.clockwise")
                    }
                    .buttonStyle(.plain)
                    .disabled(model.autopilotLoading || model.autopilotControlPending)
                    .accessibilityIdentifier("zen.execution.refresh")
                }
            }
        }
    }

    func runExecution(_ requirementId:String,_ operation:String) {
        guard let projectId=model.selectedProjectId,
              let repoId=model.repoId,let checkoutId=model.checkoutId,
              !model.autopilotLoading,!model.autopilotControlPending,
              Self.executionOperation(
                status:model.planningAutopilotStatuses[requirementId],
                outcomeUnknown:model.autopilotOutcomeUnknown(for:requirementId)
              ) == operation else { return }
        let contextGeneration=model.projectContextGeneration
        Task {
            guard model.selectedProjectId == projectId,
                  model.projectContextGeneration == contextGeneration,
                  model.repoId == repoId,model.checkoutId == checkoutId else { return }
            _ = await model.controlAutopilot(requirementId:requirementId,operation:operation)
        }
    }

    func dependencyEditor(
        selection:Binding<[String]>,excluding requirementId:String?,
        details:[RequirementDependencyDetail] = [],blockingIds:[String] = [],idDraft:Binding<String>
    ) -> some View {
        let available=requirements.filter{$0.recordId != requirementId && $0.state != "cancelled"}
        return VStack(alignment:.leading,spacing:7) {
            HStack {
                Text("依赖任务").font(.system(size:11,weight:.semibold))
                Spacer()
                Menu {
                    ForEach(available) { candidate in
                        Button { toggleDependency(candidate.recordId,selection:selection) } label: {
                            Label(candidate.title,systemImage:selection.wrappedValue.contains(candidate.recordId) ? "checkmark.circle.fill" : "circle")
                        }
                        .disabled(selection.wrappedValue.count >= 50 && !selection.wrappedValue.contains(candidate.recordId))
                    }
                } label: { Label("选择任务",systemImage:"plus") }
                .disabled(available.isEmpty)
            }
            if !selection.wrappedValue.isEmpty {
                ScrollView {
                    VStack(alignment:.leading,spacing:7) {
                        ForEach(selection.wrappedValue,id:\.self) { id in
                            let dependency=details.first(where:{$0.requirementId == id})
                            let candidate=requirements.first(where:{$0.recordId == id})
                            HStack {
                                Text("\(dependency?.title ?? candidate?.title ?? id) · \(id)").font(.system(size:11))
                                Spacer()
                                if dependency?.missing == true { Text("未找到").font(.system(size:10)).foregroundStyle(.orange) }
                                else if blockingIds.contains(id) { Text("阻塞中").font(.system(size:10)).foregroundStyle(.orange) }
                                else if let status=dependency?.status ?? candidate?.taskStatus { Text(Self.taskStatusLabel(status) ?? status).font(.system(size:10)).foregroundStyle(.secondary) }
                                Button { selection.wrappedValue.removeAll{$0 == id} } label: { Image(systemName:"xmark.circle") }
                                    .buttonStyle(.plain).help("移除依赖")
                            }
                        }
                    }
                }
                .frame(maxHeight:112)
            }
            HStack(spacing:8) {
                TextField("其他任务 ID",text:idDraft).font(.system(size:11,design:.monospaced))
                    .forgeInputSurface(cornerRadius:8)
                    .accessibilityIdentifier("zen.requirement.dependencies.id")
                Button("添加") { addDependency(idDraft.wrappedValue,selection:selection,excluding:requirementId); idDraft.wrappedValue="" }
                    .buttonStyle(.forgeSecondary)
                    .disabled(!canAddDependency(idDraft.wrappedValue,selection:selection.wrappedValue,excluding:requirementId))
            }
        }
    }

    func toggleDependency(_ id:String,selection:Binding<[String]>) {
        var ids=selection.wrappedValue
        if ids.contains(id) { ids.removeAll{$0 == id} } else if ids.count < 50 { ids.append(id) }
        selection.wrappedValue=ids
    }

    func addDependency(_ id:String,selection:Binding<[String]>,excluding:String?) {
        let clean=id.trimmingCharacters(in:.whitespacesAndNewlines)
        guard canAddDependency(clean,selection:selection.wrappedValue,excluding:excluding) else { return }
        selection.wrappedValue.append(clean)
    }

    func canAddDependency(_ id:String,selection:[String],excluding:String?) -> Bool {
        let clean=id.trimmingCharacters(in:.whitespacesAndNewlines)
        return !clean.isEmpty && clean.utf16.count <= 160 && (excluding == nil || clean != excluding)
            && !selection.contains(clean) && selection.count < 50
    }

    var createRequirementSheet: some View {
        VStack(alignment:.leading,spacing:ForgeClientDesign.Spacing.section) {
            Text("新建任务").font(ForgeClientDesign.Typography.sheetTitle)
            ScrollView {
                ForgeClientFormSection(title: "任务内容") {
                ForgeClientFormField(label: "名称") {
                    TextField("任务名称",text:$newTitle)
                        .forgeInputSurface(cornerRadius:8)
                        .accessibilityIdentifier("zen.requirement.create.title")
                }
                ForgeClientFormField(label: "预期结果") {
                    TextField("预期结果",text:$newOutcome,axis:.vertical).lineLimit(3...5)
                        .forgeInputSurface(cornerRadius:8)
                        .accessibilityIdentifier("zen.requirement.create.outcome")
                }
                ForgeClientFormField(label: "任务层级") {
                    if newIsProjectRoot {
                        Label("项目根任务",systemImage:"point.topleft.down.to.point.bottomright.curvepath")
                            .font(.system(size:12))
                            .foregroundStyle(.secondary)
                            .accessibilityIdentifier("zen.requirement.create.root")
                    } else {
                        Menu {
                            Button("项目根任务（默认）") { newParentRequirementId=nil }
                            ForEach(model.records.filter {
                                $0.kind == .requirement && $0.taskStatus != "done" && $0.taskStatus != "cancelled"
                            }) { task in
                                Button(task.title) { newParentRequirementId=task.recordId }
                            }
                        } label: {
                            ForgeMenuTriggerLabel(
                                title:newParentRequirementId.flatMap { id in
                                    model.records.first(where:{$0.recordId == id})?.title
                                } ?? "项目根任务（默认）",
                                systemImage:"point.topleft.down.to.point.bottomright.curvepath"
                            )
                        }
                        .menuStyle(.borderlessButton)
                        .menuIndicator(.hidden)
                        .accessibilityLabel("上级任务")
                        .accessibilityIdentifier("zen.requirement.create.parent")
                    }
                }
                ForgeClientFormField(label: "验收标准") {
                    TextField("每行一项",text:$newCriteria,axis:.vertical).lineLimit(3...6)
                        .forgeInputSurface(cornerRadius:8)
                        .accessibilityIdentifier("zen.requirement.create.acceptance-criteria")
                }
                HStack(alignment:.top,spacing:ForgeClientDesign.Spacing.row) {
                    ForgeClientFormField(label:"状态") {
                        Menu {
                            ForEach(["planned","active","waiting_for_user"],id:\.self) { status in
                                Button {
                                    newTaskStatus = status
                                } label: {
                                    let title=Self.taskStatusLabel(status) ?? status
                                    if newTaskStatus == status {
                                        Label(title,systemImage:"checkmark")
                                    } else {
                                        Text(title)
                                    }
                                }
                            }
                        } label: {
                            ForgeMenuTriggerLabel(
                                title:Self.taskStatusLabel(newTaskStatus) ?? newTaskStatus,
                                systemImage:"circle.dashed"
                            )
                        }
                        .menuStyle(.borderlessButton)
                        .menuIndicator(.hidden)
                        .accessibilityLabel("状态")
                        .accessibilityIdentifier("zen.requirement.create.status")
                    }
                    ForgeClientFormField(label:"优先级") {
                        Menu {
                            ForEach(["low","normal","high","urgent"] as [String],id:\.self) { priority in
                                Button {
                                    newPriority = priority
                                } label: {
                                    if newPriority == priority {
                                        Label(Self.priorityLabel(priority) ?? priority,systemImage:"checkmark")
                                    } else {
                                        Text(Self.priorityLabel(priority) ?? priority)
                                    }
                                }
                            }
                        } label: {
                            ForgeMenuTriggerLabel(title:Self.priorityLabel(newPriority) ?? newPriority,systemImage:"flag")
                        }
                        .menuStyle(.borderlessButton)
                        .menuIndicator(.hidden)
                        .accessibilityLabel("优先级")
                        .accessibilityIdentifier("zen.requirement.create.priority")
                    }
                }
                ForgeClientFormField(label: "负责人") {
                    TextField("可选",text:$newAssignee)
                        .forgeInputSurface(cornerRadius:8)
                        .accessibilityIdentifier("zen.requirement.create.assignee")
                }
                dependencyEditor(selection:$newDependencyRequirementIds,excluding:nil,idDraft:$newDependencyIdDraft)
            }
            }
            .frame(maxHeight:ForgeClientDesign.Size.taskFormContentMaxHeight)
            .disabled(pendingCreatedRequirementId != nil)
            if pendingCreatedRequirementId != nil {
                Text("任务已创建，等待详情确认。")
                    .font(.system(size:12)).foregroundStyle(.secondary)
                    .accessibilityIdentifier("zen.requirement.create.pending-readback")
            }
            if let problem=model.error {
                Text(problem)
                    .font(.system(size:11))
                    .foregroundStyle(.orange)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("zen.requirement.create.error")
            }
            HStack {
                Spacer()
                Button("取消") { showingRequirementSheet=false }
                    .buttonStyle(.forgeSecondary)
                    .disabled(saving)
                Button(saving ? "处理中…" : pendingCreatedRequirementId == nil ? "创建" : "刷新列表") {
                    if let pendingId=pendingCreatedRequirementId {
                        refreshCreatedRequirement(pendingId)
                    } else {
                        createRequirement()
                    }
                }
                .buttonStyle(.forgePrimary)
                .disabled(saving || newTitle.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
                          || newOutcome.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
                          || newAssignee.utf16.count > 160)
            }
        }
        .padding(ForgeClientDesign.Spacing.sheetPadding)
        .frame(width:ForgeClientDesign.Size.taskCreateSheet)
    }

    func createRequirement() {
        guard let context=currentSemanticCreationContext else {
            model.error="请先选择项目。"
            return
        }
        model.error=nil
        saving=true
        Task {
            let id=await model.createRequirement(
                title:newTitle,outcome:newOutcome,
                acceptanceCriteria:newCriteria.components(separatedBy:.newlines),
                taskStatus:newTaskStatus,priority:newPriority,
                assignee:newAssignee,dependencyRequirementIds:newDependencyRequirementIds,
                parentRequirementId:newParentRequirementId,createProjectRoot:newIsProjectRoot
            )
            saving=false
            guard let id,model.selectedProjectId == context.projectId,
                  model.projectRepositoryId == context.repoId,model.page == .requirement else { return }
            if let record=Self.createdRequirementRecord(id,in:model.records) {
                guard model.selectedRecord == id else { return }
                guard detailLoaded(for:record) else {
                    pendingRequirementReadbacks[context]=id
                    model.error="任务已创建，但详情尚未读回。请刷新列表核对，不要重复创建。"
                    return
                }
                focusedRequirementId=id
                screen = .canvas
                showingRequirementSheet=false
            } else {
                guard model.selectedRecord == nil else { return }
                pendingRequirementReadbacks[context]=id
            }
        }
    }

    func refreshCreatedRequirement(_ id:String) {
        guard let context=currentSemanticCreationContext,
              pendingRequirementReadbacks[context] == id,
              model.page == .requirement,
              model.selectedRecord == nil || model.selectedRecord == id else { return }
        let targetCheckoutId=model.checkoutId
        let targetContextGeneration=model.projectContextGeneration
        let targetPageRequestGeneration=model.planningPageRequestGeneration
        let expectedPageRequestGeneration=targetPageRequestGeneration + 1
        model.error=nil
        saving=true
        Task {
            await model.loadPage()
            guard model.selectedProjectId == context.projectId,
                  model.projectRepositoryId == context.repoId,
                  model.checkoutId == targetCheckoutId,
                  NativeWorkspace.semanticRecordCreationNavigationIsCurrent(
                    targetPage:.requirement,currentPage:model.page,
                    targetRecordId:nil,currentRecordId:model.selectedRecord,
                    targetContextGeneration:targetContextGeneration,
                    currentContextGeneration:model.projectContextGeneration,
                    targetPlanningPageRequestGeneration:expectedPageRequestGeneration,
                    currentPlanningPageRequestGeneration:model.planningPageRequestGeneration
                  ) else {
                saving=false
                return
            }
            guard let record=Self.createdRequirementRecord(id,in:model.records) else {
                model.error="任务已创建并确认，但项目任务列表仍未读回该记录。请稍后刷新，不要重复创建。"
                saving=false
                return
            }
            await model.openRecord(record.id)
            guard model.selectedProjectId == context.projectId,
                  model.projectRepositoryId == context.repoId,
                  model.checkoutId == targetCheckoutId,
                  NativeWorkspace.semanticRecordCreationNavigationIsCurrent(
                    targetPage:.requirement,currentPage:model.page,
                    targetRecordId:record.id,currentRecordId:model.selectedRecord,
                    targetContextGeneration:targetContextGeneration,
                    currentContextGeneration:model.projectContextGeneration,
                    targetPlanningPageRequestGeneration:expectedPageRequestGeneration,
                    currentPlanningPageRequestGeneration:model.planningPageRequestGeneration
                  ) else {
                saving=false
                return
            }
            guard detailLoaded(for:record) else {
                model.error="任务已创建并确认，但详情仍未读回。请稍后刷新核对，不要重复创建。"
                saving=false
                return
            }
            pendingRequirementReadbacks.removeValue(forKey:context)
            focusedRequirementId=id
            screen = .canvas
            showingRequirementSheet=false
            saving=false
        }
    }

    var createPlanSheet: some View {
        VStack(alignment:.leading,spacing:ForgeClientDesign.Spacing.section) {
            Text(newParentPlanId == nil ? "新增 Plan" : "新增子 Plan")
                .font(ForgeClientDesign.Typography.sheetTitle)
            ForgeClientFormField(label: "计划目标") {
                TextField("填写计划目标",text:$newPlanGoal,axis:.vertical).lineLimit(3...5)
                    .forgeInputSurface(cornerRadius:8)
                    .accessibilityLabel("计划目标")
                    .accessibilityIdentifier("zen.plan.create.goal")
                    .disabled(pendingCreatedPlanId != nil)
            }
            if pendingCreatedPlanId != nil {
                Text("Plan 已创建，等待详情确认。")
                    .font(.system(size:12)).foregroundStyle(.secondary)
                    .accessibilityIdentifier("zen.plan.create.pending-readback")
            }
            if let problem=model.error {
                Text(problem).font(.system(size:11)).foregroundStyle(.orange)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("zen.plan.create.error")
            }
            HStack {
                Spacer()
                Button("取消") { showingPlanSheet=false }
                    .buttonStyle(.forgeSecondary)
                    .accessibilityIdentifier("zen.plan.create.cancel")
                    .disabled(saving)
                Button(saving ? "处理中…" : pendingCreatedPlanId == nil ? "创建" : "刷新列表") {
                    if let pendingId=pendingCreatedPlanId {
                        refreshCreatedPlan(pendingId)
                    } else {
                        createPlan()
                    }
                }
                .buttonStyle(.forgePrimary)
                .accessibilityIdentifier("zen.plan.create.submit")
                .disabled(saving || (pendingCreatedPlanId == nil
                    && newPlanGoal.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty))
            }
        }
        .padding(ForgeClientDesign.Spacing.sheetPadding).frame(width:400)
    }

    func createPlan() {
        guard let context=currentSemanticCreationContext else {
            model.error="请先选择项目。"
            return
        }
        model.error=nil
        saving=true
        Task {
            let id=await model.createPlan(objective:newPlanGoal,
                                          requirementId:focusedRequirementId,
                                          parentPlanId:newParentPlanId)
            saving=false
            guard let id,model.selectedProjectId == context.projectId,
                  model.projectRepositoryId == context.repoId,model.page == .requirement else { return }
            if let record=Self.createdPlanRecord(id,in:model.records) {
                guard model.selectedRecord == id else { return }
                guard detailLoaded(for:record) else {
                    pendingPlanReadbacks[context]=id
                    model.error="Plan 已创建，但详情尚未读回。请刷新列表核对，不要重复创建。"
                    return
                }
                showingPlanSheet=false
                newPlanGoal=""
                newParentPlanId=nil
            } else {
                guard model.selectedRecord == nil else { return }
                pendingPlanReadbacks[context]=id
            }
        }
    }

    func refreshCreatedPlan(_ id:String) {
        guard let context=currentSemanticCreationContext,
              pendingPlanReadbacks[context] == id,
              model.page == .requirement,
              model.selectedRecord == nil || model.selectedRecord == id else { return }
        let targetCheckoutId=model.checkoutId
        let targetContextGeneration=model.projectContextGeneration
        let targetPageRequestGeneration=model.planningPageRequestGeneration
        let expectedPageRequestGeneration=targetPageRequestGeneration + 1
        model.error=nil
        saving=true
        Task {
            await model.loadPage()
            guard model.selectedProjectId == context.projectId,
                  model.projectRepositoryId == context.repoId,
                  model.checkoutId == targetCheckoutId,
                  NativeWorkspace.semanticRecordCreationNavigationIsCurrent(
                    targetPage:.requirement,currentPage:model.page,
                    targetRecordId:nil,currentRecordId:model.selectedRecord,
                    targetContextGeneration:targetContextGeneration,
                    currentContextGeneration:model.projectContextGeneration,
                    targetPlanningPageRequestGeneration:expectedPageRequestGeneration,
                    currentPlanningPageRequestGeneration:model.planningPageRequestGeneration
                  ) else {
                saving=false
                return
            }
            guard let record=Self.createdPlanRecord(id,in:model.records) else {
                model.error="Plan 已创建并确认，但项目计划列表仍未读回该记录。请稍后刷新，不要重复创建。"
                saving=false
                return
            }
            await model.openRecord(record.id)
            guard model.selectedProjectId == context.projectId,
                  model.projectRepositoryId == context.repoId,
                  model.checkoutId == targetCheckoutId,
                  NativeWorkspace.semanticRecordCreationNavigationIsCurrent(
                    targetPage:.requirement,currentPage:model.page,
                    targetRecordId:record.id,currentRecordId:model.selectedRecord,
                    targetContextGeneration:targetContextGeneration,
                    currentContextGeneration:model.projectContextGeneration,
                    targetPlanningPageRequestGeneration:expectedPageRequestGeneration,
                    currentPlanningPageRequestGeneration:model.planningPageRequestGeneration
                  ) else {
                saving=false
                return
            }
            guard detailLoaded(for:record) else {
                model.error="Plan 已创建并确认，但详情仍未读回。请稍后刷新核对，不要重复创建。"
                saving=false
                return
            }
            pendingPlanReadbacks.removeValue(forKey:context)
            showingPlanSheet=false
            newPlanGoal=""
            newParentPlanId=nil
            saving=false
        }
    }
}
