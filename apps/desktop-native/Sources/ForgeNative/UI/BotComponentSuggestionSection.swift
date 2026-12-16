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
  @State private var measuredPreviewHeight: CGFloat = 0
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
              Text("可为「\(suggestion.componentId)」创建私有展示组件")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              ForgeMetaBadge(text: "仅展示", tone: .accent)
            }
            Text("来源：当前回复的结构化结果 · 范围：仅本地组件库（不额外授予权限）")
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .fixedSize(horizontal: false, vertical: true)
          }
          Spacer(minLength: 4)
        }

        HStack(spacing: 8) {
          Button("合成预览") {
            previewingSuggestion = suggestion
          }
          .buttonStyle(.forgeSecondary)

          Button("立即创建") {
            model.draft = Self.confirmationDraft(for: suggestion)
            Task { await model.sendOrAppendInBot() }
          }
          .buttonStyle(.forgePrimary)

          Button("填入草稿") {
            model.draft = Self.confirmationDraft(for: suggestion)
          }
          .buttonStyle(.forgeSecondary)

          Spacer(minLength: 4)

          Button("暂不需要") {
            let key = Self.dismissKey(
              messageId: suggestion.origin.messageId,
              blockIndex: suggestion.origin.blockIndex
            )
            dismissedKeys.insert(key)
            suggestionsByBlock.removeValue(forKey: suggestion.origin.blockIndex)
          }
          .buttonStyle(.forgeGhost)
        }
      }
    }
    .accessibilityIdentifier("forge.bot.componentSuggestion.\(suggestion.componentId)")
  }

  private func syntheticPreviewSheet(_ suggestion: NativePrivateComponentSuggestion) -> some View {
    let stageHeight = min(max(measuredPreviewHeight > 0 ? measuredPreviewHeight : 220, 120), 620)
    return VStack(alignment: .leading, spacing: 12) {
      // Top: Other Info (no SaaS multi-line header)
      HStack(spacing: 8) {
        Text(suggestion.componentId)
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        ForgeMetaBadge(text: "合成预览 · 仅本地展示", tone: .neutral)
          .help("仅使用合成样例数据渲染，不提交原消息内容，也不授予额外权限")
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
        .help("关闭预览 (Esc)")
      }

      // Middle: Direct component body adaptive to true content height
      ForgeScrollView {
        Group {
          if let preview = Self.syntheticPreviewPayload(for: suggestion) {
            ForgeComponentHostBlockView(payload: preview.payload, manifest: preview.manifest)
              .fixedSize(horizontal: false, vertical: true)
              .allowsHitTesting(false)
          } else {
            ForgeInlineEmptyNotice("当前合成样例无法渲染预览，原始回复内容已完整保留。")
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
        if height > 0 && abs(height - measuredPreviewHeight) > 1 {
          measuredPreviewHeight = height
        }
      }

      // Bottom-right: External floating action controls
      HStack(spacing: 8) {
        Spacer()
        Button("暂不需要") {
          let key = Self.dismissKey(
            messageId: suggestion.origin.messageId,
            blockIndex: suggestion.origin.blockIndex
          )
          dismissedKeys.insert(key)
          suggestionsByBlock.removeValue(forKey: suggestion.origin.blockIndex)
          previewingSuggestion = nil
        }
        .buttonStyle(.forgeGhost)

        Button("填入草稿") {
          model.draft = Self.confirmationDraft(for: suggestion)
          previewingSuggestion = nil
        }
        .buttonStyle(.forgeSecondary)

        Button("立即创建") {
          model.draft = Self.confirmationDraft(for: suggestion)
          previewingSuggestion = nil
          Task { await model.sendOrAppendInBot() }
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
      let displayTitle = safeTitle.isEmpty ? "示例字段 \(idx + 1)" : safeTitle
      templateBlocks.append([
        "type": "text",
        "text": "\(displayTitle)：{{\(key)}}",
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
      description: "合成预览（仅展示）",
      renderer: .declarativeJSON,
      template: templateString,
      updatedAt: ""
    )
    let payload = ForgeComponentPayload(
      componentId: suggestion.componentId, payloadJSON: sampleString)
    return (payload, manifest)
  }

  static func confirmationDraft(for suggestion: NativePrivateComponentSuggestion) -> String {
    "确认创建并保存本地私有展示组件 `\(suggestion.componentId)`（仅声明式展示、不额外授予权限），用于渲染上方回复中的结构化结果，并在保存后刷新组件目录。"
  }
}
