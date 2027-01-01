import AppKit
import SwiftUI

/// Split-view Task Detail page focused on progress, evidence-driven acceptance,
/// execution history, and state-driven actions rather than raw record editing.
struct TaskDetailPaneView: View {
  let item: DetaillessActivityItem
  let detail: RequirementRecordDetail?
  var releaseRepositoryId: String? = nil
  var pendingRequests: [UserRequestDetail] = []
  let loading: Bool
  let errorMessage: String?
  let showBackButton: Bool
  let onBack: () -> Void
  let onRefresh: () -> Void
  var onOpenTreeCanvas: (() -> Void)? = nil
  let onOpenActivity: () -> Void
  let onContinueInChat: () -> Void
  var onHandleDecision: (() -> Void)? = nil
  var onResolvePendingRequest: ((UserRequestDetail, String) -> Void)? = nil
  var onContinueDecisionInChat: ((UserRequestDetail) -> Void)? = nil
  var isResolvingDecision: Bool = false
  var decisionError: String? = nil
  var topologySnapshot: ActivityTopologySnapshot? = nil
  var autopilotStatus: AutopilotStatusDetail? = nil
  var autopilotOutcomeUnknown: Bool = false
  var availableAutopilotModels: [String] = []
  var loadRuntimeObservation: (() async throws -> GlobalTaskRuntimeObservation)? = nil
  var onControlAutopilot: ((String, NativeWorkspace.AutopilotPolicyOverride?) async -> Void)? = nil
  var onSelectBranch: ((String) -> Void)? = nil
  let onEditGoal: () -> Void
  let onPauseOrResume: () -> Void
  let onCompleteWithEvidence: (_ evidenceRefs: [String], _ clearRemaining: Bool) -> Void
  let onReopen: () -> Void
  var onMarkReconciled: ((_ detail: RequirementRecordDetail) -> Void)? = nil
  var isArchived: Bool = false
  var onArchive: (() -> Void)? = nil
  var onUnarchive: (() -> Void)? = nil
  var onDelete: (() -> Void)? = nil

  @Environment(\.forgeTheme) var theme
  @State private var showGoalSection = false
  @State private var showTechInfo = false
  @StateObject private var copyFeedback = ForgeCopyFeedbackController()
  @State private var confirmDeleteShown = false
  @State private var selectedPendingRequestId: String?

  private var dimensions: TaskSemanticDimensions {
    let hasEvidence =
      (detail?.acceptedEvidenceRefs.isEmpty == false) || item.evidenceCount > 0
    let hasRemaining = detail?.remainingWork.isEmpty == false
    return TaskSemanticDimensions.derive(
      status: item.status,
      hasEvidence: hasEvidence,
      hasUnfinishedCriteria: hasRemaining,
      stopReason: item.blocker
    )
  }

  private var actionPlan: TaskActionPlan {
    TaskActionPlan.forDimensions(dimensions)
  }

