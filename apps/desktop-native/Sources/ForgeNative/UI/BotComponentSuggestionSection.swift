import ForgeExtensionHost
import Foundation
import SwiftUI

private struct ForgeSuggestionPreviewHeightKey: PreferenceKey {
  static var defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
    value = max(value, nextValue())
  }
}

/// Presents read-only private component suggestions for finalized assistant messages
/// that contain an uninstalled `forge-component` structured block (#649).
/// Never auto-installs, never leaks private message values, and previews strictly
/// through the formal `ForgeComponentHostBlockView` using synthetic data.
struct BotComponentSuggestionSection: View {
  let model: NativeWorkspace
  let threadID: String?
  let message: ChatMessage
  @ObservedObject var extensionHost: ForgeExtensionHostCoordinator

  @State private var suggestionsByBlock: [Int: NativePrivateComponentSuggestion] = [:]
  @State private var dismissedKeys: Set<String> = []
  @State private var previewingSuggestion: NativePrivateComponentSuggestion?
  @State private var measuredPreviewHeights: [String: CGFloat] = [:]
  @Environment(\.forgeTheme) private var theme

  struct CandidateBlock: Equatable {
    let blockIndex: Int
    let componentId: String
  }

  private var resolvedComponentIds: Set<String> {
    Set(extensionHost.componentsByID.values.filter(\.enabled).map(\.id))
  }

  private var candidates: [CandidateBlock] {
    guard message.role == "assistant", message.incomplete != true,
      message.text.range(of: "forge-component", options: .caseInsensitive) != nil
    else { return [] }
    return Self.candidateBlocks(in: message.text, resolvedComponentIds: resolvedComponentIds)
  }

  private func taskIdentity(for currentCandidates: [CandidateBlock]) -> String {
    guard !currentCandidates.isEmpty else { return "\(threadID ?? "")|\(message.id)|none" }
    let candidateKey = currentCandidates.map { "\($0.blockIndex):\($0.componentId)" }.joined(
      separator: ",")
    return "\(threadID ?? "")|\(message.id)|\(candidateKey)|\(extensionHost.componentsByID.count)"
  }

  var body: some View {
    let currentCandidates = candidates
    let activeSuggestions = currentCandidates.compactMap {
      candidate -> NativePrivateComponentSuggestion? in
      let key = Self.dismissKey(messageId: message.id, blockIndex: candidate.blockIndex)
      guard !dismissedKeys.contains(key) else { return nil }
      return suggestionsByBlock[candidate.blockIndex]
    }

    Group {
      if !activeSuggestions.isEmpty {
        VStack(alignment: .leading, spacing: 8) {
          ForEach(activeSuggestions, id: \.origin.blockIndex) { suggestion in
            suggestionCard(suggestion)
          }
        }
      } else {
        Color.clear
          .frame(width: 0, height: 0)
          .accessibilityHidden(true)
      }
    }
    .task(id: taskIdentity(for: currentCandidates)) {
      await loadSuggestions(for: currentCandidates)
    }
    .sheet(item: previewSheetBinding) { item in
      syntheticPreviewSheet(item.suggestion)
    }
  }

  private struct PreviewSheetItem: Identifiable {
    let suggestion: NativePrivateComponentSuggestion
    var id: String {
      "\(suggestion.origin.messageId):\(suggestion.origin.blockIndex):\(suggestion.componentId)"
    }
  }

  private var previewSheetBinding: Binding<PreviewSheetItem?> {
    Binding(
      get: { previewingSuggestion.map(PreviewSheetItem.init) },
      set: { previewingSuggestion = $0?.suggestion }
    )
  }

