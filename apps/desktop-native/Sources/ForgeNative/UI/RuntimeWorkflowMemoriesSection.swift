import SwiftUI

/// Collapsible section displaying `bot.control(list_workflow_memories)` and `recalledWorkflowMemories`
/// with one-click Replay / Refine action cards (never re-attaching a closed `requirement_id`).
struct RuntimeWorkflowMemoriesSection: View {
  @ObservedObject var store: RuntimeBotControlStore
  var catalog: [WorkflowCatalogItem] = []
  var onOpenBotRun: ((_ botId: String?, _ runId: String) -> Void)? = nil
  var onPromoteToCatalog: ((RuntimeBotWorkflowMemoryItem) -> Void)? = nil
  var onOpenPromotedWorkflow: ((WorkflowCatalogItem) -> Void)? = nil
  var onRunPromotedWorkflow: ((WorkflowCatalogItem) -> Void)? = nil
  @State private var isExpanded: Bool
  @StateObject private var copyFeedback = ForgeCopyFeedbackController()
  @Environment(\.forgeTheme) private var theme

  init(
    store: RuntimeBotControlStore,
    catalog: [WorkflowCatalogItem] = [],
    defaultExpanded: Bool = false,
    onOpenBotRun: ((_ botId: String?, _ runId: String) -> Void)? = nil,
    onPromoteToCatalog: ((RuntimeBotWorkflowMemoryItem) -> Void)? = nil,
    onOpenPromotedWorkflow: ((WorkflowCatalogItem) -> Void)? = nil,
    onRunPromotedWorkflow: ((WorkflowCatalogItem) -> Void)? = nil
  ) {
    self.store = store
    self.catalog = catalog
    self._isExpanded = State(initialValue: defaultExpanded)
    self.onOpenBotRun = onOpenBotRun
    self.onPromoteToCatalog = onPromoteToCatalog
    self.onOpenPromotedWorkflow = onOpenPromotedWorkflow
    self.onRunPromotedWorkflow = onRunPromotedWorkflow
  }

  private var promotedByMemoryId: [String: [WorkflowCatalogItem]] {
    WorkflowMemoryPromotionLookup.promotedWorkflowsByMemoryId(from: catalog)
  }

  private var otherWorkflowMemories: [RuntimeBotWorkflowMemoryItem] {
    let recalledIds = Set(store.recalledWorkflowMemories.map(\.id))
    return store.workflowMemories.filter { !recalledIds.contains($0.id) }
  }

