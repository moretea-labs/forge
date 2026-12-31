import ForgeExtensionHost
import SwiftUI

@MainActor
final class ForgeGitDiffViewerState: ObservableObject {
  @Published var viewMode: ForgeGitDiffViewMode = .unified
  @Published var selectedPath: String?
  @Published var filterQuery = ""
  @Published var loadedSections: [String: BotInspectorPanel.FileDiffSection] = [:]
  @Published var loadingPaths: Set<String> = []
  @Published var diffScopeGeneration = 0
  @Published var loadErrors: [String: String] = [:]
  @Published var untrackedPreviews: [String: BotInspectorPanel.UntrackedFilePreview] = [:]
  @Published var showCommitBar = false
  @Published var commitMessage = ""
  @Published var isCommitting = false
  @Published var commitStatusMessage: String?
  @Published var commitStatusIsError = false
  @Published var activeHunkIndex = 0
  @Published var cachedSnapshotKey = ""
  @Published var cachedSnapshotSections: [String: BotInspectorPanel.FileDiffSection] = [:]
  @Published var cachedRenderedDiffKey = ""
  @Published var cachedNumberedLines: [ForgeGitDiffLine] = []
  @Published var cachedSplitRows: [ForgeGitDiffSplitRow] = []
  @Published var cachedUnifiedHunkIDs: [Int] = []
  @Published var cachedSplitHunkIDs: [Int] = []
  @Published var cachedWordHighlights: [Int: [Range<Int>]] = [:]
  @Published var selectedCommitPaths: Set<String> = []
  @Published var reviewedPaths: Set<String> = []
  @Published var isMutatingStage = false

  init(initialPath: String? = nil) {
    self.selectedPath = initialPath
  }
}

extension ForgeGitDiffViewerSheet {
  var viewMode: ForgeGitDiffViewMode {
    get { viewerState.viewMode }
    nonmutating set { viewerState.viewMode = newValue }
  }
  var selectedPath: String? {
    get { viewerState.selectedPath }
    nonmutating set { viewerState.selectedPath = newValue }
  }
  var filterQuery: String {
    get { viewerState.filterQuery }
    nonmutating set { viewerState.filterQuery = newValue }
  }
  var loadedSections: [String: BotInspectorPanel.FileDiffSection] {
    get { viewerState.loadedSections }
    nonmutating set { viewerState.loadedSections = newValue }
  }
  var loadingPaths: Set<String> {
    get { viewerState.loadingPaths }
    nonmutating set { viewerState.loadingPaths = newValue }
  }
  var diffScopeGeneration: Int {
    get { viewerState.diffScopeGeneration }
    nonmutating set { viewerState.diffScopeGeneration = newValue }
  }
  var loadErrors: [String: String] {
    get { viewerState.loadErrors }
    nonmutating set { viewerState.loadErrors = newValue }
  }
  var untrackedPreviews: [String: BotInspectorPanel.UntrackedFilePreview] {
    get { viewerState.untrackedPreviews }
    nonmutating set { viewerState.untrackedPreviews = newValue }
  }
  var showCommitBar: Bool {
    get { viewerState.showCommitBar }
    nonmutating set { viewerState.showCommitBar = newValue }
  }
  var commitMessage: String {
    get { viewerState.commitMessage }
    nonmutating set { viewerState.commitMessage = newValue }
  }
  var isCommitting: Bool {
    get { viewerState.isCommitting }
    nonmutating set { viewerState.isCommitting = newValue }
  }
  var commitStatusMessage: String? {
    get { viewerState.commitStatusMessage }
    nonmutating set { viewerState.commitStatusMessage = newValue }
  }
  var commitStatusIsError: Bool {
    get { viewerState.commitStatusIsError }
    nonmutating set { viewerState.commitStatusIsError = newValue }
  }
  var activeHunkIndex: Int {
    get { viewerState.activeHunkIndex }
    nonmutating set { viewerState.activeHunkIndex = newValue }
  }
  var cachedSnapshotKey: String {
    get { viewerState.cachedSnapshotKey }
    nonmutating set { viewerState.cachedSnapshotKey = newValue }
  }
  var cachedSnapshotSections: [String: BotInspectorPanel.FileDiffSection] {
    get { viewerState.cachedSnapshotSections }
    nonmutating set { viewerState.cachedSnapshotSections = newValue }
  }
  var cachedRenderedDiffKey: String {
    get { viewerState.cachedRenderedDiffKey }
    nonmutating set { viewerState.cachedRenderedDiffKey = newValue }
  }
  var cachedNumberedLines: [ForgeGitDiffLine] {
    get { viewerState.cachedNumberedLines }
    nonmutating set { viewerState.cachedNumberedLines = newValue }
  }
  var cachedSplitRows: [ForgeGitDiffSplitRow] {
    get { viewerState.cachedSplitRows }
    nonmutating set { viewerState.cachedSplitRows = newValue }
  }
  var cachedUnifiedHunkIDs: [Int] {
    get { viewerState.cachedUnifiedHunkIDs }
    nonmutating set { viewerState.cachedUnifiedHunkIDs = newValue }
  }
  var cachedSplitHunkIDs: [Int] {
    get { viewerState.cachedSplitHunkIDs }
    nonmutating set { viewerState.cachedSplitHunkIDs = newValue }
  }
  var cachedWordHighlights: [Int: [Range<Int>]] {
    get { viewerState.cachedWordHighlights }
    nonmutating set { viewerState.cachedWordHighlights = newValue }
  }
  var selectedCommitPaths: Set<String> {
    get { viewerState.selectedCommitPaths }
    nonmutating set { viewerState.selectedCommitPaths = newValue }
  }
  var reviewedPaths: Set<String> {
    get { viewerState.reviewedPaths }
    nonmutating set { viewerState.reviewedPaths = newValue }
  }
  var isMutatingStage: Bool {
    get { viewerState.isMutatingStage }
    nonmutating set { viewerState.isMutatingStage = newValue }
  }

