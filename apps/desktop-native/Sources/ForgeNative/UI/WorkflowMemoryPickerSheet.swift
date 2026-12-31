import SwiftUI

/// Searchable picker sheet allowing users to choose which verified workflow memory
/// to promote into a reusable Workflow Catalog item (or jump straight to already-promoted ones).
struct WorkflowMemoryPickerSheet: View {
  let recalledMemories: [RuntimeBotWorkflowMemoryItem]
  let allMemories: [RuntimeBotWorkflowMemoryItem]
  var knowledgeMemories: [KnowledgeItemDetail] = []
  let catalog: [WorkflowCatalogItem]
  let onSelectToPromote: (RuntimeBotWorkflowMemoryItem) -> Void
  var onSelectKnowledgeToPromote: ((KnowledgeMemoryDetail) -> Void)? = nil
  let onOpenWorkflowCanvas: (WorkflowCatalogItem) -> Void
  let onRunWorkflow: (WorkflowCatalogItem) -> Void
  let onCreateWithBot: () -> Void

  @State private var searchQuery = ""
  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme

  private var allCandidates: [WorkflowMemoryPromotionLookup.Candidate] {
    WorkflowMemoryPromotionLookup.deduplicatedCandidates(
      recalled: recalledMemories,
      all: allMemories,
      catalog: catalog
    )
  }

  private var filteredCandidates: [WorkflowMemoryPromotionLookup.Candidate] {
    WorkflowMemoryPromotionLookup.filterCandidates(allCandidates, query: searchQuery)
  }

  private var filteredKnowledgeMemories: [KnowledgeItemDetail] {
    let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !trimmed.isEmpty else { return knowledgeMemories }
    return knowledgeMemories.filter { item in
      item.memory.canonicalText.lowercased().contains(trimmed)
        || item.memory.concepts.contains { $0.lowercased().contains(trimmed) }
    }
  }

  private var unpromotedCount: Int {
    allCandidates.reduce(0) { $0 + ($1.isPromoted ? 0 : 1) }
  }

  private var promotedCount: Int {
    allCandidates.reduce(0) { $0 + ($1.isPromoted ? 1 : 0) }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 8) {
        ForgeIcon(.clock, size: 13)
          .foregroundStyle(theme.semantic.accent.color)
        Text(L10n.t("workflow.memoryPicker.title"))
          .font(.system(size: 14.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        if !allCandidates.isEmpty {
          ForgeMetaBadge(
            text: L10n.t("workflow.memoryPicker.summaryCounts", "\(unpromotedCount)", "\(promotedCount)"),
            tone: .neutral
          )
        }
        Spacer()
        Button {
          dismiss()
        } label: {
          ForgeIcon(.x, size: 11.5)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 26, height: 26)
            .forgeHoverFill(cornerRadius: 6)
        }
        .buttonStyle(.plain)
        .keyboardShortcut(.cancelAction)
        .help(L10n.t("workflow.runSheet.closeShortcut"))
        .accessibilityLabel(L10n.t("workflow.runSheet.closeShortcut"))
      }

      ForgeSearchField(
        placeholder: L10n.t("workflow.memoryPicker.searchPlaceholder"),
        text: $searchQuery
      )

      Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)

