import SwiftUI

// A presentation of existing Repository, Requirement, Plan and Autopilot facts.
// Zen never owns a second plan, project registry, or execution state.
enum ZenNodeAction {
    case addPlan, edit, optimize, review, complete, cancel
    case toggleExecution, executionSettings

    var requiresRepository:Bool {
        switch self {
        case .toggleExecution, .executionSettings: return true
        default: return false
        }
    }
}

enum ZenBoardBucket: Int, CaseIterable {
    case todo, planned, active, waitingForUser, running, done, cancelled

    var title: String {
        switch self {
        case .todo: return "待规划"
        case .planned: return "待开始"
        case .active: return "进行中"
        case .waitingForUser: return "待你处理"
        case .running: return "执行中"
        case .done: return "已完成"
        case .cancelled: return "已取消"
        }
    }

    static func classify(
        requirementState: String, taskStatus: String? = nil,
        runtimeActive: Bool, hasPlan: Bool = false
    ) -> Self {
        if requirementState == "completed" || requirementState == "done" { return .done }
        if requirementState == "cancelled" { return .cancelled }
        if taskStatus == "done" { return .done }
        if taskStatus == "cancelled" { return .cancelled }
        if runtimeActive { return .running }
        switch taskStatus {
        case "planned": return .planned
        case "active": return .active
        case "waiting_for_user": return .waitingForUser
        default: break
        }
        if hasPlan { return .planned }
        return .todo
    }

    static func completedCount(_ requirements:[ForgeRecord]) -> Int {
        requirements.filter {
            classify(requirementState:$0.state,taskStatus:$0.taskStatus,runtimeActive:false) == .done
        }.count
    }
}

struct ZenWorkspacePane: View {
    enum BoardPresentation: String, CaseIterable {
        case board
        case list

        var title: String {
            switch self {
            case .board: return "看板"
            case .list: return "列表"
            }
        }
    }

    enum RequirementSortOrder: String, CaseIterable {
        case source
        case priority
        case title

        var title: String {
            switch self {
            case .source: return "默认"
            case .priority: return "优先级"
            case .title: return "名称"
            }
        }
    }

    struct SemanticCreationContext: Hashable {
        let projectId:String
        let repoId:String?
    }

    @ObservedObject var model: NativeWorkspace
    @Binding var screen: ZenScreen
    @Binding var focusedRequirementId: String?
    let onDraftGoal: (String) -> Void
    let onOpenInbox: () -> Void
    let onOpenAgent: (ForgeRecord, String, String?, Bool) -> Void
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    @FocusState var searchFocused: Bool
    @State var requirementQuery = ""
    // List-first keeps project goals readable without seven permanent lanes.
    // Board remains an explicit alternative for status management.
    @State var boardPresentation: BoardPresentation = .list
    @State var hoveredRequirementId: String?
    @State var requirementSortOrder: RequirementSortOrder = .source
    @State var hideEmptyColumns = true

    @State var boardMode = "forge"
    @State var showingGoalSheet = false
    @State var goalDraft = ""
    @State var showingRequirementSheet = false
    @State var showingProjectDirectory = false
    @State var projectDirectoryRestoreContext:NativeProjectDetailReturnContext?
    @State var showingPlanSheet = false
    @State var pendingReviewRecord: ForgeRecord?
    @State var pendingProposal: ZenChangeProposal?
    @State var pendingExecutionApproval: ZenExecutionApproval?
    @State var pendingCheckpointReview: AutopilotCheckpointReview?
    @State var proposalSourceProjectId = ""
    @State var proposalSourceRepoId: String?
    @State var proposalSourceCheckoutId: String?
    @State var proposalProblem = ""
    @State var showingProposalProblem = false
    @State var editingRecord: ForgeRecord?
    @State var pendingAcceptanceRecord: ForgeRecord?
    @State var acceptanceReferences = ""
    @State var acceptanceRemainingWork = ""
    @State var acceptanceAcknowledged = false
    @State var cancellingRequirement: RequirementRecordDetail?
    @State var editRevision = 0
    @State var editTitle = ""
    @State var editOutcome = ""
    @State var editCriteria = ""
    @State var editTaskStatus: String?
    @State var editTaskStatusOptions: [String] = []
    @State var editPriority = "unset"
    @State var editAssignee = ""
    @State var editRemainingWork = ""
    @State var editDependencyRequirementIds:[String] = []
    @State var editDependencyDetails:[RequirementDependencyDetail] = []
    @State var editBlockingDependencyIds:[String] = []
    @State var editDependencyIdDraft = ""

    @State var newTitle = ""
    @State var newParentRequirementId: String?
    @State var newIsProjectRoot = false
    @State var newOutcome = ""
    @State var newCriteria = ""
    @State var newTaskStatus = "planned"
    @State var newPriority = "normal"
    @State var newAssignee = ""
    @State var newDependencyRequirementIds:[String] = []
    @State var newDependencyIdDraft = ""
    @State var newPlanGoal = ""
    @State var newParentPlanId: String?
    @State var pendingRequirementReadbacks:[SemanticCreationContext:String] = [:]
    @State var pendingPlanReadbacks:[SemanticCreationContext:String] = [:]
    @State var saving = false

    var currentSemanticCreationContext:SemanticCreationContext? {
        guard let projectId=model.selectedProjectId else { return nil }
        return SemanticCreationContext(projectId:projectId,repoId:model.projectRepositoryId)
    }

    var pendingCreatedRequirementId:String? {
        guard let context=currentSemanticCreationContext else { return nil }
        return pendingRequirementReadbacks[context]
    }

