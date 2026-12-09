import SwiftUI

extension RecordsPane {
    func autopilotSection(_ requirement:RequirementRecordDetail) -> some View {
        semanticSection("无人值守") {
            VStack(alignment:.leading,spacing:11) {
                let status=model.planningAutopilotStatuses[requirement.requirementId]
                HStack(spacing:8) {
                    Circle()
                        .fill(autopilotStatusColor(status))
                        .frame(width:7,height:7)
                    Text(autopilotStatusLabel(status))
                        .font(.system(size:12,weight:.semibold))
                    if let status,
                       let approved=status.approvedRevision {
                        Text("批准版本 r\(approved)")
                            .font(.system(size:9.5,design:.monospaced))
                            .foregroundStyle(ForgePalette.secondary)
                    }
                    Spacer()
                    if model.autopilotLoading { ProgressView().controlSize(.small) }
                }

                if let status {
                    if status.requiresReapproval {
                        Label("需求已更新，原授权失效，请重新批准。",systemImage:"exclamationmark.triangle.fill")
                            .font(.system(size:10.5)).foregroundStyle(.orange)
                    }
                    HStack(spacing:14) {
                        autopilotMetric("Token","\(status.totalTokens) / \(status.maxTotalTokens.map(String.init) ?? "—")")
                        autopilotMetric("轮次","\(status.turns) / \(status.maxTurns.map(String.init) ?? "—")")
                        autopilotMetric("工具调用","\(status.toolCalls) / \(status.maxToolCalls.map(String.init) ?? "—")")
                        if let modelName=status.model { autopilotMetric("模型",modelName) }
                    }
                    if let currentPlanId=status.currentPlanId,!currentPlanId.isEmpty {
                        HStack(spacing:7) {
                            Image(systemName:"location.fill")
                                .font(.system(size:9))
                                .foregroundStyle(ForgePalette.accent)
                            Text("当前计划")
                                .font(.system(size:9.5,weight:.medium))
                                .foregroundStyle(ForgePalette.secondary)
                            Text(model.records.first(where:{ $0.kind == .plan && $0.recordId == currentPlanId })?.title ?? currentPlanId)
                                .font(.system(size:9.5))
                                .textSelection(.enabled)
                            Spacer()
                            if let plan=model.records.first(where:{ $0.kind == .plan && $0.recordId == currentPlanId }) {
                                Button("定位") { locatePlanningRecord(plan) }
                                    .buttonStyle(.plain)
                                    .font(.system(size:9.5,weight:.medium))
                                    .foregroundStyle(ForgePalette.accent)
                            }
                        }
                    }
                    if let summary=status.lastSummary,!summary.isEmpty {
                        Text(summary)
                            .font(.system(size:10.5))
                            .foregroundStyle(ForgePalette.ink)
                            .textSelection(.enabled)
                    }
                    if let reason=status.stopReason,!reason.isEmpty {
                        Text(reason)
                            .font(.system(size:9.5,design:.monospaced))
                            .foregroundStyle(ForgePalette.secondary)
                            .textSelection(.enabled)
                    }
                    if let processId=status.pendingProcessId {
                        HStack(spacing:6) {
                            Label("等待 Process 终态回执",systemImage:"hourglass")
                                .font(.system(size:9.5)).foregroundStyle(.orange)
                            Text(processId).font(.system(size:9,design:.monospaced))
                                .foregroundStyle(ForgePalette.secondary).textSelection(.enabled)
                        }
                    }
                    if let requestId=status.pendingCommandRequestId {
                        HStack(spacing:6) {
                            Text(status.pendingProcessId == nil ? "命令受理结果待核对" : "原始请求 ID")
                                .font(.system(size:9.5)).foregroundStyle(.orange)
                            Text(requestId).font(.system(size:9,design:.monospaced))
                                .foregroundStyle(ForgePalette.secondary).textSelection(.enabled)
                        }
                    }
                    if let recoverySummary=status.pendingProcessRecoverySummary {
                        Text(recoverySummary)
                            .font(.system(size:9.5)).foregroundStyle(ForgePalette.secondary)
                    }
                    if !status.providerReady {
                        Text("模型服务未就绪，连接恢复后才能执行。")
                            .font(.system(size:10.5)).foregroundStyle(ForgePalette.secondary)
                    }
                } else {
                    Text("执行状态尚未确认，请先刷新后再批准或启动。")
                        .font(.system(size:10.5)).foregroundStyle(ForgePalette.secondary)
                }

                if model.autopilotOutcomeUnknown(for:requirement.requirementId) {
                    Text("操作结果未确认。请先刷新执行状态，不要重复提交。")
                        .font(.system(size:10.5)).foregroundStyle(.orange)
                }
                HStack(spacing:8) {
                    let outcomeUnknown=model.autopilotOutcomeUnknown(for:requirement.requirementId)
                    let operation=status?.nextExecutionOperation(outcomeUnknown:outcomeUnknown)
                    if operation == "authorize" {
                        Button(status?.needsBudgetRenewal == true && status?.requiresReapproval == false
                               ? "续期预算" : (status?.requiresReapproval == true ? "重新配置并批准" : "配置并批准")) {
                            beginAutopilotApproval(requirement)
                        }
                        .buttonStyle(.forgePrimary)
                        .disabled(autopilotSaving || model.autopilotLoading || model.autopilotControlPending)
                    } else if operation == "accept_checkpoint",let status {
                        Button("验收检查点") {
                            checkpointReview=AutopilotCheckpointReview(
                                model:model,requirementId:requirement.requirementId,status:status
                            )
                        }
                        .buttonStyle(.forgePrimary)
                        .disabled(autopilotSaving || model.autopilotLoading || model.autopilotControlPending)
                    } else if let operation {
                        Button(operation == "pause" ? "暂停" :
                               operation == "resume" ? (status?.hasPendingProcessRecovery == true ? "核对并恢复" : (status?.runStatus == "running" ? "恢复执行" : "继续")) :
                               status?.runStatus == "completed" ? "再次运行" : "开始无人值守") {
                            runAutopilotAction(requirement.requirementId,operation)
                        }
                        .buttonStyle(.forgePrimary)
                        .disabled(autopilotSaving || model.autopilotLoading || model.autopilotControlPending)
                    }
                    if status?.authorized == true {
                        Button("重新配置") { beginAutopilotApproval(requirement) }
                            .buttonStyle(.forgeText)
                            .disabled(autopilotSaving || model.autopilotLoading || model.autopilotControlPending
                                      || outcomeUnknown || status?.hasPendingProcessRecovery == true)
                        Button("撤销授权",role:.destructive) {
                            runAutopilotAction(requirement.requirementId,"revoke")
                        }
                        .buttonStyle(.forgeText)
                        .disabled(autopilotSaving || model.autopilotLoading || model.autopilotControlPending
                                  || outcomeUnknown || status?.hasPendingProcessRecovery == true)
                    }
                    Button { Task { await model.loadAutopilotStatus(requirement.requirementId) } } label: {
                        Image(systemName:"arrow.clockwise")
                    }
                    .buttonStyle(.plain)
                    .disabled(model.autopilotLoading)
                }
                Text("批准不会立即运行；仅限当前工作区，不会推送、发布、部署、切换环境或执行破坏性操作。")
                    .font(.system(size:9.5)).foregroundStyle(ForgePalette.secondary)
            }
        }
    }

