import ForgeExtensionHost
import SwiftUI

@MainActor
final class BotInspectorDiffState: ObservableObject {
  @Published var expandedDiffPaths: Set<String> = []
  @Published var showStagedChanges = false
  @Published var perFileDiffSections: [String: BotInspectorPanel.FileDiffSection] = [:]
  @Published var loadingDiffPaths: Set<String> = []
  @Published var untrackedPreviews: [String: BotInspectorPanel.UntrackedFilePreview] = [:]
  @Published var loadingUntrackedPaths: Set<String> = []
  @Published var pendingRevertTarget: AgentGitDiff?
  @Published var pendingSheetRevertTarget: AgentGitDiff?
  @Published var revertingPath: String?
  @Published var showFullDiffSheet = false
  @Published var fullDiffInitialPath: String?
  @Published var diffFileFilter = ""
  @Published var showCommitBar = false
  @Published var commitMessageInput = ""
  @Published var isCommitting = false
  @Published var commitStatusMessage: String?
  @Published var commitStatusIsError = false
}

extension BotInspectorPanel {
  var expandedDiffPaths: Set<String> {
    get { diffState.expandedDiffPaths }
    nonmutating set { diffState.expandedDiffPaths = newValue }
  }
  var showStagedChanges: Bool {
    get { diffState.showStagedChanges }
    nonmutating set { diffState.showStagedChanges = newValue }
  }
  var perFileDiffSections: [String: FileDiffSection] {
    get { diffState.perFileDiffSections }
    nonmutating set { diffState.perFileDiffSections = newValue }
  }
  var loadingDiffPaths: Set<String> {
    get { diffState.loadingDiffPaths }
    nonmutating set { diffState.loadingDiffPaths = newValue }
  }
  var untrackedPreviews: [String: UntrackedFilePreview] {
    get { diffState.untrackedPreviews }
    nonmutating set { diffState.untrackedPreviews = newValue }
  }
  var loadingUntrackedPaths: Set<String> {
    get { diffState.loadingUntrackedPaths }
    nonmutating set { diffState.loadingUntrackedPaths = newValue }
  }
  var pendingRevertTarget: AgentGitDiff? {
    get { diffState.pendingRevertTarget }
    nonmutating set { diffState.pendingRevertTarget = newValue }
  }
  var pendingSheetRevertTarget: AgentGitDiff? {
    get { diffState.pendingSheetRevertTarget }
    nonmutating set { diffState.pendingSheetRevertTarget = newValue }
  }
  var revertingPath: String? {
    get { diffState.revertingPath }
    nonmutating set { diffState.revertingPath = newValue }
  }
  var showFullDiffSheet: Bool {
    get { diffState.showFullDiffSheet }
    nonmutating set { diffState.showFullDiffSheet = newValue }
  }
  var fullDiffInitialPath: String? {
    get { diffState.fullDiffInitialPath }
    nonmutating set { diffState.fullDiffInitialPath = newValue }
  }
  var diffFileFilter: String {
    get { diffState.diffFileFilter }
    nonmutating set { diffState.diffFileFilter = newValue }
  }
  var showCommitBar: Bool {
    get { diffState.showCommitBar }
    nonmutating set { diffState.showCommitBar = newValue }
  }
  var commitMessageInput: String {
    get { diffState.commitMessageInput }
    nonmutating set { diffState.commitMessageInput = newValue }
  }
  var isCommitting: Bool {
    get { diffState.isCommitting }
    nonmutating set { diffState.isCommitting = newValue }
  }
  var commitStatusMessage: String? {
    get { diffState.commitStatusMessage }
    nonmutating set { diffState.commitStatusMessage = newValue }
  }
  var commitStatusIsError: Bool {
    get { diffState.commitStatusIsError }
    nonmutating set { diffState.commitStatusIsError = newValue }
  }

