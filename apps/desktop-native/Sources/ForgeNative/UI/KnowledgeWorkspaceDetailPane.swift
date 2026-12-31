import AppKit
import ForgeExtensionHost
import SwiftUI

/// Right-hand editorial detail pane and helper utilities for `KnowledgeWorkspaceView`.
struct KnowledgeWorkspaceDetailPane: View {
  let model: NativeWorkspace
  let detail: KnowledgeItemDetail
  let allItems: [KnowledgeItemDetail]
  let layerLabel: String?
  let scopeLabel: String
  @Binding var selectedTag: String?
  @Binding var selectedMemoryId: String?
  @Binding var copiedMemoryId: String?
  @Binding var markingStaleId: String?
  @Binding var markedStaleId: String?
  let onUseInBot: (KnowledgeMemoryDetail) -> Void
  let onReviseInBot: ((String) -> Void)?
  var promotedWorkflows: [WorkflowCatalogItem] = []
  var onRunWorkflow: ((WorkflowCatalogItem) -> Void)? = nil
  var onPromoteToWorkflow: ((KnowledgeMemoryDetail) -> Void)? = nil
  let onMarkStale: (KnowledgeItemDetail) -> Void

  @State private var showAllConcepts = false
  @State private var showAllRelations = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private static let collapsedConceptLimit = 8
  private static let collapsedRelationLimit = 5

  static func promotedWorkflowBadge(count: Int, theme: ForgeTheme) -> some View {
    HStack(spacing: 3) {
      ForgeIcon(.sparkles, size: 9)
      Text(
        count > 1
          ? L10n.t("knowledgeWorkspace.promotedBadgeCount", "\(count)")
          : L10n.t("knowledgeWorkspace.promotedBadge")
      )
    }
    .font(.system(size: 10, weight: .medium))
    .foregroundStyle(theme.semantic.accent.color)
    .padding(.horizontal, 5.5)
    .padding(.vertical, 1.5)
    .background(theme.semantic.accent.color.opacity(0.11), in: Capsule())
    .lineLimit(1)
  }

  /// Indexes catalog workflows by lowercased `originMemoryId`, deduplicating by `workflowId`.
  static func promotedWorkflowsByMemoryId(
    from catalog: [WorkflowCatalogItem]
  ) -> [String: [WorkflowCatalogItem]] {
    WorkflowMemoryPromotionLookup.promotedWorkflowsByMemoryId(from: catalog)
  }

  private var resolvedPromotedWorkflows: [WorkflowCatalogItem] {
    if !promotedWorkflows.isEmpty { return promotedWorkflows }
    let map = Self.promotedWorkflowsByMemoryId(from: model.workflowCatalog)
    return map[detail.memory.id.lowercased()] ?? []
  }