    var pendingCreatedPlanId:String? {
        guard let context=currentSemanticCreationContext else { return nil }
        return pendingPlanReadbacks[context]
    }

    static func createdRequirementRecord(_ id:String,in records:[ForgeRecord]) -> ForgeRecord? {
        records.first(where:{$0.kind == .requirement && $0.recordId == id})
    }

    static func createdPlanRecord(_ id:String,in records:[ForgeRecord]) -> ForgeRecord? {
        records.first(where:{$0.kind == .plan && $0.recordId == id})
    }

    var requirements: [ForgeRecord] {
        model.records.filter { $0.kind == .requirement }
    }

    var visibleRequirements: [ForgeRecord] {
        Self.sortRequirements(
            Self.filterRequirements(requirements,query:requirementQuery),
            order:requirementSortOrder
        )
    }

    static func sortRequirements(_ items:[ForgeRecord],order:RequirementSortOrder) -> [ForgeRecord] {
        guard order != .source else { return items }
        return items.enumerated().sorted { lhs,rhs in
            switch order {
            case .priority:
                let left=prioritySortRank(lhs.element.priority)
                let right=prioritySortRank(rhs.element.priority)
                if left != right { return left < right }
            case .title:
                let comparison=lhs.element.title.localizedStandardCompare(rhs.element.title)
                if comparison != .orderedSame { return comparison == .orderedAscending }
            case .source:
                break
            }
            return lhs.offset < rhs.offset
        }.map(\.element)
    }

    private static func prioritySortRank(_ priority:String?) -> Int {
        switch priority {
        case "urgent": return 0
        case "high": return 1
        case "normal": return 2
        case "low": return 3
        default: return 4
        }
    }

    static func filterRequirements(_ items:[ForgeRecord],query:String) -> [ForgeRecord] {
        let term=query.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !term.isEmpty else { return items }
        return items.filter {
            $0.title.localizedStandardContains(term)
            || $0.recordId.localizedStandardContains(term)
            || ($0.assignee?.localizedStandardContains(term) ?? false)
            || (taskStatusLabel($0.taskStatus)?.localizedStandardContains(term) ?? false)
            || (priorityLabel($0.priority)?.localizedStandardContains(term) ?? false)
        }
    }

    static func nonEmptyLines(_ text:String) -> [String] {
        text.components(separatedBy:.newlines)
            .map{$0.trimmingCharacters(in:.whitespacesAndNewlines)}
            .filter{!$0.isEmpty}
    }

    static func taskStatusLabel(_ value:String?) -> String? {
        guard let value,!value.isEmpty else { return nil }
        switch value {
        case "planned": return "待开始"
        case "active": return "进行中"
        case "waiting_for_user": return "待你处理"
        case "done": return "已完成"
        case "cancelled": return "已取消"
        default: return value
        }
    }

    static func requirementAllowsActions(_ state:String) -> Bool {
        state == "planned" || state == "open"
    }

    static func priorityLabel(_ value:String?) -> String? {
        switch value {
        case "low": return "低"
        case "normal": return "普通"
        case "high": return "高"
        case "urgent": return "紧急"
        default: return nil
        }
    }

    static func editableTaskStatuses(from current:String?) -> [String] {
        switch current {
        case nil: return ["unset","planned","active","waiting_for_user"]
        case "planned": return ["planned","active","waiting_for_user"]
        case "active": return ["active","waiting_for_user"]
        case "waiting_for_user": return ["waiting_for_user","planned","active"]
        case let value?: return [value]
        }
    }

    static func executionOperation(status:AutopilotStatusDetail?,outcomeUnknown:Bool) -> String? {
        status?.nextExecutionOperation(outcomeUnknown:outcomeUnknown)
    }

    static func executionLabel(
        operation:String,runStatus:String?,needsBudgetRenewal:Bool=false,
        hasPendingProcessRecovery:Bool=false
    ) -> String {
        if operation == "resume" && hasPendingProcessRecovery { return "核对并恢复" }
        switch operation {
        case "authorize": return needsBudgetRenewal ? "续期预算" : "批准并开始推进"
        case "accept_checkpoint": return "验收检查点"
        case "pause": return "暂停推进"
        case "resume": return runStatus == "running" ? "恢复推进" : "继续推进"
        default: return "开始推进"
        }
    }

    static func executionStageLabel(_ status:AutopilotStatusDetail) -> String {
        if status.hasPendingProcessRecovery { return "等待原命令回执" }
        if status.requiresReapproval { return "授权范围已变化 · 等待重新批准" }
        if status.checkpointPlanId != nil { return "等待检查点验收" }
        switch status.runStatus {
        case "running":
            return status.runtimeActive ? "独立 Agent Loop 推进中" : "运行未激活 · 等待恢复"
        case "paused":
            return status.needsBudgetRenewal ? "本轮预算已用完" : "已暂停"
        case "blocked": return "推进受阻"
        case "failed": return "推进失败"
        case "completed": return "本轮实现完成"
        case "cancelled": return "推进已取消"
        default:
            if !status.providerReady { return "模型服务未就绪 · 暂不可推进" }
            return status.authorized ? "已批准 · 等待开始" : "只读精化 · 等待批准推进"
        }
    }