  var fullDiffViewerSheet: some View {
    ForgeGitDiffViewerSheet(
      model: model,
      showStagedChanges: $diffState.showStagedChanges,
      pendingRevertTarget: $diffState.pendingSheetRevertTarget,
      initialPath: fullDiffInitialPath,
      onDismiss: { showFullDiffSheet = false },
      onRefresh: { staged in
        resetDiffCaches()
        Task { await model.refreshAgentChanges(staged: staged) }
      },
      onRequestRevertFile: { path in
        revertingPath = path
        Task {
          let reviewed = await model.reviewAgentChanges(paths: [path], staged: false)
          if revertingPath == path { revertingPath = nil }
          guard let reviewed,
            NativeWorkspace.reviewedChangesAreRestorable(
              reviewed, repoId: model.repoId, checkoutId: model.checkoutId
            )
          else { return }
          pendingSheetRevertTarget = reviewed
        }
      },
      onConfirmRevert: { target in
        confirmRevertTarget(target)
      },
      loadPerFileSection: { path, staged in
        do {
          let diff = try await model.loadAgentChanges(paths: [path], staged: staged)
          let parsed = Self.parseFileDiffSections(from: diff.patch)
          if let match = parsed[path] ?? parsed.values.first {
            return .success(match)
          }
          return .success(
            FileDiffSection(
              path: path,
              additions: 0,
              deletions: 0,
              lines: diff.patch.isEmpty ? [] : diff.patch.components(separatedBy: .newlines)
            )
          )
        } catch {
          return .failure(error)
        }
      },
      loadUntrackedPreview: { path in
        let checkoutRoot = gitContextStore.checkoutRoot?.path
        return await Task.detached(priority: .userInitiated) {
          Self.loadUntrackedPreview(checkoutRoot: checkoutRoot, relativePath: path)
        }.value
      }
    )
  }

  @ViewBuilder
  func changesToolbarTrailingActions(
    activeSnapshot: AgentGitDiff?,
    allChangedPaths: [String],
    changedPaths: [String],
    untrackedSet: Set<String>,
    sectionsByPath: [String: FileDiffSection],
    allExpanded: Bool
  ) -> some View {
    ForgeFlatIconButton(
      systemName: "arrow.clockwise",
      helpText: L10n.t("common.refresh")
    ) {
      resetDiffCaches()
      Task { await model.refreshAgentChanges(staged: showStagedChanges) }
    }
    if !allChangedPaths.isEmpty {
      ForgeFlatIconButton(
        systemName: allExpanded ? "rectangle.compress.vertical" : "rectangle.expand.vertical",
        helpText: L10n.t(allExpanded ? "diffViewer.collapseAll" : "diffViewer.expandAll")
      ) {
        if allExpanded {
          expandedDiffPaths.removeAll()
        } else {
          for path in allChangedPaths {
            let key = Self.diffScopeKey(staged: showStagedChanges, path: path)
            expandedDiffPaths.insert(key)
            if untrackedSet.contains(path) {
              if untrackedPreviews[key] == nil && !loadingUntrackedPaths.contains(key) {
                fetchUntrackedPreview(path: path, scopeKey: key)
              }
            } else if sectionsByPath[path] == nil && perFileDiffSections[key] == nil && !loadingDiffPaths.contains(key) {
              fetchPerFileDiff(path: path, scopeKey: key, staged: showStagedChanges)
            }
          }
        }
      }
      let commitEligibility = ForgeGitDiffParser.commitEligibility(for: activeSnapshot)
      ForgeFlatIconButton(
        systemName: "checkmark.circle",
        helpText: commitEligibility.isEligible
          ? L10n.t("diffViewer.commitAction")
          : commitEligibility.helpMessage
      ) {
        withAnimation(ForgeTheme.interactiveSpring) {
          showCommitBar.toggle()
          commitStatusMessage = nil
          commitStatusIsError = false
        }
      }
      .disabled(!commitEligibility.isEligible)
      ForgeFlatIconButton(
        systemName: "arrow.up.left.and.arrow.down.right",
        helpText: L10n.t("diffViewer.openFullViewer")
      ) {
        fullDiffInitialPath = changedPaths.first
        showFullDiffSheet = true
      }
    }
  }

