import ForgeExtensionHost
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
  @State private var searchQuery = ""
  @State private var batchResolving = false
  @State private var confirmingBatchDismiss = false
  @Environment(\.forgeTheme) private var theme

  private var allItems: [DetaillessInboxDedupeItem] {
    let base = filter == .pending ? model.relevantUserRequests : model.userRequests
    return DetaillessInboxProjectionEngine.build(from: base, includeResolved: filter == .all)
  }

  private var items: [DetaillessInboxDedupeItem] {
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return allItems }
    return allItems.filter { item in
      let req = item.primaryRequest
      return req.title.localizedCaseInsensitiveContains(q)
        || req.summary.localizedCaseInsensitiveContains(q)
        || req.actionRequired.localizedCaseInsensitiveContains(q)
        || (req.targetRepoId?.localizedCaseInsensitiveContains(q) ?? false)
        || item.category.label.localizedCaseInsensitiveContains(q)
    }
  }

  var body: some View {
    ForgePageShell(
      title: "待我确认",
      metaBadge: allItems.isEmpty ? nil : (.caution, "\(allItems.count) 项"),
      leadingExtra: {
        if sidebarCollapsed {
          ForgeFlatIconButton(systemName: "sidebar.left", helpText: "展开侧栏 (⌘\\)") {
            sidebarCollapsed = false
          }
        }
      },
      trailing: {
        HStack(spacing: 8) {
          ForgeSearchField(placeholder: "筛选待确认事项…", text: $searchQuery)
            .frame(width: 180)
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
          if let err = model.userRequestsError, !err.isEmpty {
            HStack(spacing: 8) {
              Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.semantic.decision.color)
              Text(err)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
            )
          }
          if items.isEmpty {
            let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
              ForgeInlineEmptyNotice("未找到与「\(trimmed)」匹配的待确认事项。") {
                Button("清空筛选") {
                  searchQuery = ""
                }
                .buttonStyle(.forgeSecondary)
              }
            } else {
              ForgeInlineEmptyNotice("收件箱已清空，当前没有需要你决策或验收的事项。") {
                Button("回到对话") {
                  onContinueInBot("")
                }
                .buttonStyle(.forgeSecondary)
              }
            }
          } else {
            let decisionCount = items.filter { $0.category == .decision }.count
            let deliveryCount = items.filter { $0.category == .delivery }.count
            let failureCount = items.filter { $0.category == .failure }.count
            HStack(spacing: 6) {
              if decisionCount > 0 {
                ForgeMetaBadge(text: "需决策 \(decisionCount)", tone: .caution, showDot: true)
              }
              if deliveryCount > 0 {
                ForgeMetaBadge(text: "待验收 \(deliveryCount)", tone: .positive, showDot: true)
              }
              if failureCount > 0 {
                ForgeMetaBadge(text: "失败/阻断 \(failureCount)", tone: .critical, showDot: true)
              }
              if !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                ForgeMetaBadge(text: "匹配 \(items.count) / \(allItems.count)", tone: .neutral)
              }
              Spacer()
              if filter == .pending {
                let pendingDeliveries = items.filter {
                  $0.category == .delivery && $0.primaryRequest.status == "pending"
                }
                if pendingDeliveries.count > 1 {
                  Button("全部验收 (\(pendingDeliveries.count))") {
                    Task { await batchResolve(pendingDeliveries, decision: "approved", dismiss: false) }
                  }
                  .buttonStyle(.forgeSecondary)
                  .disabled(batchResolving)
                }
                let pendingAll = items.filter { $0.primaryRequest.status == "pending" }
                if pendingAll.count > 1 {
                  if confirmingBatchDismiss {
                    Button("确认全部忽略") {
                      confirmingBatchDismiss = false
                      Task { await batchResolve(pendingAll, decision: "dismissed", dismiss: true) }
                    }
                    .buttonStyle(.forgeSecondary)
                    .disabled(batchResolving)
                    Button("取消") {
                      confirmingBatchDismiss = false
                    }
                    .buttonStyle(.forgeGhost)
                  } else {
                    Button("全部忽略") {
                      confirmingBatchDismiss = true
                    }
                    .buttonStyle(.forgeGhost)
                    .disabled(batchResolving)
                  }
                }
              }
            }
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
                      ForgeContentRenderView(
                        text: req.summary,
                        style: .from(theme, compact: true),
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

  private func batchResolve(
    _ targets: [DetaillessInboxDedupeItem],
    decision: String,
    dismiss: Bool
  ) async {
    batchResolving = true
    defer { batchResolving = false }
    for item in targets {
      await model.resolveUserRequest(item.primaryRequest, decision: decision, dismiss: dismiss)
    }
  }
}
