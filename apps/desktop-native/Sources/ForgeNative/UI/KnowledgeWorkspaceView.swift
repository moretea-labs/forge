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

/// Craft-inspired spatial Memory Canvas backed by canonical Cognitive memory store.
/// Floating memory cards on the left + warm editorial reading canvas on the right.
struct KnowledgeWorkspaceView: View {
  let model: NativeWorkspace
  @ObservedObject private var knowledgeStore: KnowledgeWorkspaceStore
  @Binding var sidebarCollapsed: Bool
  let onUseInBot: (KnowledgeMemoryDetail) -> Void

  init(
    model: NativeWorkspace,
    sidebarCollapsed: Binding<Bool>,
    onUseInBot: @escaping (KnowledgeMemoryDetail) -> Void
  ) {
    self.model = model
    self._knowledgeStore = ObservedObject(wrappedValue: model.knowledgeStore)
    self._sidebarCollapsed = sidebarCollapsed
    self.onUseInBot = onUseInBot
  }

  @State private var selectedMemoryId: String?
  @State private var copiedMemoryId: String?
  @State private var markingStaleId: String?
  @State private var markedStaleId: String?
  @State private var knowledgeError: String?
  @State private var workspaceScopeRevision: UInt64 = 0
  @State private var addSheetShown = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private func localizedScopeLabel(_ kind: String) -> String {
    switch kind.lowercased() {
    case "project": return L10n.t("sidebar.projects")
    case "workspace": return L10n.t("knowledgeWorkspace.global")
    case "requirement": return L10n.t("nav.requirements")
    case "global", "controller": return L10n.t("knowledgeWorkspace.global")
    case "unknown", "": return L10n.t("knowledgeWorkspace.unknownOwner")
    default: return kind
    }
  }

  private func localizedLayerLabel(_ layer: String?) -> String? {
    switch layer?.lowercased() {
    case "knowledge": return L10n.t("knowledgeWorkspace.layerKnowledge")
    case "memory": return L10n.t("knowledgeWorkspace.layerMemory")
    default: return nil
    }
  }

  private func resolveSelectedItem(in items: [KnowledgeItemDetail]) -> KnowledgeItemDetail? {
    if let selectedMemoryId, let match = items.first(where: { $0.memory.id == selectedMemoryId }) {
      return match
    }
    return items.first
  }

  private func countBadgeText(items: [KnowledgeItemDetail]) -> String? {
    guard !items.isEmpty else { return nil }
    let total = knowledgeStore.result?.totalCount ?? items.count
    if knowledgeStore.result?.hasMore == true && total > items.count {
      return "\(items.count) / \(total)"
    }
    return "\(total)"
  }