  func changesInlineCommitBar(activeSnapshot: AgentGitDiff?) -> some View {
    let eligibility = ForgeGitDiffParser.commitEligibility(for: activeSnapshot)
    let performInlineCommit: () -> Void = {
      guard !isCommitting else { return }
      let rawMessage = commitMessageInput
      guard !rawMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
        let snap = activeSnapshot
      else { return }
      isCommitting = true
      commitStatusMessage = nil
      commitStatusIsError = false
      Task {
        let outcome = await ForgeGitDiffStyle.performCommit(
          model: model,
          snapshot: snap,
          rawMessage: rawMessage,
          eligibility: eligibility
        )
        isCommitting = false
        commitStatusIsError = outcome.isError
        commitStatusMessage = outcome.statusMessage
        if outcome.ok {
          commitMessageInput = ""
          showCommitBar = false
        }
      }
    }
    return VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 6) {
        TextField(L10n.t("diffViewer.commitPlaceholder"), text: $diffState.commitMessageInput)
          .textFieldStyle(.plain)
          .font(.system(size: 11.5))
          .padding(.horizontal, 8)
          .padding(.vertical, 5)
          .background(
            theme.surfaces.canvasRecessed.color,
            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
              .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
          )
          .onSubmit(performInlineCommit)
        Button(action: performInlineCommit) {
          if isCommitting {
            ProgressView().controlSize(.mini)
          } else {
            Text(L10n.t("diffViewer.commitAction"))
              .font(.system(size: 11, weight: .medium))
          }
        }
        .buttonStyle(.forgeSecondary)
        .disabled(
          isCommitting
            || !eligibility.isEligible
            || commitMessageInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        )
      }
      if let commitStatusMessage {
        Text(commitStatusMessage)
          .font(.system(size: 10.5))
          .foregroundStyle(commitStatusIsError ? theme.semantic.failed.color : theme.semantic.delivered.color)
          .lineLimit(2)
      } else {
        Text(eligibility.helpMessage)
          .font(.system(size: 10.5))
          .foregroundStyle(theme.ink.tertiary.color)
          .lineLimit(1)
      }
    }
  }

  var changesFileFilterBar: some View {
    HStack(spacing: 6) {
      ForgeIcon(systemName: "magnifyingglass", size: 10.5)
        .foregroundStyle(theme.ink.tertiary.color)
      TextField(L10n.t("diffViewer.filterPlaceholder"), text: $diffState.diffFileFilter)
        .textFieldStyle(.plain)
        .font(.system(size: 11.5))
      if !diffFileFilter.isEmpty {
        Button {
          diffFileFilter = ""
        } label: {
          ForgeIcon(systemName: "xmark.circle.fill", size: 10.5)
            .foregroundStyle(theme.ink.tertiary.color)
        }
        .buttonStyle(.plain)
        .help(L10n.t("common.clearSearch"))
        .accessibilityLabel(L10n.t("common.clearSearch"))
      }
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 5)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 6, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 6, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
  }

  func diffNumberedLineRow(
    _ entry: ForgeGitDiffLine,
    language: ForgeSyntaxHighlighter.Language?,
    hPad: CGFloat
  ) -> some View {
    let color = ForgeGitDiffStyle.lineColor(for: entry.kind, theme: theme)
    return HStack(alignment: .top, spacing: 0) {
      if entry.kind == .hunkHeader || entry.kind == .metaHeader {
        Text(entry.text)
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(entry.kind == .hunkHeader ? theme.semantic.accent.color : theme.ink.tertiary.color)
          .textSelection(.enabled)
          .padding(.horizontal, hPad)
          .padding(.vertical, 2)
      } else {
        Text(entry.newLineNumber.map(String.init) ?? entry.oldLineLabel)
          .font(.system(size: 9.5, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
          .frame(width: 30, alignment: .trailing)
          .padding(.trailing, 6)
        Text(ForgeSyntaxHighlighter.diffAttributedLine(
          entry.text, kind: entry.kind, language: language, isDark: theme.isDark,
          baseColor: entry.kind == .added || entry.kind == .removed ? theme.ink.primary.color : color,
          prefixColor: color
        ))
        .font(.system(size: 10.5, design: .monospaced))
        .textSelection(.enabled)
      }
    }
    .padding(.trailing, hPad)
    .padding(.vertical, 1)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(ForgeGitDiffStyle.backgroundColor(for: entry.kind, theme: theme))
  }

  func diffLineRow(_ line: String, language: ForgeSyntaxHighlighter.Language?, hPad: CGFloat) -> some View {
    let kind = ForgeInlineDiffHelper.classifyLine(line)
    let color = ForgeGitDiffStyle.lineColor(for: kind, theme: theme)
    return Text(ForgeSyntaxHighlighter.diffAttributedLine(
      line, kind: kind, language: language, isDark: theme.isDark,
      baseColor: kind == .added || kind == .removed ? theme.ink.primary.color : color, prefixColor: color
    ))
    .font(.system(size: 10.5, design: .monospaced)).textSelection(.enabled)
    .padding(.horizontal, hPad).padding(.vertical, 1)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(ForgeGitDiffStyle.backgroundColor(for: kind, theme: theme))
  }
}