  @ViewBuilder
  private func suggestionCard(_ suggestion: NativePrivateComponentSuggestion) -> some View {
    ForgeCard(style: .standard, horizontalPadding: 14, verticalPadding: 12) {
      VStack(alignment: .leading, spacing: 10) {
        HStack(alignment: .top, spacing: 10) {
          ForgeIconBadge(systemName: "square.grid.2x2.fill", tone: .accent, size: 28)
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
              Text(L10n.t("botComponentSuggestion.createPrivateFor", "\(suggestion.componentId)"))
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              ForgeMetaBadge(text: L10n.t("botComponentSuggestion.displayOnly"), tone: .accent)
            }
            Text(L10n.t("botComponentSuggestion.sourceScopeNote"))
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .fixedSize(horizontal: false, vertical: true)
          }
          Spacer(minLength: 4)
        }

        ViewThatFits(in: .horizontal) {
          HStack(spacing: 8) {
            Button(L10n.t("botComponentSuggestion.syntheticPreview")) {
              previewingSuggestion = suggestion
            }
            .buttonStyle(.forgeSecondary)
            .fixedSize(horizontal: true, vertical: false)

            Button(L10n.t("botComponentSuggestion.createNow")) {
              sendConfirmationPreservingDraft(for: suggestion)
            }
            .buttonStyle(.forgePrimary)
            .fixedSize(horizontal: true, vertical: false)

            Button(L10n.t("botComponentSuggestion.insertDraft")) {
              model.draft = Self.mergedDraft(
                existing: model.draft, prompt: Self.confirmationDraft(for: suggestion))
            }
            .buttonStyle(.forgeSecondary)
            .fixedSize(horizontal: true, vertical: false)

            Spacer(minLength: 4)

            Button(L10n.t("botComponentSuggestion.notNow")) {
              let key = Self.dismissKey(
                messageId: suggestion.origin.messageId,
                blockIndex: suggestion.origin.blockIndex
              )
              dismissedKeys.insert(key)
              suggestionsByBlock.removeValue(forKey: suggestion.origin.blockIndex)
            }
            .buttonStyle(.forgeGhost)
            .fixedSize(horizontal: true, vertical: false)
          }

          VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
              Button(L10n.t("botComponentSuggestion.createNow")) {
                sendConfirmationPreservingDraft(for: suggestion)
              }
              .buttonStyle(.forgePrimary)
              .fixedSize(horizontal: true, vertical: false)

              Button(L10n.t("botComponentSuggestion.syntheticPreview")) {
                previewingSuggestion = suggestion
              }
              .buttonStyle(.forgeSecondary)
              .fixedSize(horizontal: true, vertical: false)
              Spacer(minLength: 0)
            }
            HStack(spacing: 8) {
              Button(L10n.t("botComponentSuggestion.insertDraft")) {
                model.draft = Self.mergedDraft(
                  existing: model.draft, prompt: Self.confirmationDraft(for: suggestion))
              }
              .buttonStyle(.forgeSecondary)
              .fixedSize(horizontal: true, vertical: false)

              Button(L10n.t("botComponentSuggestion.notNow")) {
                let key = Self.dismissKey(
                  messageId: suggestion.origin.messageId,
                  blockIndex: suggestion.origin.blockIndex
                )
                dismissedKeys.insert(key)
                suggestionsByBlock.removeValue(forKey: suggestion.origin.blockIndex)
              }
              .buttonStyle(.forgeGhost)
              .fixedSize(horizontal: true, vertical: false)
              Spacer(minLength: 0)
            }
          }
        }
      }
    }
    .accessibilityIdentifier("forge.bot.componentSuggestion.\(suggestion.componentId)")
  }

  private func syntheticPreviewSheet(_ suggestion: NativePrivateComponentSuggestion) -> some View {
    let heightKey = PreviewSheetItem(suggestion: suggestion).id
    let measuredHeight = measuredPreviewHeights[heightKey] ?? 0
    let stageHeight = min(max(measuredHeight > 0 ? measuredHeight : 220, 120), 620)
    return VStack(alignment: .leading, spacing: 12) {
      // Top: Other Info (no SaaS multi-line header)
      HStack(spacing: 8) {
        Text(suggestion.componentId)
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        ForgeMetaBadge(text: L10n.t("botComponentSuggestion.syntheticPreviewLocal"), tone: .neutral)
          .help(L10n.t("botComponentSuggestion.syntheticOnlyNote"))
        Spacer()
        Button {
          previewingSuggestion = nil
        } label: {
          ForgeIcon(.x, size: 11.5)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 28, height: 28)
            .background(theme.surfaces.card.color, in: Circle())
            .overlay(Circle().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.75))
        }
        .buttonStyle(.plain)
        .keyboardShortcut(.cancelAction)
        .help(L10n.t("botComponentSuggestion.closePreview"))
        .accessibilityLabel(L10n.t("botComponentSuggestion.closePreview"))
      }

      // Middle: Direct component body adaptive to true content height
      ForgeScrollView {
        Group {
          if let preview = Self.syntheticPreviewPayload(for: suggestion) {
            ForgeComponentHostBlockView(payload: preview.payload, manifest: preview.manifest)
              .fixedSize(horizontal: false, vertical: true)
              .allowsHitTesting(false)
          } else {
            ForgeInlineEmptyNotice(L10n.t("botComponentSuggestion.previewFailedNote"))
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
          GeometryReader { geo in
            Color.clear.preference(
              key: ForgeSuggestionPreviewHeightKey.self, value: geo.size.height)
          }
        )
      }
      .frame(height: stageHeight)
      .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
      .onPreferenceChange(ForgeSuggestionPreviewHeightKey.self) { height in
        let previous = measuredPreviewHeights[heightKey] ?? 0
        if height > 0 && abs(height - previous) > 1 {
          measuredPreviewHeights[heightKey] = height
        }
      }

      // Bottom-right: External floating action controls
      HStack(spacing: 8) {
        Spacer()
        Button(L10n.t("botComponentSuggestion.notNow")) {
          let key = Self.dismissKey(
            messageId: suggestion.origin.messageId,
            blockIndex: suggestion.origin.blockIndex
          )
          dismissedKeys.insert(key)
          suggestionsByBlock.removeValue(forKey: suggestion.origin.blockIndex)
          previewingSuggestion = nil
        }
        .buttonStyle(.forgeGhost)

        Button(L10n.t("botComponentSuggestion.insertDraft")) {
          model.draft = Self.mergedDraft(
            existing: model.draft, prompt: Self.confirmationDraft(for: suggestion))
          previewingSuggestion = nil
        }
        .buttonStyle(.forgeSecondary)

        Button(L10n.t("botComponentSuggestion.createNow")) {
          previewingSuggestion = nil
          sendConfirmationPreservingDraft(for: suggestion)
        }
        .buttonStyle(.forgePrimary)
      }
    }
    .padding(18)
    .frame(width: 560)
    .background(theme.surfaces.warmCanvas.color)
  }

  private func loadSuggestions(for currentCandidates: [CandidateBlock]) async {
    guard let threadID, !currentCandidates.isEmpty else {
      suggestionsByBlock = [:]
      return
    }
    let validIndices = Set(currentCandidates.map(\.blockIndex))
    suggestionsByBlock = suggestionsByBlock.filter { validIndices.contains($0.key) }

    for candidate in currentCandidates {
      let key = Self.dismissKey(messageId: message.id, blockIndex: candidate.blockIndex)
      if dismissedKeys.contains(key) || suggestionsByBlock[candidate.blockIndex] != nil {
        continue
      }
      if let suggestion = await model.requestPrivateComponentSuggestion(
        threadID: threadID,
        messageID: message.id,
        blockIndex: candidate.blockIndex
      ) {
        suggestionsByBlock[candidate.blockIndex] = suggestion
      }
    }
  }

  static func dismissKey(messageId: String, blockIndex: Int) -> String {
    "\(messageId):\(blockIndex)"
  }

  static func candidateBlocks(
    in text: String,
    resolvedComponentIds: Set<String>
  ) -> [CandidateBlock] {
    guard text.range(of: "forge-component", options: .caseInsensitive) != nil else { return [] }
    let blocks = ForgeContentBlock.parse(text)
    var results: [CandidateBlock] = []
    for (index, block) in blocks.enumerated() {
      guard case .forgeComponent(let payload) = block else { continue }
      guard payload.componentId != "declarative_json" else { continue }
      guard !resolvedComponentIds.contains(payload.componentId) else { continue }
      guard let data = payload.payloadJSON.data(using: .utf8),
        let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        !object.isEmpty,
        !NativeWorkspace.isExplicitDeclarativePayload(object)
      else { continue }
      results.append(CandidateBlock(blockIndex: index, componentId: payload.componentId))
    }
    return results
  }

  static func syntheticPreviewPayload(
    for suggestion: NativePrivateComponentSuggestion
  ) -> (payload: ForgeComponentPayload, manifest: ForgeComponentManifest)? {
    guard suggestion.syntheticPreview.kind == "synthetic",
      !suggestion.syntheticPreview.fields.isEmpty
    else { return nil }

    var templateBlocks: [[String: String]] = []
    var sampleValues: [String: String] = [:]
    for (idx, field) in suggestion.syntheticPreview.fields.prefix(16).enumerated() {
      let key = "field_\(idx)"
      let safeTitle = field.title.trimmingCharacters(in: .whitespacesAndNewlines)
      let displayTitle = safeTitle.isEmpty ? L10n.t("botComponentSuggestion.sampleField", "\(idx + 1)") : safeTitle
      templateBlocks.append([
        "type": "text",
        "text": L10n.t("botComponentSuggestion.fieldLine", displayTitle, "{{\(key)}}"),
      ])
      sampleValues[key] = field.example
    }

    let templateObject: [String: Any] = [
      "title": suggestion.componentId,
      "blocks": templateBlocks,
    ]
    guard
      let templateData = try? JSONSerialization.data(
        withJSONObject: templateObject, options: [.sortedKeys]),
      let templateString = String(data: templateData, encoding: .utf8),
      let sampleData = try? JSONSerialization.data(
        withJSONObject: sampleValues, options: [.sortedKeys]),
      let sampleString = String(data: sampleData, encoding: .utf8),
      ForgeSDUIDocument.parse(payloadJSON: sampleString, manifestTemplate: templateString) != nil
    else { return nil }

    let manifest = ForgeComponentManifest(
      id: suggestion.componentId,
      version: 1,
      enabled: true,
      title: suggestion.componentId,
      description: L10n.t("botComponentSuggestion.syntheticPreviewDisplayOnly"),
      renderer: .declarativeJSON,
      template: templateString,
      updatedAt: ""
    )
    let payload = ForgeComponentPayload(
      componentId: suggestion.componentId, payloadJSON: sampleString)
    return (payload, manifest)
  }

  static func confirmationDraft(for suggestion: NativePrivateComponentSuggestion) -> String {
    L10n.t("botComponentSuggestion.confirmCreatePrompt", "\(suggestion.componentId)")
  }

  static func mergedDraft(existing: String, prompt: String) -> String {
    let trimmed = existing.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return prompt }
    if existing.contains(prompt) { return existing }
    return "\(trimmed)\n\n\(prompt)"
  }

  @MainActor
  private func sendConfirmationPreservingDraft(for suggestion: NativePrivateComponentSuggestion) {
    let priorDraft = model.draft
    let hasUnsentDraft = !priorDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    model.draft = Self.confirmationDraft(for: suggestion)
    Task { @MainActor in
      await model.sendOrAppendInBot()
      if hasUnsentDraft && model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        model.draft = priorDraft
      }
    }
  }
}
