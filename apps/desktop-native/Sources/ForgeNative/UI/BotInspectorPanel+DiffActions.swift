import ForgeExtensionHost
import SwiftUI

extension BotInspectorPanel {
  var fullDiffViewerSheet: some View {
    ForgeGitDiffViewerSheet(
      model: model,
      showStagedChanges: $showStagedChanges,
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
          showFullDiffSheet = false
          pendingRevertTarget = reviewed
        }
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
      let msg = commitMessageInput.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !msg.isEmpty, let snap = activeSnapshot, !isCommitting else { return }
      guard eligibility.isEligible else {
        commitStatusIsError = true
        commitStatusMessage = eligibility.helpMessage
        return
      }
      isCommitting = true
      commitStatusMessage = nil
      commitStatusIsError = false
      Task {
        let ok = await model.commitAgentChanges(snap, message: msg)
        isCommitting = false
        if ok {
          commitMessageInput = ""
          showCommitBar = false
          commitStatusIsError = false
          commitStatusMessage = L10n.t("diffViewer.commitSucceeded")
        } else {
          commitStatusIsError = true
          commitStatusMessage = model.error ?? L10n.t("diffViewer.commitFailed")
        }
      }
    }
    return VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 6) {
        TextField(L10n.t("diffViewer.commitPlaceholder"), text: $commitMessageInput)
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
      TextField(L10n.t("diffViewer.filterPlaceholder"), text: $diffFileFilter)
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
    let color = diffLineColor(entry.text)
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
    .background(diffLineBackground(entry.text))
  }

  func diffLineRow(_ line: String, language: ForgeSyntaxHighlighter.Language?, hPad: CGFloat) -> some View {
    let kind = ForgeInlineDiffHelper.classifyLine(line)
    let color = diffLineColor(line)
    return Text(ForgeSyntaxHighlighter.diffAttributedLine(
      line, kind: kind, language: language, isDark: theme.isDark,
      baseColor: kind == .added || kind == .removed ? theme.ink.primary.color : color, prefixColor: color
    ))
    .font(.system(size: 10.5, design: .monospaced)).textSelection(.enabled)
    .padding(.horizontal, hPad).padding(.vertical, 1)
    .frame(maxWidth: .infinity, alignment: .leading).background(diffLineBackground(line))
  }

  func diffLineColor(_ line: String) -> Color {
    switch ForgeInlineDiffHelper.classifyLine(line) {
    case .added: return theme.semantic.delivered.color
    case .removed: return theme.semantic.failed.color
    case .hunkHeader: return theme.semantic.accent.color
    case .metaHeader: return theme.ink.tertiary.color
    case .context: return theme.ink.secondary.color
    }
  }

  func diffLineBackground(_ line: String) -> Color {
    switch ForgeInlineDiffHelper.classifyLine(line) {
    case .added: return theme.semantic.delivered.color.opacity(theme.isDark ? 0.14 : 0.08)
    case .removed: return theme.semantic.failed.color.opacity(theme.isDark ? 0.14 : 0.08)
    case .hunkHeader: return theme.semantic.accent.color.opacity(theme.isDark ? 0.12 : 0.06)
    case .metaHeader, .context: return .clear
    }
  }
}
