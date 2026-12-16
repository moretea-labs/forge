import AppKit
import SwiftUI

/// Interactive Requirement detail, inline editor, and state transition inspector sheet.
struct RequirementDetailSheet: View {
  let item: RequirementDisplayItem
  let onOpenActivity: (String) -> Void
  let onContinueInBot: (RequirementDisplayItem) -> Void
  var loadDetail: (() async throws -> RequirementRecordDetail)? = nil
  var onRevise:
    (
      (
        _ expectedRevision: Int, _ title: String, _ outcome: String, _ criteria: [String],
        _ priority: String?, _ remainingWork: [String]
      ) async -> String?
    )? = nil
  var onTransition:
    (
      (
        _ expectedRevision: Int, _ title: String, _ outcome: String, _ criteria: [String],
        _ state: String, _ evidenceRefs: [String]?, _ remainingWork: [String]?
      ) async -> String?
    )? = nil

  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme

  @State private var detail: RequirementRecordDetail?
  @State private var loadingDetail = false
  @State private var detailError: String?
  @State private var isEditing = false
  @State private var saving = false
  @State private var actionError: String?
  @State private var copiedId = false

  // Inline edit fields
  @State private var editTitle = ""
  @State private var editOutcome = ""
  @State private var editCriteriaText = ""
  @State private var editRemainingText = ""
  @State private var editPriority = "normal"

  // Completion evidence prompt
  @State private var completingMode = false
  @State private var evidenceInput = ""
  @State private var confirmClearRemaining = false

  private let priorities: [(id: String, label: String)] = [
    ("high", "高"),
    ("normal", "中"),
    ("low", "低"),
  ]

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      topHeader
      Divider().overlay(theme.strokes.hairline.color)

      ForgeScrollView {
        LazyVStack(alignment: .leading, spacing: 14) {
          if isEditing {
            editForm
          } else {
            readBody
          }

          if completingMode {
            completeEvidenceBox
          }

          if let actionError, !actionError.isEmpty {
            Text(actionError)
              .font(.system(size: 12))
              .foregroundStyle(theme.semantic.decision.color)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        .padding(.vertical, 2)
      }
      .frame(maxHeight: 380)

      Divider().overlay(theme.strokes.hairline.color)
      footerBar
    }
    .padding(20)
    .frame(width: 540)
    .task(id: item.id) {
      await refreshDetail()
    }
  }

  private var liveStatus: ForgeTaskStatus {
    switch detail?.state.lowercased() {
    case "completed": return .delivered
    case "cancelled": return .cancelled
    case "open":
      return (item.status == .delivered || item.status == .cancelled)
        ? .idleRequirement : item.status
    default: return item.status
    }
  }

