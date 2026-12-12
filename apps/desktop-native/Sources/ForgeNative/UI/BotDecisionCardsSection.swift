import SwiftUI

/// Inline human-in-the-loop decision cards and recent resolution receipts inside `BotWorkspaceView`.
struct BotDecisionCardsSection: View {
  @ObservedObject var model: NativeWorkspace
  let pendingDecisionCards: [DetaillessInboxDedupeItem]
  @Binding var recentDecisionReceipts: [(id: String, title: String, outcome: String)]

  @State private var resolvingDecisionIds: Set<String> = []
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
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
    let primaryLabel: String = {
      switch item.category {
      case .delivery: return "验收并归档"
      case .decision: return "同意并继续"
      case .failure: return "重试并继续"
      }
    }()

    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        ForgeStatusDot(status: item.category.taskStatus)
        Text(req.title)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(2)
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
      if !req.actionRequired.isEmpty {
        Text("需要操作：\(req.actionRequired)")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.semantic.decision.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      let isResolving = resolvingDecisionIds.contains(req.requestId)
      HStack(spacing: 8) {
        Button(isResolving ? "处理中…" : primaryLabel) {
          resolveDecision(req, decision: "approved", dismiss: false, outcomeLabel: primaryLabel)
        }
        .buttonStyle(.forgePrimary)
        .disabled(isResolving)

        if item.category == .delivery || item.category == .decision {
          Button("退回") {
            resolveDecision(req, decision: "rejected", dismiss: false, outcomeLabel: "已退回")
          }
          .buttonStyle(.forgeSecondary)
          .disabled(isResolving)
        }

        Button("忽略") {
          resolveDecision(req, decision: "dismissed", dismiss: true, outcomeLabel: "已忽略")
        }
        .buttonStyle(.forgeGhost)
        .disabled(isResolving)

        Spacer()

        Button("在对话中跟进") {
          model.draft = "跟进待确认事项「\(req.title)」：\(req.summary)"
        }
        .buttonStyle(.forgeGhost)
      }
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

  private func resolveDecision(
    _ req: UserRequestDetail,
    decision: String,
    dismiss: Bool,
    outcomeLabel: String
  ) {
    resolvingDecisionIds.insert(req.requestId)
    Task {
      await model.resolveUserRequest(req, decision: decision, dismiss: dismiss)
      resolvingDecisionIds.remove(req.requestId)
      if model.error == nil {
        recentDecisionReceipts.append((id: req.requestId, title: req.title, outcome: outcomeLabel))
        if recentDecisionReceipts.count > 3 {
          recentDecisionReceipts.removeFirst(recentDecisionReceipts.count - 3)
        }
      }
    }
  }
}