    static func executionProviderHint(_ status:AutopilotStatusDetail) -> String? {
        guard !status.providerReady else { return nil }
        let provider = status.provider?.lowercased() == "deepseek" ? "DeepSeek"
            : status.provider?.lowercased() == "joycode" ? "JoyCode"
            : status.provider
        let model = status.model?.trimmingCharacters(in:.whitespacesAndNewlines)
        let identity = [provider,model].compactMap { value in
            guard let value,!value.isEmpty else { return nil }
            return value
        }.joined(separator:" · ")
        let suffix = identity.isEmpty ? "" : "（\(identity)）"
        return "当前模型服务未就绪\(suffix)。请先配置 Provider 凭据；未就绪前不会批准或启动 Agent Loop。"
    }

    static func executionLoopSummary(_ status:AutopilotStatusDetail) -> String? {
        var parts:[String] = []
        if let maximum=status.maxTurns {
            parts.append("轮次 \(status.turns)/\(maximum)")
        } else if status.turns > 0 {
            parts.append("轮次 \(status.turns)")
        }
        if let maximum=status.maxToolCalls {
            parts.append("工具 \(status.toolCalls)/\(maximum)")
        } else if status.toolCalls > 0 {
            parts.append("工具 \(status.toolCalls)")
        }
        if let maximum=status.maxTotalTokens {
            parts.append("Token \(status.totalTokens)/\(maximum)")
        } else if status.totalTokens > 0 {
            parts.append("Token \(status.totalTokens)")
        }
        return parts.isEmpty ? nil : parts.joined(separator:" · ")
    }

    static func executionReadyForRequirementAcceptance(
        _ status:AutopilotStatusDetail?,outcomeUnknown:Bool
    ) -> Bool {
        guard let status,!outcomeUnknown else { return false }
        return status.runStatus == "completed"
            && !status.hasPendingProcessRecovery
            && !status.requiresReapproval
    }

    static func executionStopReasonLabel(_ status:AutopilotStatusDetail) -> String? {
        guard let reason=status.stopReason,!reason.isEmpty else { return nil }
        if reason.hasPrefix("human_checkpoint:") {
            return "已到达人工检查点，验收后会在同一个 Run 中继续。"
        }
        if reason.hasPrefix("requirement_revision_changed:") {
            return "Requirement 已发生修订，需要按最新 revision 重新批准。"
        }
        switch reason {
        case "max_total_tokens_reached": return "已达到本轮 Token 预算，续期后可继续推进。"
        case "max_turns_reached": return "已达到本轮 Agent 轮次预算，续期后可继续推进。"
        case "max_tool_calls_reached": return "已达到本轮工具调用预算，续期后可继续推进。"
        case "paused_by_user": return "已由你暂停；Runtime 保留当前 Run，可继续推进。"
        case "authorization_invalid": return "执行授权已失效，需要重新批准。"
        case "requirement_missing": return "Requirement 已不可用，推进已停止。"
        case "complete": return nil
        case "blocked": return "Agent 判断当前工作受阻，请查看上方摘要和证据。"
        default: return reason
        }
    }

    static func nodeStatus(
        for item:ForgeRecord,
        root:ForgeRecord,
        executionStatuses:[String:AutopilotStatusDetail],
        unresolvedOutcomeRequirementIds:Set<String> = []
    ) -> (label:String,symbol:String,color:Color)? {
        if item.kind == .requirement && unresolvedOutcomeRequirementIds.contains(item.recordId) {
            return ("操作结果未确认","exclamationmark.triangle",.orange)
        }
        if let lifecycle=inspectorLifecycleLabel(for:item) {
            if lifecycle == "已完成" {
                return ("已完成","checkmark.circle.fill",.green)
            }
            if lifecycle == "已取消" {
                return ("已取消","xmark.circle",.secondary)
            }
        }

        let requirementId=item.kind == .requirement ? item.recordId : root.recordId
        guard let status=executionStatuses[requirementId] else { return nil }
        if item.kind == .plan {
            guard status.currentPlanId == item.recordId,
                  ["running","paused","blocked","failed"].contains(status.runStatus ?? "") else {
                return nil
            }
        }

        if status.hasPendingProcessRecovery {
            return ("等待原命令回执","hourglass",.orange)
        }
        if status.requiresReapproval {
            return ("需重新批准","lock.circle",.orange)
        }
        if let checkpointPlanId=status.checkpointPlanId,
           item.kind == .requirement || checkpointPlanId == item.recordId {
            return ("等待确认","checkmark.seal",.orange)
        }

        switch status.runStatus {
        case "running":
            return status.runtimeActive
                ? (item.kind == .plan ? "当前执行" : "执行中","circle.lefthalf.filled",.accentColor)
                : ("运行未激活","pause.circle",.orange)
        case "paused":
            return (item.kind == .plan ? "当前暂停" : "已暂停","pause.circle",.orange)
        case "blocked":
            return (item.kind == .plan ? "当前受阻" : "受阻","exclamationmark.circle",.orange)
        case "failed":
            return (item.kind == .plan ? "当前失败" : "执行失败","xmark.octagon",.red)
        case "completed":
            return ("执行完成","checkmark.circle.fill",.green)
        case "cancelled":
            return ("执行已取消","xmark.circle",.secondary)
        default:
            return item.kind == .requirement && status.authorized
                ? ("已批准","checkmark.seal",.accentColor)
                : nil
        }
    }

    static func requirementExecutionStatus(
        for item:ForgeRecord,
        executionStatuses:[String:AutopilotStatusDetail],
        unresolvedOutcomeRequirementIds:Set<String> = []
    ) -> (label:String,symbol:String,color:Color)? {
        guard item.kind == .requirement else { return nil }
        let unresolved=unresolvedOutcomeRequirementIds.contains(item.recordId)
        if !unresolved,let lifecycle=inspectorLifecycleLabel(for:item),
           lifecycle == "已完成" || lifecycle == "已取消" {
            return nil
        }
        return nodeStatus(
            for:item,root:item,executionStatuses:executionStatuses,
            unresolvedOutcomeRequirementIds:unresolvedOutcomeRequirementIds
        )
    }