  var body: some View {
    VStack(spacing: 0) {
      headerBar
      Divider().opacity(0.4)
      ForgeScrollView {
        VStack(alignment: .leading, spacing: 16) {
          if let errorMessage, !errorMessage.isEmpty {
            DataLoadStatusBanner(
              isLoading: loading,
              hasCachedData: detail != nil,
              errorMessage: errorMessage,
              lastLoadedAt: nil,
              resourceLabel: L10n.t("task.detail.title"),
              onRetry: onRefresh
            )
          }

          actionToolbar
          if let repo = releaseRepositoryId, !repo.isEmpty, let detail,
            detail.requirementId == item.requirementId, !isArchived
          {
            ReleaseSprintControl(
              repo: repo, requirement: detail.requirementId,
              canStart: (detail.taskStatus ?? detail.state) == "active" && !detail.reconcileRequired
                && !detail.acceptanceCriteria.isEmpty
            ).id(detail.requirementId)
          }
          if let detail, detail.reconcileRequired {
            reconcileRequiredBanner(for: detail)
          }
          if !pendingRequests.isEmpty {
            pendingDecisionBanner
          } else if showsInferredDecisionBanner {
            inferredDecisionBanner
          }
          if !isLatestProgressRedundantWithDecisionBanner {
            latestProgressSection
          }
          TaskAcceptanceSectionView(
            dimensions: dimensions,
            detail: detail,
            loading: loading,
            onCompleteWithEvidence: onCompleteWithEvidence
          )
          if hasExecutionMetrics {
            executionRecordSection
          }
          if let topologySnapshot, let loadRuntimeObservation {
            TaskRuntimeObservationSection(
              item: item,
              topologySnapshot: topologySnapshot,
              autopilotStatus: autopilotStatus,
              autopilotOutcomeUnknown: autopilotOutcomeUnknown,
              availableModels: availableAutopilotModels,
              isBusy: loading,
              loadObservation: loadRuntimeObservation,
              onControlAutopilot: { op, policy in await onControlAutopilot?(op, policy) },
              onSelectBranch: { branchId in onSelectBranch?(branchId) }
            )
          }
          collapsibleGoalSection
          collapsibleTechnicalSection
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 16)
        .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .background(theme.surfaces.canvasOpaque.color)
    .alert(L10n.t("task.detail.confirmPermanentDelete"), isPresented: $confirmDeleteShown) {
      Button(L10n.t("browser.tab.cancel"), role: .cancel) {}
      Button(L10n.t("historyCleanup.permanentDelete"), role: .destructive) {
        onDelete?()
      }
    } message: {
      Text(L10n.t("task.detail.deletePermanentWarning"))
    }
  }

  private var headerBar: some View {
    HStack(alignment: .top, spacing: 10) {
      if showBackButton {
        Button(action: onBack) {
          HStack(spacing: 4) {
            ForgeIcon(.chevronLeft, size: 13)
            Text(L10n.t("nav.requirements"))
              .font(.system(size: 12.5, weight: .medium))
          }
          .foregroundStyle(theme.ink.secondary.color)
        }
        .buttonStyle(.plain)
        .padding(.top, 3)
      }

      VStack(alignment: .leading, spacing: 4) {
        Text(detail?.title ?? item.title)
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .textSelection(.enabled)

        HStack(spacing: 8) {
          Text(item.projectName ?? L10n.t("requirements.action.standaloneTask"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
          Text("·")
            .foregroundStyle(theme.ink.tertiary.color)
          Text(dimensions.detailSummaryLabel)
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(dimensions.toneColor(in: theme))
          if let updated = TaskRelativeTimeFormatter.relativeLabel(for: item.updatedAt) {
            Text("· \(updated)")
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.tertiary.color)
          }
        }
      }

      Spacer(minLength: 8)

      if let onOpenTreeCanvas {
        Button(action: onOpenTreeCanvas) {
          HStack(spacing: 5) {
            ForgeIcon(systemName: "point.3.connected.trianglepath.dotted", size: 12)
            Text(L10n.t("task.detail.taskTree"))
              .font(.system(size: 11.5, weight: .medium))
          }
          .foregroundStyle(theme.ink.secondary.color)
          .padding(.horizontal, 9)
          .frame(height: 26)
          .background(theme.surfaces.controlSecondary.color.opacity(0.65), in: Capsule())
        }
        .buttonStyle(.plain)
        .help(L10n.t("task.detail.viewInRelationCanvasTooltip"))
      }

      Button(action: onRefresh) {
        ForgeIcon(.rotateCw, size: 13)
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 28, height: 28)
      }
      .buttonStyle(.plain)
      .disabled(loading)
      .help(L10n.t("task.detail.refresh"))
      .accessibilityLabel(L10n.t("task.detail.refresh"))
    }
    .padding(.horizontal, 20)
    .padding(.vertical, 14)
  }

  private var actionToolbar: some View {
    let suppressDuplicatePrimary =
      showsInferredDecisionBanner && actionPlan.primary.kind == .handleDecision
    return HStack(spacing: 8) {
      if !suppressDuplicatePrimary {
        Button {
          executeAction(actionPlan.primary.kind)
        } label: {
          HStack(spacing: 6) {
            ForgeIcon(actionPlan.primary.icon, size: 12.5)
            Text(actionPlan.primary.title)
          }
        }
        .buttonStyle(.forgePrimary(size: .md))
      }

      Button {
        executeAction(actionPlan.secondary.kind)
      } label: {
        HStack(spacing: 6) {
          ForgeIcon(actionPlan.secondary.icon, size: 12.5)
          Text(actionPlan.secondary.title)
        }
      }
      .buttonStyle(.forgeSecondary(size: .md))

      Spacer(minLength: 0)

      if dimensions.goalLifecycle == .completed || isArchived {
        if isArchived, let onUnarchive {
          Button(L10n.t("requirements.unarchive"), action: onUnarchive)
            .buttonStyle(.forgeSecondary(size: .sm))
        } else if !isArchived, let onArchive {
          Button(L10n.t("historyCleanup.archive"), action: onArchive)
            .buttonStyle(.forgeSecondary(size: .sm))
        }
        if onDelete != nil {
          Button(L10n.t("historyCleanup.delete"), role: .destructive) { confirmDeleteShown = true }
            .buttonStyle(.forgeSecondary(size: .sm))
        }
      }

      if dimensions.goalLifecycle == .active && dimensions.userResponsibility == .none {
        Text(dimensions.userResponsibility.label)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }
    }
  }

  private func reconcileRequiredBanner(for detail: RequirementRecordDetail) -> some View {
    let sourceDesc: String = {
      if let srcId = detail.reconcileSourceRequirementId {
        if let srcSpec = detail.reconcileSourceSpecRevision {
          return "\(srcId) (spec \(srcSpec))"
        }
        return srcId
      }
      return detail.requirementId
    }()
    return HStack(alignment: .center, spacing: 8) {
      ForgeIcon(.rotateCw, size: 12)
        .foregroundStyle(theme.semantic.decision.color)
      Text(L10n.t("requirementDetail.reconcileRequiredBanner", "\(sourceDesc)"))
        .font(.system(size: 12))
        .foregroundStyle(theme.semantic.decision.color)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 8)
      if let onMarkReconciled {
        Button(L10n.t("requirementDetail.markReconciled")) {
          onMarkReconciled(detail)
        }
        .buttonStyle(.forgeSecondary(size: .sm))
        .disabled(loading)
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      theme.semantic.decision.color.opacity(theme.isDark ? 0.14 : 0.09),
      in: RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
    )
  }

  private var activePendingRequestIndex: Int {
    if let selectedPendingRequestId,
      let idx = pendingRequests.firstIndex(where: { $0.requestId == selectedPendingRequestId })
    {
      return idx
    }
    return 0
  }

  private var activePendingRequest: UserRequestDetail? {
    guard !pendingRequests.isEmpty else { return nil }
    return pendingRequests[activePendingRequestIndex]
  }

  private var pendingDecisionBanner: some View {
    let currentIndex = activePendingRequestIndex
    let activeRequest = activePendingRequest
    return VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .top, spacing: 10) {
        ForgeIcon(.inbox, size: 14)
          .foregroundStyle(theme.semantic.decision.color)
          .padding(.top, 1)
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 8) {
            Text(L10n.t("task.detail.pendingDecisionsCount", "\(pendingRequests.count)"))
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            if pendingRequests.count > 1 {
              HStack(spacing: 4) {
                Button {
                  let prev = (currentIndex - 1 + pendingRequests.count) % pendingRequests.count
                  selectedPendingRequestId = pendingRequests[prev].requestId
                } label: {
                  ForgeIcon(.chevronLeft, size: 11)
                    .frame(width: 18, height: 18)
                }
                .buttonStyle(.plain)
                .help(L10n.t("browser.findBar.previous"))
                .accessibilityLabel(L10n.t("browser.findBar.previous"))
                .foregroundStyle(theme.ink.secondary.color)
                Text("\(currentIndex + 1)/\(pendingRequests.count)")
                  .font(.system(size: 11, weight: .medium, design: .monospaced))
                  .foregroundStyle(theme.ink.secondary.color)
                Button {
                  let next = (currentIndex + 1) % pendingRequests.count
                  selectedPendingRequestId = pendingRequests[next].requestId
                } label: {
                  ForgeIcon(.chevronRight, size: 11)
                    .frame(width: 18, height: 18)
                }
                .buttonStyle(.plain)
                .help(L10n.t("browser.findBar.next"))
                .accessibilityLabel(L10n.t("browser.findBar.next"))
                .foregroundStyle(theme.ink.secondary.color)
              }
            }
          }
          if let request = activeRequest {
            Text(request.title)
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
              .fixedSize(horizontal: false, vertical: true)
              .textSelection(.enabled)
            let trimmedSummary = request.summary.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmedSummary.isEmpty
              && trimmedSummary != request.title.trimmingCharacters(in: .whitespacesAndNewlines)
            {
              Text(trimmedSummary)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            }
          }
        }
        Spacer(minLength: 8)
        Button(L10n.t("task.detail.goToConversation")) {
          if let request = activeRequest, let onContinueDecisionInChat {
            onContinueDecisionInChat(request)
          } else {
            onContinueInChat()
          }
        }
        .buttonStyle(.forgeGhost)
      }
      if let decisionError, !decisionError.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        HStack(alignment: .top, spacing: 6) {
          ForgeIcon(.alertTriangle, size: 12)
            .foregroundStyle(theme.semantic.decision.color)
            .padding(.top, 1)
          Text(ForgeBridgeErrorLocalizer.presentableNotice(decisionError).message)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.semantic.decision.color)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
        }
      }
      if let request = activeRequest, let onResolvePendingRequest {
        if !request.actionRequired.isEmpty {
          Text(request.localizedActionRequired)
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.semantic.decision.color)
            .fixedSize(horizontal: false, vertical: true)
        }
        UserRequestProvenanceStrip(request: request)
        UserRequestDecisionActions(request: request, isBusy: loading || isResolvingDecision) {
          decision in
          onResolvePendingRequest(request, decision)
        }
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 11)
    .background(
      theme.semantic.decision.color.opacity(theme.isDark ? 0.14 : 0.09),
      in: RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
    )
  }

  private var inferredDecisionSummary: String {
    if let blocker = item.blocker?.trimmingCharacters(in: .whitespacesAndNewlines), !blocker.isEmpty
    {
      return blocker
    }
    if let remaining = detail?.remainingWork, !remaining.isEmpty {
      return remaining.prefix(2).joined(separator: " · ")
    }
    return latestProgressCopy
  }

  private var showsInferredDecisionBanner: Bool {
    pendingRequests.isEmpty
      && (dimensions.userResponsibility == .needsDecision
        || dimensions.userResponsibility == .needsMoreInfo)
  }

  private var isLatestProgressRedundantWithDecisionBanner: Bool {
    guard showsInferredDecisionBanner else { return false }
    let summary = inferredDecisionSummary.trimmingCharacters(in: .whitespacesAndNewlines)
    let progress = latestProgressCopy.trimmingCharacters(in: .whitespacesAndNewlines)
    let blocker = (item.blocker ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let blockerSame = blocker.isEmpty || blocker == summary
    return summary == progress && blockerSame
  }

  private var hasExecutionMetrics: Bool {
    item.turns > 0 || item.evidenceCount > 0 || !(item.model?.isEmpty ?? true)
  }

  private var inferredDecisionBanner: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        ForgeIcon(.inbox, size: 13.5)
          .foregroundStyle(theme.semantic.decision.color)
        Text(L10n.t("task.decision.bannerTitle"))
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer(minLength: 8)
        Button(L10n.t("task.decision.handleInChatButton")) {
          (onHandleDecision ?? onContinueInChat)()
        }
        .buttonStyle(.forgePrimary(size: .sm))
        .lineLimit(1)
        .fixedSize(horizontal: true, vertical: false)
      }
      Text(inferredDecisionSummary)
        .font(.system(size: 12.5))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(4)
        .textSelection(.enabled)
      Text(L10n.t("task.decision.bannerHint"))
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      theme.semantic.decision.color.opacity(theme.isDark ? 0.14 : 0.09),
      in: RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
    )
  }

  private var latestProgressSection: some View {
    let toolbarKinds: Set<TaskActionKind> = [actionPlan.primary.kind, actionPlan.secondary.kind]
    let showActivityShortcut =
      !toolbarKinds.contains(.viewProgress)
      && !toolbarKinds.contains(.reviewDeliverables)
      && !toolbarKinds.contains(.viewFailureReason)
    let showChatShortcut =
      !toolbarKinds.contains(.startExecution)
      && !toolbarKinds.contains(.resumeExecution)
      && !toolbarKinds.contains(.retryExecution)
      && !toolbarKinds.contains(.viewContext)
      && !toolbarKinds.contains(.requestChanges)
    return sectionCard(title: L10n.t("task.detail.latestProgress")) {
      VStack(alignment: .leading, spacing: 10) {
        Text(latestProgressCopy)
          .font(.system(size: 13))
          .foregroundStyle(theme.ink.primary.color)
          .textSelection(.enabled)

        if let blocker = item.blocker, !blocker.isEmpty {
          HStack(alignment: .top, spacing: 6) {
            ForgeIcon(.alertTriangle, size: 13)
              .foregroundStyle(theme.semantic.decision.color)
              .padding(.top, 1)
            Text(blocker)
              .font(.system(size: 12))
              .foregroundStyle(theme.semantic.decision.color)
          }
        }

        if showActivityShortcut || showChatShortcut {
          HStack(spacing: 8) {
            if showActivityShortcut {
              Button(L10n.t("task.detail.viewLiveActivity"), action: onOpenActivity)
                .buttonStyle(.forgeSecondary(size: .sm))
            }
            if showChatShortcut {
              Button(L10n.t("activityCorner.continueInChat"), action: onContinueInChat)
                .buttonStyle(.forgeSecondary(size: .sm))
            }
          }
        }
      }
    }
  }

  private var latestProgressCopy: String {
    if let summary = detail?.progressSummary.trimmingCharacters(in: .whitespacesAndNewlines),
      !summary.isEmpty
    {
      return summary
    }
    let stage = item.stageSummary.trimmingCharacters(in: .whitespacesAndNewlines)
    if !stage.isEmpty { return stage }
    switch dimensions.goalLifecycle {
    case .completed: return L10n.t("task.detail.statusDelivered")
    case .cancelled: return L10n.t("task.detail.statusCanceled")
    case .active: return L10n.t("task.detail.statusCreatedWaiting")
    }
  }

  private var executionRecordSection: some View {
    sectionCard(title: L10n.t("task.detail.executionLog")) {
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 16) {
          metricPill(
            label: L10n.t("task.detail.executionStatus"), value: dimensions.executionState.label)
          metricPill(
            label: L10n.t("task.detail.userResponsibility"),
            value: dimensions.userResponsibility.label)
          if item.turns > 0 {
            metricPill(label: L10n.t("task.detail.executionTurns"), value: "\(item.turns)")
          }
          if item.evidenceCount > 0 {
            metricPill(
              label: L10n.t("task.detail.producedEvidence"), value: "\(item.evidenceCount)")
          }
        }
        if let model = item.model, !model.isEmpty {
          Text(L10n.t("task.detail.lastModelFormat", "\(model)"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
      }
    }
  }

  private var collapsibleGoalSection: some View {
    disclosureSection(title: L10n.t("task.detail.goalAndConstraints"), isExpanded: $showGoalSection)
    {
      VStack(alignment: .leading, spacing: 8) {
        if let outcome = detail?.outcomeStatement, !outcome.isEmpty {
          Text(outcome)
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.primary.color)
            .textSelection(.enabled)
        } else {
          Text(L10n.t("task.detail.noGoalDescription"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        if let priority = detail?.priority, !priority.isEmpty {
          Text(L10n.t("task.detail.priorityFormat", "\(priority)"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
        if let assignee = detail?.assignee, !assignee.isEmpty {
          Text(L10n.t("task.detail.ownerFormat", "\(assignee)"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
        if let deps = detail?.dependencyRequirementIds, !deps.isEmpty {
          Text(L10n.t("task.detail.prerequisitesFormat", "\(deps.joined(separator: ", "))"))
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
        }
      }
    }
  }

  private var collapsibleTechnicalSection: some View {
    disclosureSection(title: L10n.t("task.detail.technicalInfo"), isExpanded: $showTechInfo) {
      VStack(alignment: .leading, spacing: 6) {
        HStack {
          Text(L10n.t("task.detail.taskIdFormat", "\(item.requirementId)"))
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
            .textSelection(.enabled)
          Spacer(minLength: 6)
          Button(copyFeedback.isCopied(item.requirementId) ? L10n.t("botAssistantRow.copied") : L10n.t("agentMessageRow.copy")) {
            copyFeedback.copy(item.requirementId, key: item.requirementId, durationNanoseconds: 1_200_000_000)
          }
          .buttonStyle(.forgeSecondary(size: .sm))
        }
        if let revision = detail?.revision, revision > 0 {
          Text(L10n.t("task.detail.revisionFormat", "\(revision)"))
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        if let projectId = item.projectId, !projectId.isEmpty {
          Text(L10n.t("task.detail.projectIdFormat", "\(projectId)"))
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        if let runId = item.runId, !runId.isEmpty {
          Text(L10n.t("task.detail.lastRunFormat", "\(runId)"))
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }
    }
  }

  private func executeAction(_ kind: TaskActionKind) {
    switch kind {
    case .startExecution, .retryExecution, .resumeExecution, .requestChanges:
      onContinueInChat()
    case .editGoal:
      onEditGoal()
    case .viewProgress, .viewFailureReason, .viewDiagnostics, .reviewDeliverables, .viewContext:
      onOpenActivity()
    case .pauseExecution:
      onPauseOrResume()
    case .handleDecision:
      (onHandleDecision ?? onContinueInChat)()
    case .reopenTask:
      onReopen()
    case .verifyStatus:
      onRefresh()
    }
  }
}
