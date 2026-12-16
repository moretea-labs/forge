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
  @State private var markedStaleId: String?
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private func resolveSelectedItem(in items: [KnowledgeItemDetail]) -> KnowledgeItemDetail? {
    if let selectedMemoryId, let match = items.first(where: { $0.memory.id == selectedMemoryId }) {
      return match
    }
    return items.first
  }

  var body: some View {
    let items = model.knowledgeResult?.items ?? []
    let selectedItem = resolveSelectedItem(in: items)
    let selectedId = selectedItem?.memory.id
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

          if items.isEmpty && model.knowledgeLoading {
            HStack(spacing: 8) {
              ProgressView().controlSize(.small)
              Text("正在加载记忆…")
                .font(.system(size: 13))
                .foregroundStyle(theme.ink.tertiary.color)
              Spacer()
            }
            .padding(.horizontal, 36)
            .padding(.top, 12)
            Spacer()
          } else if items.isEmpty {
            HStack(spacing: 12) {
              if let err = model.error, !err.isEmpty {
                Text("记忆读取失败：\(err)")
                  .font(.system(size: 12.5))
                  .foregroundStyle(theme.semantic.decision.color)
                  .lineLimit(2)
              } else {
                Text("暂无匹配记忆")
                  .font(.system(size: 13))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
              if !model.knowledgeQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Button("清空搜索") {
                  model.knowledgeQuery = ""
                  Task { await model.searchKnowledge() }
                }
                .buttonStyle(.forgeSecondary)
              }
              Button("重试") {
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
                          Text(
                            item.memory.scope.kind == "unknown" ? "归属未知" : item.memory.scope.kind
                          )
                          .font(.system(size: 10.5, design: .monospaced))
                          .foregroundStyle(theme.ink.tertiary.color)
                          if let firstConcept = item.memory.concepts.first {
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
                      ForgeMetaBadge(
                        text: detail.memory.scope.kind == "unknown"
                          ? "归属未知" : detail.memory.scope.kind,
                        tone: .neutral)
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

                      Button(
                        markingStaleId == detail.memory.id
                          ? "标记中…"
                          : (markedStaleId == detail.memory.id ? "✓ 已标记过时" : "反馈已过时")
                      ) {
                        markingStaleId = detail.memory.id
                        Task {
                          let ok = await model.markKnowledgeStale(detail)
                          markingStaleId = nil
                          if ok {
                            markedStaleId = detail.memory.id
                            try? await Task.sleep(for: .seconds(2))
                            if markedStaleId == detail.memory.id { markedStaleId = nil }
                          }
                        }
                      }
                      .buttonStyle(.forgeGhost)
                      .disabled(
                        markingStaleId == detail.memory.id || model.repoId == nil
                          || model.checkoutId == nil || detail.memory.scope.id.isEmpty)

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
    .task {
      if model.knowledgeResult == nil && !model.knowledgeLoading {
        await model.searchKnowledge()
      }
    }
  }
}
