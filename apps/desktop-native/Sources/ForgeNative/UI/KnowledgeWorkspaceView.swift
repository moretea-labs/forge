import AppKit
import Combine
import ForgeExtensionHost
import SwiftUI

private struct KnowledgeReloadKey: Equatable {
  let query: String
  let scopeRevision: UInt64
  let layerFilter: String?
  let currentProjectOnly: Bool
  let collapseDerived: Bool
}

/// Actionable spatial Knowledge & Memory Workspace backed by canonical Cognitive memory store.
/// Features topic/tag filtering, scannable headline+preview cards, and Bot-assisted revision.
struct KnowledgeWorkspaceView: View {
  let model: NativeWorkspace
  @ObservedObject var knowledgeStore: KnowledgeWorkspaceStore
  @ObservedObject var navigationStore: NavigationAndSearchStore
  @ObservedObject private var governanceStore: WorkflowGovernanceStore
  @Binding var sidebarCollapsed: Bool
  let onUseInBot: (KnowledgeMemoryDetail) -> Void
  var onReviseInBot: ((String) -> Void)?

  init(
    model: NativeWorkspace,
    sidebarCollapsed: Binding<Bool>,
    onUseInBot: @escaping (KnowledgeMemoryDetail) -> Void,
    onReviseInBot: ((String) -> Void)? = nil
  ) {
    self.model = model
    self._knowledgeStore = ObservedObject(wrappedValue: model.knowledgeStore)
    self._navigationStore = ObservedObject(wrappedValue: model.navigationStore)
    self._governanceStore = ObservedObject(wrappedValue: model.governanceStore)
    self._sidebarCollapsed = sidebarCollapsed
    self.onUseInBot = onUseInBot
    self.onReviseInBot = onReviseInBot
  }

  @State var selectedMemoryId: String?
  @State var selectedTag: String?
  @State private var promotedOnly = false
  @State private var copiedMemoryId: String?
  @State var markingStaleId: String?
  @State var markedStaleId: String?
  @State var knowledgeError: String?
  @State private var workspaceScopeRevision: UInt64 = 0
  @State private var forceNextOverviewRefresh = false
  @State private var addSheetShown = false
  @State private var promotingDraft: WorkflowPromotionDraft?
  @State private var runningWorkflow: WorkflowCatalogItem?
  @State private var runningWorkflowPrefill: [String: WorkflowConfigValue] = [:]
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private func layerFilterChip(title: String, value: String?) -> some View {
    let active = knowledgeStore.layerFilter == value
    return Button(title) { knowledgeStore.layerFilter = value }
      .buttonStyle(active ? .forgePrimary(size: .sm) : .forgeGhost)
  }

