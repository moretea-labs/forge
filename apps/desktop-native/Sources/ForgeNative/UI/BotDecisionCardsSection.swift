import SwiftUI

/// Inline human-in-the-loop decision cards and recent resolution receipts inside `BotWorkspaceView`.
struct BotDecisionCardsSection: View {
  @ObservedObject var model: NativeWorkspace
  let pendingDecisionCards: [DetaillessInboxDedupeItem]
  @Binding var recentDecisionReceipts: [(id: String, title: String, outcome: String)]

  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if let problem = model.userRequestsError {
        Text(problem).font(.callout).textSelection(.enabled)
        Button("刷新核对") { Task { await model.loadUserRequests() } }
      }
      if !pendingDecisionCards.isEmpty {
        HStack(spacing: 6) {
          Text("待决策事项")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
          if pendingDecisionCards.count > 1 {
            ForgeMetaBadge(text: "\(pendingDecisionCards.count)", tone: .caution)
          }
          Spacer()
        }
        ForEach(pendingDecisionCards) { item in
          botDecisionCard(item)
        }
      }
      ForEach(recentDecisionReceipts, id: \.id) { receipt in
        HStack(spacing: 8) {
          Image(systemName: "checkmark.circle")
            .font(.system(size: 11.5))
            .foregroundStyle(theme.semantic.delivered.color)
          Text("\(receipt.outcome) · \(receipt.title)")
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
          Spacer()
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
      }
    }
  }

  private func botDecisionCard(_ item: DetaillessInboxDedupeItem) -> some View {
    let req = item.primaryRequest
    let tone: ForgeNeutralTone = {
      switch item.category {
      case .delivery: return .positive
      case .decision: return .caution
      case .failure: return .critical
      }
    }()
    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        ForgeStatusDot(status: item.category.taskStatus)
        Text(req.title)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .fixedSize(horizontal: false, vertical: true)
        ForgeMetaBadge(text: item.category.label, tone: tone)
        if item.occurrenceCount > 1 {
          ForgeMetaBadge(text: "×\(item.occurrenceCount)", tone: .neutral)
        }
        Spacer()
        Button("查看活动") {
          NotificationCenter.default.post(name: .forgeOpenActivityPanel, object: nil)
        }
        .buttonStyle(.forgeGhost)
      }

      if !req.summary.isEmpty {
        Text(req.summary)
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }
      RequestDecisionActions(model: model, request: req) { outcome in
        recentDecisionReceipts.removeAll { $0.id == req.requestId }
        recentDecisionReceipts.append((id: req.requestId, title: req.title, outcome: outcome))
        recentDecisionReceipts = Array(recentDecisionReceipts.suffix(3))
      }
      Button("在对话中跟进") {
        model.draft = "跟进待确认事项「\(req.title)」：\(req.summary)"
      }
      .disabled(!model.draft.isEmpty)
      .buttonStyle(.forgeGhost)
    }
    .padding(12)
    .background(
      theme.surfaces.card.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
  }

}

struct RequestDecisionActions: View {
  @ObservedObject var model: NativeWorkspace
  let request: UserRequestDetail
  let onConfirmed: (String) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(request.nextStep)
        .font(.callout)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
      if request.supportsGenericDecision {
        HStack {
          Button("同意") { submit("approved", outcome: "已记录同意") }
            .buttonStyle(.forgePrimary)
          Button("拒绝") { submit("rejected", outcome: "已记录拒绝") }
            .buttonStyle(.forgeSecondary)
          Button("关闭请求") { submit("dismissed", outcome: "已关闭请求") }
            .buttonStyle(.forgeGhost)
        }
        .disabled(model.userRequestsLoading || model.userRequestsError != nil)
      } else if request.actionRequired == "login" {
        Button("连接与凭据") {
          NotificationCenter.default.post(
            name: .forgeOpenSettingsTab, object: SettingsTab.credentials)
        }
        .buttonStyle(.forgeSecondary)
      }
    }
  }

  private func submit(_ decision: String, outcome: String) {
    Task {
      if await model.resolveUserRequest(
        request, decision: decision, dismiss: decision == "dismissed")
      {
        onConfirmed(outcome)
        await model.loadGlobalActivity()
      }
    }
  }
}