    var executionOutcomeUnknownRequirementIds: Set<String> {
        model.unresolvedAutopilotRequirementIds
    }

    var visibleStages:[ZenBoardBucket] {
        ZenBoardBucket.allCases.filter { stage in
            !hideEmptyColumns || visibleRequirements.contains(where:{bucket($0) == stage})
        }
    }

    func navigate(_ next:ZenScreen) {
        withAnimation(reduceMotion ? nil : .easeInOut(duration:0.18)) {
            screen=next
        }
    }

    func bucket(_ item:ForgeRecord) -> ZenBoardBucket {
        ZenBoardBucket.classify(
            requirementState:item.state,taskStatus:item.taskStatus,
            runtimeActive:model.planningAutopilotStatuses[item.recordId]?.runtimeActive == true,
            hasPlan:model.records.contains(where:{$0.kind == .plan && $0.requirementId == item.recordId})
        )
    }

    @ViewBuilder
    func requirementExecutionStatusView(for item:ForgeRecord) -> some View {
        if let status=Self.requirementExecutionStatus(
            for:item,executionStatuses:model.planningAutopilotStatuses,
            unresolvedOutcomeRequirementIds:executionOutcomeUnknownRequirementIds
        ) {
            VStack(alignment:.leading,spacing:2) {
                Label(status.label,systemImage:status.symbol)
                    .font(.system(size:11.5,weight:.semibold))
                    .foregroundStyle(status.color)
                    .lineLimit(1)
                if status.label == "操作结果未确认" {
                    Text("先刷新核对，勿重复提交")
                        .font(.system(size:10.5,weight:.medium))
                        .foregroundStyle(status.color)
                        .fixedSize(horizontal:false,vertical:true)
                        .frame(maxWidth:.infinity,alignment:.leading)
                        .multilineTextAlignment(.leading)
                }
            }
            .help(status.label == "操作结果未确认"
                ? "先刷新状态并核对原命令回执；不要重复提交。" : status.label)
            .accessibilityElement(children:.combine)
            .accessibilityLabel(status.label)
            .accessibilityHint(status.label == "操作结果未确认"
                ? "操作结果尚未确认。先刷新状态并核对原命令回执；不要重复提交。"
                : "当前 Requirement 的 Autopilot 执行状态。")
            .accessibilityIdentifier("zen.requirement.execution-status.\(item.recordId)")
        }
    }

    @ViewBuilder
    var zenWindowToolbarNavigation: some View {
        if !showingProjectDirectory && screen == .canvas {
            Button {
                if let returnContext=model.restoreProjectDetailSource() {
                    projectDirectoryRestoreContext=returnContext
                    showingProjectDirectory=true
                } else {
                    navigate(.board)
                    focusedRequirementId = nil
                    model.clearRecordSelection()
                }
            } label: {
                Image(systemName:"chevron.left")
                    .frame(width:ForgeClientDesign.Icon.hit,height:ForgeClientDesign.Icon.hit)
            }
            .buttonStyle(.plain)
            .help(model.projectDetailReturnContext == nil ? "返回看板" : "返回项目详情")
            .accessibilityLabel(model.projectDetailReturnContext == nil ? "返回看板" : "返回项目详情")
            .accessibilityIdentifier(model.projectDetailReturnContext == nil
                ? "zen.canvas.back-to-board" : "zen.canvas.back-to-project-detail")
        }
    }

