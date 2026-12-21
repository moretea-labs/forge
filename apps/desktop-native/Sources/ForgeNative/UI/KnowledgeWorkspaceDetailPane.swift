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
  let onMarkStale: (KnowledgeItemDetail) -> Void

  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
          ForgeFlowLayout(alignment: .leading, spacing: 6) {
            ForEach(detail.memory.concepts.prefix(8), id: \.self) { concept in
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
        }

        if let relations = detail.relations, !relations.isEmpty {
          VStack(alignment: .leading, spacing: 6) {
            Text(L10n.t("knowledgeWorkspace.relatedMemories"))
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            ForEach(relations.prefix(5)) { rel in
              let targetId = rel.fromId == detail.memory.id ? rel.toId : rel.fromId
              let linkedItem = allItems.first(where: { $0.memory.id == targetId })
              Button {
                if linkedItem != nil {
                  selectedTag = nil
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

          if let onReviseInBot {
            Button(L10n.t("knowledgeWorkspace.reviseWithBot")) {
              onReviseInBot(
                L10n.t("knowledgeWorkspace.revisePrompt", detail.memory.canonicalText)
              )
            }
            .buttonStyle(.forgeSecondary)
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