  private func runKnowledgeSearch() async {
    let targetRepoId = model.repoId
    let targetCheckoutId = model.checkoutId
    let contextGeneration = model.projectContextGeneration
    await knowledgeStore.searchKnowledge(
      repoId: targetRepoId,
      checkoutId: targetCheckoutId,
      isCurrent: { generation, targetQuery in
        model.knowledgeSearchRequestIsCurrent(
          generation,
          repoId: targetRepoId,
          checkoutId: targetCheckoutId,
          query: targetQuery,
          contextGeneration: contextGeneration
        )
      },
      onError: { message in
        knowledgeError = message
      }
    )
    if knowledgeStore.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      await knowledgeStore.loadMemoryOverview(
        repoId: targetRepoId,
        checkoutId: targetCheckoutId
      )
    }
  }

  private func layerFilterChip(title: String, value: String?) -> some View {
    let active = knowledgeStore.layerFilter == value
    return Button(title) {
      knowledgeStore.layerFilter = value
    }
    .buttonStyle(active ? .forgePrimary(size: .sm) : .forgeGhost)
  }

  var body: some View {
    let items = knowledgeStore.result?.items ?? []
    let selectedItem = resolveSelectedItem(in: items)
    let selectedId = selectedItem?.memory.id
    let badgeText = countBadgeText(items: items)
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
          .frame(width: 200)
          .onSubmit { Task { await runKnowledgeSearch() } }
          Button(L10n.t("knowledgeWorkspace.addKnowledge")) {
            addSheetShown = true
          }
          .buttonStyle(.forgePrimary(size: .sm))
          .help(L10n.t("knowledgeWorkspace.addKnowledge"))
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: L10n.t("knowledgeWorkspace.refresh"),
            isLoading: knowledgeStore.loading
          ) {
            Task { await runKnowledgeSearch() }
          }
        }
      },
      content: {
        VStack(alignment: .leading, spacing: 0) {
          HStack(spacing: 4) {
            layerFilterChip(title: L10n.t("knowledgeWorkspace.filterAll"), value: nil)
            layerFilterChip(title: L10n.t("knowledgeWorkspace.filterKnowledge"), value: "knowledge")
            layerFilterChip(title: L10n.t("knowledgeWorkspace.filterMemory"), value: "memory")
            if model.repoId != nil {
              Button(L10n.t("knowledgeWorkspace.currentProjectOnly")) {
                knowledgeStore.currentProjectOnly.toggle()
              }
              .buttonStyle(
                knowledgeStore.currentProjectOnly
                  ? .forgeSecondary(size: .sm)
                  : .forgeGhost
              )
            }
            Spacer(minLength: 0)
          }
          .padding(.horizontal, 24)
          .padding(.vertical, 8)

          Rectangle()
            .fill(theme.strokes.hairline.color.opacity(0.6))
            .frame(height: 0.5)

          MemoryOverviewCard(
            overview: knowledgeStore.overview,
            loading: knowledgeStore.overviewLoading,
            expanded: $knowledgeStore.overviewExpanded,
            onRefresh: {
              Task {
                await knowledgeStore.loadMemoryOverview(
                  repoId: model.repoId,
                  checkoutId: model.checkoutId,
                  forceRefresh: true
                )
              }
            },
            onSelectSourceMemory: { memoryId in
              withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                selectedMemoryId = memoryId
              }
            }
          )

          if items.isEmpty && knowledgeStore.loading {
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
          } else if items.isEmpty {
            let trimmedQuery = knowledgeStore.query.trimmingCharacters(in: .whitespacesAndNewlines)
            let hasActiveFilter = !trimmedQuery.isEmpty || knowledgeStore.layerFilter != nil || knowledgeStore.currentProjectOnly
            VStack(spacing: 12) {
              if let err = knowledgeError, !err.isEmpty {
                ForgeIcon(systemName: "exclamationmark.triangle", size: 22)
                  .foregroundStyle(theme.semantic.decision.color)
                Text(L10n.t("knowledgeWorkspace.loadFailed", "\(err)"))
                  .font(.system(size: 13))
                  .foregroundStyle(theme.semantic.decision.color)
                  .multilineTextAlignment(.center)
                  .lineLimit(3)
                Button(L10n.t("task.action.retry")) {
                  Task { await runKnowledgeSearch() }
                }
                .buttonStyle(.forgeSecondary)
              } else if hasActiveFilter {
                ForgeIcon(systemName: "magnifyingglass", size: 22)
                  .foregroundStyle(theme.ink.tertiary.color)
                Text(L10n.t("knowledgeWorkspace.noMatches"))
                  .font(.system(size: 13.5, weight: .medium))
                  .foregroundStyle(theme.ink.secondary.color)
                HStack(spacing: 8) {
                  if !trimmedQuery.isEmpty {
                    Button(L10n.t("common.clearSearch")) {
                      knowledgeStore.query = ""
                      Task { await runKnowledgeSearch() }
                    }
                    .buttonStyle(.forgeSecondary)
                  }
                  if knowledgeStore.layerFilter != nil || knowledgeStore.currentProjectOnly {
                    Button(L10n.t("knowledgeWorkspace.clearFilters")) {
                      knowledgeStore.layerFilter = nil
                      knowledgeStore.currentProjectOnly = false
                    }
                    .buttonStyle(.forgeSecondary)
                  }
                }
              } else {
                ForgeIcon(systemName: "book.closed", size: 24)
                  .foregroundStyle(theme.ink.tertiary.color)
                Text(L10n.t("knowledgeWorkspace.emptyTitle"))
                  .font(.system(size: 14, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                Text(L10n.t("knowledgeWorkspace.emptyDescription"))
                  .font(.system(size: 12.5))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .multilineTextAlignment(.center)
                  .frame(maxWidth: 380)
                Button(L10n.t("knowledgeWorkspace.addKnowledge")) {
                  addSheetShown = true
                }
                .buttonStyle(.forgePrimary(size: .sm))
                .padding(.top, 2)
              }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(32)
          } else {
            if let err = knowledgeError, !err.isEmpty {
              HStack(spacing: 8) {
                ForgeIcon(systemName: "exclamationmark.triangle", size: 11.5)
                  .foregroundStyle(theme.semantic.decision.color)
                Text(err)
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.secondary.color)
                  .lineLimit(2)
                Spacer()
                Button(L10n.t("botComposerRouting.close")) { knowledgeError = nil }
                  .buttonStyle(.forgeGhost)
              }
              .padding(.horizontal, 24)
              .padding(.vertical, 8)
              .background(theme.surfaces.canvasRecessed.color)
            }

            HStack(spacing: 0) {
              ForgeScrollView {
                LazyVStack(spacing: 4) {
                  ForEach(items, id: \.memory.id) { item in
                    let isSelected = selectedId == item.memory.id
                    Button {
                      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                        selectedMemoryId = item.memory.id
                      }
                    } label: {
                      VStack(alignment: .leading, spacing: 5) {
                        Text(item.memory.canonicalText)
                          .font(.system(size: 12.5, weight: isSelected ? .semibold : .regular))
                          .lineSpacing(2)
                          .foregroundStyle(theme.ink.primary.color)
                          .lineLimit(2)
                          .multilineTextAlignment(.leading)

                        HStack(spacing: 6) {
                          if let layerText = localizedLayerLabel(item.layer) {
                            Text(layerText)
                              .font(.system(size: 10.5, weight: .medium))
                              .foregroundStyle(theme.ink.secondary.color)
                            Text("·")
                              .font(.system(size: 10.5))
                              .foregroundStyle(theme.ink.tertiary.color)
                          }
                          Text(localizedScopeLabel(item.memory.scope.kind))
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(theme.ink.tertiary.color)
                          if let derivedCount = item.derivedCount, derivedCount > 0 {
                            Text("· \(L10n.t("knowledgeWorkspace.distilledFromCount", "\(derivedCount)"))")
                              .font(.system(size: 10.5))
                              .foregroundStyle(theme.ink.tertiary.color)
                              .lineLimit(1)
                          } else if let firstConcept = item.memory.concepts.first {
                            Text("· \(firstConcept)")
                              .font(.system(size: 10.5))
                              .foregroundStyle(theme.ink.tertiary.color)
                              .lineLimit(1)
                          }
                          Spacer()
                        }
                      }
                      .padding(.horizontal, 14)
                      .padding(.vertical, 10)
                      .frame(maxWidth: .infinity, alignment: .leading)
                      .background(
                        isSelected ? theme.surfaces.controlSecondary.color : .clear,
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                      )
                      .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .buttonStyle(.plain)
                  }

                  if knowledgeStore.result?.hasMore == true {
                    Button(
                      knowledgeStore.loadingMore
                        ? L10n.t("knowledgeWorkspace.loadingMore")
                        : L10n.t("knowledgeWorkspace.loadMore")
                    ) {
                      Task {
                        await knowledgeStore.loadMoreKnowledge(
                          repoId: model.repoId,
                          checkoutId: model.checkoutId,
                          onError: { message in knowledgeError = message }
                        )
                      }
                    }
                    .buttonStyle(.forgeSecondary(size: .sm))
                    .disabled(knowledgeStore.loadingMore)
                    .padding(.vertical, 10)
                  }
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 8)
              }
              .frame(minWidth: 220, idealWidth: 300, maxWidth: 380)

              Rectangle()
                .fill(theme.strokes.hairline.color.opacity(0.6))
                .frame(width: 0.5)

              if let detail = selectedItem {
                ForgeScrollView {
                  VStack(alignment: .leading, spacing: 18) {
                    HStack(spacing: 8) {
                      if let layerText = localizedLayerLabel(detail.layer) {
                        ForgeMetaBadge(text: layerText, tone: .neutral)
                      }
                      ForgeMetaBadge(
                        text: localizedScopeLabel(detail.memory.scope.kind),
                        tone: .neutral
                      )
                      if let derivedCount = detail.derivedCount, derivedCount > 0 {
                        ForgeMetaBadge(
                          text: L10n.t("knowledgeWorkspace.distilledFromCount", "\(derivedCount)"),
                          tone: .neutral
                        )
                      }
                      if let recorded = detail.memory.provenance?.recordedAt, !recorded.isEmpty {
                        Text(String(recorded.prefix(10)))
                          .font(.system(size: 11, design: .monospaced))
                          .foregroundStyle(theme.ink.tertiary.color)
                      }
                      Spacer()
                    }

                    ForgeContentRenderView(
                      text: detail.memory.canonicalText,
                      style: .from(theme, compact: false),
                      componentResolver: { componentId in
                        model.extensionHost.resolveActiveComponent(id: componentId)
                      },
                      onComponentAction: { action, payload in
                        model.handleExtensionAction(action: action, payload: payload)
                      },
                      onComponentInvoke: { action, payload in
                        try await model.invokeExtensionHostBridge(
                          actionName: action, params: payload)
                      }
                    )

                    if !detail.memory.concepts.isEmpty {
                      LazyVGrid(
                        columns: [
                          GridItem(.adaptive(minimum: 84), spacing: 6, alignment: .leading)
                        ],
                        alignment: .leading,
                        spacing: 6
                      ) {
                        ForEach(detail.memory.concepts.prefix(6), id: \.self) { concept in
                          ForgeMetaBadge(text: concept, tone: .neutral)
                        }
                      }
                    }

                    if let relations = detail.relations, !relations.isEmpty {
                      VStack(alignment: .leading, spacing: 6) {
                        Text(L10n.t("knowledgeWorkspace.relatedMemories"))
                          .font(.system(size: 11.5, weight: .medium))
                          .foregroundStyle(theme.ink.secondary.color)
                        ForEach(relations.prefix(5)) { rel in
                          let targetId = rel.fromId == detail.memory.id ? rel.toId : rel.fromId
                          let linkedItem = items.first(where: { $0.memory.id == targetId })
                          Button {
                            if linkedItem != nil {
                              selectedMemoryId = targetId
                            }
                          } label: {
                            HStack(spacing: 6) {
                              Text(rel.relation)
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(theme.ink.tertiary.color)
                              Text(linkedItem?.memory.canonicalText ?? targetId)
                                .font(.system(size: 11.5))
                                .foregroundStyle(theme.ink.secondary.color)
                                .lineLimit(1)
                              Spacer()
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(
                              theme.surfaces.canvasRecessed.color,
                              in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                            )
                          }
                          .buttonStyle(.plain)
                          .disabled(linkedItem == nil)
                        }
                      }
                    }

                    HStack(spacing: 8) {
                      Button(L10n.t("knowledgeWorkspace.citeInChat")) {
                        onUseInBot(detail.memory)
                      }
                      .buttonStyle(.forgePrimary)

                      Button(
                        copiedMemoryId == detail.memory.id
                          ? L10n.t("extension.renderer.copiedCheckmark")
                          : L10n.t("agentMessageRow.copy")
                      ) {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(
                          detail.memory.canonicalText, forType: .string)
                        copiedMemoryId = detail.memory.id
                        Task {
                          try? await Task.sleep(for: .seconds(1.5))
                          if copiedMemoryId == detail.memory.id { copiedMemoryId = nil }
                        }
                      }
                      .buttonStyle(.forgeSecondary)

                      Button(
                        markingStaleId == detail.memory.id
                          ? L10n.t("knowledgeWorkspace.marking")
                          : (markedStaleId == detail.memory.id
                            ? L10n.t("knowledgeWorkspace.markedOutdated")
                            : L10n.t("knowledgeWorkspace.reportOutdated"))
                      ) {
                        markingStaleId = detail.memory.id
                        knowledgeError = nil
                        Task {
                          let outcome = await knowledgeStore.markKnowledgeStale(
                            detail,
                            repoId: model.repoId,
                            checkoutId: model.checkoutId,
                            refresh: {
                              await runKnowledgeSearch()
                            }
                          )
                          markingStaleId = nil
                          if outcome.ok {
                            markedStaleId = detail.memory.id
                            try? await Task.sleep(for: .seconds(2))
                            if markedStaleId == detail.memory.id { markedStaleId = nil }
                          } else if let err = outcome.errorMessage, !err.isEmpty {
                            knowledgeError = err
                          }
                        }
                      }
                      .buttonStyle(.forgeGhost)
                      .disabled(
                        markingStaleId == detail.memory.id || detail.memory.scope.id.isEmpty)

                      Spacer()
                    }
                    .padding(.top, 4)
                  }
                  .padding(.horizontal, 28)
                  .padding(.vertical, 18)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
              }
            }
          }
        }
      }
    )
    .onReceive(
      Publishers.Merge(model.$repoId.dropFirst().map { _ in () }, model.$selectedProjectId.dropFirst().map { _ in () }).receive(on: RunLoop.main)
    ) { _ in
      selectedMemoryId = nil
      knowledgeError = nil
      if model.repoId == nil { knowledgeStore.currentProjectOnly = false }
      workspaceScopeRevision &+= 1
    }
    .task(id: KnowledgeReloadKey(query: knowledgeStore.query, scopeRevision: workspaceScopeRevision, layerFilter: knowledgeStore.layerFilter, currentProjectOnly: knowledgeStore.currentProjectOnly, collapseDerived: knowledgeStore.collapseDerived)) {
      let trimmed = knowledgeStore.query.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty && knowledgeStore.result == nil {
        if !knowledgeStore.loading { await runKnowledgeSearch() }
        return
      }
      try? await Task.sleep(for: .milliseconds(100))
      guard !Task.isCancelled else { return }
      await runKnowledgeSearch()
    }
    .sheet(isPresented: $addSheetShown) {
      RecordKnowledgeSheet(repoId: model.repoId, checkoutId: model.checkoutId, onDismiss: { addSheetShown = false }, onSaved: { addSheetShown = false; workspaceScopeRevision &+= 1 })
    }
  }
}
