import SwiftUI

/// Memory & Flywheel tab inside `BotInspectorPanel`:
/// surfaces unpromoted workflow memories for 1-click inline promotion alongside linked project memories.
extension BotInspectorPanel {
  @ViewBuilder
  var inspectorKnowledgeBody: some View {
    let pendingFlywheelCandidates = MissionLiveStatusRibbonLogic.pendingFlywheelCandidates(
      recalled: botControlStore.recalledWorkflowMemories,
      all: botControlStore.workflowMemories,
      catalog: governanceStore.workflowCatalog
    )
    let items = model.knowledgeResult?.items.map(\.memory) ?? []

    if !pendingFlywheelCandidates.isEmpty {
      FlywheelPromotionBannerView(
        candidates: pendingFlywheelCandidates,
        onPromote: { item in
          uiState.promotingWorkflowDraft = .fromWorkflowMemory(item)
        },
        onViewAllMemories: {
          ForgeWindowRouter.shared.navigate(to: .workflows)
        }
      )
    }

    if model.knowledgeLoading {
      ForgeInlineEmptyNotice(L10n.t("botInspector.searchingMemories"))
    } else if items.isEmpty && pendingFlywheelCandidates.isEmpty {
      ForgeInlineEmptyNotice(L10n.t("botInspector.noLinkedMemories")) {
        Button(L10n.t("botInspector.search")) {
          ForgeWindowRouter.shared.navigate(to: .knowledge)
          Task { await model.searchKnowledge() }
        }
        .buttonStyle(.forgeGhost)
      }
    } else if !items.isEmpty {
      ForgeSectionHeader(L10n.t("botInspector.projectMemory"), count: items.count)
      let visibleItems = uiState.showAllKnowledgeItems ? items : Array(items.prefix(12))
      ForgeListContainer {
        ForEach(Array(visibleItems.enumerated()), id: \.element.id) { idx, item in
          ForgeListRow(showDivider: idx < visibleItems.count - 1, verticalPadding: 7) {
            VStack(alignment: .leading, spacing: 4) {
              Text(item.canonicalText)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.primary.color)
                .lineLimit(3)
              Button(L10n.t("botInspector.quoteToInput")) {
                model.useKnowledgeInCurrentConversation(item)
              }
              .buttonStyle(.forgeGhost)
            }
          }
        }
      }
      if items.count > 12 {
        expandToggle($uiState.showAllKnowledgeItems, count: items.count).padding(.top, -4)
      }
    }
  }

  func workflowPromotionSheet(for draft: WorkflowPromotionDraft) -> some View {
    WorkflowPromotionSheet(
      model: model,
      draft: draft,
      onPromoteInBot: { prompt in
        uiState.promotingWorkflowDraft = nil
        model.draft = prompt
        Task { await model.sendOrAppendInBot() }
      },
      onOpenExistingCanvas: { wfId in
        uiState.promotingWorkflowDraft = nil
        ForgeWindowRouter.shared.openWorkflowCanvas(workflowId: wfId)
      },
      onPromoted: { _, scheduleAttached in
        Task {
          await botControlStore.refreshWorkflowMemoriesAsync()
          if scheduleAttached { await model.loadSchedulePage() }
        }
      }
    )
  }

  func loadInspectorKnowledgeData() {
    uiState.showAllKnowledgeItems = false
    Task {
      async let knowledge: Void = model.searchKnowledge(
        requireKnowledgePage: false, forceCurrentProject: true)
      async let memories: Void = botControlStore.refreshWorkflowMemoriesAsync()
      if governanceStore.workflowCatalog.isEmpty {
        async let governance: Void = model.loadWorkflowGovernance()
        _ = await (knowledge, memories, governance)
      } else {
        _ = await (knowledge, memories)
      }
    }
  }
}
