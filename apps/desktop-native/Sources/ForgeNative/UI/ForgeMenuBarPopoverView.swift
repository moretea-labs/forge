import AppKit
import Combine
import SwiftUI

struct ForgeMenuBarPopoverView: View {
  let workspace: NativeWorkspace
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
  @ObservedObject private var automationStore: AutomationWorkspaceStore
  @ObservedObject private var globalActivityStore: GlobalActivityStore
  @ObservedObject private var userRequestsStatusStore: UserRequestsStatusStore
  @State private var scopeRevision: UInt64 = 0
  @State private var showAllActiveTasks = false
  @State private var showAllPendingDecisions = false
  @State private var resolvingDecisionIds: Set<String> = []

  private static let collapsedActiveTaskLimit = 6
  private static let collapsedPendingDecisionLimit = 4
  @Environment(\.forgeTheme) private var theme
  @Environment(\.forgeLocaleId) private var localeId
  let onOpenMainWindow: (DetaillessDestination, String?) -> Void
  let onOpenSpotlight: () -> Void

  init(
    workspace: NativeWorkspace,
    onOpenMainWindow: @escaping (DetaillessDestination, String?) -> Void,
    onOpenSpotlight: @escaping () -> Void
  ) {
    self.workspace = workspace
    self._executionRegistry = ObservedObject(wrappedValue: workspace.executionRegistry)
    self._automationStore = ObservedObject(wrappedValue: workspace.automationStore)
    self._globalActivityStore = ObservedObject(wrappedValue: workspace.globalActivityStore)
    self._userRequestsStatusStore = ObservedObject(wrappedValue: workspace.userRequestsStatusStore)
    self.onOpenMainWindow = onOpenMainWindow
    self.onOpenSpotlight = onOpenSpotlight
  }

  private var mergedActivityItems: [DetaillessActivityItem] {
    let scoped = workspace.cachedScopedActivityItems
    let global = workspace.globalActivityItems
    if global.isEmpty { return scoped }
    if scoped.isEmpty { return global }
    let scopedIds = Set(scoped.map(\.id))
    return scoped + global.filter { !scopedIds.contains($0.id) }
  }

  var body: some View {
    let _ = scopeRevision
    let _ = localeId
    let activeTasks = mergedActivityItems.filter {
      $0.actuallyRunning || $0.status == .waitingDecision || $0.status == .blocked
    }
    let pendingDecisions = workspace.cachedPendingDecisionCards
    let totalPendingCount = pendingDecisions.count
    let hasRunningExecution = executionRegistry.hasAnyRunning
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Text(L10n.t("menubar.title"))
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)

        if hasRunningExecution || activeTasks.contains(where: { $0.actuallyRunning }) {
          ForgeMetaBadge(text: L10n.t("menubar.status.running"), tone: .caution, showDot: true)
        } else if totalPendingCount > 0 {
          ForgeMetaBadge(text: L10n.t("menubar.status.pendingCount", totalPendingCount), tone: .caution, showDot: true)
        } else {
          ForgeMetaBadge(text: L10n.t("menubar.status.idle"), tone: .neutral)
        }

        Spacer()