  var body: some View {
    let split = KnowledgeWorkspaceView.splitHeadlineAndBody(detail.memory.canonicalText)
    ForgeScrollView {
      VStack(alignment: .leading, spacing: 16) {
        Text(split.headline)
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .textSelection(.enabled)

        HStack(spacing: 8) {
          if let layerLabel {
            ForgeMetaBadge(
              text: layerLabel,
              tone: detail.layer?.lowercased() == "knowledge" ? .accent : .neutral
            )
          }
          ForgeMetaBadge(text: scopeLabel, tone: .neutral)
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
          text: (!split.preview.isEmpty && split.preview != detail.memory.canonicalText && !detail.memory.canonicalText.contains("\n"))
            ? split.preview
            : detail.memory.canonicalText,
          style: .from(theme, compact: false),
          componentResolver: { componentId in
            model.extensionHost.resolveActiveComponent(id: componentId)
          },
          onComponentAction: { action, payload in
            model.handleExtensionAction(action: action, payload: payload)
          },
          onComponentInvoke: { action, payload in
            try await model.invokeExtensionHostBridge(actionName: action, params: payload)
          }
        )

        if !detail.memory.concepts.isEmpty {
          let visibleConcepts =
            showAllConcepts
            ? detail.memory.concepts
            : Array(detail.memory.concepts.prefix(Self.collapsedConceptLimit))
          VStack(alignment: .leading, spacing: 6) {
            ForgeFlowLayout(alignment: .leading, spacing: 6) {
              ForEach(visibleConcepts, id: \.self) { concept in
                let isActive = selectedTag?.caseInsensitiveCompare(concept) == .orderedSame
                Button {
                  withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                    selectedTag = isActive ? nil : concept
                  }
                } label: {
                  Text("#\(concept)")
                    .font(.system(size: 11, weight: isActive ? .semibold : .medium))
                    .foregroundStyle(
                      isActive
                        ? theme.semantic.primaryButtonForeground.color
                        : theme.ink.secondary.color
                    )
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(
                      isActive
                        ? theme.semantic.accent.color
                        : theme.surfaces.controlSecondary.color,
                      in: Capsule()
                    )
                }
                .buttonStyle(.plain)
              }
            }
            if detail.memory.concepts.count > Self.collapsedConceptLimit {
              expandToggleButton(
                isExpanded: showAllConcepts,
                totalCount: detail.memory.concepts.count
              ) {
                withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                  showAllConcepts.toggle()
                }
              }
            }
          }
        }

        if let relations = detail.relations, !relations.isEmpty {
          let visibleRelations =
            showAllRelations
            ? relations
            : Array(relations.prefix(Self.collapsedRelationLimit))
          VStack(alignment: .leading, spacing: 6) {
            Text(L10n.t("knowledgeWorkspace.relatedMemories"))
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            ForEach(visibleRelations) { rel in
              let targetId = rel.fromId == detail.memory.id ? rel.toId : rel.fromId
              let linkedItem = allItems.first(where: { $0.memory.id == targetId })
              let displayLabel: String = {
                if let text = linkedItem?.memory.canonicalText { return text }
                let short = targetId.count > 12 ? String(targetId.suffix(8)) : targetId
                return L10n.t("knowledgeWorkspace.relatedMemoryRef", short)
              }()
              Button {
                selectedTag = nil
                if linkedItem != nil {
                  selectedMemoryId = targetId
                } else {
                  ForgeWindowRouter.shared.openKnowledgeMemory(targetId)
                }
              } label: {
                HStack(spacing: 6) {
                  Text(rel.relation)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                  Text(displayLabel)
                    .font(.system(size: 11.5))
                    .foregroundStyle(theme.ink.secondary.color)
                    .lineLimit(1)
                  Spacer()
                  ForgeIcon(.chevronRight, size: 10)
                    .foregroundStyle(theme.ink.tertiary.color)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(
                  theme.surfaces.canvasRecessed.color,
                  in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
              }
              .buttonStyle(.plain)
            }
            if relations.count > Self.collapsedRelationLimit {
              expandToggleButton(
                isExpanded: showAllRelations,
                totalCount: relations.count
              ) {
                withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                  showAllRelations.toggle()
                }
              }
            }
          }
        }

        if !resolvedPromotedWorkflows.isEmpty {
          VStack(alignment: .leading, spacing: 6) {
            Text(L10n.t("knowledgeWorkspace.promotedWorkflows"))
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            ForgeFlowLayout(alignment: .leading, spacing: 6) {
              ForEach(resolvedPromotedWorkflows) { workflow in
                HStack(spacing: 0) {
                  Button {
                    ForgeWindowRouter.shared.openWorkflowCanvas(workflowId: workflow.workflowId)
                  } label: {
                    HStack(spacing: 5) {
                      ForgeIcon(.sparkles, size: 10.5)
                        .foregroundStyle(theme.semantic.accent.color)
                      Text(workflow.title ?? workflow.workflowId)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(theme.ink.primary.color)
                      Text(workflow.workflowId)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                    .padding(.leading, 9)
                    .padding(.trailing, onRunWorkflow == nil ? 9 : 6)
                    .padding(.vertical, 5)
                  }
                  .buttonStyle(.plain)
                  .help(L10n.t("workflow.promotion.openExistingCanvas"))
                  .accessibilityIdentifier("knowledge.detail.promotedWorkflow.\(workflow.workflowId)")

                  if let onRunWorkflow {
                    Rectangle()
                      .fill(theme.semantic.accent.color.opacity(0.22))
                      .frame(width: 0.6, height: 14)
                    Button {
                      onRunWorkflow(workflow)
                    } label: {
                      ForgeIcon(.play, size: 10)
                        .foregroundStyle(theme.semantic.accent.color)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 5)
                    }
                    .buttonStyle(.plain)
                    .help(L10n.t("knowledgeWorkspace.runWorkflow"))
                    .accessibilityLabel(L10n.t("knowledgeWorkspace.runWorkflow"))
                    .accessibilityIdentifier("knowledge.detail.runPromotedWorkflow.\(workflow.workflowId)")
                  }
                }
                .background(
                  theme.surfaces.canvasRecessed.color,
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
                .overlay(
                  RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .strokeBorder(theme.semantic.accent.color.opacity(0.28), lineWidth: 0.6)
                )
              }
            }
          }
        }

        HStack(spacing: 8) {
          Button(L10n.t("knowledgeWorkspace.citeInChat")) {
            onUseInBot(detail.memory)
          }
          .buttonStyle(.forgePrimary)

          if let onReviseInBot {
            Button(L10n.t("knowledgeWorkspace.reviseWithBot")) {
              onReviseInBot(
                L10n.t("knowledgeWorkspace.revisePrompt", detail.memory.canonicalText)
              )
            }
            .buttonStyle(.forgeSecondary)
          }

          if let onPromoteToWorkflow {
            Button {
              onPromoteToWorkflow(detail.memory)
            } label: {
              HStack(spacing: 4) {
                ForgeIcon(.sparkles, size: 11)
                Text(L10n.t("knowledgeWorkspace.promoteToWorkflow"))
              }
            }
            .buttonStyle(.forgeSecondary)
            .help(L10n.t("knowledgeWorkspace.promoteToWorkflowHelp"))
            .accessibilityIdentifier("knowledge.detail.promoteToWorkflow")
          }

          Button(
            copiedMemoryId == detail.memory.id
              ? L10n.t("extension.renderer.copiedCheckmark")
              : L10n.t("agentMessageRow.copy")
          ) {
            copyMemoryToPasteboard()
          }
          .buttonStyle(.forgeSecondary)

          Button(
            markingStaleId == detail.memory.id
              ? L10n.t("knowledgeWorkspace.marking")
              : (markedStaleId == detail.memory.id
                ? L10n.t("knowledgeWorkspace.markedOutdated")
                : L10n.t("knowledgeWorkspace.reportOutdated"))
          ) {
            onMarkStale(detail)
          }
          .buttonStyle(.forgeGhost)
          .disabled(markingStaleId == detail.memory.id || detail.memory.scope.id.isEmpty)

          Spacer()
        }
        .padding(.top, 4)
      }
      .padding(.horizontal, 28)
      .padding(.vertical, 18)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .onChange(of: detail.memory.id) { _ in
      showAllConcepts = false
      showAllRelations = false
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
            ? L10n.t("botInspectorCapabilities.showLess")
            : L10n.t("botInspectorCapabilities.showAll", "\(totalCount)")
        )
        .font(.system(size: 11, weight: .medium))
        ForgeIcon(systemName: isExpanded ? "chevron.up" : "chevron.down", size: 9.5)
      }
      .foregroundStyle(theme.semantic.accent.color)
      .padding(.vertical, 2)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }

  private func copyMemoryToPasteboard() {
    let memoryId = detail.memory.id
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(detail.memory.canonicalText, forType: .string)
    copiedMemoryId = memoryId
    Task {
      try? await Task.sleep(for: .seconds(1.5))
      if copiedMemoryId == memoryId { copiedMemoryId = nil }
    }
  }
}