    func autopilotMetric(_ label:String,_ value:String) -> some View {
        VStack(alignment:.leading,spacing:2) {
            Text(label).font(.system(size:9)).foregroundStyle(ForgePalette.secondary)
            Text(value).font(.system(size:10.5,weight:.medium,design:.monospaced)).lineLimit(1)
        }
    }

    func autopilotStatusLabel(_ status:AutopilotStatusDetail?) -> String {
        guard let status else { return "未授权" }
        if status.requiresReapproval { return "需要重新批准" }
        if status.runStatus == "paused",status.stopReason?.hasPrefix("human_checkpoint:") == true { return "等待确认" }
        switch status.runStatus {
        case "running": return status.runtimeActive ? "执行中" : "运行未激活"
        case "paused": return "已暂停"
        case "blocked": return "受阻"
        case "failed": return "失败"
        case "completed": return "已完成"
        case "cancelled": return "已取消"
        default: return status.authorized ? "已批准，未启动" : "未授权"
        }
    }

    func autopilotStatusColor(_ status:AutopilotStatusDetail?) -> Color {
        guard let status else { return ForgePalette.secondary }
        if status.requiresReapproval || status.runStatus == "failed" || status.runStatus == "blocked" { return .orange }
        if status.runStatus == "running" && status.runtimeActive { return .green }
        if status.authorized { return ForgePalette.ink }
        return ForgePalette.secondary
    }