  @ViewBuilder
  private func tagFilterStrip(tags: [(tag: String, count: Int)]) -> some View {
    if !tags.isEmpty {
      ForgeScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          tagChip(label: L10n.t("knowledgeWorkspace.allTags"), count: nil, isSelected: selectedTag == nil) {
            selectedTag = nil
          }
          ForEach(tags, id: \.tag) { entry in
            let isSelected = selectedTag == entry.tag
            tagChip(label: "#\(entry.tag)", count: entry.count, isSelected: isSelected) {
              selectedTag = isSelected ? nil : entry.tag
            }
          }
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 6)
      }
    }
  }

  private func tagChip(label: String, count: Int?, isSelected: Bool, action: @escaping () -> Void) -> some View {
    Button {
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring, action)
    } label: {
      HStack(spacing: 4) {
        Text(label).font(.system(size: 11, weight: isSelected ? .semibold : .regular))
        if let count {
          Text("\(count)").font(.system(size: 10, design: .monospaced)).opacity(isSelected ? 0.85 : 0.65)
        }
      }
      .foregroundStyle(isSelected ? theme.semantic.primaryButtonForeground.color : theme.ink.secondary.color)
      .padding(.horizontal, 9)
      .padding(.vertical, 4)
      .background(
        isSelected ? theme.semantic.accent.color : theme.surfaces.controlSecondary.color.opacity(0.65),
        in: Capsule()
      )
    }
    .buttonStyle(.plain)
  }

  @ViewBuilder
  private func knowledgeListCard(_ item: KnowledgeItemDetail, isSelected: Bool, promotedCount: Int) -> some View {
    let split = Self.splitHeadlineAndBody(item.memory.canonicalText)
    let isKnowledgeLayer = item.layer?.lowercased() == "knowledge"
    Button {
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
        selectedMemoryId = item.memory.id
      }
    } label: {
      VStack(alignment: .leading, spacing: 5) {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Text(split.headline)
            .font(.system(size: 13, weight: isSelected ? .semibold : .medium))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
            .truncationMode(.tail)
          Spacer(minLength: 4)
          if let shortDate = shortDateLabel(from: item.memory.provenance?.recordedAt) {
            Text(shortDate)
              .font(.system(size: 10.5).monospacedDigit())
              .foregroundStyle(theme.ink.tertiary.color)
              .fixedSize()
          }
        }

        if !split.preview.isEmpty && split.preview != split.headline {
          Text(split.preview)
            .font(.system(size: 11.5))
            .lineSpacing(1.5)
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(2)
            .multilineTextAlignment(.leading)
        }

        HStack(spacing: 6) {
          if let layerText = localizedLayerLabel(item.layer) {
            Text(layerText)
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(isKnowledgeLayer ? theme.semantic.accent.color : theme.ink.secondary.color)
              .padding(.horizontal, 6)
              .padding(.vertical, 1.5)
              .background(
                isKnowledgeLayer
                  ? theme.semantic.accent.color.opacity(0.11)
                  : theme.surfaces.controlSecondary.color,
                in: Capsule()
              )
          }
          Text(localizedScopeLabel(item.memory.scope.kind))
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
          if promotedCount > 0 {
            KnowledgeWorkspaceDetailPane.promotedWorkflowBadge(count: promotedCount, theme: theme)
          } else if let derivedCount = item.derivedCount, derivedCount > 0 {
            Text("· \(L10n.t("knowledgeWorkspace.distilledFromCount", "\(derivedCount)"))")
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
          } else if let firstConcept = item.memory.concepts.first {
            Text("· #\(firstConcept)")
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
              .truncationMode(.tail)
          }
          Spacer(minLength: 0)
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 10)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(
        isSelected ? theme.surfaces.controlSecondary.color : .clear,
        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .strokeBorder(isSelected ? theme.semantic.accent.color.opacity(0.32) : Color.clear, lineWidth: 1)
      )
      .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
    .buttonStyle(.plain)
  }

  var body: some View {
    let allItems = knowledgeStore.result?.items ?? []
    let tags = topTags(from: allItems)
    let promotedMap = KnowledgeWorkspaceDetailPane.promotedWorkflowsByMemoryId(from: governanceStore.workflowCatalog)
    let promotedMatchCount = allItems.filter { !(promotedMap[$0.memory.id.lowercased()] ?? []).isEmpty }.count
    let tagFiltered = selectedTag.map { tag in
      allItems.filter { $0.memory.concepts.contains { $0.caseInsensitiveCompare(tag) == .orderedSame } }
    } ?? allItems
    let visibleItems = promotedOnly
      ? tagFiltered.filter { !(promotedMap[$0.memory.id.lowercased()] ?? []).isEmpty }
      : tagFiltered
    let selectedItem = resolveSelectedItem(in: visibleItems)
    let selectedId = selectedItem?.memory.id
    let badgeText = countBadgeText(items: allItems, visibleCount: visibleItems.count)

    ForgePageShell(
      title: L10n.t("nav.knowledge"),
      metaBadge: badgeText.map { (.neutral, $0) },
      showHeaderDivider: true,
      trailing: {
        HStack(spacing: 8) {
          ForgeSearchField(
            placeholder: L10n.t("knowledgeWorkspace.searchPlaceholder"),
            text: $knowledgeStore.query
          )
          .frame(minWidth: 140, idealWidth: 200, maxWidth: 220)
          .onSubmit { Task { await runKnowledgeSearch() } }
          Button(L10n.t("knowledgeWorkspace.addKnowledge")) { addSheetShown = true }
            .buttonStyle(.forgePrimary(size: .sm))
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .help(L10n.t("knowledgeWorkspace.addKnowledge"))
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: L10n.t("knowledgeWorkspace.refresh"),
            isLoading: knowledgeStore.loading
          ) { refreshKnowledge() }
        }
      },
      content: {
        VStack(alignment: .leading, spacing: 0) {
          HStack(spacing: 4) {
            layerFilterChip(title: L10n.t("knowledgeWorkspace.filterAll"), value: nil)
            layerFilterChip(title: L10n.t("knowledgeWorkspace.filterKnowledge"), value: "knowledge")
            layerFilterChip(title: L10n.t("knowledgeWorkspace.filterMemory"), value: "memory")
            if promotedMatchCount > 0 || promotedOnly {
              Button(
                promotedMatchCount > 0
                  ? L10n.t("knowledgeWorkspace.filterPromotedCount", "\(promotedMatchCount)")
                  : L10n.t("knowledgeWorkspace.filterPromoted")
              ) { promotedOnly.toggle() }
              .buttonStyle(promotedOnly ? .forgeSecondary(size: .sm) : .forgeGhost)
              .accessibilityIdentifier("knowledge.filter.promotedOnly")
            }
            if model.repoId != nil {
              Button(L10n.t("knowledgeWorkspace.currentProjectOnly")) {
                knowledgeStore.currentProjectOnly.toggle()
              }
              .buttonStyle(knowledgeStore.currentProjectOnly ? .forgeSecondary(size: .sm) : .forgeGhost)
            }
            Spacer(minLength: 0)
          }
          .padding(.horizontal, 24)
          .padding(.vertical, 8)

          tagFilterStrip(tags: tags)

          Rectangle()
            .fill(theme.strokes.hairline.color.opacity(0.6))
            .frame(height: 0.5)

          MemoryOverviewCard(
            overview: knowledgeStore.overview,
            loading: knowledgeStore.overviewLoading,
            expanded: $knowledgeStore.overviewExpanded,
            onRefresh: { refreshMemoryOverview() },
            onSelectSourceMemory: { memoryId in
              withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                selectedTag = nil
                selectedMemoryId = memoryId
              }
            }
          )

          if visibleItems.isEmpty && knowledgeStore.loading {
            HStack(spacing: 8) {
              ProgressView().controlSize(.small)
              Text(L10n.t("knowledgeWorkspace.loading"))
                .font(.system(size: 13))
                .foregroundStyle(theme.ink.tertiary.color)
              Spacer()
            }
            .padding(.horizontal, 36)
            .padding(.top, 16)
            Spacer()
          } else if visibleItems.isEmpty {
            emptyStateView
          } else {
            if let err = knowledgeError, !err.isEmpty {
              HStack(spacing: 8) {
                ForgeIcon(systemName: "exclamationmark.triangle", size: 11.5)
                  .foregroundStyle(theme.semantic.decision.color)
                Text(err)
                  .font(.system(size: 11.5)).foregroundStyle(theme.ink.secondary.color).lineLimit(2)
                Spacer()
                Button(L10n.t("botComposerRouting.close")) { knowledgeError = nil }.buttonStyle(.forgeGhost)
              }
              .padding(.horizontal, 24)
              .padding(.vertical, 8)
              .background(theme.surfaces.canvasRecessed.color)
            }

            HStack(spacing: 0) {
              ForgeScrollView {
                LazyVStack(spacing: 6) {
                  ForEach(visibleItems, id: \.memory.id) { item in
                    let pCount = (promotedMap[item.memory.id.lowercased()] ?? []).count
                    knowledgeListCard(item, isSelected: selectedId == item.memory.id, promotedCount: pCount)
                  }
                  if knowledgeStore.result?.hasMore == true && selectedTag == nil {
                    Button(
                      knowledgeStore.loadingMore
                        ? L10n.t("knowledgeWorkspace.loadingMore")
                        : L10n.t("knowledgeWorkspace.loadMore")
                    ) {
                      Task {
                        await knowledgeStore.loadMoreKnowledge(
                          repoId: model.repoId, checkoutId: model.checkoutId,
                          onError: { message in knowledgeError = message }
                        )
                      }
                    }
                    .buttonStyle(.forgeSecondary(size: .sm))
                    .disabled(knowledgeStore.loadingMore)
                    .padding(.vertical, 10)
                  }
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 10)
              }
              .frame(minWidth: 250, idealWidth: 320, maxWidth: 400)

              Rectangle().fill(theme.strokes.hairline.color.opacity(0.6)).frame(width: 0.5)

              if let detail = selectedItem {
                KnowledgeWorkspaceDetailPane(
                  model: model,
                  detail: detail,
                  allItems: allItems,
                  layerLabel: localizedLayerLabel(detail.layer),
                  scopeLabel: localizedScopeLabel(detail.memory.scope.kind),
                  selectedTag: $selectedTag,
                  selectedMemoryId: $selectedMemoryId,
                  copiedMemoryId: $copiedMemoryId,
                  markingStaleId: $markingStaleId,
                  markedStaleId: $markedStaleId,
                  onUseInBot: onUseInBot,
                  onReviseInBot: onReviseInBot,
                  promotedWorkflows: promotedMap[detail.memory.id.lowercased()] ?? [],
                  onRunWorkflow: { workflow in runningWorkflowPrefill = [:]; runningWorkflow = workflow },
                  onPromoteToWorkflow: { memory in
                    promotingDraft = .fromKnowledgeMemory(memory)
                  },
                  onMarkStale: { target in markMemoryStale(target) }
                )
              }
            }
          }
        }
      }
    )
    .onReceive(
      Publishers.Merge(
        model.$repoId.dropFirst().map { _ in () },
        model.$selectedProjectId.dropFirst().map { _ in () }
      ).receive(on: RunLoop.main)
    ) { _ in
      selectedMemoryId = nil
      selectedTag = nil
      promotedOnly = false
      knowledgeError = nil
      if model.repoId == nil { knowledgeStore.currentProjectOnly = false }
      knowledgeStore.invalidateOverviewRequests()
      workspaceScopeRevision &+= 1
    }
    .task(
      id: KnowledgeReloadKey(
        query: knowledgeStore.query, scopeRevision: workspaceScopeRevision,
        layerFilter: knowledgeStore.layerFilter, currentProjectOnly: knowledgeStore.currentProjectOnly,
        collapseDerived: knowledgeStore.collapseDerived
      )
    ) {
      let forceOverview = forceNextOverviewRefresh
      forceNextOverviewRefresh = false
      let trimmed = knowledgeStore.query.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty && knowledgeStore.result == nil {
        await runKnowledgeSearch(forceOverviewRefresh: forceOverview)
        return
      }
      try? await Task.sleep(for: .milliseconds(100))
      guard !Task.isCancelled else { return }
      await runKnowledgeSearch(forceOverviewRefresh: forceOverview)
    }
    .sheet(isPresented: $addSheetShown) {
      RecordKnowledgeSheet(
        repoId: model.repoId, checkoutId: model.checkoutId,
        onDismiss: { addSheetShown = false },
        onSaved: {
          addSheetShown = false
          forceNextOverviewRefresh = true
          workspaceScopeRevision &+= 1
        }
      )
    }
    .sheet(item: $promotingDraft) { draft in
      WorkflowPromotionSheet(
        model: model,
        draft: draft,
        onPromoteInBot: { prompt in
          promotingDraft = nil
          routeToBot(prompt)
        },
        onOpenExistingCanvas: { wfId in
          promotingDraft = nil
          ForgeWindowRouter.shared.openWorkflowCanvas(workflowId: wfId)
        }
      )
    }
    .sheet(item: $runningWorkflow) { wf in
      WorkflowRunSheet.forWorkspace(
        workflow: wf, model: model, initialDraftValues: runningWorkflowPrefill,
        availableWorkflowIds: Set(governanceStore.workflowCatalog.map { $0.workflowId.lowercased() }),
        onDismiss: { runningWorkflow = nil }, onContinueInBot: routeToBot,
        onOpenFollowUpWorkflow: { targetId, prefill in
          guard let target = governanceStore.workflowCatalog.first(where: { $0.workflowId.caseInsensitiveCompare(targetId) == .orderedSame }) else { return }
          runningWorkflow = nil
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { runningWorkflowPrefill = prefill; runningWorkflow = target }
        }
      )
    }
    .task(id: model.selectedProjectId) {
      if governanceStore.workflowCatalog.isEmpty && !governanceStore.loading {
        await governanceStore.loadWorkflowGovernance(projectId: model.selectedProjectId)
      }
    }
    .onAppear { applyPendingKnowledgeDeepLink() }
    .onChange(of: navigationStore.pendingKnowledgeMemoryId) { _ in applyPendingKnowledgeDeepLink() }
  }

  private var emptyStateView: some View {
    let trimmedQuery = knowledgeStore.query.trimmingCharacters(in: .whitespacesAndNewlines)
    let hasActiveFilter =
      !trimmedQuery.isEmpty || knowledgeStore.layerFilter != nil
      || knowledgeStore.currentProjectOnly || selectedTag != nil || promotedOnly
    return VStack(spacing: 12) {
      if let err = knowledgeError, !err.isEmpty {
        ForgeIcon(systemName: "exclamationmark.triangle", size: 22).foregroundStyle(theme.semantic.decision.color)
        Text(L10n.t("knowledgeWorkspace.loadFailed", "\(ForgeBridgeErrorLocalizer.presentableNotice(err).message)"))
          .font(.system(size: 13)).foregroundStyle(theme.semantic.decision.color).multilineTextAlignment(.center).lineLimit(3)
        Button(L10n.t("task.action.retry")) { Task { await runKnowledgeSearch() } }.buttonStyle(.forgeSecondary)
      } else if hasActiveFilter {
        ForgeIcon(systemName: "magnifyingglass", size: 22).foregroundStyle(theme.ink.tertiary.color)
        Text(selectedTag.map { L10n.t("knowledgeWorkspace.tagFilteredEmpty", $0) } ?? L10n.t("knowledgeWorkspace.noMatches"))
          .font(.system(size: 13.5, weight: .medium)).foregroundStyle(theme.ink.secondary.color)
        HStack(spacing: 8) {
          if !trimmedQuery.isEmpty {
            Button(L10n.t("common.clearSearch")) {
              knowledgeStore.query = ""
              Task { await runKnowledgeSearch() }
            }.buttonStyle(.forgeSecondary)
          }
          if knowledgeStore.layerFilter != nil || knowledgeStore.currentProjectOnly || selectedTag != nil || promotedOnly {
            Button(L10n.t("knowledgeWorkspace.clearFilters")) {
              knowledgeStore.layerFilter = nil
              knowledgeStore.currentProjectOnly = false
              selectedTag = nil
              promotedOnly = false
            }.buttonStyle(.forgeSecondary)
          }
        }
      } else {
        ForgeIcon(systemName: "book.closed", size: 24).foregroundStyle(theme.ink.tertiary.color)
        Text(L10n.t("knowledgeWorkspace.emptyTitle")).font(.system(size: 14, weight: .medium)).foregroundStyle(theme.ink.primary.color)
        Text(L10n.t("knowledgeWorkspace.emptyDescription")).font(.system(size: 12.5)).foregroundStyle(theme.ink.tertiary.color)
          .multilineTextAlignment(.center).frame(maxWidth: 380)
        Button(L10n.t("knowledgeWorkspace.addKnowledge")) { addSheetShown = true }.buttonStyle(.forgePrimary(size: .sm)).padding(.top, 2)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .padding(32)
  }
}
