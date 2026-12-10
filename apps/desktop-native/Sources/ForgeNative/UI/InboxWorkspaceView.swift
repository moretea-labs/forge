import SwiftUI

enum InboxFilterTab: String, CaseIterable, Identifiable {
  case pending = "待处理"
  case all = "全部"
  var id: String { rawValue }
}

/// True #743 Inbox: decisions, delivered outcomes, and genuine failures only.
struct InboxWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var sidebarCollapsed: Bool
  let onContinueInBot: (String) -> Void
  @State private var filter: InboxFilterTab = .pending
  @Environment(\.forgeTheme) private var theme

  private var items: [DetaillessInboxDedupeItem] {
    let base = filter == .pending ? model.relevantUserRequests : model.userRequests
    return DetaillessInboxProjectionEngine.build(from: base, includeResolved: filter == .all)
  }

  var body: some View {
    ForgePageShell(
      title: "待我确认",
      metaBadge: items.isEmpty ? nil : (.caution, "\(items.count) 项"),
      leadingExtra: {
        if sidebarCollapsed {
          ForgeFlatIconButton(systemName: "sidebar.left", helpText: "展开侧栏 (⌘\\)") {
            sidebarCollapsed = false
          }
        }
      },
      trailing: {
        HStack(spacing: 8) {
          ForgeInlineTabBar(
            options: InboxFilterTab.allCases,
            selection: $filter,
            title: { $0.rawValue }
          )
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: "刷新待确认事项",
            isLoading: model.userRequestsLoading
          ) {
            Task { await model.loadUserRequests() }
          }
        }
      }
    ) {
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          if items.isEmpty {
            ForgeInlineEmptyNotice("收件箱已清空，当前没有需要你决策或验收的事项。") {
              Button("回到对话") {
                onContinueInBot("")
              }
              .buttonStyle(.forgeSecondary)
            }
          } else {
            ForgeListContainer {
              ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                let req = item.primaryRequest
                let tone: ForgeNeutralTone = {
                  switch item.category {
                  case .delivery: return .positive
                  case .decision: return .caution
                  case .failure: return .critical
                  }
                }()
                let primaryLabel: String = {
                  switch item.category {
                  case .delivery: return "验收并归档"
                  case .decision: return "同意并继续"
                  case .failure: return "重试并继续"
                  }
                }()
                ForgeListRow(showDivider: idx < items.count - 1, verticalPadding: 11) {
                  VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                      ForgeStatusDot(status: item.category.taskStatus)
                      Text(req.title)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(theme.ink.primary.color)
                      ForgeMetaBadge(text: item.category.label, tone: tone)
                      if item.occurrenceCount > 1 {
                        ForgeMetaBadge(text: "×\(item.occurrenceCount)", tone: .neutral)
                      }
                      if req.status != "pending" {
                        ForgeMetaBadge(text: req.status, tone: .neutral)
                      }
                      Spacer()
                      Button("在对话中查看") {
                        onContinueInBot("跟进待确认事项「\(req.title)」：\(req.summary)")
                      }
                      .buttonStyle(.forgeGhost)
                      if req.status == "pending" {
                        Button(primaryLabel) {
                          Task { await model.resolveUserRequest(req, decision: "approved") }
                        }
                        .buttonStyle(.forgePrimary)
                        if item.category == .delivery || item.category == .decision {
                          Button("退回") {
                            Task { await model.resolveUserRequest(req, decision: "rejected") }
                          }
                          .buttonStyle(.forgeSecondary)
                        }
                        Button("忽略") {
                          Task {
                            await model.resolveUserRequest(
                              req, decision: "dismissed", dismiss: true)
                          }
                        }
                        .buttonStyle(.forgeGhost)
                      }
                    }
                    if !req.summary.isEmpty {
                      Text(req.summary)
                        .font(.system(size: 12))
                        .foregroundStyle(theme.ink.secondary.color)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                    if !req.actionRequired.isEmpty {
                      Text("需要操作：\(req.actionRequired)")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(theme.semantic.decision.color)
                    }
                    ForgeDisclosureRow(showDivider: false) {
                      Text("来源与证据详情")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(theme.ink.tertiary.color)
                    } detail: {
                      VStack(alignment: .leading, spacing: 3) {
                        Text("请求 ID：\(req.requestId)")
                          .font(.system(size: 10.5, design: .monospaced))
                          .foregroundStyle(theme.ink.secondary.color)
                          .textSelection(.enabled)
                        Text("类型：\(req.kind) · 状态：\(req.status)")
                          .font(.system(size: 10.5, design: .monospaced))
                          .foregroundStyle(theme.ink.tertiary.color)
                        if let targetRepo = req.targetRepoId, !targetRepo.isEmpty {
                          Text("工作区：\(targetRepo)")
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(theme.ink.tertiary.color)
                        }
                        if let updatedAt = req.updatedAt, !updatedAt.isEmpty {
                          Text("更新时间：\(updatedAt)")
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(theme.ink.tertiary.color)
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
        .frame(maxWidth: 920, alignment: .leading)
        .padding(theme.metrics.canvasPadding)
      }
    }
  }
}
