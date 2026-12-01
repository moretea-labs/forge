import SwiftUI

extension ZenWorkspacePane {
    func prepareExecutionApproval(_ item:ForgeRecord,repoId activeRepoId:String) {
        guard !model.autopilotOutcomeUnknown(for:item.recordId) else {
            model.error="操作结果未确认。请先刷新执行状态，不要重复提交。"
            return
        }
        guard item.kind == .requirement,
              let activeProjectId=model.selectedProjectId,
              let activeCheckoutId=model.checkoutId else { return }
        let activeContextGeneration=model.projectContextGeneration
        Task {
            await model.openRecord(item.id)
            guard model.selectedProjectId == activeProjectId,
                  model.projectContextGeneration == activeContextGeneration,
                  model.repoId == activeRepoId,model.checkoutId == activeCheckoutId,
                  model.selectedRecord == item.id,
                  case .requirement(let detail)=model.recordDetail,
                  detail.requirementId == item.recordId,Self.requirementAllowsActions(detail.state) else { return }
            let statusLoaded = await model.loadAutopilotStatus(item.recordId)
            guard statusLoaded,
                  model.selectedProjectId == activeProjectId,
                  model.projectContextGeneration == activeContextGeneration,
                  model.repoId == activeRepoId,model.checkoutId == activeCheckoutId,
                  model.selectedRecord == item.id,
                  !model.autopilotLoading,!model.autopilotControlPending,
                  let status=model.autopilotStatus else { return }
            guard status.requirementRevision == detail.revision else {
                model.error="需求已变化，请刷新后重新批准。"
                return
            }
            guard !model.repositoryAccessLoading else {
                model.error="正在读取仓库权限，请稍后重新打开批准面板。"
                return
            }
            let plans=model.records.filter {
                $0.kind == .plan && $0.requirementId == item.recordId && $0.state == "active"
            }
            pendingExecutionApproval=ZenExecutionApproval(
                projectId:activeProjectId,
                contextGeneration:activeContextGeneration,
                repoId:activeRepoId,
                checkoutId:activeCheckoutId,
                projectLabel:model.project?.displayName ?? activeRepoId,
                checkoutLabel:model.checkoutBranch ?? activeCheckoutId,
                repositoryAccessMode:model.repositoryAccessMode,
                requirement:detail,
                status:status,
                plans:plans
            )
        }
    }

    func handleNodeAction(_ item:ForgeRecord,_ action:ZenNodeAction) {
        guard let context=currentSemanticCreationContext,
              let root=requirements.first(where:{$0.recordId == focusedRequirementId}),
              item.id == root.id || item.requirementId == root.recordId,
              !action.requiresRepository || context.repoId != nil else { return }
        switch action {
        case .addPlan:
            guard Self.requirementAllowsActions(root.state) else { return }
            newPlanGoal=""
            newParentPlanId=item.kind == .plan ? item.recordId : nil
            showingPlanSheet=true
        case .edit, .complete, .cancel:
            guard Self.requirementAllowsActions(root.state) else { return }
            Task {
                await model.openRecord(item.id)
                guard model.selectedProjectId == context.projectId,
                      model.projectRepositoryId == context.repoId,
                      model.selectedRecord == item.id,
                      detailLoaded(for:item) else { return }
                switch action {
                case .edit:
                    beginEdit(item)
                case .complete:
                    guard case .requirement(let detail)=model.recordDetail,
                          detail.requirementId == item.recordId,Self.requirementAllowsActions(detail.state) else { return }
                    acceptanceReferences=detail.acceptedEvidenceRefs.joined(separator:"\n")
                    acceptanceRemainingWork=detail.remainingWork.joined(separator:"\n")
                    acceptanceAcknowledged=false
                    pendingAcceptanceRecord=item
                case .cancel:
                    guard case .requirement(let detail)=model.recordDetail,
                          detail.requirementId == item.recordId,Self.requirementAllowsActions(detail.state) else { return }
                    cancellingRequirement=detail
                default:
                    break
                }
            }
        case .optimize:
            onOpenAgent(item,"请基于当前 Requirement / Plan 的实际修订与关联信息分析并提出最小必要优化，先给出差异和影响范围，不要在未经确认时新增同义记录。",nil,true)
        case .review:
            pendingReviewRecord=item
        case .executionSettings:
            guard let repoId=context.repoId else { return }
            prepareExecutionApproval(item,repoId:repoId)
        case .toggleExecution:
            guard let repoId=context.repoId,
                  item.kind == .requirement,Self.requirementAllowsActions(root.state),
                  let operation=Self.executionOperation(
                    status:model.planningAutopilotStatuses[item.recordId],
                    outcomeUnknown:model.autopilotOutcomeUnknown(for:item.recordId)
                  ) else { return }
            if operation == "authorize" { prepareExecutionApproval(item,repoId:repoId) }
            else if operation == "accept_checkpoint" {
                guard let status=model.planningAutopilotStatuses[item.recordId] else { return }
                pendingCheckpointReview=AutopilotCheckpointReview(
                    model:model,requirementId:item.recordId,status:status
                )
            } else { runExecution(item.recordId,operation) }
        }
    }
}
