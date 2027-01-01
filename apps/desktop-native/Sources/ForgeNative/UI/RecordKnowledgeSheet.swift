import SwiftUI

struct RecordKnowledgeSheet: View {
  let repoId: String?
  let checkoutId: String?
  let onDismiss: () -> Void
  let onSaved: () -> Void

  @State private var summary = ""
  @State private var concept = ""
  @State private var scope: String
  @State private var saving = false
  @State private var errorMessage: String?
  @Environment(\.forgeTheme) private var theme

  private var hasBoundProject: Bool {
    repoId != nil && checkoutId != nil
  }

  init(
    repoId: String?,
    checkoutId: String?,
    onDismiss: @escaping () -> Void,
    onSaved: @escaping () -> Void
  ) {
    self.repoId = repoId
    self.checkoutId = checkoutId
    self.onDismiss = onDismiss
    self.onSaved = onSaved
    self._scope = State(initialValue: (repoId != nil && checkoutId != nil) ? "project" : "workspace")
  }

  private var normalizedConcept: String {
    let trimmed = concept.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return trimmed.isEmpty ? (scope == "workspace" ? "workspace.note" : "project.note") : trimmed
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack {
        Text(L10n.t("knowledgeWorkspace.addSheetTitle"))
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        ForgeFlatIconButton(systemName: "xmark", helpText: L10n.t("botComposerRouting.close")) {
          onDismiss()
        }
      }

      VStack(alignment: .leading, spacing: 6) {
        Text(L10n.t("knowledgeWorkspace.scopeLabel"))
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        HStack(spacing: 8) {
          Button(L10n.t("knowledgeWorkspace.scopeWorkspace")) { scope = "workspace" }
            .buttonStyle(scope == "workspace" ? .forgePrimary(size: .sm) : .forgeSecondary(size: .sm))
          Button(L10n.t("knowledgeWorkspace.scopeProject")) { scope = "project" }
            .buttonStyle(scope == "project" ? .forgePrimary(size: .sm) : .forgeSecondary(size: .sm))
            .disabled(!hasBoundProject)
        }
        if !hasBoundProject {
          Text(L10n.t("knowledgeWorkspace.workspaceGlobalDefault"))
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }

      VStack(alignment: .leading, spacing: 6) {
        Text(L10n.t("knowledgeWorkspace.conceptLabel"))
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        TextField(L10n.t("knowledgeWorkspace.conceptPlaceholder"), text: $concept)
          .textFieldStyle(.plain)
          .font(.system(size: 12.5, design: .monospaced))
          .padding(.horizontal, 10)
          .padding(.vertical, 8)
          .background(
            theme.surfaces.canvasRecessed.color,
            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
          )
        Text(L10n.t("knowledgeWorkspace.conceptHint"))
          .font(.system(size: 10.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }

      VStack(alignment: .leading, spacing: 6) {
        Text(L10n.t("knowledgeWorkspace.summaryLabel"))
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        TextEditor(text: $summary)
          .font(.system(size: 13))
          .scrollContentBackground(.hidden)
          .padding(8)
          .frame(minHeight: 110, maxHeight: 160)
          .background(
            theme.surfaces.canvasRecessed.color,
            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
          )
      }

      if let errorMessage {
        Text(errorMessage)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
      }

      HStack(spacing: 8) {
        Spacer()
        Button(L10n.t("browser.tab.cancel")) { onDismiss() }
          .buttonStyle(.forgeGhost)
        Button(saving ? L10n.t("knowledgeWorkspace.saving") : L10n.t("knowledgeWorkspace.save")) {
          Task { await submit() }
        }
        .buttonStyle(.forgePrimary)
        .disabled(saving || summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }
    .padding(22)
    .frame(width: 460)
    .background(theme.surfaces.warmCanvas.color)
  }

  static func requestArgs(
    scope: String,
    summary: String,
    concept: String,
    repoId: String?,
    checkoutId: String?,
    requestId: String = "ui-knowledge-\(UUID().uuidString.lowercased())"
  ) -> [String: Any] {
    var args: [String: Any] = [
      "requestId": requestId,
      "scope": scope,
      "summary": summary,
      "concept": concept,
    ]
    if scope == "project", let repoId, !repoId.isEmpty {
      args["repoId"] = repoId
      if let checkoutId, !checkoutId.isEmpty {
        args["checkoutId"] = checkoutId
      }
    }
    return args
  }

  private func submit() async {
    if scope == "project", (repoId == nil || checkoutId == nil) {
      errorMessage = L10n.t("knowledgeWorkspace.selectProjectToRecord")
      return
    }
    let cleanSummary = summary.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSummary.isEmpty else { return }
    saving = true
    errorMessage = nil
    defer { saving = false }
    do {
      let args = Self.requestArgs(
        scope: scope,
        summary: cleanSummary,
        concept: normalizedConcept,
        repoId: repoId,
        checkoutId: checkoutId
      )
      _ = try await ForgeBridge.request("record_user_knowledge", args)
      onSaved()
    } catch {
      errorMessage = L10n.t(
        "knowledgeWorkspace.saveFailed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
    }
  }
}