        Button {
          onOpenSpotlight()
        } label: {
          ForgeIcon(.search, size: 11.5)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 24, height: 24)
            .forgeHoverFill(cornerRadius: 6)
        }
        .buttonStyle(.plain)
        .help(L10n.t("menubar.spotlightHelp"))
        .accessibilityLabel(L10n.t("menubar.spotlightHelp"))

        Button(L10n.t("menubar.mainWindow")) {
          onOpenMainWindow(.bot, nil)
        }
        .buttonStyle(.forgeSecondary)
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      ForgeScrollView {
        VStack(alignment: .leading, spacing: 10) {
          if hasRunningExecution {
            let runningThreadId =
              workspace.selectedThreadId.flatMap { workspace.isThreadRunning($0) ? $0 : nil }
              ?? workspace.runningThreadIds.first
            let runningStream = workspace.streamState(for: runningThreadId)
            ForgeMenuBarRunningRow(
              streamState: runningStream,
              runningThreadCount: workspace.runningThreadIds.count,
              queuedCount: executionRegistry.pendingFollowUpCount(forThread: runningThreadId),
              hasPendingDecision: !pendingDecisions.isEmpty,
              onOpenMainWindow: { onOpenMainWindow(.bot, nil) },
              onStop: {
                Task { await workspace.cancel(threadId: runningThreadId) }
              }
            )
          }

          if !activeTasks.isEmpty {
            Text(L10n.t("menubar.activeTasks", activeTasks.count))
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(theme.ink.tertiary.color)

            let visibleActiveTasks =
              showAllActiveTasks
              ? activeTasks
              : Array(activeTasks.prefix(Self.collapsedActiveTaskLimit))
            ForEach(visibleActiveTasks) { item in
              Button {
                if item.status == .waitingDecision {
                  Task {
                    await workspace.prepareGlobalTaskConversation(item.requirementId)
                    onOpenMainWindow(.bot, nil)
                  }
                } else {
                  onOpenMainWindow(.requirements, item.id)
                }
              } label: {
                HStack(spacing: 8) {
                  ForgeStatusDot(status: item.status, size: 7)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    if !item.stageSummary.isEmpty {
                      Text(item.stageSummary)
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.ink.secondary.color)
                        .lineLimit(1)
                    }
                  }
                  Spacer(minLength: 0)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .forgeHoverFill(cornerRadius: 7)
              }
              .buttonStyle(.plain)
            }
            if activeTasks.count > Self.collapsedActiveTaskLimit {
              expandToggleButton(
                isExpanded: showAllActiveTasks,
                totalCount: activeTasks.count
              ) {
                showAllActiveTasks.toggle()
              }
            }
          }

          if let error = userRequestsStatusStore.error, !error.isEmpty {
            ForgeRecoverableErrorBanner(
              message: error,
              diagnosticDetail: userRequestsStatusStore.errorDiagnostic,
              isLoading: userRequestsStatusStore.loading,
              onRetry: { Task { await workspace.loadUserRequests(includeAllProjects: true) } },
              copyAccessibilityId: "menubar.decisions.copyErrorDiagnostics"
            )
          }

          if !pendingDecisions.isEmpty {
            Text(L10n.t("menubar.pendingDecisions", pendingDecisions.count))
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.top, 2)

            let visiblePendingDecisions =
              showAllPendingDecisions
              ? pendingDecisions
              : Array(pendingDecisions.prefix(Self.collapsedPendingDecisionLimit))
            ForEach(visiblePendingDecisions) { item in
              let req = item.primaryRequest
              let isResolving =
                resolvingDecisionIds.contains(req.requestId)
                || userRequestsStatusStore.loading
                || userRequestsStatusStore.resolving
              VStack(alignment: .leading, spacing: 6) {
                Button {
                  workspace.openRequestInOwningBot(req)
                  onOpenMainWindow(.bot, nil)
                } label: {
                  HStack(spacing: 7) {
                    ForgeStatusDot(status: .waitingDecision, size: 7)
                    Text(req.title)
                      .font(.system(size: 11.5, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    if item.occurrenceCount > 1 {
                      ForgeMetaBadge(text: "×\(item.occurrenceCount)", tone: .neutral)
                    }
                    Spacer(minLength: 0)
                    ForgeIcon(.chevronRight, size: 9)
                      .foregroundStyle(theme.ink.tertiary.color)
                  }
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if !req.summary.isEmpty {
                  Text(req.summary)
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.ink.secondary.color)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                }
                if !req.actionRequired.isEmpty {
                  Text(req.localizedActionRequired)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(theme.semantic.decision.color)
                    .lineLimit(1)
                }
                UserRequestProvenanceStrip(request: req)
                HStack(spacing: 6) {
                  UserRequestDecisionActions(
                    request: req,
                    isBusy: isResolving,
                    compact: true,
                    onOpenSettings: { tab in
                      onOpenMainWindow(.bot, nil)
                      ForgeWindowRouter.shared.openSettings(tab)
                    }
                  ) { decision in
                    resolveMenuBarDecision(req, decision: decision)
                  }
                  Spacer(minLength: 0)
                }
              }
              .padding(.horizontal, 9)
              .padding(.vertical, 8)
              .background(
                theme.surfaces.card.color,
                in: RoundedRectangle(cornerRadius: 9, style: .continuous)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                  .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
              )
              .accessibilityIdentifier("menubar.decision.\(req.requestId)")
            }
            if pendingDecisions.count > Self.collapsedPendingDecisionLimit {
              expandToggleButton(
                isExpanded: showAllPendingDecisions,
                totalCount: pendingDecisions.count
              ) {
                showAllPendingDecisions.toggle()
              }
            }
          }

          if !hasRunningExecution && activeTasks.isEmpty && pendingDecisions.isEmpty {
            Text(L10n.t("menubar.empty"))
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(maxWidth: .infinity, alignment: .center)
              .padding(.vertical, 28)
          }
        }
        .padding(12)
      }
    }
    .background(theme.surfaces.warmCanvas.color)
    .onReceive(
      Publishers.Merge4(
        workspace.$records.dropFirst().map { _ in () },
        workspace.$repoId.dropFirst().map { _ in () },
        workspace.$selectedProjectId.dropFirst().map { _ in () },
        workspace.$semanticProjects.dropFirst().map { _ in () }
      )
      .receive(on: RunLoop.main)
    ) { _ in
      scopeRevision &+= 1
    }
  }

  private func resolveMenuBarDecision(_ req: UserRequestDetail, decision: String) {
    resolvingDecisionIds.insert(req.requestId)
    Task {
      _ = await workspace.resolveUserRequest(
        req, decision: decision, dismiss: false, source: .botStream
      )
      resolvingDecisionIds.remove(req.requestId)
    }
  }

  private func expandToggleButton(
    isExpanded: Bool,
    totalCount: Int,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 4) {
        Text(
          isExpanded
            ? L10n.t("menubar.showLess")
            : L10n.t("menubar.showAll", totalCount)
        )
        .font(.system(size: 11, weight: .medium))
        ForgeIcon(isExpanded ? .chevronUp : .chevronDown, size: 9.5)
        Spacer(minLength: 4)
      }
      .foregroundStyle(theme.semantic.accent.color)
      .padding(.horizontal, 8)
      .padding(.vertical, 4)
      .forgeHoverFill(cornerRadius: 6)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}

