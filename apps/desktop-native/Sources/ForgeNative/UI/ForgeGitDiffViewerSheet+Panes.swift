import AppKit
import ForgeExtensionHost
import SwiftUI

extension ForgeGitDiffViewerSheet {
  @ViewBuilder
  var detailPane: some View {
    if let path = currentSelectedPath {
      let key = scopeKey(for: path)
      let isUntracked = untrackedSet.contains(path)
      let section = sectionsByPath[path] ?? loadedSections[key]
      let isLoading = loadingPaths.contains(key)
      let errorText = loadErrors[key]
      let preview = untrackedPreviews[key]
      let canRevert = !isUntracked && !showStagedChanges
        && (section.map { !$0.lines.isEmpty } ?? false)

      let numberedLines = cachedNumberedLines
      let splitRows = cachedSplitRows
      let hunkTargets = viewMode == .unified ? cachedUnifiedHunkIDs : cachedSplitHunkIDs

      ScrollViewReader { scrollProxy in
        VStack(spacing: 0) {
          fileHeaderBar(
            path: path,
            section: section,
            preview: preview,
            isUntracked: isUntracked,
            canRevert: canRevert,
            hunkTargets: hunkTargets,
            onJumpToHunk: { nextIndex in
              guard !hunkTargets.isEmpty else { return }
              let clamped = min(max(nextIndex, 0), hunkTargets.count - 1)
              activeHunkIndex = clamped
              withAnimation(.easeInOut(duration: 0.16)) {
                scrollProxy.scrollTo(hunkTargets[clamped], anchor: .top)
              }
            }
          )
          Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)

          if isLoading {
            VStack {
              Spacer()
              HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(L10n.t("botInspector.loadingFileDiff"))
                  .font(.system(size: 12))
                  .foregroundStyle(theme.ink.secondary.color)
              }
              Spacer()
            }
          } else if let errorText {
            VStack(spacing: 10) {
              Spacer()
              Text(L10n.t("botInspector.fileDiffLoadFailed", errorText))
                .font(.system(size: 12))
                .foregroundStyle(theme.semantic.failed.color)
              Button(L10n.t("botInspector.retry")) {
                fetchSelectedFile(path: path, force: true)
              }
              .buttonStyle(.forgeSecondary)
              Spacer()
            }
          } else if isUntracked {
            untrackedDetailView(path: path, preview: preview)
          } else if let section, !section.lines.isEmpty {
            let lang = ForgeSyntaxHighlighter.detectLanguage(filePath: section.path)
            if viewMode == .unified {
              unifiedDiffView(lines: numberedLines, language: lang)
            } else {
              splitDiffView(rows: splitRows, language: lang)
            }
          } else {
          VStack {
            Spacer()
            Text(L10n.t("botInspector.fileDiffEmpty"))
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.tertiary.color)
            Spacer()
          }
        }

          if filteredPaths.count > 1 {
            Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)
            footerNavigationBar(currentPath: path)
          }
        }
      }
    } else {
      VStack {
        Spacer()
        Text(L10n.t("diffViewer.selectFileHint"))
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
      }
    }
  }

  private func resolvedFileURL(for relativePath: String) -> URL? {
    guard let root = gitContextStore.checkoutRoot else { return nil }
    let rootURL = root.standardizedFileURL
    let candidate = rootURL.appendingPathComponent(relativePath).standardizedFileURL
    let rootPath = rootURL.path.hasSuffix("/") ? rootURL.path : rootURL.path + "/"
    guard candidate.path == rootURL.path || candidate.path.hasPrefix(rootPath) else { return nil }
    guard FileManager.default.fileExists(atPath: candidate.path) else { return nil }
    return candidate
  }

  private func copyablePatchText(
    section: BotInspectorPanel.FileDiffSection?,
    preview: BotInspectorPanel.UntrackedFilePreview?,
    isUntracked: Bool
  ) -> String? {
    if isUntracked {
      if case .text(let lines, _, _) = preview, !lines.isEmpty {
        return lines.joined(separator: "\n")
      }
      return nil
    }
    guard let section, !section.lines.isEmpty else { return nil }
    return section.lines.joined(separator: "\n")
  }

  private func fileHeaderBar(
    path: String,
    section: BotInspectorPanel.FileDiffSection?,
    preview: BotInspectorPanel.UntrackedFilePreview?,
    isUntracked: Bool,
    canRevert: Bool,
    hunkTargets: [Int],
    onJumpToHunk: @escaping (Int) -> Void
  ) -> some View {
    HStack(spacing: 8) {
      Text(path)
        .font(.system(size: 11.5, weight: .medium, design: .monospaced))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(1)
        .truncationMode(.middle)
        .textSelection(.enabled)

      if isUntracked {
        ForgeMetaBadge(text: L10n.t("botInspector.untracked"), tone: .neutral)
      } else if let section {
        HStack(spacing: 4) {
          if section.additions > 0 {
            Text("+\(section.additions)")
              .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
              .foregroundStyle(theme.semantic.delivered.color)
          }
          if section.deletions > 0 {
            Text("-\(section.deletions)")
              .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
              .foregroundStyle(theme.semantic.failed.color)
          }
        }
      }

      Spacer()

      if hunkTargets.count > 1 {
        let clampedHunk = min(max(activeHunkIndex, 0), hunkTargets.count - 1)
        HStack(spacing: 3) {
          ForgeFlatIconButton(
            systemName: "chevron.up",
            helpText: "\(L10n.t("diffViewer.prevHunk")) (⌥↑)"
          ) {
            onJumpToHunk(clampedHunk - 1)
          }
          .keyboardShortcut(.upArrow, modifiers: .option)
          .disabled(clampedHunk <= 0)
          Text("\(clampedHunk + 1)/\(hunkTargets.count)")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
          ForgeFlatIconButton(
            systemName: "chevron.down",
            helpText: "\(L10n.t("diffViewer.nextHunk")) (⌥↓)"
          ) {
            onJumpToHunk(clampedHunk + 1)
          }
          .keyboardShortcut(.downArrow, modifiers: .option)
          .disabled(clampedHunk >= hunkTargets.count - 1)
        }
      }

      Button {
        if showStagedChanges { unstagePaths([path]) } else { stagePaths([path]) }
      } label: {
        HStack(spacing: 4) {
          ForgeIcon(systemName: showStagedChanges ? "minus.circle" : "plus.circle", size: 10.5)
          Text(L10n.t(showStagedChanges ? "diffViewer.unstageFile" : "diffViewer.stageFile"))
            .font(.system(size: 11))
        }
      }
      .buttonStyle(.forgeGhost)
      .keyboardShortcut("s", modifiers: [.command, .shift])
      .disabled(isMutatingStage)
      .help("\(L10n.t(showStagedChanges ? "diffViewer.unstageFile" : "diffViewer.stageFile")) (⌘⇧S)")

      let isReviewed = reviewedPaths.contains(path)
      Button {
        toggleReviewed(path)
      } label: {
        HStack(spacing: 4) {
          ForgeIcon(systemName: isReviewed ? "checkmark.circle.fill" : "circle", size: 10.5)
            .foregroundStyle(isReviewed ? theme.semantic.delivered.color : theme.ink.secondary.color)
          Text(L10n.t(isReviewed ? "diffViewer.reviewedBadge" : "diffViewer.markReviewed"))
            .font(.system(size: 11))
        }
      }
      .buttonStyle(.forgeGhost)
      .keyboardShortcut("r", modifiers: [.command, .shift])
      .help("\(L10n.t(isReviewed ? "diffViewer.unmarkReviewed" : "diffViewer.markReviewed")) (⌘⇧R)")

      ForgeFlatMenuTrigger(
        systemName: "sparkles",
        helpText: L10n.t("diffViewer.askBotMenu"),
        title: L10n.t("diffViewer.askBotMenu")
      ) {
        Button(L10n.t("diffViewer.askBotExplain")) {
          askBotAboutFile(path: path, section: section, fixMode: false)
        }
        Button(L10n.t("diffViewer.askBotFix")) {
          askBotAboutFile(path: path, section: section, fixMode: true)
        }
      }

      if let patchText = copyablePatchText(section: section, preview: preview, isUntracked: isUntracked) {
        let patchKey = "patch:\(path)"
        Button {
          copyFeedback.copy(patchText, key: patchKey, durationNanoseconds: 1_400_000_000)
        } label: {
          HStack(spacing: 4) {
            ForgeIcon(copyFeedback.isCopied(patchKey) ? .check : .copy, size: 10.5)
            Text(
              copyFeedback.isCopied(patchKey)
                ? L10n.t("diffViewer.copiedPatch")
                : L10n.t("diffViewer.copyPatch")
            )
            .font(.system(size: 11))
          }
        }
        .buttonStyle(.forgeGhost)
      }

      if let fileURL = resolvedFileURL(for: path) {
        ForgeFlatIconButton(
          systemName: "square.and.pencil",
          helpText: L10n.t("diffViewer.openInEditor")
        ) {
          NSWorkspace.shared.open(fileURL)
        }
        ForgeFlatIconButton(
          systemName: "folder",
          helpText: L10n.t("diffViewer.revealInFinder")
        ) {
          NSWorkspace.shared.activateFileViewerSelecting([fileURL])
        }
      }

      let pathKey = "path:\(path)"
      Button {
        copyFeedback.copy(path, key: pathKey, durationNanoseconds: 1_400_000_000)
      } label: {
        HStack(spacing: 4) {
          ForgeIcon(copyFeedback.isCopied(pathKey) ? .check : .copy, size: 10.5)
          Text(
            copyFeedback.isCopied(pathKey)
              ? L10n.t("diffViewer.copiedPath")
              : L10n.t("diffViewer.copyPath")
          )
          .font(.system(size: 11))
        }
      }
      .buttonStyle(.forgeGhost)

      if canRevert {
        Button {
          onRequestRevertFile(path)
        } label: {
          HStack(spacing: 4) {
            ForgeIcon(systemName: "arrow.uturn.backward", size: 10.5)
            Text(L10n.t("diffViewer.revertFile"))
              .font(.system(size: 11))
          }
        }
        .buttonStyle(.forgeGhost)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
    .background(theme.surfaces.canvasRecessed.color.opacity(0.45))
  }

  private func unifiedDiffView(
    lines: [ForgeGitDiffLine],
    language: ForgeSyntaxHighlighter.Language?
  ) -> some View {
    ForgeScrollView([.vertical, .horizontal], showsIndicators: true) {
      LazyVStack(alignment: .leading, spacing: 0) {
        ForEach(lines) { line in
          HStack(alignment: .top, spacing: 0) {
            if line.kind == .hunkHeader || line.kind == .metaHeader {
              Text(line.text)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(
                  line.kind == .hunkHeader
                    ? theme.semantic.accent.color
                    : theme.ink.tertiary.color
                )
                .textSelection(.enabled)
                .padding(.horizontal, 10)
                .padding(.vertical, 3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(backgroundColor(for: line.kind))
            } else {
              Text(line.oldLineLabel)
                .font(.system(size: 10, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
                .frame(width: 42, alignment: .trailing)
                .padding(.trailing, 6)
              Text(line.newLineLabel)
                .font(.system(size: 10, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
                .frame(width: 42, alignment: .trailing)
                .padding(.trailing, 10)

              let accentColor = lineColor(for: line.kind)
              Text(
                ForgeSyntaxHighlighter.diffAttributedLine(
                  line.text,
                  kind: line.kind,
                  language: language,
                  isDark: theme.isDark,
                  baseColor: line.kind == .added || line.kind == .removed
                    ? theme.ink.primary.color
                    : accentColor,
                  prefixColor: accentColor,
                  emphasizedRanges: cachedWordHighlights[line.id] ?? [],
                  emphasisBackground: ForgeGitDiffStyle.wordHighlightColor(for: line.kind, theme: theme)
                )
              )
              .font(.system(size: 11, design: .monospaced))
              .textSelection(.enabled)
              .padding(.trailing, 12)
              .frame(maxWidth: .infinity, alignment: .leading)
            }
          }
          .padding(.vertical, 1)
          .background(backgroundColor(for: line.kind))
          .id(line.id)
        }
      }
      .frame(minWidth: 620, alignment: .leading)
    }
  }

  private func splitDiffView(
    rows: [ForgeGitDiffSplitRow],
    language: ForgeSyntaxHighlighter.Language?
  ) -> some View {
    GeometryReader { proxy in
      let halfWidth = max((proxy.size.width - 1) / 2, 300)
      ForgeScrollView([.vertical, .horizontal], showsIndicators: true) {
        LazyVStack(alignment: .leading, spacing: 0) {
          ForEach(rows) { row in
            switch row.content {
            case .hunkHeader(let text):
              Text(text)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(theme.semantic.accent.color)
                .textSelection(.enabled)
                .padding(.horizontal, 10)
                .padding(.vertical, 3)
                .frame(width: max(proxy.size.width, halfWidth * 2 + 1), alignment: .leading)
                .background(backgroundColor(for: .hunkHeader))
                .id(row.id)
            case .metaHeader(let text):
              Text(text)
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
                .textSelection(.enabled)
                .padding(.horizontal, 10)
                .padding(.vertical, 2)
                .frame(width: max(proxy.size.width, halfWidth * 2 + 1), alignment: .leading)
            case .pair(let left, let right):
              HStack(alignment: .top, spacing: 0) {
                splitCell(line: left, showOldNumber: true, language: language, width: halfWidth)
                Rectangle().fill(theme.strokes.hairline.color).frame(width: 0.5)
                splitCell(line: right, showOldNumber: false, language: language, width: halfWidth)
              }
            }
          }
        }
      }
    }
  }

  private func splitCell(
    line: ForgeGitDiffLine?,
    showOldNumber: Bool,
    language: ForgeSyntaxHighlighter.Language?,
    width: CGFloat
  ) -> some View {
    HStack(alignment: .top, spacing: 0) {
      if let line {
        Text(showOldNumber ? line.oldLineLabel : line.newLineLabel)
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
          .frame(width: 40, alignment: .trailing)
          .padding(.trailing, 8)
        let accentColor = lineColor(for: line.kind)
        Text(
          ForgeSyntaxHighlighter.diffAttributedLine(
            line.text,
            kind: line.kind,
            language: language,
            isDark: theme.isDark,
            baseColor: line.kind == .added || line.kind == .removed
              ? theme.ink.primary.color
              : accentColor,
            prefixColor: accentColor,
            emphasizedRanges: cachedWordHighlights[line.id] ?? [],
            emphasisBackground: ForgeGitDiffStyle.wordHighlightColor(for: line.kind, theme: theme)
          )
        )
        .font(.system(size: 11, design: .monospaced))
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
      } else {
        Spacer(minLength: 0)
      }
    }
    .padding(.vertical, 1)
    .padding(.trailing, 8)
    .frame(width: width, alignment: .leading)
    .background(
      line.map { backgroundColor(for: $0.kind) }
        ?? theme.surfaces.canvasRecessed.color.opacity(0.35)
    )
  }

  @ViewBuilder
  private func untrackedDetailView(
    path: String,
    preview: BotInspectorPanel.UntrackedFilePreview?
  ) -> some View {
    switch preview {
    case .text(let lines, let truncated, let maxLines):
      let lang = ForgeSyntaxHighlighter.detectLanguage(filePath: path)
      VStack(spacing: 0) {
        if truncated {
          Text(L10n.t("botInspector.untrackedPreviewTruncated", "\(maxLines)"))
            .font(.system(size: 11))
            .foregroundStyle(theme.semantic.decision.color)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(theme.semantic.decision.color.opacity(theme.isDark ? 0.14 : 0.08))
        }
        let numbered = lines.enumerated().map { idx, text in
          ForgeGitDiffLine(
            id: idx,
            kind: .added,
            oldLineNumber: nil,
            newLineNumber: idx + 1,
            text: "+" + text
          )
        }
        unifiedDiffView(lines: numbered, language: lang)
      }
    case .binary:
      VStack {
        Spacer()
        Text(L10n.t("botInspector.untrackedPreviewBinary"))
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
      }
    case .unavailable:
      VStack {
        Spacer()
        Text(L10n.t("botInspector.untrackedPreviewUnavailable"))
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
      }
    case nil:
      VStack {
        Spacer()
        ProgressView().controlSize(.small)
        Spacer()
      }
    }
  }

  private func footerNavigationBar(currentPath: String) -> some View {
    let idx = filteredPaths.firstIndex(of: currentPath) ?? 0
    return HStack(spacing: 8) {
      Button {
        if let prevPath = ForgeGitDiffParser.adjacentPath(from: currentPath, in: filteredPaths, delta: -1) {
          selectedPath = prevPath
        }
      } label: {
        HStack(spacing: 4) {
          ForgeIcon(systemName: "chevron.left", size: 10)
          Text(L10n.t("diffViewer.prevFile"))
            .font(.system(size: 11))
        }
      }
      .buttonStyle(.forgeGhost)
      .keyboardShortcut("[", modifiers: .command)
      .help("\(L10n.t("diffViewer.prevFile")) (⌘[)")
      .disabled(idx <= 0)

      Spacer()

      Text("\(idx + 1) / \(filteredPaths.count)")
        .font(.system(size: 11, design: .monospaced))
        .foregroundStyle(theme.ink.tertiary.color)

      Spacer()

      Button {
        if let nextPath = ForgeGitDiffParser.adjacentPath(from: currentPath, in: filteredPaths, delta: 1) {
          selectedPath = nextPath
        }
      } label: {
        HStack(spacing: 4) {
          Text(L10n.t("diffViewer.nextFile"))
            .font(.system(size: 11))
          ForgeIcon(systemName: "chevron.right", size: 10)
        }
      }
      .buttonStyle(.forgeGhost)
      .keyboardShortcut("]", modifiers: .command)
      .help("\(L10n.t("diffViewer.nextFile")) (⌘])")
      .disabled(idx >= filteredPaths.count - 1)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 7)
    .background(theme.surfaces.canvasRecessed.color.opacity(0.45))
  }

  func segmentedControl<T: Equatable>(
    items: [(T, String)],
    selection: T,
    onSelect: @escaping (T) -> Void
  ) -> some View {
    HStack(spacing: 2) {
      ForEach(Array(items.enumerated()), id: \.offset) { _, item in
        let active = item.0 == selection
        Button {
          onSelect(item.0)
        } label: {
          Text(item.1)
            .font(.system(size: 11, weight: active ? .semibold : .regular))
            .foregroundStyle(active ? theme.ink.primary.color : theme.ink.tertiary.color)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
              active ? theme.surfaces.cardElevated.color : .clear,
              in: RoundedRectangle(cornerRadius: 5, style: .continuous)
            )
        }
        .buttonStyle(.plain)
      }
    }
    .padding(2)
    .background(
      theme.surfaces.canvasRecessed.color.opacity(theme.isDark ? 0.35 : 0.6),
      in: RoundedRectangle(cornerRadius: 7, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 7, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
  }


  private func lineColor(for kind: ForgeInlineDiffHelper.LineKind) -> Color {
    ForgeGitDiffStyle.lineColor(for: kind, theme: theme)
  }

  private func backgroundColor(for kind: ForgeInlineDiffHelper.LineKind) -> Color {
    ForgeGitDiffStyle.backgroundColor(for: kind, theme: theme)
  }
}

enum ForgeGitDiffStyle {
  struct CommitOutcome: Sendable {
    let ok: Bool
    let statusMessage: String
    let isError: Bool
  }

  static func lineColor(for kind: ForgeInlineDiffHelper.LineKind, theme: ForgeTheme) -> Color {
    switch kind {
    case .added: return theme.semantic.delivered.color
    case .removed: return theme.semantic.failed.color
    case .hunkHeader: return theme.semantic.accent.color
    case .metaHeader: return theme.ink.tertiary.color
    case .context: return theme.ink.secondary.color
    }
  }

  static func backgroundColor(for kind: ForgeInlineDiffHelper.LineKind, theme: ForgeTheme) -> Color {
    switch kind {
    case .added: return theme.semantic.delivered.color.opacity(theme.isDark ? 0.14 : 0.08)
    case .removed: return theme.semantic.failed.color.opacity(theme.isDark ? 0.14 : 0.08)
    case .hunkHeader: return theme.semantic.accent.color.opacity(theme.isDark ? 0.12 : 0.06)
    case .metaHeader, .context: return .clear
    }
  }

  static func wordHighlightColor(for kind: ForgeInlineDiffHelper.LineKind, theme: ForgeTheme) -> Color? {
    switch kind {
    case .added: return theme.semantic.delivered.color.opacity(theme.isDark ? 0.36 : 0.24)
    case .removed: return theme.semantic.failed.color.opacity(theme.isDark ? 0.36 : 0.24)
    case .hunkHeader, .metaHeader, .context: return nil
    }
  }
}
