import SwiftUI

/// Collapsible multi-project stage governance hub inside Settings → Bot.
/// Displays live `bot.control(get_repo_policy)` watermarks, AI discovery backpressure,
/// journey coverage health, and one-click stage switching / reconciliation per repository.
struct SettingsProjectGovernanceSection: View {
  let projects: [ForgeProject]
  @State private var isExpanded = false
  @State private var snapshotsByRepoId: [String: BotStagePolicySnapshot] = [:]
  @State private var isLoading = false
  @State private var updatingRepoId: String?
  @State private var statusFeedback: String?
  @State private var syncError: GovernanceSyncErrorBannerState?
  @Environment(\.forgeTheme) private var theme

  private var uniqueProjects: [ForgeProject] {
    var seen = Set<String>()
    var result: [ForgeProject] = []
    for project in projects where !project.repoId.isEmpty {
      if seen.insert(project.repoId).inserted {
        result.append(project)
      }
    }
    return result
  }

  private var attentionCount: Int {
    uniqueProjects.filter { snapshotsByRepoId[$0.repoId]?.hasAttention == true }.count
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 10) {
        Button {
          withAnimation(ForgeTheme.interactiveSpring) {
            isExpanded.toggle()
          }
          if isExpanded && snapshotsByRepoId.isEmpty && !uniqueProjects.isEmpty {
            Task { await refreshAll() }
          }
        } label: {
          HStack(spacing: 6) {
            ForgeIcon(
              systemName: isExpanded ? "chevron.down" : "chevron.right",
              size: 10
            )
            .foregroundStyle(theme.ink.tertiary.color)
            .frame(width: 12)

            Text(L10n.t("stageGovernance.settingsTitle"))
              .font(.system(size: 13.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)

            ForgeMetaBadge(text: "\(uniqueProjects.count)", tone: .neutral)
            if attentionCount > 0 {
              ForgeMetaBadge(
                text: L10n.t("stageGovernance.attentionCount", "\(attentionCount)"),
                tone: .caution,
                showDot: true
              )
            }
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("settings.bot.stageGovernance.toggle")

        Spacer()

        Button {
          Task { await refreshAll() }
        } label: {
          Group {
            if isLoading {
              ProgressView().controlSize(.small)
            } else {
              ForgeIcon(systemName: "arrow.clockwise", size: 11.5)
                .foregroundStyle(theme.ink.secondary.color)
            }
          }
          .frame(width: 26, height: 26)
          .forgeHoverFill(cornerRadius: 7)
        }
        .buttonStyle(.plain)
        .disabled(isLoading || uniqueProjects.isEmpty)
        .help(L10n.t("stageGovernance.refreshHelp"))
        .accessibilityLabel(L10n.t("stageGovernance.refreshHelp"))
        .accessibilityIdentifier("settings.bot.stageGovernance.refresh")
      }

      if let syncError {
        ForgeRecoverableErrorBanner(
          message: syncError.message,
          diagnosticDetail: syncError.diagnosticDetail,
          isLoading: isLoading || updatingRepoId != nil,
          onRetry: syncError.retry,
          copyAccessibilityId: "settings.bot.stageGovernance.copyErrorDiagnostics"
        )
        .accessibilityIdentifier("settings.bot.stageGovernance.errorBanner")
      }

      if let statusFeedback, !statusFeedback.isEmpty {
        Text(statusFeedback)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.secondary.color)
      }

      if isExpanded {
        if uniqueProjects.isEmpty {
          Text(L10n.t("stageGovernance.noProjects"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.tertiary.color)
        } else {
          ForgeListContainer {
            ForEach(Array(uniqueProjects.enumerated()), id: \.element.repoId) { index, project in
              let repoId = project.repoId
              let snap = snapshotsByRepoId[repoId]
              ForgeListRow(showDivider: index < uniqueProjects.count - 1) {
                VStack(alignment: .leading, spacing: 8) {
                  HStack(spacing: 8) {
                    Text(project.displayName)
                      .font(.system(size: 13, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    if let snap, snap.staleJourneyCount > 0 {
                      ForgeMetaBadge(
                        text: L10n.t(
                          "stageGovernance.staleJourneysCount", "\(snap.staleJourneyCount)"),
                        tone: .caution
                      )
                    }
                    Spacer()
                  }
                  ProjectStageGovernanceSection(
                    snapshot: snap,
                    loading: isLoading && snap == nil,
                    updating: updatingRepoId == repoId,
                    onSelectStage: { option in
                      handleSelectStage(option, for: project, current: snap)
                    },
                    onReconcile: {
                      handleReconcile(for: project)
                    }
                  )
                }
                .padding(.vertical, 4)
              }
            }
          }
        }
      }
    }
    .task {
      if snapshotsByRepoId.isEmpty && !uniqueProjects.isEmpty {
        await refreshAll()
      }
    }
  }

  private func refreshAll() async {
    guard !isLoading else { return }
    isLoading = true
    defer { isLoading = false }
    let targets = uniqueProjects
    let batch = await RuntimeDelegationEnvelopeSync.fetchRepoPolicies(
      repoIds: targets.map(\.repoId)
    )
    var next = snapshotsByRepoId
    for (repoId, snap) in batch.snapshots {
      next[repoId] = snap
    }
    snapshotsByRepoId = next
    if batch.hasFailures {
      let namesByRepoId = Dictionary(uniqueKeysWithValues: targets.map { ($0.repoId, $0.displayName) })
      syncError = GovernanceSyncErrorBannerState(
        message: L10n.t(
          "stageGovernance.refreshPartialFailed", batch.failures.count, targets.count
        ),
        diagnosticDetail: batch.diagnosticSummary(projectNamesByRepoId: namesByRepoId),
        retry: { Task { await refreshAll() } }
      )
    } else {
      syncError = nil
    }
  }

  private func setStage(
    _ option: BotProjectStageOption?,
    for project: ForgeProject,
    current: BotStagePolicySnapshot?
  ) async {
    updatingRepoId = project.repoId
    defer { updatingRepoId = nil }
    let enforcement = current?.enforcementMode ?? "advisory"
    let displayTitle = option?.title ?? L10n.t("stageGovernance.mode.modelAuto")
    do {
      let updated = try await RuntimeDelegationEnvelopeSync.updateRepoStage(
        repoId: project.repoId, enforcement: enforcement, option: option
      )
      snapshotsByRepoId[project.repoId] = updated
      syncError = nil
      statusFeedback = L10n.t("stageGovernance.stageUpdated", project.displayName, displayTitle)
    } catch {
      statusFeedback = nil
      syncError = GovernanceSyncErrorBannerState(
        message: L10n.t("stageGovernance.stageUpdateFailed", project.displayName),
        diagnosticDetail: error.localizedDescription,
        retry: { handleSelectStage(option, for: project, current: current) }
      )
    }
  }

  private func reconcile(for project: ForgeProject) async {
    updatingRepoId = project.repoId
    defer { updatingRepoId = nil }
    do {
      let updated = try await RuntimeDelegationEnvelopeSync.reconcileRepoStage(
        repoId: project.repoId
      )
      snapshotsByRepoId[project.repoId] = updated
      syncError = nil
      statusFeedback = L10n.t("stageGovernance.reconciled", project.displayName)
    } catch {
      statusFeedback = nil
      syncError = GovernanceSyncErrorBannerState(
        message: L10n.t("stageGovernance.reconcileFailed", project.displayName),
        diagnosticDetail: error.localizedDescription,
        retry: { handleReconcile(for: project) }
      )
    }
  }

  private func handleSelectStage(
    _ option: BotProjectStageOption?,
    for project: ForgeProject,
    current: BotStagePolicySnapshot?
  ) {
    Task { await setStage(option, for: project, current: current) }
  }

  private func handleReconcile(for project: ForgeProject) {
    Task { await reconcile(for: project) }
  }
}