    /// Workbench actions participate in the SAME native NSWindow toolbar.
    @ViewBuilder
    var zenWindowToolbarActions: some View {
        if !showingProjectDirectory && screen == .board {
                if screen == .board {
                    Button {
                        model.clearProjectDetailReturnContext()
                        projectDirectoryRestoreContext=nil
                        showingProjectDirectory = true
                    } label: {
                        Image(systemName:"folder")
                            .font(.system(size:12,weight:.regular))
                            .frame(width:26,height:26)
                    }
                    .buttonStyle(.plain)
                    .help("项目")
                    .accessibilityLabel("项目")
                    .accessibilityIdentifier("zen.projects.open")

                    Button {
                        newTitle = ""; newOutcome = ""; newCriteria = ""
                        newTaskStatus = "planned"; newPriority = "normal"; newAssignee = ""
                        newDependencyRequirementIds=[]; newDependencyIdDraft=""
                        newParentRequirementId=nil
                        newIsProjectRoot=model.semanticProject?.rootRequirementId == nil
                        model.error = nil
                        showingRequirementSheet = true
                    } label: {
                        Image(systemName:"plus")
                            .font(.system(size:12,weight:.regular))
                            .frame(width:26,height:26)
                    }
                    .buttonStyle(.plain)
                    .disabled(model.selectedProjectId == nil)
                    .help("新建任务")
                    .accessibilityLabel("新建任务")
                    .accessibilityIdentifier("zen.requirement.new")

                    Menu {
                        Button {
                            goalDraft = ""
                            showingGoalSheet = true
                        } label: {
                            Label("描述目标",systemImage:"sparkles")
                        }
                        .disabled(model.selectedProjectId == nil || model.busy || model.zenRefinementActive)
                        .accessibilityIdentifier("zen.goal.describe")

                        if reviewableProposals.count > 1 {
                            Menu("审阅提案") {
                                ForEach(reviewableProposals,id:\.threadId) { candidate in
                                    Button(candidate.menuLabel) {
                                        reviewProposal(threadId:candidate.threadId)
                                    }
                                }
                            }
                            .accessibilityIdentifier("zen.proposal.open")
                        } else {
                            Button {
                                reviewLatestProposal()
                            } label: {
                                Label("审阅提案",systemImage:"doc.text.magnifyingglass")
                            }
                            .disabled(model.selectedProjectId == nil || model.busy || reviewableProposals.isEmpty)
                            .accessibilityIdentifier("zen.proposal.open")
                        }

                        Divider()

                        Button {
                            if model.selectedProjectId != nil {
                                Task {
                                    await model.loadPage()
                                    await model.refreshPlanningAutopilotStatuses()
                                    if boardMode == "github",model.projectRepositoryId != nil {
                                        await model.loadZenGitHubBoard()
                                    }
                                }
                            }
                        } label: {
                            Label("刷新当前项目",systemImage:"arrow.clockwise")
                        }
                        .disabled(model.selectedProjectId == nil || model.checkoutContextLoading)
                    } label: {
                        Image(systemName:"ellipsis")
                            .font(.system(size:12,weight:.medium))
                            .frame(width:26,height:26)
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .help("更多")
                    .accessibilityLabel("更多看板操作")
                }
        }
    }

    var body: some View {
        VStack(spacing:0) {
            if showingProjectDirectory {
                projectDirectoryPane
            } else {
                if screen == .canvas {
                    Text(requirements.first(where:{$0.recordId == focusedRequirementId})?.title ?? "Requirement")
                        .font(.system(size:16,weight:.semibold))
                        .lineLimit(1)
                        .padding(.horizontal,24)
                        .padding(.top,12)
                        .frame(maxWidth:.infinity,alignment:.leading)
                }

            if let error=model.error {
                HStack {
                    Image(systemName:"exclamationmark.circle")
                    Text(error).textSelection(.enabled)
                    Spacer()
                    Button("关闭") { model.error=nil }
                }
                .font(.system(size:11))
                .foregroundStyle(.orange)
                .padding(.horizontal,24).padding(.vertical,8)
            }

            Group {
                switch screen {
                case .board:
                    boardView
                case .canvas:
                    canvasContent
                }
            }
            .transition(reduceMotion ? .identity : .opacity)
            }
        }
        .frame(maxWidth:.infinity,maxHeight:.infinity)
        .background(Color.clear)
        .toolbar {
            if !showingProjectDirectory && screen == .canvas {
                ToolbarItem(placement:.navigation) {
                    zenWindowToolbarNavigation
                }
            }
            if !showingProjectDirectory && screen == .board {
                ToolbarItemGroup(placement:.primaryAction) {
                    zenWindowToolbarActions
                }
            }
        }
        .onChange(of:screen) { next in
            selectDefaultRequirementIfNeeded(next)
        }
        .onChange(of:requirements.map(\.recordId)) { _ in
            selectDefaultRequirementIfNeeded(screen)
        }
        .sheet(isPresented:$showingGoalSheet) { goalSheet }
        .sheet(item:$pendingProposal) { item in
            ZenProposalReviewSheet(model:model,sourceProjectId:proposalSourceProjectId,
                                   sourceRepoId:proposalSourceRepoId,sourceCheckoutId:proposalSourceCheckoutId,
                                   proposal:item) { requirementId in
                focusedRequirementId=requirementId
                screen = .canvas
            }
        }
        .sheet(item:$pendingExecutionApproval) { approval in
            ZenExecutionApprovalSheet(model:model,approval:approval) {
                pendingExecutionApproval=nil
            }
        }
        .sheet(item:$pendingCheckpointReview) { review in
            AutopilotCheckpointReviewSheet(model:model,review:review) {
                pendingCheckpointReview=nil
            }
        }
        .alert("提案不可用",isPresented:$showingProposalProblem) {
            Button("确定",role:.cancel) {}
        } message: {
            Text(proposalProblem)
        }
        .sheet(isPresented:$showingRequirementSheet) { createRequirementSheet }
        .sheet(isPresented:$showingPlanSheet) { createPlanSheet }
        .sheet(item:$editingRecord) { item in editSheet(for:item) }
        .sheet(item:$pendingAcceptanceRecord) { item in acceptanceSheet(item) }
        .confirmationDialog("取消 Requirement？",isPresented:Binding(
            get:{ cancellingRequirement != nil },
            set:{ if !$0 { cancellingRequirement=nil } }
        )) {
            if let detail=cancellingRequirement {
                Button("确认取消（无法恢复）",role:.destructive) {
                    Task {
                        _ = await model.transitionRequirement(
                            id:detail.requirementId,expectedRevision:detail.revision,
                            title:detail.title,outcome:detail.outcomeStatement,
                            acceptanceCriteria:detail.acceptanceCriteria,state:"cancelled",
                            acceptedEvidenceRefs:nil
                        )
                    }
                }
            }
        } message: {
            Text("取消是不可逆的终态变更，仅用于已经决定不再交付的需求。")
        }
        .sheet(item:$pendingReviewRecord) { item in
            ZenReviewSheet(model:model,record:item) { prompt,provider in
                pendingReviewRecord = nil
                onOpenAgent(item,prompt,provider,false)
            }
        }
        .onChange(of:"\(model.repoId ?? "none")|\(model.selectedProjectId ?? "none")") { _ in
            boardMode = "forge"
            requirementQuery = ""
            searchFocused = false
        }
        .task(id:"\(model.projectRepositoryId ?? "none")|\(model.selectedProjectId ?? "none")|\(model.planningRequirementIds.joined(separator:"|"))|\(scenePhase == .active ? "active" : "inactive")") {
            guard scenePhase == .active,!model.planningRequirementIds.isEmpty else { return }
            await model.refreshPlanningAutopilotStatuses()
            while !Task.isCancelled {
                do { try await Task.sleep(for:.seconds(12)) }
                catch { return }
                guard !Task.isCancelled,scenePhase == .active else { return }
                await model.refreshPlanningAutopilotStatuses()
            }
        }
    }

    // Project browsing is a workbench surface, not a transient modal.
    var projectDirectoryPane: some View {

            ZenProjectDirectorySheet(
                model:model,
                onClose:{
                    showingProjectDirectory=false
                    projectDirectoryRestoreContext=nil
                },
                initialDetailProjectId:projectDirectoryRestoreContext?.projectId,
                restoreRepositoryId:projectDirectoryRestoreContext?.repositoryId,
                restoreRequirementId:projectDirectoryRestoreContext?.requirementId,
                onOpenTasks:{ projectId,repositoryId in
                    projectDirectoryRestoreContext=nil
                    showingProjectDirectory=false
                    Task {
                        await model.openProjectTasks(projectId:projectId,repositoryId:repositoryId)
                    }
                },
                onOpenRequirement:{ projectId,repositoryId,requirementId in
                    let failure=await model.openProjectRequirement(
                        projectId:projectId,repositoryId:repositoryId,
                        requirementId:requirementId,preserveSource:true
                    )
                    guard failure == nil else { return failure }
                    projectDirectoryRestoreContext=nil
                    showingProjectDirectory=false
                    focusedRequirementId=requirementId
                    navigate(.canvas)
                    return nil
                }
            )
    }

    func selectDefaultRequirementIfNeeded(_ next:ZenScreen) {
        guard next == .canvas,focusedRequirementId == nil,
              let first=requirements.first else { return }
        focusedRequirementId=first.recordId
        Task { await model.openRecord(first.id) }
    }


    func openRequirement(_ item:ForgeRecord) {
        focusedRequirementId=item.recordId
        navigate(.canvas)
        Task { await model.openRecord(item.id) }
    }

    func boardTone(_ stage:ZenBoardBucket) -> ForgeBoardTone {
        switch stage {
        case .todo,.planned: return .todo
        case .active,.running: return .progress
        case .waitingForUser: return .blocked
        case .done: return .done
        case .cancelled: return .neutral
        }
    }

    func bucketColor(_ stage:ZenBoardBucket) -> Color {
        switch stage {
        case .done: return .green.opacity(0.75)
        case .running,.active: return .accentColor
        case .waitingForUser: return .orange
        case .todo,.planned,.cancelled: return .secondary.opacity(0.5)
        }
    }

    func requirementListRow(_ item:ForgeRecord) -> some View {
        let stage=bucket(item)
        return Button { openRequirement(item) } label: {
            HStack(spacing:12) {
                VStack(alignment:.leading,spacing:3) {
                    Text(item.title)
                        .font(.system(size:12,weight:.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                    requirementExecutionStatusView(for:item)
                    if let summary=model.planningAutopilotStatuses[item.recordId]?.lastSummary,
                       !summary.isEmpty {
                        Text(summary).font(.system(size:10)).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                .frame(maxWidth:.infinity,alignment:.leading)
                HStack(spacing:10) {
                    HStack(spacing:5) {
                        Circle().fill(bucketColor(stage)).frame(width:6,height:6)
                        Text(stage.title)
                    }
                    if let priority=ZenWorkspacePane.priorityLabel(item.priority) {
                        Text(priority).foregroundStyle(priority == "紧急" ? Color.orange : Color.secondary)
                    }
                    if let assignee=item.assignee,!assignee.isEmpty {
                        Text(assignee).lineLimit(1).foregroundStyle(.secondary)
                    }
                }
                .font(.system(size:10))
                Image(systemName:"chevron.right")
                    .font(.system(size:9,weight:.semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal,10)
            .padding(.vertical,12)
            .contentShape(RoundedRectangle(cornerRadius:9,style:.continuous))
        }
        .buttonStyle(.plain)
        .background(hoveredRequirementId == item.recordId
                    ? Color.primary.opacity(0.045) : Color.clear,
                    in:RoundedRectangle(cornerRadius:9,style:.continuous))
        .onHover { hovering in
            hoveredRequirementId = hovering ? item.recordId : nil
        }
        .accessibilityIdentifier("zen.requirement.list.\(item.recordId)")
    }

    enum CanvasInspectorPresentation: Equatable {
        case none
        case overlay
        case docked
    }

    static func canvasInspectorPresentation(
        hasSelection: Bool,
        viewportWidth: CGFloat
    ) -> CanvasInspectorPresentation {
        guard hasSelection else { return .none }
        return viewportWidth < 920 ? .overlay : .docked
    }

    static func compactCanvasInspectorWidth(viewportWidth: CGFloat) -> CGFloat {
        min(340, max(220, viewportWidth * 0.42))
    }


    static func createdRecordDetailMatches(
        _ item:ForgeRecord,detail:SemanticRecordDetail?
    ) -> Bool {
        switch detail {
        case .requirement(let value):
            return item.kind == .requirement && value.requirementId == item.recordId
                && item.title == value.title && item.state == value.state
        case .plan(let value):
            return item.kind == .plan && value.planId == item.recordId
                && item.title == value.goal && item.requirementId == value.requirementId
                && item.parentPlanId == value.parentPlanId
        case nil:
            return false
        }
    }

    func detailLoaded(for item:ForgeRecord) -> Bool {
        Self.createdRecordDetailMatches(item,detail:model.recordDetail)
    }

    // Plan records have no lifecycle in this view; their 'Plan' source marker is a kind.
    // Requirement labels describe its canonical lifecycle, not Autopilot activity.
    static func inspectorLifecycleLabel(for item:ForgeRecord) -> String? {
        guard item.kind == .requirement else { return nil }
        switch item.state {
        case "planned": return "已规划"
        case "open": return "未完成"
        case "completed", "done": return "已完成"
        case "cancelled": return "已取消"
        default: return nil
        }
    }






}

// Geometry is calculated once for both node positions and connectors.
// Leaf slots preserve each branch as a contiguous subtree rather than
// distributing unrelated plans evenly across every depth.
struct ZenTreeGeometry {
    static let columnStep: CGFloat = 250
    static let rowStep: CGFloat = 166
    static let nodeHeight: CGFloat = 104

    let width: CGFloat
    let height: CGFloat
    let parentById: [String:String]
    private let xById: [String:CGFloat]

    init(rows: [[ForgeRecord]], viewport: CGSize) {
        let knownIds = Set(rows.flatMap { $0 }.map(\.recordId))
        var parentById: [String:String] = [:]
        var childIds: [String:[String]] = [:]
        if rows.count > 1 {
            for row in 1..<rows.count {
                for child in rows[row] {
                    guard let parent = rows[row-1].first(where: {
                        child.parentPlanId == $0.recordId ||
                        ($0.kind == .requirement &&
                         !knownIds.contains(child.parentPlanId ?? ""))
                    }) else { continue }
                    parentById[child.id] = parent.id
                    childIds[parent.id,default:[]].append(child.id)
                }
            }
        }

        var leafIndex = 0
        var naturalX: [String:CGFloat] = [:]
        func position(_ id: String) -> CGFloat {
            let children = childIds[id] ?? []
            let x: CGFloat
            if let first = children.first {
                let firstX = position(first)
                var lastX = firstX
                for child in children.dropFirst() { lastX = position(child) }
                x = (firstX + lastX) / 2
            } else {
                x = CGFloat(leafIndex) * Self.columnStep + 160
                leafIndex += 1
            }
            naturalX[id] = x
            return x
        }
        if let root = rows.first?.first { _ = position(root.id) }
        for node in rows.flatMap({ $0 }) where naturalX[node.id] == nil {
            _ = position(node.id)
        }

        let naturalWidth = CGFloat(max(leafIndex,1)) * Self.columnStep + 70
        width = max(viewport.width,naturalWidth)
        height = max(viewport.height,CGFloat(rows.count) * Self.rowStep + 60)
        self.parentById = parentById
        let offset = (width-naturalWidth)/2
        xById = naturalX.mapValues { $0 + offset }
    }

    func point(for node: ForgeRecord,row: Int) -> CGPoint {
        CGPoint(x:xById[node.id] ?? width/2,
                y:CGFloat(row)*Self.rowStep+92)
    }
}

struct ZenPressStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.76 : 1)
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.986 : 1)
            .animation(reduceMotion ? nil : .easeOut(duration:0.12),
                       value:configuration.isPressed)
    }
}

struct ZenEmptyState: View {
    let title: String
    let subtitle: String
    let symbol: String

    var body: some View {
        VStack(spacing:10) {
            Image(systemName:symbol)
                .font(.system(size:25,weight:.light))
                .foregroundStyle(.tertiary)
            Text(title).font(.system(size:14,weight:.semibold))
            Text(subtitle).font(.system(size:11)).foregroundStyle(.secondary)
        }
        .frame(maxWidth:.infinity,maxHeight:.infinity)
    }
}

private enum ZenReviewRole: String, CaseIterable, Identifiable {
    case product = "产品"
    case staff = "Staff Engineer"
    case quality = "质量与验收"
    var id: String { rawValue }
    var focus: String {
        switch self {
        case .product: return "用户价值、范围、验收标准和需求重复"
        case .staff: return "架构边界、实现可行性、耦合和技术风险"
        case .quality: return "验收标准、测试证据、失败风险及未验证项"
        }
    }
}

private struct ZenReviewSheet: View {
    @ObservedObject var model: NativeWorkspace
    let record: ForgeRecord
    let onStart: (String, String?) -> Void

    @Environment(\.dismiss) private var dismiss
    @State var role: ZenReviewRole = .staff
    @State var provider = ""
    @State var secondProvider = ""
    @State var reviewProviders: [String] = []
    @State var reviewRole = ""
    @State var reviewFocus = ""
    @AppStorage("forge.zen.review.secondProvider") private var preferredSecondProvider = ""
    @AppStorage("forge.zen.review.role") private var preferredRole = ZenReviewRole.staff.rawValue
    @AppStorage("forge.zen.review.provider") private var preferredProvider = ""

    var effectiveReviewProvider: String? {
        NativeWorkspace.resolveReadOnlyAnalysisProvider(
            preferred:provider.isEmpty ? nil : provider,
            fallback:model.readOnlyAnalysisProvider
        )
    }

    var body: some View {
        VStack(alignment:.leading,spacing:16) {
            HStack {
                Text("Review").font(ForgeClientDesign.Typography.sheetTitle)
                Spacer()
                Button { dismiss() } label: { Image(systemName:"xmark") }
                    .buttonStyle(.plain)
                    .accessibilityLabel("取消 Review")
            }
            Text(record.title).font(ForgeClientDesign.Typography.body).lineLimit(2)
            if !reviewProviders.isEmpty {
                ScrollView {
                    ZenReadOnlyReviewPane(
                        model:model,record:record,role:reviewRole,focus:reviewFocus,
                        providers:reviewProviders
                    )
                }
            } else {
            Menu {
                ForEach(ZenReviewRole.allCases) { item in
                    Button {
                        role = item
                    } label: {
                        if role == item {
                            Label(item.rawValue,systemImage:"checkmark")
                        } else {
                            Text(item.rawValue)
                        }
                    }
                }
            } label: {
                ForgeMenuTriggerLabel(title:role.rawValue,systemImage:"person.text.rectangle")
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            Text(role.focus).font(.system(size:11)).foregroundStyle(.secondary)
            Menu {
                Button("默认只读 Provider") { provider = "" }
                if model.localApiSettings?.joyCodeReady == true {
                    Button("JoyCode · \(model.localApiSettings?.joyCodeModel ?? "JoyCode")") {
                        provider = "joycode"
                    }
                }
                ForEach(model.localApiSettings?.profiles.filter(\.endpointReady) ?? []) { profile in
                    Button("\(profile.label) · \(profile.model)") {
                        provider = profile.providerId
                    }
                }
            } label: {
                let providerTitle: String = {
                    if provider.isEmpty { return "默认只读 Provider" }
                    if provider == "joycode" {
                        return "JoyCode · \(model.localApiSettings?.joyCodeModel ?? "JoyCode")"
                    }
                    return model.localApiSettings?.profiles.first(where:{ $0.providerId == provider })
                        .map { "\($0.label) · \($0.model)" } ?? "只读 Provider"
                }()
                ForgeMenuTriggerLabel(title:providerTitle,systemImage:"eye")
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            Menu {
                Button("不启用") { secondProvider = "" }
                if model.localApiSettings?.joyCodeReady == true,effectiveReviewProvider != "joycode" {
                    Button("JoyCode") { secondProvider = "joycode" }
                }
                ForEach(model.localApiSettings?.profiles.filter({
                    $0.endpointReady && $0.providerId != effectiveReviewProvider
                }) ?? []) { profile in
                    Button("\(profile.label) · \(profile.model)") {
                        secondProvider = profile.providerId
                    }
                }
            } label: {
                let secondProviderTitle: String = {
                    if secondProvider.isEmpty { return "不启用" }
                    if secondProvider == "joycode" { return "JoyCode" }
                    return model.localApiSettings?.profiles.first(where:{ $0.providerId == secondProvider })
                        .map { "\($0.label) · \($0.model)" } ?? "第二模型"
                }()
                ForgeMenuTriggerLabel(title:secondProviderTitle,systemImage:"square.stack.3d.up")
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .disabled(model.zenRefinementActive)
            Text("Agent Review 使用已配置的 API Provider / JoyCode，并以只读会话运行；需要执行修改时，请在普通 Agent 中单独发起。Zen 不自动应用审查建议。")
                .font(.system(size:11)).foregroundStyle(.secondary)
            HStack {
                if let effectiveReviewProvider {
                    Button("在 Zen 中只读审查") {
                        reviewRole=role.rawValue
                        reviewFocus=role.focus
                        reviewProviders=[effectiveReviewProvider] + (secondProvider.isEmpty || secondProvider == effectiveReviewProvider ? [] : [secondProvider])
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.repoId == nil || model.checkoutId == nil || model.zenRefinementActive)
                    .help(model.zenRefinementActive ? "自动精化进行中，请先按 Esc 停止" : "在 Zen 中只读审查")
                }
                Spacer()
                Button("取消") { dismiss() }
                Button("在只读 Agent 中审查") {
                    let instruction = "请扮演\(role.rawValue)，对当前 \(record.kind == .requirement ? "Requirement" : "Plan") 做 Review。重点检查：\(role.focus)。仅返回问题、证据与建议；请核对 Agent 当前 Repo Access 权限，不要自动写入或执行。"
                    dismiss()
                    onStart(instruction,provider.isEmpty ? nil : provider)
                }
                .buttonStyle(.forgeText)
                .disabled(model.zenRefinementActive)
                .help(model.zenRefinementActive ? "自动精化进行中，请先按 Esc 停止" : "在只读 Agent 中审查")
            }
            }
        }
        .padding(ForgeClientDesign.Spacing.sheetPadding)
        .frame(width:reviewProviders.isEmpty ? 450 : 650,
               height:reviewProviders.isEmpty ? nil : 580)
        .accessibilityIdentifier("zen.review.configure")
        .onAppear {
            role = ZenReviewRole(rawValue:preferredRole) ?? .staff
            let available = model.localApiSettings?.profiles.filter(\.endpointReady).map(\.providerId) ?? []
            provider = preferredProvider == "joycode" && model.localApiSettings?.joyCodeReady == true
                || available.contains(preferredProvider) ? preferredProvider : ""
            if preferredProvider != provider { preferredProvider = provider }
            secondProvider = preferredSecondProvider == "joycode" && model.localApiSettings?.joyCodeReady == true
                || available.contains(preferredSecondProvider) ? preferredSecondProvider : ""
        }
        .onChange(of:secondProvider) { preferredSecondProvider = $0 }
        .onChange(of:role) { preferredRole = $0.rawValue }
        .onChange(of:provider) { preferredProvider = $0 }
    }
}