    func beginAutopilotApproval(_ requirement:RequirementRecordDetail) {
        guard !model.autopilotOutcomeUnknown(for:requirement.requirementId) else {
            model.error="操作结果未确认（\(requirement.requirementId)）。请先刷新执行状态，不要重复提交。"
            return
        }
        guard let status=model.planningAutopilotStatuses[requirement.requirementId],
              status.requirementRevision == requirement.revision else {
            model.error="执行状态尚未通过当前 Requirement 修订的有效读回确认，请先刷新。"
            return
        }
        guard !status.hasPendingProcessRecovery else {
            model.error=status.pendingProcessRecoverySummary ?? "原命令结果尚未确认，暂不可重新批准或启动新的执行。"
            return
        }
        guard let repoId=model.repoId,let checkoutId=model.checkoutId else {
            model.error="请先选择有效的项目和 Checkout。"
            return
        }
        autopilotModel=status.model ?? ""
        autopilotTokenBudget=status.maxTotalTokens.map(String.init) ?? "50000"
        autopilotTurnBudget=status.maxTurns.map(String.init) ?? "12"
        autopilotToolBudget=status.maxToolCalls.map(String.init) ?? "32"
        autopilotCheckpoints=Set(status.checkpointPlanIds)
        autopilotApproval=AutopilotApprovalContext(
            repoId:repoId,checkoutId:checkoutId,requirement:requirement,status:status
        )
    }

