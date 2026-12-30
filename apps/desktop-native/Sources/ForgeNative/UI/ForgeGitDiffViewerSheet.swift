import AppKit
import ForgeExtensionHost
import SwiftUI

struct ForgeGitDiffViewerSheet: View {
  let model: NativeWorkspace
  @ObservedObject var gitContextStore: GitContextStore
  @Binding var showStagedChanges: Bool
  @Binding var pendingRevertTarget: AgentGitDiff?
  let initialPath: String?
  let onDismiss: () -> Void
  let onRefresh: (Bool) -> Void
  let onRequestRevertFile: (String) -> Void
  let onConfirmRevert: (AgentGitDiff) -> Void
  let loadPerFileSection: (String, Bool) async -> Result<BotInspectorPanel.FileDiffSection, Error>
  let loadUntrackedPreview: (String) async -> BotInspectorPanel.UntrackedFilePreview

  @State var viewMode: ForgeGitDiffViewMode = .unified
  @State var selectedPath: String?
  @State var filterQuery = ""
  @State var loadedSections: [String: BotInspectorPanel.FileDiffSection] = [:]
  @State var loadingPaths: Set<String> = []
  @State var diffScopeGeneration = 0
  @State var loadErrors: [String: String] = [:]
  @State var untrackedPreviews: [String: BotInspectorPanel.UntrackedFilePreview] = [:]
  @State var copiedPath: String?
  @State var copiedPatchPath: String?
  @State var showCommitBar = false
  @State var commitMessage = ""
  @State var isCommitting = false
  @State var commitStatusMessage: String?
  @State var commitStatusIsError = false
  @State var activeHunkIndex = 0
  @State var cachedSnapshotKey = ""
  @State var cachedSnapshotSections: [String: BotInspectorPanel.FileDiffSection] = [:]
  @State var cachedRenderedDiffKey = ""
  @State var cachedNumberedLines: [ForgeGitDiffLine] = []
  @State var cachedSplitRows: [ForgeGitDiffSplitRow] = []
  @State var cachedUnifiedHunkIDs: [Int] = []
  @State var cachedSplitHunkIDs: [Int] = []

  @Environment(\.forgeTheme) var theme

  init(
    model: NativeWorkspace,
    showStagedChanges: Binding<Bool>,
    pendingRevertTarget: Binding<AgentGitDiff?>,
    initialPath: String? = nil,
    onDismiss: @escaping () -> Void,
    onRefresh: @escaping (Bool) -> Void,
    onRequestRevertFile: @escaping (String) -> Void,
    onConfirmRevert: @escaping (AgentGitDiff) -> Void,
    loadPerFileSection: @escaping (String, Bool) async -> Result<BotInspectorPanel.FileDiffSection, Error>,
    loadUntrackedPreview: @escaping (String) async -> BotInspectorPanel.UntrackedFilePreview
  ) {
    self.model = model
    self._gitContextStore = ObservedObject(wrappedValue: model.gitContextStore)
    self._showStagedChanges = showStagedChanges
    self._pendingRevertTarget = pendingRevertTarget
    self.initialPath = initialPath
    self.onDismiss = onDismiss
    self.onRefresh = onRefresh
    self.onRequestRevertFile = onRequestRevertFile
    self.onConfirmRevert = onConfirmRevert
    self.loadPerFileSection = loadPerFileSection
    self.loadUntrackedPreview = loadUntrackedPreview
    self._selectedPath = State(initialValue: initialPath)
  }

  var activeSnapshot: AgentGitDiff? {
    let snap = gitContextStore.agentChanges
    guard let snap, snap.staged == showStagedChanges else { return nil }
    return snap
  }

  var trackedPaths: [String] { activeSnapshot?.nameOnly ?? [] }

  var untrackedPaths: [String] {
    showStagedChanges ? [] : (activeSnapshot?.untrackedFiles ?? [])
  }