  private var totalCount: Int {
    let ids = Set(store.workflowMemories.map(\.id) + store.recalledWorkflowMemories.map(\.id))
    return ids.count
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 10) {
        Button {
          withAnimation(ForgeTheme.interactiveSpring) {
            isExpanded.toggle()
          }
          if isExpanded && store.workflowMemories.isEmpty && store.recalledWorkflowMemories.isEmpty {
            store.refreshWorkflowMemories()
          }
        } label: {
          HStack(spacing: 6) {
            ForgeIcon(
              systemName: isExpanded ? "chevron.down" : "chevron.right",
              size: 10
            )
            .foregroundStyle(theme.ink.tertiary.color)
            .frame(width: 12)

            Text(L10n.t("settings.workflowMemories.title"))
              .font(.system(size: 13.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)

            ForgeMetaBadge(text: "\(totalCount)", tone: .neutral)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("settings.bot.workflowMemories.toggle")

        Spacer()

        Button {
          store.refreshWorkflowMemories()
        } label: {
          Group {
            if store.isLoadingWorkflowMemories {
              ProgressView()
                .controlSize(.small)
            } else {
              ForgeIcon(systemName: "arrow.clockwise", size: 11.5)
                .foregroundStyle(theme.ink.secondary.color)
            }
          }
          .frame(width: 26, height: 26)
          .forgeHoverFill(cornerRadius: 7)
        }
        .buttonStyle(.plain)
        .disabled(store.isLoadingWorkflowMemories)
        .help(L10n.t("settings.workflowMemories.refreshHelp"))
        .accessibilityLabel(L10n.t("settings.workflowMemories.refreshHelp"))
        .accessibilityIdentifier("settings.bot.workflowMemories.refresh")
      }

      if let reused = store.lastReusedWorkflowLabel, !reused.isEmpty {
        HStack(spacing: 6) {
          ForgeIcon(systemName: "checkmark.circle.fill", size: 11.5)
            .foregroundStyle(theme.semantic.delivered.color)
          Text(L10n.t("settings.workflowMemories.launched", reused))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
          if let runId = store.lastReusedWorkflowRunId, !runId.isEmpty {
            Text(runId)
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
              .truncationMode(.middle)
              .textSelection(.enabled)
            Button {
              copyFeedback.copy(runId, key: runId)
            } label: {
              ForgeIcon(copyFeedback.isCopied(runId) ? .check : .copy, size: 10)
                .foregroundStyle(
                  copyFeedback.isCopied(runId)
                    ? theme.semantic.delivered.color
                    : theme.ink.tertiary.color
                )
                .frame(width: 18, height: 18)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(
              L10n.t(
                copyFeedback.isCopied(runId)
                  ? "settings.workflowMemories.copiedRunId"
                  : "settings.workflowMemories.copyRunIdHelp"
              )
            )
            .accessibilityLabel(
              L10n.t(
                copyFeedback.isCopied(runId)
                  ? "settings.workflowMemories.copiedRunId"
                  : "settings.workflowMemories.copyRunIdHelp"
              )
            )
            .accessibilityIdentifier("settings.bot.workflowMemories.launched.copyRunId")
            Button {
              if let onOpenBotRun {
                onOpenBotRun(store.lastReusedWorkflowBotId, runId)
              } else {
                ForgeWindowRouter.shared.navigate(to: .bot)
                ForgeWindowRouter.shared.openActivityPanel(itemId: runId)
              }
            } label: {
              HStack(spacing: 3) {
                ForgeIcon(systemName: "arrow.up.right.square", size: 10)
                Text(L10n.t("settings.workflowMemories.openRun"))
                  .font(.system(size: 11, weight: .medium))
              }
              .foregroundStyle(theme.ink.secondary.color)
              .padding(.horizontal, 6)
              .frame(height: 18)
              .forgeHoverFill(cornerRadius: 5)
            }
            .buttonStyle(.plain)
            .help(L10n.t("settings.workflowMemories.openRunHelp"))
            .accessibilityIdentifier("settings.bot.workflowMemories.launched.openRun")
          }
          Spacer(minLength: 4)
          Button {
            store.dismissLastReusedWorkflowBanner()
          } label: {
            ForgeIcon(systemName: "xmark", size: 9.5)
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: 18, height: 18)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .help(L10n.t("designSystem.card.dismissNotice"))
          .accessibilityLabel(L10n.t("designSystem.card.dismissNotice"))
          .accessibilityIdentifier("settings.bot.workflowMemories.launched.dismiss")
        }
        .padding(.leading, 18)
      }

      if let errorMessage = store.errorMessage, !errorMessage.isEmpty {
        ForgeRecoverableErrorBanner(
          message: errorMessage,
          diagnosticDetail: store.errorDiagnostic,
          isLoading: store.isLoadingWorkflowMemories,
          onRetry: { store.refreshWorkflowMemories() }
        )
      }

      if isExpanded {
        if !store.recalledWorkflowMemories.isEmpty {
          VStack(alignment: .leading, spacing: 6) {
            Text(L10n.t("settings.workflowMemories.recalledHeader"))
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(theme.ink.secondary.color)
            memoryList(store.recalledWorkflowMemories, isRecalled: true)
          }
        }

        if store.workflowMemories.isEmpty && store.recalledWorkflowMemories.isEmpty {
          Text(
            store.isLoadingWorkflowMemories
              ? L10n.t("settings.workflowMemories.loading")
              : L10n.t("settings.workflowMemories.empty")
          )
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.tertiary.color)
          .padding(.leading, 18)
        } else if !otherWorkflowMemories.isEmpty {
          if !store.recalledWorkflowMemories.isEmpty {
            Text(L10n.t("settings.workflowMemories.allHeader"))
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(theme.ink.secondary.color)
          }
          memoryList(otherWorkflowMemories, isRecalled: false)
        }
      }
    }
    .onAppear {
      store.refreshWorkflowMemories()
    }
  }

  private func memoryList(_ items: [RuntimeBotWorkflowMemoryItem], isRecalled: Bool) -> some View {
    ForgeListContainer {
      ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
        memoryRow(item, isRecalled: isRecalled, showDivider: index < items.count - 1)
      }
    }
  }

