import AppKit
import ForgeExtensionHost
import SwiftUI

/// Craft-inspired spatial Memory Canvas backed by canonical Cognitive memory store.
/// Floating memory cards on the left + warm editorial reading canvas on the right.
struct KnowledgeWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var knowledgeStore: KnowledgeWorkspaceStore
  @Binding var sidebarCollapsed: Bool
  let onUseInBot: (KnowledgeMemoryDetail) -> Void

  init(
    model: NativeWorkspace,
    sidebarCollapsed: Binding<Bool>,
    onUseInBot: @escaping (KnowledgeMemoryDetail) -> Void
  ) {
    self._model = ObservedObject(wrappedValue: model)
    self._knowledgeStore = ObservedObject(wrappedValue: model.knowledgeStore)
    self._sidebarCollapsed = sidebarCollapsed
    self.onUseInBot = onUseInBot
  }

  @State private var selectedMemoryId: String?
  @State private var copiedMemoryId: String?
  @State private var markingStaleId: String?
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var items: [KnowledgeItemDetail] {
    model.knowledgeResult?.items ?? []
  }

  private var selectedItem: KnowledgeItemDetail? {
    if let selectedMemoryId, let match = items.first(where: { $0.memory.id == selectedMemoryId }) {
      return match
    }
    return items.first
  }

  var body: some View {
    ForgePageShell(
      title: "",
      showHeaderDivider: false,
      leadingExtra: {
      },
      trailing: {
        ForgeFlatIconButton(
          systemName: "arrow.clockwise",
          helpText: "刷新",
          isLoading: model.knowledgeLoading
        ) {
          Task { await model.searchKnowledge() }
        }
      },
      content: {
        VStack(alignment: .leading, spacing: 0) {
          HStack(spacing: 12) {
            Text("记忆库")
              .font(.system(size: 22, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            if !items.isEmpty {
              Text("\(items.count)")
                .font(.system(size: 13, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            Spacer()
            ForgeSearchField(placeholder: "搜索记忆", text: $model.knowledgeQuery)
              .frame(width: 220)
              .onSubmit { Task { await model.searchKnowledge() } }
          }
          .padding(.horizontal, 36)
          .padding(.top, 16)
          .padding(.bottom, 12)

          if items.isEmpty {
            HStack(spacing: 12) {
              Text("暂无匹配记忆")
                .font(.system(size: 13))
                .foregroundStyle(theme.ink.tertiary.color)
              Button("刷新") {
                Task { await model.searchKnowledge() }
              }
              .buttonStyle(.forgeSecondary)
              Spacer()
            }
            .padding(.horizontal, 36)
            .padding(.top, 12)
            Spacer()
          } else {
            HStack(spacing: 0) {
              ForgeScrollView {
                LazyVStack(spacing: 4) {
                  ForEach(items, id: \.memory.id) { item in
                    let isSelected = selectedItem?.memory.id == item.memory.id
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
                          Text(item.memory.scope.kind)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(theme.ink.tertiary.color)
                          if let firstConcept = item.memory.concepts.first {
                            Text("· \(firstConcept)")
                              .font(.system(size: 10.5))
                              .foregroundStyle(theme.ink.tertiary.color)
                              .lineLimit(1)
                          }
                          Spacer()
                          Text("\(Int((item.memory.confidence * 100).rounded()))%")
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(theme.ink.tertiary.color)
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
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 8)
              }
              .frame(minWidth: 280, idealWidth: 340, maxWidth: 400)

              Rectangle()
                .fill(theme.strokes.hairline.color.opacity(0.6))
                .frame(width: 0.5)

              if let detail = selectedItem {
                ForgeScrollView {
                  VStack(alignment: .leading, spacing: 18) {
                    HStack(spacing: 8) {
                      ForgeMetaBadge(text: detail.memory.scope.kind, tone: .neutral)
                      Text("\(Int((detail.memory.confidence * 100).rounded()))%")
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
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
                      HStack(spacing: 6) {
                        ForEach(detail.memory.concepts.prefix(6), id: \.self) { concept in
                          ForgeMetaBadge(text: concept, tone: .neutral)
                        }
                        Spacer()
                      }
                    }

                    HStack(spacing: 8) {
                      Button("引用到对话") {
                        onUseInBot(detail.memory)
                      }
                      .buttonStyle(.forgePrimary)

                      Button(copiedMemoryId == detail.memory.id ? "✓ 已复制" : "复制") {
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

                      Button(markingStaleId == detail.memory.id ? "标记中…" : "标记过期") {
                        markingStaleId = detail.memory.id
                        Task {
                          _ = await model.markKnowledgeStale(detail)
                          markingStaleId = nil
                        }
                      }
                      .buttonStyle(.forgeGhost)
                      .disabled(markingStaleId == detail.memory.id)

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
  }
}