  var effectiveCommitPaths: [String] {
    if selectedCommitPaths.isEmpty { return trackedPaths }
    return trackedPaths.filter { selectedCommitPaths.contains($0) }
  }

  var reviewedCountInView: Int {
    allPaths.filter { reviewedPaths.contains($0) }.count
  }

  var sidebarBatchBar: some View {
    let allSelected = !filteredPaths.isEmpty && filteredPaths.allSatisfy { selectedCommitPaths.contains($0) }
    let batchTargets = selectedCommitPaths.isEmpty
      ? filteredPaths
      : filteredPaths.filter { selectedCommitPaths.contains($0) }
    return HStack(spacing: 6) {
      Button {
        if allSelected {
          selectedCommitPaths.subtract(filteredPaths)
        } else {
          selectedCommitPaths.formUnion(filteredPaths)
        }
      } label: {
        ForgeIcon(systemName: allSelected ? "checkmark.square.fill" : "square", size: 11.5)
          .foregroundStyle(allSelected ? theme.semantic.accent.color : theme.ink.tertiary.color)
      }
      .buttonStyle(.plain)
      .help(L10n.t("diffViewer.toggleSelectAll"))
      .accessibilityLabel(L10n.t("diffViewer.toggleSelectAll"))

      Button {
        if showStagedChanges {
          unstagePaths(batchTargets)
        } else {
          stagePaths(batchTargets)
        }
      } label: {
        HStack(spacing: 3) {
          if isMutatingStage {
            ProgressView().controlSize(.mini)
          } else {
            ForgeIcon(systemName: showStagedChanges ? "minus.circle" : "plus.circle", size: 10.5)
          }
          Text(
            selectedCommitPaths.isEmpty
              ? L10n.t(showStagedChanges ? "diffViewer.unstageAll" : "diffViewer.stageAll")
              : String(
                format: L10n.t(showStagedChanges ? "diffViewer.unstageSelected" : "diffViewer.stageSelected"),
                batchTargets.count
              )
          )
          .font(.system(size: 10.5, weight: .medium))
        }
      }
      .buttonStyle(.forgeGhost)
      .disabled(isMutatingStage || batchTargets.isEmpty)

      Spacer(minLength: 4)

      if reviewedCountInView > 0 {
        Text("✓ \(reviewedCountInView)/\(allPaths.count)")
          .font(.system(size: 10, weight: .medium, design: .monospaced))
          .foregroundStyle(theme.semantic.delivered.color)
          .help(String(format: L10n.t("diffViewer.reviewedProgress"), reviewedCountInView, allPaths.count))
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 5)
    .background(theme.surfaces.canvasRecessed.color.opacity(0.35))
  }

  func sidebarRow(path: String) -> some View {
    let isSelected = currentSelectedPath == path
    let isUntracked = untrackedSet.contains(path)
    let isChecked = selectedCommitPaths.contains(path)
    let isReviewed = reviewedPaths.contains(path)
    let section = sectionsByPath[path] ?? loadedSections[scopeKey(for: path)]
    let display = ForgeGitDiffParser.fileDisplayName(path)

    return HStack(spacing: 5) {
      Button {
        if isChecked { selectedCommitPaths.remove(path) } else { selectedCommitPaths.insert(path) }
      } label: {
        ForgeIcon(systemName: isChecked ? "checkmark.square.fill" : "square", size: 11)
          .foregroundStyle(isChecked ? theme.semantic.accent.color : theme.ink.tertiary.color.opacity(0.75))
      }
      .buttonStyle(.plain)
      .help(L10n.t("diffViewer.toggleSelectFile"))
      .accessibilityLabel(L10n.t("diffViewer.toggleSelectFile"))

      Button {
        selectedPath = path
      } label: {
        HStack(spacing: 5) {
          VStack(alignment: .leading, spacing: 2) {
            Text(display.name)
              .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium, design: .monospaced))
              .foregroundStyle(isReviewed ? theme.ink.secondary.color : theme.ink.primary.color)
              .lineLimit(1)
              .truncationMode(.middle)
            if let dir = display.directory {
              Text(dir)
                .font(.system(size: 10, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
                .lineLimit(1)
                .truncationMode(.head)
            }
          }
          Spacer(minLength: 2)
          if isUntracked {
            ForgeMetaBadge(text: L10n.t("botInspector.untracked"), tone: .neutral)
          } else if let section {
            HStack(spacing: 3) {
              if section.additions > 0 {
                Text("+\(section.additions)")
                  .font(.system(size: 10, weight: .medium, design: .monospaced))
                  .foregroundStyle(theme.semantic.delivered.color)
              }
              if section.deletions > 0 {
                Text("-\(section.deletions)")
                  .font(.system(size: 10, weight: .medium, design: .monospaced))
                  .foregroundStyle(theme.semantic.failed.color)
              }
            }
          }
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      Button {
        toggleReviewed(path)
      } label: {
        ForgeIcon(systemName: isReviewed ? "checkmark.circle.fill" : "circle", size: 11)
          .foregroundStyle(isReviewed ? theme.semantic.delivered.color : theme.ink.tertiary.color.opacity(0.55))
      }
      .buttonStyle(.plain)
      .help(L10n.t(isReviewed ? "diffViewer.unmarkReviewed" : "diffViewer.markReviewed"))
      .accessibilityLabel(L10n.t(isReviewed ? "diffViewer.unmarkReviewed" : "diffViewer.markReviewed"))

      Button {
        if showStagedChanges { unstagePaths([path]) } else { stagePaths([path]) }
      } label: {
        ForgeIcon(systemName: showStagedChanges ? "minus.circle" : "plus.circle", size: 11)
          .foregroundStyle(theme.ink.secondary.color)
      }
      .buttonStyle(.plain)
      .disabled(isMutatingStage)
      .help(L10n.t(showStagedChanges ? "diffViewer.unstageFile" : "diffViewer.stageFile"))
      .accessibilityLabel(L10n.t(showStagedChanges ? "diffViewer.unstageFile" : "diffViewer.stageFile"))
    }
    .padding(.horizontal, 7)
    .padding(.vertical, 5)
    .background(
      isSelected ? theme.semantic.accent.color.opacity(theme.isDark ? 0.18 : 0.12) : .clear,
      in: RoundedRectangle(cornerRadius: 6, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 6, style: .continuous)
        .strokeBorder(
          isSelected ? theme.semantic.accent.color.opacity(0.35) : .clear,
          lineWidth: 0.5
        )
    )
    .help(path)
  }

  func toggleReviewed(_ path: String) {
    if reviewedPaths.contains(path) {
      reviewedPaths.remove(path)
    } else {
      reviewedPaths.insert(path)
    }
  }

  func stagePaths(_ paths: [String]) {
    let targets = paths.filter { !$0.isEmpty }
    guard !targets.isEmpty, !isMutatingStage else { return }
    isMutatingStage = true
    commitStatusMessage = nil
    commitStatusIsError = false
    Task {
      let ok = await model.stageAgentFiles(paths: targets, stagedView: showStagedChanges)
      isMutatingStage = false
      if ok {
        selectedCommitPaths.subtract(targets)
        commitStatusIsError = false
        commitStatusMessage = String(format: L10n.t("diffViewer.stageSucceeded"), targets.count)
      } else {
        commitStatusIsError = true
        commitStatusMessage = model.error ?? L10n.t("diffViewer.stageFailed")
      }
    }
  }

  func unstagePaths(_ paths: [String]) {
    let targets = paths.filter { !$0.isEmpty }
    guard !targets.isEmpty, !isMutatingStage else { return }
    isMutatingStage = true
    commitStatusMessage = nil
    commitStatusIsError = false
    Task {
      let ok = await model.unstageAgentFiles(paths: targets, stagedView: showStagedChanges)
      isMutatingStage = false
      if ok {
        selectedCommitPaths.subtract(targets)
        commitStatusIsError = false
        commitStatusMessage = String(format: L10n.t("diffViewer.unstageSucceeded"), targets.count)
      } else {
        commitStatusIsError = true
        commitStatusMessage = model.error ?? L10n.t("diffViewer.unstageFailed")
      }
    }
  }

  func askBotAboutFile(path: String, section: BotInspectorPanel.FileDiffSection?, fixMode: Bool) {
    let excerptLines = (section?.lines ?? []).prefix(120).joined(separator: "\n")
    let prompt: String
    if fixMode {
      prompt = excerptLines.isEmpty
        ? String(format: L10n.t("diffViewer.botFixPromptPathOnly"), path)
        : String(format: L10n.t("diffViewer.botFixPromptWithDiff"), path, excerptLines)
    } else {
      prompt = excerptLines.isEmpty
        ? String(format: L10n.t("diffViewer.botExplainPromptPathOnly"), path)
        : String(format: L10n.t("diffViewer.botExplainPromptWithDiff"), path, excerptLines)
    }
    onDismiss()
    Task {
      await model.send(promptOverride: prompt)
    }
  }

  func performCommit() {
    guard !isCommitting else { return }
    let rawMessage = commitMessage
    let targets = effectiveCommitPaths
    guard !rawMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      let snapshot = activeSnapshot,
      !targets.isEmpty
    else { return }
    isCommitting = true
    commitStatusMessage = nil
    commitStatusIsError = false
    Task {
      let outcome = await ForgeGitDiffStyle.performSelectiveCommit(
        model: model,
        snapshot: snapshot,
        paths: targets,
        rawMessage: rawMessage,
        eligibility: commitEligibility
      )
      isCommitting = false
      commitStatusIsError = outcome.isError
      commitStatusMessage = outcome.statusMessage
      if outcome.ok {
        commitMessage = ""
        selectedCommitPaths.removeAll()
        showCommitBar = false
      }
    }
  }
}

extension ForgeGitDiffStyle {
  @MainActor
  static func performSelectiveCommit(
    model: NativeWorkspace,
    snapshot: AgentGitDiff,
    paths: [String],
    rawMessage: String,
    eligibility: ForgeGitDiffCommitEligibility
  ) async -> CommitOutcome {
    let message = rawMessage.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !message.isEmpty else {
      return CommitOutcome(ok: false, statusMessage: "", isError: false)
    }
    guard eligibility.isEligible else {
      return CommitOutcome(ok: false, statusMessage: eligibility.helpMessage, isError: true)
    }
    let ok = await model.commitAgentPaths(paths: paths, staged: snapshot.staged, message: message)
    if ok {
      return CommitOutcome(ok: true, statusMessage: L10n.t("diffViewer.commitSucceeded"), isError: false)
    }
    return CommitOutcome(
      ok: false,
      statusMessage: model.error ?? L10n.t("diffViewer.commitFailed"),
      isError: true
    )
  }

  @MainActor
  static func performCommit(
    model: NativeWorkspace,
    snapshot: AgentGitDiff,
    rawMessage: String,
    eligibility: ForgeGitDiffCommitEligibility
  ) async -> CommitOutcome {
    let message = rawMessage.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !message.isEmpty else {
      return CommitOutcome(ok: false, statusMessage: "", isError: false)
    }
    guard eligibility.isEligible else {
      return CommitOutcome(ok: false, statusMessage: eligibility.helpMessage, isError: true)
    }
    let ok = snapshot.truncated
      ? await model.commitAgentPaths(paths: snapshot.nameOnly, staged: snapshot.staged, message: message)
      : await model.commitAgentChanges(snapshot, message: message)
    if ok {
      return CommitOutcome(ok: true, statusMessage: L10n.t("diffViewer.commitSucceeded"), isError: false)
    }
    return CommitOutcome(
      ok: false,
      statusMessage: model.error ?? L10n.t("diffViewer.commitFailed"),
      isError: true
    )
  }
}