  private func memoryRow(
    _ item: RuntimeBotWorkflowMemoryItem,
    isRecalled: Bool,
    showDivider: Bool
  ) -> some View {
    let memory = item.memory
    let promoted = promotedByMemoryId[memory.memoryId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()] ?? []
    let isReplaying = store.activeWorkflowMemoryAction == .init(memoryId: memory.memoryId, mode: .replay)
    let isRefining = store.activeWorkflowMemoryAction == .init(memoryId: memory.memoryId, mode: .refine)
    return ForgeListRow(showDivider: showDivider) {
      HStack(alignment: .top, spacing: 10) {
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 6) {
            Text(memory.displayTitle)
              .font(.system(size: 12.5, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)

            ForgeMetaBadge(text: "×\(memory.successCount)", tone: .positive)

            if let stage = memory.stage, !stage.isEmpty {
              ForgeMetaBadge(text: stage, tone: .neutral)
            }

            if isRecalled, let score = item.score {
              ForgeMetaBadge(text: String(format: "%.0f%%", min(100, max(0, score * 100))), tone: .positive, showDot: true)
            }

            if !promoted.isEmpty {
              KnowledgeWorkspaceDetailPane.promotedWorkflowBadge(
                count: promoted.count,
                theme: theme
              )
            }
          }

          if let summary = memory.displaySummary {
            Text(summary)
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .lineLimit(2)
          }

          HStack(spacing: 6) {
            Text(memory.botId)
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)

            if !memory.allowedPaths.isEmpty {
              Text("· \(memory.allowedPaths.joined(separator: ", "))")
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
                .lineLimit(1)
            }

            if isRecalled && !item.matchReasons.isEmpty {
              Text("· \(item.matchReasons.joined(separator: ", "))")
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
                .lineLimit(1)
            }
          }
        }

        Spacer(minLength: 8)

        HStack(spacing: 6) {
          Button {
            store.executeWorkflowMemoryAction(item.replayAction, memoryId: memory.memoryId)
          } label: {
            HStack(spacing: 4) {
              if isReplaying {
                ProgressView()
                  .controlSize(.mini)
                  .frame(width: 10, height: 10)
              } else {
                ForgeIcon(systemName: "play.fill", size: 9.5)
              }
              Text(L10n.t("settings.workflowMemories.replay"))
                .font(.system(size: 11.5, weight: .medium))
            }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(store.isMutating)
          .help(L10n.t("settings.workflowMemories.replayHelp"))
          .accessibilityIdentifier("settings.bot.workflowMemories.replay.\(memory.memoryId)")

          Button {
            store.executeWorkflowMemoryAction(item.refineAction, memoryId: memory.memoryId)
          } label: {
            HStack(spacing: 4) {
              if isRefining {
                ProgressView()
                  .controlSize(.mini)
                  .frame(width: 10, height: 10)
              } else {
                ForgeIcon(systemName: "arrow.triangle.branch", size: 10)
              }
              Text(L10n.t("settings.workflowMemories.refine"))
                .font(.system(size: 11.5, weight: .medium))
            }
          }
          .buttonStyle(.forgeGhost)
          .disabled(store.isMutating)
          .help(L10n.t("settings.workflowMemories.refineHelp"))
          .accessibilityIdentifier("settings.bot.workflowMemories.refine.\(memory.memoryId)")

          if let primaryWorkflow = promoted.first {
            if primaryWorkflow.isActive, let onRunPromotedWorkflow {
              Button {
                onRunPromotedWorkflow(primaryWorkflow)
              } label: {
                HStack(spacing: 4) {
                  ForgeIcon(systemName: "play.fill", size: 9.5)
                  Text(L10n.t("workflow.flowPane.run"))
                    .font(.system(size: 11.5, weight: .medium))
                }
              }
              .buttonStyle(.forgeGhost)
              .help(L10n.t("workflow.memoryPicker.runPromotedHelp"))
              .accessibilityIdentifier("settings.bot.workflowMemories.runPromoted.\(memory.memoryId)")
            }
            if let onOpenPromotedWorkflow {
              Button {
                onOpenPromotedWorkflow(primaryWorkflow)
              } label: {
                HStack(spacing: 4) {
                  ForgeIcon(systemName: "point.3.connected.trianglepath.dotted", size: 10)
                  Text(L10n.t("workflow.memoryPicker.openCanvas"))
                    .font(.system(size: 11.5, weight: .medium))
                }
              }
              .buttonStyle(.forgeGhost)
              .help(L10n.t("workflow.catalog.viewFlowInCanvas"))
              .accessibilityIdentifier("settings.bot.workflowMemories.openPromoted.\(memory.memoryId)")
            }
            if let onPromoteToCatalog {
              ForgeFlatIconButton(
                systemName: "arrow.triangle.2.circlepath",
                helpText: L10n.t("workflow.memoryPicker.updateWorkflowHelp")
              ) {
                onPromoteToCatalog(item)
              }
              .disabled(store.isMutating)
              .accessibilityIdentifier("settings.bot.workflowMemories.promote.\(memory.memoryId)")
            }
          } else if let onPromoteToCatalog {
            Button {
              onPromoteToCatalog(item)
            } label: {
              HStack(spacing: 4) {
                ForgeIcon(.sparkles, size: 10)
                Text(L10n.t("settings.workflowMemories.promote"))
                  .font(.system(size: 11.5, weight: .medium))
              }
            }
            .buttonStyle(.forgeGhost)
            .disabled(store.isMutating)
            .help(L10n.t("settings.workflowMemories.promoteHelp"))
            .accessibilityIdentifier("settings.bot.workflowMemories.promote.\(memory.memoryId)")
          }
        }
      }
    }
  }
}