    @ViewBuilder
    func autopilotApprovalSheet(_ context:AutopilotApprovalContext) -> some View {
        let contextCurrent=model.repoId == context.repoId && model.checkoutId == context.checkoutId
        let statusIsCurrent=autopilotApprovalStatusIsCurrent(context)
        let outcomeUnknown=model.autopilotOutcomeUnknown(for:context.requirement.requirementId)
        let budgetRenewal=context.status?.needsBudgetRenewal == true && context.status?.requiresReapproval == false
        VStack(alignment:.leading,spacing:16) {
            HStack {
                VStack(alignment:.leading,spacing:4) {
                    Text(budgetRenewal ? "续期执行预算" : "批准无人值守执行")
                        .font(.system(size:18,weight:.semibold))
                    Text(context.requirement.title).lineLimit(2)
                        .font(.system(size:10.5)).foregroundStyle(ForgePalette.secondary)
                    Text("版本 r\(context.requirement.revision)")
                        .font(.system(size:9.5,design:.monospaced)).foregroundStyle(ForgePalette.secondary)
                }
                Spacer()
                Button { autopilotApproval=nil } label:{ Image(systemName:"xmark") }
                    .buttonStyle(.plain).disabled(autopilotSaving)
            }
            Text(budgetRenewal
                 ? "延续当前模型和人工检查点，按确认的上限开启新预算窗口；累计使用量仍保留。"
                 : "需求更新后，原授权失效，需重新批准。")
                .font(.system(size:11)).foregroundStyle(ForgePalette.secondary)
            if !contextCurrent {
                Text("工作区已变更，请重新打开批准面板。")
                    .font(.system(size:11)).foregroundStyle(.orange)
            }
            if outcomeUnknown {
                Text("操作结果未确认。请先刷新执行状态，不要重复提交。")
                    .font(.system(size:11)).foregroundStyle(.orange)
            }
            if !statusIsCurrent {
                Text("执行状态已变化，请关闭面板并刷新后重新批准。")
                    .font(.system(size:11)).foregroundStyle(.orange)
            }
            Grid(alignment:.leading,horizontalSpacing:12,verticalSpacing:10) {
                GridRow {
                    Text("模型")
                    TextField("模型 ID",text:$autopilotModel)
                        .forgeInputSurface(cornerRadius:8)
                        .disabled(budgetRenewal)
                }
                GridRow { Text("Token 上限"); TextField("50000",text:$autopilotTokenBudget).forgeInputSurface(cornerRadius:8) }
                GridRow { Text("最大轮次"); TextField("12",text:$autopilotTurnBudget).forgeInputSurface(cornerRadius:8) }
                GridRow { Text("最大工具调用"); TextField("32",text:$autopilotToolBudget).forgeInputSurface(cornerRadius:8) }
            }
            .font(.system(size:11))

            let plans=model.records.filter { $0.kind == .plan && $0.requirementId == context.requirement.requirementId }
            if !plans.isEmpty {
                VStack(alignment:.leading,spacing:7) {
                    Text("人工确认点").font(.system(size:11,weight:.semibold))
                    Text("到达所选计划检查点后会暂停，等待你确认。")
                        .font(.system(size:10)).foregroundStyle(ForgePalette.secondary)
                    ScrollView {
                        VStack(alignment:.leading,spacing:5) {
                            ForEach(plans) { plan in
                                Toggle(isOn:Binding(
                                    get:{ autopilotCheckpoints.contains(plan.recordId) },
                                    set:{ enabled in
                                        if enabled { autopilotCheckpoints.insert(plan.recordId) }
                                        else { autopilotCheckpoints.remove(plan.recordId) }
                                    }
                                )) {
                                    Text(plan.title).font(.system(size:11)).lineLimit(1)
                                }
                                .toggleStyle(.switch)
                                .controlSize(.small)
                                .disabled(budgetRenewal)
                            }
                        }
                    }
                    .frame(maxHeight:130)
                }
            }
            HStack {
                Text("仅允许修改当前工作区；不会自动推送、发布或部署。")
                    .font(.system(size:10)).foregroundStyle(ForgePalette.secondary)
                Spacer()
                Button("取消") { autopilotApproval=nil }
                    .buttonStyle(.forgeSecondary)
                    .disabled(autopilotSaving)
                Button(autopilotSaving ? "处理中…" : (budgetRenewal ? "续期预算" : "批准")) {
                    submitAutopilotApproval(context)
                }
                .buttonStyle(.forgePrimary)
                .disabled(!contextCurrent || !statusIsCurrent || outcomeUnknown || autopilotSaving || !approvalBudgetsValid(context)
                          || autopilotModel.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20).frame(width:520)
        .interactiveDismissDisabled(autopilotSaving)
    }

    func parsedAutopilotBudgets() -> (Int,Int,Int)? {
        guard let tokens=Int(autopilotTokenBudget),tokens >= 1000,tokens <= 500000,
              let turns=Int(autopilotTurnBudget),turns >= 1,turns <= 48,
              let tools=Int(autopilotToolBudget),tools >= 1,tools <= 128 else { return nil }
        return (tokens,turns,tools)
    }

    func approvalBudgetsValid(_ context:AutopilotApprovalContext) -> Bool {
        guard let budgets=parsedAutopilotBudgets() else { return false }
        guard let prior=context.status,prior.needsBudgetRenewal,!prior.requiresReapproval else { return true }
        guard let tokens=prior.maxTotalTokens,let turns=prior.maxTurns,let tools=prior.maxToolCalls else {
            return false
        }
        return budgets.0 >= tokens && budgets.1 >= turns && budgets.2 >= tools
            && autopilotModel == prior.model && autopilotCheckpoints == Set(prior.checkpointPlanIds)
    }

    func autopilotApprovalStatusIsCurrent(_ context:AutopilotApprovalContext) -> Bool {
        guard let snapshot=context.status,
              let latest=model.planningAutopilotStatuses[context.requirement.requirementId] else { return false }
        return snapshot.requirementRevision == latest.requirementRevision
            && snapshot.runId == latest.runId && snapshot.runStatus == latest.runStatus
            && snapshot.authorized == latest.authorized && snapshot.requiresReapproval == latest.requiresReapproval
            && snapshot.pendingProcessId == latest.pendingProcessId
            && snapshot.pendingCommandRequestId == latest.pendingCommandRequestId
            && snapshot.maxTotalTokens == latest.maxTotalTokens && snapshot.maxTurns == latest.maxTurns
            && snapshot.maxToolCalls == latest.maxToolCalls && snapshot.checkpointPlanIds == latest.checkpointPlanIds
    }

    func submitAutopilotApproval(_ context:AutopilotApprovalContext) {
        guard !model.autopilotOutcomeUnknown(for:context.requirement.requirementId) else {
            model.error="操作结果未确认（\(context.requirement.requirementId)）。请先刷新执行状态，不要重复提交。"
            return
        }
        guard autopilotApprovalStatusIsCurrent(context) else {
            model.error="执行状态已变化，请刷新后重新批准。"
            return
        }
        guard model.repoId == context.repoId,model.checkoutId == context.checkoutId else {
            model.error="工作区已变更，请重新打开批准面板。"
            return
        }
        guard approvalBudgetsValid(context),let budgets=parsedAutopilotBudgets(),
              !autopilotSaving else { return }
        autopilotSaving=true
        Task {
            let ok=await model.controlAutopilot(
                requirementId:context.requirement.requirementId,
                operation:"authorize",confirmAuthorization:true,
                expectedRequirementRevision:context.requirement.revision,
                model:autopilotModel.trimmingCharacters(in:.whitespacesAndNewlines),
                maxTotalTokens:budgets.0,maxTurns:budgets.1,maxToolCalls:budgets.2,
                checkpointPlanIds:Array(autopilotCheckpoints).sorted()
            )
            autopilotSaving=false
            if ok { autopilotApproval=nil }
        }
    }

    func runAutopilotAction(_ requirementId:String,_ operation:String) {
        guard !autopilotSaving else { return }
        autopilotSaving=true
        Task {
            _=await model.controlAutopilot(requirementId:requirementId,operation:operation)
            autopilotSaving=false
        }
    }
}