/// Isolated observer row so live streaming updates refresh Menu Bar status text in real time
/// without re-rendering the entire popover on every token.
private struct ForgeMenuBarRunningRow: View {
  @ObservedObject var streamState: AgentStreamState
  let runningThreadCount: Int
  let queuedCount: Int
  let hasPendingDecision: Bool
  let onOpenMainWindow: () -> Void
  let onStop: () -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    HStack(spacing: 8) {
      Button(action: onOpenMainWindow) {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
              Text(
                runningThreadCount > 1
                  ? L10n.t("menubar.runningMultiple", runningThreadCount)
                  : L10n.t("menubar.currentBotChat")
              )
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)
              if queuedCount > 0 {
                ForgeMetaBadge(text: L10n.t("menubar.queuedCount", queuedCount), tone: .accent)
              }
            }
            Text(
              BotCompactLiveFeedback.statusText(
                liveActivity: streamState.liveActivity,
                hasPendingDecision: hasPendingDecision,
                hasStreamedAnswer: !streamState.streamedAnswer.trimmingCharacters(
                  in: .whitespacesAndNewlines
                ).isEmpty,
                fallback: L10n.t("menubar.processing")
              )
            )
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
          }
          Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      Button(action: onStop) {
        ForgeIcon(systemName: "stop.fill", size: 9)
          .foregroundStyle(theme.semantic.failed.color)
          .frame(width: 24, height: 24)
          .background(theme.semantic.failed.color.opacity(0.14), in: Circle())
      }
      .buttonStyle(.plain)
      .help(L10n.t("botComposer.stopGenerating"))
      .accessibilityLabel(L10n.t("botComposer.stop"))
      .accessibilityIdentifier("menubar.running.stop")
    }
    .padding(9)
    .background(
      theme.surfaces.card.color,
      in: RoundedRectangle(cornerRadius: 10, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
  }
}