  var untrackedSet: Set<String> { Set(untrackedPaths) }
  var allPaths: [String] { trackedPaths + untrackedPaths }
  var filteredPaths: [String] { ForgeGitDiffParser.filterPaths(allPaths, query: filterQuery) }

  var sectionsByPath: [String: BotInspectorPanel.FileDiffSection] {
    cachedSnapshotSections
  }

  private var commitEligibility: ForgeGitDiffCommitEligibility {
    ForgeGitDiffParser.commitEligibility(for: activeSnapshot)
  }

  private var aggregateStats: (additions: Int, deletions: Int) {
    ForgeGitDiffParser.aggregateLineStats(
      paths: trackedPaths,
      sectionsByPath: sectionsByPath,
      loadedSections: loadedSections,
      scopeKey: { scopeKey(for: $0) }
    )
  }

  private var totalAdditions: Int { aggregateStats.additions }
  private var totalDeletions: Int { aggregateStats.deletions }

  var currentSelectedPath: String? {
    ForgeGitDiffParser.resolveSelectedPath(
      current: selectedPath,
      allPaths: allPaths,
      filteredPaths: filteredPaths
    )
  }

  var body: some View {
    VStack(spacing: 0) {
      headerBar
      Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)

      if showCommitBar {
        commitBar
        Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)
      } else if let commitStatusMessage {
        HStack(spacing: 8) {
          ForgeIcon(
            systemName: commitStatusIsError ? "exclamationmark.triangle" : "checkmark.circle.fill",
            size: 11.5
          )
          .foregroundStyle(commitStatusIsError ? theme.semantic.failed.color : theme.semantic.delivered.color)
          Text(commitStatusMessage)
            .font(.system(size: 11.5))
            .foregroundStyle(commitStatusIsError ? theme.semantic.failed.color : theme.ink.secondary.color)
            .lineLimit(1)
          Spacer()
          Button {
            self.commitStatusMessage = nil
            commitStatusIsError = false
          } label: {
            ForgeIcon(systemName: "xmark", size: 10)
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .background(theme.surfaces.canvasRecessed.color.opacity(0.65))
        Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)
      }

      HStack(spacing: 0) {
        sidebarPane
          .frame(width: 264)
        Rectangle().fill(theme.strokes.hairline.color).frame(width: 0.5)
        detailPane
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .frame(minWidth: 920, idealWidth: 1120, minHeight: 620, idealHeight: 740)
    .background(theme.surfaces.windowBackdrop.color)
    .alert(
      L10n.t("botInspector.revertConfirmTitle"),
      isPresented: Binding(
        get: { pendingRevertTarget != nil },
        set: { if !$0 { pendingRevertTarget = nil } }
      ),
      presenting: pendingRevertTarget
    ) { target in
      Button(L10n.t("botInspector.revertCancel"), role: .cancel) {
        pendingRevertTarget = nil
      }
      Button(L10n.t("botInspector.revertFile"), role: .destructive) {
        pendingRevertTarget = nil
        onConfirmRevert(target)
      }
    } message: { target in
      Text(L10n.t("botInspector.revertConfirmMessage", target.nameOnly.joined(separator: ", ")))
    }
    .onAppear {
      if selectedPath == nil {
        selectedPath = initialPath ?? allPaths.first
      }
      refreshSnapshotAndRenderedCaches(force: true)
      ensureSelectedFileLoaded()
    }
    .onChange(of: selectedPath) { _ in
      activeHunkIndex = 0
      refreshRenderedDiffCache()
      ensureSelectedFileLoaded()
    }
    .onChange(of: viewMode) { _ in
      refreshRenderedDiffCache()
    }
    .onChange(of: showStagedChanges) { _ in
      diffScopeGeneration &+= 1
      loadedSections.removeAll()
      loadErrors.removeAll()
      loadingPaths.removeAll()
      untrackedPreviews.removeAll()
      activeHunkIndex = 0
      commitStatusMessage = nil
      commitStatusIsError = false
      refreshSnapshotAndRenderedCaches(force: true)
      ensureSelectedFileLoaded()
    }
    .onChange(of: activeSnapshot?.head) { _ in
      diffScopeGeneration &+= 1
      loadedSections.removeAll()
      loadErrors.removeAll()
      loadingPaths.removeAll()
      untrackedPreviews.removeAll()
      refreshSnapshotAndRenderedCaches(force: true)
      ensureSelectedFileLoaded()
    }
    .onChange(of: activeSnapshot?.patch) { _ in
      refreshSnapshotAndRenderedCaches(force: false)
    }
  }

  private var headerBar: some View {
    HStack(spacing: 10) {
      HStack(spacing: 7) {
        ForgeIcon(systemName: "doc.text.magnifyingglass", size: 13)
          .foregroundStyle(theme.semantic.accent.color)
        Text(L10n.t("diffViewer.title"))
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
      }

      if let branch = activeSnapshot?.branch, !branch.isEmpty {
        ForgeMetaBadge(text: branch, tone: .neutral)
      }

      if totalAdditions > 0 || totalDeletions > 0 {
        HStack(spacing: 5) {
          if totalAdditions > 0 {
            Text("+\(totalAdditions)")
              .font(.system(size: 11, weight: .semibold, design: .monospaced))
              .foregroundStyle(theme.semantic.delivered.color)
          }
          if totalDeletions > 0 {
            Text("-\(totalDeletions)")
              .font(.system(size: 11, weight: .semibold, design: .monospaced))
              .foregroundStyle(theme.semantic.failed.color)
          }
        }
      }

      Spacer()

      segmentedControl(
        items: [
          (false, L10n.t("botInspector.diffModeUnstaged")),
          (true, L10n.t("botInspector.diffModeStaged")),
        ],
        selection: showStagedChanges
      ) { next in
        guard showStagedChanges != next else { return }
        showStagedChanges = next
        onRefresh(next)
      }

      segmentedControl(
        items: [
          (ForgeGitDiffViewMode.unified, L10n.t("diffViewer.modeUnified")),
          (ForgeGitDiffViewMode.split, L10n.t("diffViewer.modeSplit")),
        ],
        selection: viewMode
      ) { next in
        viewMode = next
      }

      ForgeFlatIconButton(
        systemName: "arrow.clockwise",
        helpText: L10n.t("common.refresh")
      ) {
        loadedSections.removeAll()
        loadErrors.removeAll()
        untrackedPreviews.removeAll()
        onRefresh(showStagedChanges)
      }

      if !allPaths.isEmpty {
        Button {
          withAnimation(ForgeTheme.interactiveSpring) {
            showCommitBar.toggle()
            commitStatusMessage = nil
            commitStatusIsError = false
          }
        } label: {
          HStack(spacing: 4) {
            ForgeIcon(systemName: "checkmark.circle", size: 11.5)
            Text(L10n.t("diffViewer.commitAction"))
              .font(.system(size: 11.5, weight: .medium))
          }
        }
        .buttonStyle(.forgeSecondary)
        .disabled(!commitEligibility.isEligible)
        .help(commitEligibility.helpMessage)
      }

      Button(L10n.t("common.done")) {
        onDismiss()
      }
      .buttonStyle(.forgePrimary)
      .keyboardShortcut(.cancelAction)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
    .background(theme.surfaces.canvasRecessed.color)
  }

  private var commitBar: some View {
    HStack(spacing: 8) {
      ForgeIcon(systemName: "arrow.triangle.branch", size: 11.5)
        .foregroundStyle(theme.ink.tertiary.color)
      TextField(L10n.t("diffViewer.commitPlaceholder"), text: $commitMessage)
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(
          theme.surfaces.input.color,
          in: RoundedRectangle(cornerRadius: 6, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 6, style: .continuous)
            .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
        )
        .onSubmit { performCommit() }

      if case .eligible(let trackedCount) = commitEligibility {
        ForgeMetaBadge(
          text: String(format: L10n.t("diffViewer.commitScopeTracked"), trackedCount),
          tone: .neutral
        )
      }

      if let commitStatusMessage {
        Text(commitStatusMessage)
          .font(.system(size: 11))
          .foregroundStyle(commitStatusIsError ? theme.semantic.failed.color : theme.semantic.delivered.color)
          .lineLimit(1)
      }

      Button(L10n.t("common.cancel")) {
        showCommitBar = false
        commitStatusMessage = nil
        commitStatusIsError = false
      }
      .buttonStyle(.forgeGhost)

      Button {
        performCommit()
      } label: {
        if isCommitting {
          ProgressView().controlSize(.mini)
        } else {
          Text(L10n.t("diffViewer.commitConfirm"))
        }
      }
      .buttonStyle(.forgePrimary)
      .disabled(
        isCommitting
          || !commitEligibility.isEligible
          || commitMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      )
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 8)
    .background(theme.surfaces.canvasRecessed.color.opacity(0.65))
  }

  private var sidebarPane: some View {
    VStack(spacing: 0) {
      HStack(spacing: 6) {
        ForgeIcon(systemName: "magnifyingglass", size: 11)
          .foregroundStyle(theme.ink.tertiary.color)
        TextField(L10n.t("diffViewer.filterPlaceholder"), text: $filterQuery)
          .textFieldStyle(.plain)
          .font(.system(size: 11.5))
        if !filterQuery.isEmpty {
          Button {
            filterQuery = ""
          } label: {
            ForgeIcon(systemName: "xmark.circle.fill", size: 11)
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .buttonStyle(.plain)
        }
        if !allPaths.isEmpty {
          let countText = filterQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "\(allPaths.count)"
            : "\(filteredPaths.count)/\(allPaths.count)"
          Text(countText)
            .font(.system(size: 10, weight: .medium, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(.horizontal, 5)
            .padding(.vertical, 1.5)
            .background(
              theme.surfaces.controlSecondary.color.opacity(0.65),
              in: Capsule()
            )
            .help(String(format: L10n.t("diffViewer.filesCount"), allPaths.count))
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 7)
      .background(theme.surfaces.canvasRecessed.color.opacity(0.5))

      Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)

      if filteredPaths.isEmpty {
        VStack(spacing: 6) {
          Text(
            allPaths.isEmpty
              ? (showStagedChanges
                ? L10n.t("botInspector.noStagedChanges")
                : L10n.t("botInspector.noUncommittedChanges"))
              : L10n.t("diffViewer.noFilterMatches")
          )
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
          .multilineTextAlignment(.center)
          .padding(16)
          Spacer()
        }
      } else {
        ScrollViewReader { sidebarProxy in
          ForgeScrollView {
            LazyVStack(alignment: .leading, spacing: 2) {
              ForEach(filteredPaths, id: \.self) { path in
                sidebarRow(path: path)
                  .id(path)
              }
            }
            .padding(6)
          }
          .onChange(of: currentSelectedPath) { next in
            guard let next else { return }
            withAnimation(.easeInOut(duration: 0.14)) {
              sidebarProxy.scrollTo(next, anchor: .center)
            }
          }
        }
      }
    }
    .background(theme.surfaces.canvasRecessed.color.opacity(0.3))
  }

  private func sidebarRow(path: String) -> some View {
    let isSelected = currentSelectedPath == path
    let isUntracked = untrackedSet.contains(path)
    let section = sectionsByPath[path] ?? loadedSections[scopeKey(for: path)]
    let display = ForgeGitDiffParser.fileDisplayName(path)

    return Button {
      selectedPath = path
    } label: {
      HStack(spacing: 6) {
        VStack(alignment: .leading, spacing: 2) {
          Text(display.name)
            .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium, design: .monospaced))
            .foregroundStyle(theme.ink.primary.color)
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
        Spacer(minLength: 4)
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
      .padding(.horizontal, 8)
      .padding(.vertical, 6)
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
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .help(path)
  }

  func scopeKey(for path: String) -> String {
    BotInspectorPanel.diffScopeKey(staged: showStagedChanges, path: path)
  }

  private func ensureSelectedFileLoaded() {
    guard let path = currentSelectedPath else { return }
    fetchSelectedFile(path: path, force: false)
  }

  func fetchSelectedFile(path: String, force: Bool) {
    let key = scopeKey(for: path)
    let generation = diffScopeGeneration
    if untrackedSet.contains(path) {
      if !force && untrackedPreviews[key] != nil { return }
      loadingPaths.insert(key)
      Task {
        let preview = await loadUntrackedPreview(path)
        guard diffScopeGeneration == generation else { return }
        loadingPaths.remove(key)
        untrackedPreviews[key] = preview
      }
      return
    }
    if !force && (sectionsByPath[path] != nil || loadedSections[key] != nil) { return }
    if loadingPaths.contains(key) { return }
    loadingPaths.insert(key)
    loadErrors.removeValue(forKey: key)
    let targetStaged = showStagedChanges
    Task {
      let result = await loadPerFileSection(path, targetStaged)
      guard diffScopeGeneration == generation else { return }
      loadingPaths.remove(key)
      switch result {
      case .success(let section):
        loadedSections[key] = section
        refreshRenderedDiffCache(force: true)
      case .failure(let error):
        loadErrors[key] = ForgeBridgeErrorLocalizer.presentableNotice(
          error.localizedDescription
        ).message
      }
    }
  }

  func refreshSnapshotAndRenderedCaches(force: Bool = false) {
    let patch = activeSnapshot?.patch ?? ""
    let snapKey = "\(showStagedChanges ? 1 : 0):\(activeSnapshot?.head ?? ""):\(patch.count):\(patch.hashValue)"
    if force || cachedSnapshotKey != snapKey {
      cachedSnapshotKey = snapKey
      cachedSnapshotSections = BotInspectorPanel.parseFileDiffSections(from: patch)
    }
    refreshRenderedDiffCache(force: force)
  }

  func refreshRenderedDiffCache(force: Bool = false) {
    guard let path = currentSelectedPath else {
      cachedRenderedDiffKey = ""
      cachedNumberedLines = []
      cachedSplitRows = []
      cachedUnifiedHunkIDs = []
      cachedSplitHunkIDs = []
      return
    }
    let key = scopeKey(for: path)
    let section = cachedSnapshotSections[path] ?? loadedSections[key]
    let lineCount = section?.lines.count ?? 0
    let renderKey = "\(key):\(viewMode.rawValue):\(cachedSnapshotKey):\(lineCount)"
    if !force && cachedRenderedDiffKey == renderKey { return }
    cachedRenderedDiffKey = renderKey
    let numbered = section.map { ForgeGitDiffParser.parseNumberedLines(from: $0.lines) } ?? []
    cachedNumberedLines = numbered
    cachedUnifiedHunkIDs = ForgeGitDiffParser.hunkIDs(from: numbered)
    if viewMode == .split {
      let split = ForgeGitDiffParser.buildSplitRows(from: numbered)
      cachedSplitRows = split
      cachedSplitHunkIDs = ForgeGitDiffParser.hunkRowIDs(from: split)
    } else {
      cachedSplitRows = []
      cachedSplitHunkIDs = []
    }
  }

  private func performCommit() {
    guard !isCommitting else { return }
    let rawMessage = commitMessage
    guard !rawMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      let snapshot = activeSnapshot
    else { return }
    isCommitting = true
    commitStatusMessage = nil
    commitStatusIsError = false
    Task {
      let outcome = await ForgeGitDiffStyle.performCommit(
        model: model,
        snapshot: snapshot,
        rawMessage: rawMessage,
        eligibility: commitEligibility
      )
      isCommitting = false
      commitStatusIsError = outcome.isError
      commitStatusMessage = outcome.statusMessage
      if outcome.ok {
        commitMessage = ""
        showCommitBar = false
      }
    }
  }

}