      if filteredCandidates.isEmpty && filteredKnowledgeMemories.isEmpty {
        VStack(spacing: 8) {
          Text(
            (allCandidates.isEmpty && knowledgeMemories.isEmpty)
              ? L10n.t("settings.workflowMemories.empty")
              : L10n.t("library.notFound", "\(searchQuery.trimmingCharacters(in: .whitespacesAndNewlines))")
          )
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
          if !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            Button(L10n.t("common.clearSearch")) { searchQuery = "" }
              .buttonStyle(.forgeSecondary(size: .sm))
          }
        }
        .frame(maxWidth: .infinity, minHeight: 160)
      } else {
        ForgeScrollView {
          LazyVStack(alignment: .leading, spacing: 10) {
            if !filteredCandidates.isEmpty {
              ForgeListContainer {
                ForEach(Array(filteredCandidates.enumerated()), id: \.element.id) { index, candidate in
                  candidateRow(candidate, showDivider: index < filteredCandidates.count - 1)
                }
              }
            }
            if !filteredKnowledgeMemories.isEmpty {
              Text(L10n.t("workflow.memoryPicker.knowledgeSection"))
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(theme.ink.secondary.color)
                .padding(.horizontal, 4)
              ForgeListContainer {
                ForEach(Array(filteredKnowledgeMemories.enumerated()), id: \.element.memory.id) { index, item in
                  knowledgeRow(item, showDivider: index < filteredKnowledgeMemories.count - 1)
                }
              }
            }
          }
          .padding(.vertical, 2)
        }
        .frame(minHeight: 180, maxHeight: 360)
      }

      HStack(spacing: 8) {
        Button {
          dismiss()
          onCreateWithBot()
        } label: {
          HStack(spacing: 5) {
            ForgeIcon(.sparkles, size: 11)
            Text(L10n.t("workflow.memoryPicker.askBotInstead"))
          }
        }
        .buttonStyle(.forgeGhost)

        Spacer()

        Button(L10n.t("browser.tab.cancel")) { dismiss() }
          .buttonStyle(.forgeSecondary)
      }
    }
    .padding(18)
    .frame(width: 580)
    .background(theme.surfaces.warmCanvas.color)
    .accessibilityIdentifier("workflow.memoryPicker.sheet")
  }

  private func candidateRow(
    _ candidate: WorkflowMemoryPromotionLookup.Candidate,
    showDivider: Bool
  ) -> some View {
    let item = candidate.item
    let memory = item.memory
    return ForgeListRow(showDivider: showDivider) {
      HStack(alignment: .top, spacing: 10) {
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 6) {
            Text(memory.displayTitle)
              .font(.system(size: 12.5, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)

            ForgeMetaBadge(text: "×\(memory.successCount)", tone: .positive)

            if candidate.isRecalled, let score = item.score {
              ForgeMetaBadge(
                text: String(format: "%.0f%%", min(100, max(0, score * 100))),
                tone: .positive,
                showDot: true
              )
            }

            if candidate.isPromoted {
              KnowledgeWorkspaceDetailPane.promotedWorkflowBadge(
                count: candidate.promotedWorkflows.count,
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
            } else if candidate.isRecalled && !item.matchReasons.isEmpty {
              Text("· \(item.matchReasons.joined(separator: ", "))")
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
                .lineLimit(1)
            }
          }
        }

        Spacer(minLength: 8)

        if let promoted = candidate.primaryPromotedWorkflow {
          HStack(spacing: 5) {
            if promoted.isActive {
              Button {
                dismiss()
                onRunWorkflow(promoted)
              } label: {
                HStack(spacing: 4) {
                  ForgeIcon(systemName: "play.fill", size: 9.5)
                  Text(L10n.t("workflow.flowPane.run"))
                    .font(.system(size: 11.5, weight: .medium))
                }
              }
              .buttonStyle(.forgeSecondary(size: .sm))
            }
            Button {
              dismiss()
              onOpenWorkflowCanvas(promoted)
            } label: {
              HStack(spacing: 4) {
                ForgeIcon(systemName: "point.3.connected.trianglepath.dotted", size: 10)
                Text(L10n.t("workflow.memoryPicker.openCanvas"))
                  .font(.system(size: 11.5, weight: .medium))
              }
            }
            .buttonStyle(.forgeGhost)
            ForgeFlatIconButton(
              systemName: "arrow.triangle.2.circlepath",
              helpText: L10n.t("workflow.memoryPicker.updateWorkflowHelp")
            ) {
              dismiss()
              onSelectToPromote(item)
            }
          }
        } else {
          Button {
            dismiss()
            onSelectToPromote(item)
          } label: {
            HStack(spacing: 4) {
              ForgeIcon(.sparkles, size: 10)
              Text(L10n.t("settings.workflowMemories.promote"))
                .font(.system(size: 11.5, weight: .medium))
            }
          }
          .buttonStyle(.forgePrimary(size: .sm))
          .accessibilityIdentifier("workflow.memoryPicker.select.\(memory.memoryId)")
        }
      }
    }
  }

  private func knowledgeRow(_ item: KnowledgeItemDetail, showDivider: Bool) -> some View {
    let split = KnowledgeWorkspaceView.splitHeadlineAndBody(item.memory.canonicalText)
    return ForgeListRow(showDivider: showDivider) {
      HStack(alignment: .top, spacing: 10) {
        VStack(alignment: .leading, spacing: 4) {
          Text(split.headline)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          if !split.preview.isEmpty {
            Text(split.preview)
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .lineLimit(2)
          }
          if !item.memory.concepts.isEmpty {
            Text(item.memory.concepts.prefix(4).joined(separator: ", "))
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
          }
        }
        Spacer(minLength: 8)
        if let onSelectKnowledgeToPromote {
          Button {
            dismiss()
            onSelectKnowledgeToPromote(item.memory)
          } label: {
            HStack(spacing: 4) {
              ForgeIcon(.sparkles, size: 10)
              Text(L10n.t("settings.workflowMemories.promote"))
                .font(.system(size: 11.5, weight: .medium))
            }
          }
          .buttonStyle(.forgePrimary(size: .sm))
        }
      }
    }
  }
}