  private var topHeader: some View {
    HStack(alignment: .top, spacing: 10) {
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          ForgeStatusPill(status: liveStatus)
          if let priority = (detail?.priority ?? item.record.priority), !priority.isEmpty {
            ForgeMetaBadge(text: priority.uppercased(), tone: .neutral)
          }
          if let assignee = (detail?.assignee ?? item.record.assignee), !assignee.isEmpty {
            ForgeMetaBadge(text: assignee, tone: .neutral)
          }
          if let rev = detail?.revision {
            ForgeMetaBadge(text: "rev \(rev)", tone: .neutral)
          }
          Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(item.record.recordId, forType: .string)
            copiedId = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copiedId = false }
          } label: {
            Text(copiedId ? "已复制编号" : item.record.recordId)
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          .buttonStyle(.plain)
          .help("点击复制需求编号")
        }
        Text(detail?.title ?? item.record.title)
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer()
      if onRevise != nil, detail != nil, !isEditing {
        Button("编辑") { beginEditing() }
          .buttonStyle(.forgeSecondary)
      }
      Button("关闭") { dismiss() }
        .buttonStyle(.forgeGhost)
        .keyboardShortcut(.cancelAction)
    }
  }

  @ViewBuilder
  private var readBody: some View {
    if loadingDetail && detail == nil {
      HStack(spacing: 8) {
        ProgressView().controlSize(.small)
        Text("正在加载需求详情…")
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .padding(.vertical, 6)
    } else if let detailError, detail == nil {
      HStack(spacing: 8) {
        Text("详情读取失败：\(detailError)")
          .font(.system(size: 12))
          .foregroundStyle(theme.semantic.decision.color)
        Spacer()
        Button("重试") { Task { await refreshDetail() } }
          .buttonStyle(.forgeSecondary)
      }
    }

    if let detail {
      if !detail.outcomeStatement.isEmpty {
        detailSection("预期结果 (Outcome)") {
          Text(detail.outcomeStatement)
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.primary.color)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      if !detail.progressSummary.isEmpty {
        detailSection("当前进度") {
          Text(detail.progressSummary)
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.secondary.color)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      if !detail.acceptanceCriteria.isEmpty {
        detailSection("验收标准 (\(detail.acceptanceCriteria.count))") {
          ForEach(Array(detail.acceptanceCriteria.enumerated()), id: \.offset) { _, criterion in
            HStack(alignment: .top, spacing: 6) {
              Text("•")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(theme.ink.tertiary.color)
              Text(criterion)
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
        }
      }

      if !detail.remainingWork.isEmpty {
        detailSection("剩余工作 (\(detail.remainingWork.count))") {
          ForEach(Array(detail.remainingWork.enumerated()), id: \.offset) { _, work in
            HStack(alignment: .top, spacing: 6) {
              Text("◦")
                .font(.system(size: 12))
                .foregroundStyle(theme.semantic.decision.color)
              Text(work)
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
        }
      }

      if !detail.acceptedEvidenceRefs.isEmpty {
        detailSection("已验收证据 (\(detail.acceptedEvidenceRefs.count))") {
          ForEach(Array(detail.acceptedEvidenceRefs.enumerated()), id: \.offset) { _, ref in
            Text(ref)
              .font(.system(size: 11.5, design: .monospaced))
              .foregroundStyle(theme.ink.secondary.color)
              .textSelection(.enabled)
          }
        }
      }
    } else if !item.summaryText.isEmpty {
      Text(item.summaryText)
        .font(.system(size: 12.5))
        .foregroundStyle(theme.ink.secondary.color)
        .fixedSize(horizontal: false, vertical: true)
    }

    HStack(spacing: 14) {
      if item.childCount > 0 {
        Text("子需求：\(item.childCount)")
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      if item.planCount > 0 {
        Text("关联计划：\(item.planCount)")
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      if let state = detail?.state, !state.isEmpty {
        Text("状态：\(state)")
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      Spacer()
    }
  }

  private var editForm: some View {
    VStack(alignment: .leading, spacing: 10) {
      fieldBlock("需求标题") {
        TextField("需求标题", text: $editTitle)
          .textFieldStyle(.plain)
          .font(.system(size: 13))
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
          .background(RoundedRectangle(cornerRadius: 7).fill(theme.surfaces.input.color))
          .overlay(
            RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      }

      fieldBlock("预期结果 (Outcome)") {
        TextEditor(text: $editOutcome)
          .font(.system(size: 12.5))
          .frame(height: 70)
          .overlay(
            RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      }

      fieldBlock("验收标准（每行一条）") {
        TextEditor(text: $editCriteriaText)
          .font(.system(size: 12))
          .frame(height: 64)
          .overlay(
            RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      }

      fieldBlock("剩余工作（每行一条，完成前需清空）") {
        TextEditor(text: $editRemainingText)
          .font(.system(size: 12))
          .frame(height: 54)
          .overlay(
            RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      }

      HStack(spacing: 10) {
        Text("优先级")
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        HStack(spacing: 4) {
          ForEach(priorities, id: \.id) { entry in
            let selected = editPriority == entry.id
            Button {
              editPriority = entry.id
            } label: {
              Text(entry.label)
                .font(.system(size: 12, weight: selected ? .semibold : .regular))
                .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
                .padding(.horizontal, 12)
                .padding(.vertical, 4)
                .background(
                  RoundedRectangle(cornerRadius: 6)
                    .fill(selected ? theme.surfaces.sidebarSelection.color : Color.clear)
                )
            }
            .buttonStyle(.plain)
          }
        }
        .padding(3)
        .background(RoundedRectangle(cornerRadius: 8).fill(theme.surfaces.input.color))
        Spacer()
      }
    }
  }

  private var completeEvidenceBox: some View {
    let hasRemaining = !(detail?.remainingWork.isEmpty ?? true)
    let canConfirm =
      !saving
      && !evidenceInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && (!hasRemaining || confirmClearRemaining)
    return VStack(alignment: .leading, spacing: 8) {
      Text("标记完成 — 验收证据（每行一条，如 commit 或测试结果）")
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
      TextEditor(text: $evidenceInput)
        .font(.system(size: 12, design: .monospaced))
        .frame(height: 56)
        .overlay(
          RoundedRectangle(cornerRadius: 7).stroke(theme.strokes.hairline.color, lineWidth: 0.75))
      if hasRemaining {
        Button {
          confirmClearRemaining.toggle()
        } label: {
          HStack(spacing: 6) {
            ForgeIcon(confirmClearRemaining ? .checkCircle : .circle, size: 13)
              .foregroundStyle(
                confirmClearRemaining
                  ? theme.semantic.accent.color
                  : theme.semantic.decision.color
              )
            Text("确认当前剩余工作均已处理，允许清空剩余工作并完成任务")
              .font(.system(size: 11.5))
              .foregroundStyle(theme.semantic.decision.color)
          }
        }
        .buttonStyle(.plain)
      }
      HStack {
        Spacer()
        Button("取消") {
          completingMode = false
          confirmClearRemaining = false
        }
        .buttonStyle(.forgeGhost)
        Button(saving ? "提交中…" : "确认完成") { submitStateTransition("completed") }
          .buttonStyle(.forgePrimary)
          .disabled(!canConfirm)
      }
    }
    .padding(12)
    .background(RoundedRectangle(cornerRadius: 10).fill(theme.surfaces.controlSecondary.color))
  }

  private var footerBar: some View {
    HStack(spacing: 8) {
      if isEditing {
        Button("取消编辑") {
          isEditing = false
          actionError = nil
        }
        .buttonStyle(.forgeGhost)
        Spacer()
        Button(saving ? "保存中…" : "保存修改") { saveRevision() }
          .buttonStyle(.forgePrimary)
          .keyboardShortcut(.return, modifiers: .command)
          .disabled(
            saving
              || editTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
              || editOutcome.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
          )
      } else {
        Button("查看活动") {
          dismiss()
          onOpenActivity(item.activity?.id ?? item.record.recordId)
        }
        .buttonStyle(.forgeSecondary)

        if onTransition != nil, let detail {
          Menu {
            if detail.state != "completed" {
              Button("标记为已完成…") {
                evidenceInput = detail.acceptedEvidenceRefs.joined(separator: "\n")
                confirmClearRemaining = detail.remainingWork.isEmpty
                completingMode = true
                actionError = nil
              }
            }
            if detail.state != "open" {
              Button("重新打开") { submitStateTransition("open") }
            }
            if detail.state != "cancelled" {
              Button("取消该需求") { submitStateTransition("cancelled") }
            }
          } label: {
            Text("状态")
              .font(.system(size: 12.5, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
              .padding(.horizontal, 10)
              .frame(height: 28)
              .background(
                theme.surfaces.controlSecondary.color, in: RoundedRectangle(cornerRadius: 7))
          }
          .menuStyle(.borderlessButton)
          .fixedSize()
          .disabled(saving)
        }

        Spacer()
        Button("让 Bot 推进") {
          dismiss()
          onContinueInBot(item)
        }
        .buttonStyle(.forgePrimary)
      }
    }
  }

  private func detailSection<Content: View>(_ title: String, @ViewBuilder content: () -> Content)
    -> some View
  {
    VStack(alignment: .leading, spacing: 5) {
      Text(title)
        .font(.system(size: 11.5, weight: .semibold))
        .foregroundStyle(theme.ink.tertiary.color)
      content()
    }
  }

  private func fieldBlock<Content: View>(_ title: String, @ViewBuilder content: () -> Content)
    -> some View
  {
    VStack(alignment: .leading, spacing: 4) {
      Text(title)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
      content()
    }
  }

  private func beginEditing() {
    guard let detail else { return }
    editTitle = detail.title
    editOutcome = detail.outcomeStatement
    editCriteriaText = detail.acceptanceCriteria.joined(separator: "\n")
    editRemainingText = detail.remainingWork.joined(separator: "\n")
    let rawPriority = (detail.priority ?? "normal").lowercased()
    editPriority = rawPriority == "medium" ? "normal" : rawPriority
    actionError = nil
    completingMode = false
    isEditing = true
  }

  private func refreshDetail() async {
    guard let loadDetail else { return }
    loadingDetail = true
    detailError = nil
    defer { loadingDetail = false }
    do {
      detail = try await loadDetail()
    } catch {
      detailError = error.localizedDescription
    }
  }

  private func parsedLines(_ text: String) -> [String] {
    text.components(separatedBy: .newlines)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
  }

  private func saveRevision() {
    guard let detail, let onRevise else { return }
    saving = true
    actionError = nil
    let criteria = parsedLines(editCriteriaText)
    let remaining = parsedLines(editRemainingText)
    Task {
      let err = await onRevise(
        detail.revision, editTitle, editOutcome, criteria, editPriority, remaining)
      saving = false
      if let err {
        actionError = err
      } else {
        isEditing = false
        await refreshDetail()
      }
    }
  }

  private func submitStateTransition(_ targetState: String) {
    guard let detail, let onTransition else { return }
    saving = true
    actionError = nil
    let refs: [String]? = targetState == "completed" ? parsedLines(evidenceInput) : nil
    let remaining: [String]? = targetState == "completed" ? [] : nil
    Task {
      let err = await onTransition(
        detail.revision, detail.title, detail.outcomeStatement, detail.acceptanceCriteria,
        targetState, refs, remaining)
      saving = false
      if let err {
        actionError = err
      } else {
        completingMode = false
        await refreshDetail()
      }
    }
  }
}
