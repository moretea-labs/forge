import AppKit
import SwiftUI

/// Split-view Task Detail page focused on progress, evidence-driven acceptance,
/// execution history, and state-driven actions rather than raw record editing.
struct TaskDetailPaneView: View {
  let item: DetaillessActivityItem
  let detail: RequirementRecordDetail?
  var pendingRequests: [UserRequestDetail] = []
  let loading: Bool
  let errorMessage: String?
  let showBackButton: Bool
  let onBack: () -> Void
  let onRefresh: () -> Void
  var onOpenTreeCanvas: (() -> Void)? = nil
  let onOpenActivity: () -> Void
  let onContinueInChat: () -> Void
  let onOpenInbox: () -> Void
  var onResolvePendingRequest: ((UserRequestDetail, String) -> Void)? = nil
  let onEditGoal: () -> Void
  let onPauseOrResume: () -> Void
  let onCompleteWithEvidence: (_ evidenceRefs: [String], _ clearRemaining: Bool) -> Void
  let onReopen: () -> Void
  var isArchived: Bool = false
  var onArchive: (() -> Void)? = nil
  var onUnarchive: (() -> Void)? = nil
  var onDelete: (() -> Void)? = nil

  @Environment(\.forgeTheme) private var theme
  @State private var showGoalSection = false
  @State private var showTechInfo = false
  @State private var copiedId = false
  @State private var confirmDeleteShown = false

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
              resourceLabel: "任务详情",
              onRetry: onRefresh
            )
          }

          actionToolbar
          if !pendingRequests.isEmpty {
            pendingDecisionBanner
          }
          latestProgressSection
          TaskAcceptanceSectionView(
            dimensions: dimensions,
            detail: detail,
            loading: loading,
            onCompleteWithEvidence: onCompleteWithEvidence
          )
          executionRecordSection
          collapsibleGoalSection
          collapsibleTechnicalSection
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 16)
        .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .background(theme.surfaces.canvasOpaque.color)
    .alert("确认永久删除该任务？", isPresented: $confirmDeleteShown) {
      Button("取消", role: .cancel) {}
      Button("永久删除", role: .destructive) {
        onDelete?()
      }
    } message: {
      Text("将从本地数据库永久删除该任务及其修订历史，此操作不可恢复。")
    }
  }

  private var headerBar: some View {
    HStack(alignment: .top, spacing: 10) {
      if showBackButton {
        Button(action: onBack) {
          HStack(spacing: 4) {
            ForgeIcon(.chevronLeft, size: 13)
            Text("任务")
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
          Text(item.projectName ?? "独立任务")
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
            Text("任务树")
              .font(.system(size: 11.5, weight: .medium))
          }
          .foregroundStyle(theme.ink.secondary.color)
          .padding(.horizontal, 9)
          .frame(height: 26)
          .background(theme.surfaces.controlSecondary.color.opacity(0.65), in: Capsule())
        }
        .buttonStyle(.plain)
        .help("在关系画布中查看该任务的父子树与关联计划")
      }

      Button(action: onRefresh) {
        ForgeIcon(.rotateCw, size: 13)
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 28, height: 28)
      }
      .buttonStyle(.plain)
      .disabled(loading)
      .help("刷新任务详情")
    }
    .padding(.horizontal, 20)
    .padding(.vertical, 14)
  }

  private var actionToolbar: some View {
    HStack(spacing: 8) {
      Button {
        executeAction(actionPlan.primary.kind)
      } label: {
        HStack(spacing: 6) {
          ForgeIcon(actionPlan.primary.icon, size: 12.5)
          Text(actionPlan.primary.title)
        }
      }
      .buttonStyle(.forgePrimary(size: .md))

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
          Button("取消归档", action: onUnarchive)
            .buttonStyle(.forgeSecondary(size: .sm))
        } else if !isArchived, let onArchive {
          Button("归档", action: onArchive)
            .buttonStyle(.forgeSecondary(size: .sm))
        }
        if onDelete != nil {
          Button("删除", role: .destructive) { confirmDeleteShown = true }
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

  private var pendingDecisionBanner: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 10) {
        ForgeIcon(.inbox, size: 14)
          .foregroundStyle(theme.semantic.decision.color)
        VStack(alignment: .leading, spacing: 2) {
          Text("有 \(pendingRequests.count) 项需要你确认的决策")
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          if let first = pendingRequests.first {
            Text(first.title)
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .lineLimit(2)
          }
        }
        Spacer(minLength: 8)
        Button("收件箱", action: onOpenInbox)
          .buttonStyle(.forgeGhost)
      }
      if let first = pendingRequests.first, let onResolvePendingRequest {
        UserRequestDecisionActions(request: first, isBusy: loading) { decision in
          onResolvePendingRequest(first, decision)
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
    return sectionCard(title: "最新进展") {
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
              Button("查看实时活动", action: onOpenActivity)
                .buttonStyle(.forgeSecondary(size: .sm))
            }
            if showChatShortcut {
              Button("在对话中继续", action: onContinueInChat)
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
    case .completed: return "任务已完成交付。"
    case .cancelled: return "任务已取消。"
    case .active: return "任务已建立，等待开始执行或补充进展。"
    }
  }

  private var executionRecordSection: some View {
    sectionCard(title: "执行记录") {
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 16) {
          metricPill(label: "执行状态", value: dimensions.executionState.label)
          metricPill(label: "用户责任", value: dimensions.userResponsibility.label)
          if item.turns > 0 {
            metricPill(label: "执行轮次", value: "\(item.turns)")
          }
          if item.evidenceCount > 0 {
            metricPill(label: "产出证据", value: "\(item.evidenceCount)")
          }
        }
        if let model = item.model, !model.isEmpty {
          Text("最近执行模型：\(model)")
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
      }
    }
  }

  private var collapsibleGoalSection: some View {
    disclosureSection(title: "目标与约束", isExpanded: $showGoalSection) {
      VStack(alignment: .leading, spacing: 8) {
        if let outcome = detail?.outcomeStatement, !outcome.isEmpty {
          Text(outcome)
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.primary.color)
            .textSelection(.enabled)
        } else {
          Text("暂无补充目标描述。")
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        if let priority = detail?.priority, !priority.isEmpty {
          Text("优先级：\(priority)")
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
        if let assignee = detail?.assignee, !assignee.isEmpty {
          Text("负责人：\(assignee)")
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
        if let deps = detail?.dependencyRequirementIds, !deps.isEmpty {
          Text("前置依赖：\(deps.joined(separator: ", "))")
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
        }
      }
    }
  }

  private var collapsibleTechnicalSection: some View {
    disclosureSection(title: "技术信息", isExpanded: $showTechInfo) {
      VStack(alignment: .leading, spacing: 6) {
        HStack {
          Text("任务编号：\(item.requirementId)")
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
            .textSelection(.enabled)
          Spacer(minLength: 6)
          Button(copiedId ? "已复制" : "复制") {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(item.requirementId, forType: .string)
            copiedId = true
            Task {
              try? await Task.sleep(nanoseconds: 1_200_000_000)
              copiedId = false
            }
          }
          .buttonStyle(.forgeSecondary(size: .sm))
        }
        if let revision = detail?.revision, revision > 0 {
          Text("修订版本：r\(revision)")
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        if let projectId = item.projectId, !projectId.isEmpty {
          Text("项目标识：\(projectId)")
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        if let runId = item.runId, !runId.isEmpty {
          Text("最近运行：\(runId)")
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }
    }
  }

  private func executeAction(_ kind: TaskActionKind) {
    switch kind {
    case .startExecution, .retryExecution, .resumeExecution, .viewContext, .requestChanges:
      onContinueInChat()
    case .editGoal:
      onEditGoal()
    case .viewProgress, .viewFailureReason, .viewDiagnostics, .reviewDeliverables:
      onOpenActivity()
    case .pauseExecution:
      onPauseOrResume()
    case .handleDecision:
      onOpenInbox()
    case .reopenTask:
      onReopen()
    case .verifyStatus:
      onRefresh()
    }
  }

  private func metricPill(label: String, value: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(label)
        .font(.system(size: 11))
        .foregroundStyle(theme.ink.tertiary.color)
      Text(value)
        .font(.system(size: 12.5, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
    }
  }

  private func sectionCard<Content: View>(
    title: String,
    @ViewBuilder content: () -> Content
  ) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(title)
        .font(.system(size: 12.5, weight: .semibold))
        .foregroundStyle(theme.ink.secondary.color)
      content()
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      theme.surfaces.controlSecondary.color.opacity(0.32),
      in: RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 1)
    )
  }

  private func disclosureSection<Content: View>(
    title: String,
    isExpanded: Binding<Bool>,
    @ViewBuilder content: () -> Content
  ) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Button {
        withAnimation(.easeOut(duration: 0.14)) { isExpanded.wrappedValue.toggle() }
      } label: {
        HStack(spacing: 6) {
          ForgeIcon(isExpanded.wrappedValue ? .chevronDown : .chevronRight, size: 12)
            .foregroundStyle(theme.ink.tertiary.color)
          Text(title)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer(minLength: 0)
        }
      }
      .buttonStyle(.plain)

      if isExpanded.wrappedValue {
        content()
          .padding(.leading, 18)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
    .background(
      theme.surfaces.controlSecondary.color.opacity(0.22),
      in: RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
    )
  }
}
