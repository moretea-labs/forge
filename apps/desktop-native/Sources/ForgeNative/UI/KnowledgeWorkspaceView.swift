import AppKit
import ForgeExtensionHost
import SwiftUI

/// Open-canvas split Knowledge view backed by canonical Cognitive memory store.
struct KnowledgeWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var sidebarCollapsed: Bool
  let onUseInBot: (KnowledgeMemoryDetail) -> Void
  @State private var selectedMemoryId: String?
  @State private var copiedMemoryId: String?
  @State private var markingStaleId: String?
  @Environment(\.forgeTheme) private var theme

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
      title: "记忆库",
      metaBadge: (.neutral, "\(items.count) 条记忆"),
      leadingExtra: {
        if sidebarCollapsed {
          ForgeFlatIconButton(systemName: "sidebar.left", helpText: "展开侧栏 (⌘\\)") {
            sidebarCollapsed = false
          }
        }
      },
      trailing: {
        HStack(spacing: 8) {
          ForgeSearchField(placeholder: "搜索项目或工作区记忆…", text: $model.knowledgeQuery)
            .frame(width: 240)
            .onSubmit { Task { await model.searchKnowledge() } }
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: "重新检索",
            isLoading: model.knowledgeLoading
          ) {
            Task { await model.searchKnowledge() }
          }
        }
      }
    ) {
      if items.isEmpty {
        ScrollView {
          ForgeInlineEmptyNotice("暂无匹配记忆，可直接输入关键词搜索或点击刷新。") {
            Button("刷新记忆") {
              Task { await model.searchKnowledge() }
            }
            .buttonStyle(.forgeSecondary)
          }
          .padding(theme.metrics.canvasPadding)
        }
      } else {
        HStack(spacing: 0) {
          ScrollView {
            ForgeListContainer {
              ForEach(Array(items.enumerated()), id: \.element.memory.id) { idx, item in
                let isSelected = selectedItem?.memory.id == item.memory.id
                Button {
                  selectedMemoryId = item.memory.id
                } label: {
                  ForgeListRow(
                    showDivider: idx < items.count - 1,
                    selected: isSelected,
                    verticalPadding: 10
                  ) {
                    VStack(alignment: .leading, spacing: 4) {
                      Text(item.memory.canonicalText)
                        .font(.system(size: 12.5, weight: isSelected ? .medium : .regular))
                        .foregroundStyle(theme.ink.primary.color)
                        .lineLimit(2)
                      HStack(spacing: 6) {
                        Text(item.memory.scope.kind)
                          .font(.system(size: 10.5, design: .monospaced))
                          .foregroundStyle(theme.ink.tertiary.color)
                        if !item.memory.concepts.isEmpty {
                          Text(item.memory.concepts.prefix(3).joined(separator: " · "))
                            .font(.system(size: 10.5))
                            .foregroundStyle(theme.ink.tertiary.color)
                            .lineLimit(1)
                        }
                      }
                    }
                  }
                }
                .buttonStyle(.plain)
              }
            }
            .padding(14)
          }
          .frame(minWidth: 280, idealWidth: 340, maxWidth: 400)

          Rectangle()
            .fill(theme.strokes.hairline.color)
            .frame(width: 0.5)

          if let detail = selectedItem {
            ScrollView {
              VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 8) {
                  ForgeMetaBadge(text: detail.memory.scope.kind, tone: .neutral)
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
                    try await model.invokeExtensionHostBridge(actionName: action, params: payload)
                  }
                )

                ForgeDisclosureRow(showDivider: false) {
                  Text("来源、概念与置信度")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(theme.ink.tertiary.color)
                } detail: {
                  VStack(alignment: .leading, spacing: 6) {
                    Text("置信度：\(Int((detail.memory.confidence * 100).rounded()))%")
                      .font(.system(size: 11, design: .monospaced))
                      .foregroundStyle(theme.ink.secondary.color)
                    if !detail.memory.concepts.isEmpty {
                      Text("概念：\(detail.memory.concepts.joined(separator: " · "))")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.ink.secondary.color)
                    }
                    if let recorded = detail.memory.provenance?.recordedAt, !recorded.isEmpty {
                      Text("记录时间：\(recorded)")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                  }
                }

                Rectangle()
                  .fill(theme.strokes.hairline.color)
                  .frame(height: 0.5)

                HStack(spacing: 8) {
                  Button("引用到对话") {
                    onUseInBot(detail.memory)
                  }
                  .buttonStyle(.forgePrimary)

                  Button(copiedMemoryId == detail.memory.id ? "✓ 已复制" : "复制内容") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(detail.memory.canonicalText, forType: .string)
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
              }
              .padding(theme.metrics.canvasPadding)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
          }
        }
      }
    }
  }
}
