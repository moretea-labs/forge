import ForgeExtensionHost
import Foundation

enum ForgeGitDiffViewMode: String, CaseIterable, Identifiable, Sendable {
  case unified
  case split

  var id: String { rawValue }
}

enum ForgeGitDiffCommitEligibility: Equatable, Sendable {
  case eligible(trackedCount: Int)
  case noSnapshot
  case truncated
  case noTrackedFiles
  case emptyPatch

  var isEligible: Bool {
    if case .eligible = self { return true }
    return false
  }

  var helpMessage: String {
    switch self {
    case .eligible(let trackedCount):
      return String(format: L10n.t("diffViewer.commitScopeTracked"), trackedCount)
    case .truncated:
      return L10n.t("diffViewer.commitDisabledTruncated")
    case .noTrackedFiles:
      return L10n.t("diffViewer.commitDisabledUntrackedOnly")
    case .noSnapshot, .emptyPatch:
      return L10n.t("diffViewer.commitDisabledUnavailable")
    }
  }
}

struct ForgeGitDiffLine: Identifiable, Equatable, Sendable {
  let id: Int
  let kind: ForgeInlineDiffHelper.LineKind
  let oldLineNumber: Int?
  let newLineNumber: Int?
  let text: String

  var oldLineLabel: String {
    oldLineNumber.map(String.init) ?? ""
  }

  var newLineLabel: String {
    newLineNumber.map(String.init) ?? ""
  }
}

struct ForgeGitDiffSplitRow: Identifiable, Equatable, Sendable {
  enum Content: Equatable, Sendable {
    case hunkHeader(String)
    case metaHeader(String)
    case pair(left: ForgeGitDiffLine?, right: ForgeGitDiffLine?)
  }

  let id: Int
  let content: Content
}

enum ForgeGitDiffParser {
  /// Parses a unified diff hunk header such as `@@ -12,5 +14,8 @@ func foo()` into starting line numbers.
  static func parseHunkHeader(_ line: String) -> (oldStart: Int, newStart: Int)? {
    guard line.hasPrefix("@@ ") || line.hasPrefix("@@-") else { return nil }
    let pattern = #"@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@"#
    guard let regex = try? NSRegularExpression(pattern: pattern),
      let match = regex.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)),
      let oldRange = Range(match.range(at: 1), in: line),
      let newRange = Range(match.range(at: 2), in: line),
      let oldStart = Int(line[oldRange]),
      let newStart = Int(line[newRange])
    else {
      return nil
    }
    return (oldStart, newStart)
  }

  /// Converts raw unified diff lines into numbered lines while tracking old/new hunk cursors accurately.
  static func parseNumberedLines(from rawLines: [String]) -> [ForgeGitDiffLine] {
    var result: [ForgeGitDiffLine] = []
    result.reserveCapacity(rawLines.count)

    var oldLine: Int?
    var newLine: Int?
    var insideHunk = false

    for (index, line) in rawLines.enumerated() {
      if line.hasPrefix("@@") {
        insideHunk = true
        if let starts = parseHunkHeader(line) {
          oldLine = starts.oldStart
          newLine = starts.newStart
        } else {
          oldLine = nil
          newLine = nil
        }
        result.append(
          ForgeGitDiffLine(
            id: index,
            kind: .hunkHeader,
            oldLineNumber: nil,
            newLineNumber: nil,
            text: line
          )
        )
        continue
      }

      if !insideHunk {
        result.append(
          ForgeGitDiffLine(
            id: index,
            kind: ForgeInlineDiffHelper.classifyLine(line),
            oldLineNumber: nil,
            newLineNumber: nil,
            text: line
          )
        )
        continue
      }

      if line.hasPrefix("\\ No newline") {
        result.append(
          ForgeGitDiffLine(
            id: index,
            kind: .metaHeader,
            oldLineNumber: nil,
            newLineNumber: nil,
            text: line
          )
        )
        continue
      }

      if line.hasPrefix("+") {
        let assignedNew = newLine
        if let current = newLine { newLine = current + 1 }
        result.append(
          ForgeGitDiffLine(
            id: index,
            kind: .added,
            oldLineNumber: nil,
            newLineNumber: assignedNew,
            text: line
          )
        )
      } else if line.hasPrefix("-") {
        let assignedOld = oldLine
        if let current = oldLine { oldLine = current + 1 }
        result.append(
          ForgeGitDiffLine(
            id: index,
            kind: .removed,
            oldLineNumber: assignedOld,
            newLineNumber: nil,
            text: line
          )
        )
      } else {
        let assignedOld = oldLine
        let assignedNew = newLine
        if let current = oldLine { oldLine = current + 1 }
        if let current = newLine { newLine = current + 1 }
        result.append(
          ForgeGitDiffLine(
            id: index,
            kind: .context,
            oldLineNumber: assignedOld,
            newLineNumber: assignedNew,
            text: line
          )
        )
      }
    }

    return result
  }

  /// Pairs consecutive removed/added runs into side-by-side split diff rows.
  static func buildSplitRows(from lines: [ForgeGitDiffLine]) -> [ForgeGitDiffSplitRow] {
    var rows: [ForgeGitDiffSplitRow] = []
    var pendingRemoved: [ForgeGitDiffLine] = []
    var pendingAdded: [ForgeGitDiffLine] = []
    var nextId = 0

    func flushPendingChanges() {
      let maxCount = max(pendingRemoved.count, pendingAdded.count)
      guard maxCount > 0 else { return }
      for i in 0..<maxCount {
        let left = i < pendingRemoved.count ? pendingRemoved[i] : nil
        let right = i < pendingAdded.count ? pendingAdded[i] : nil
        rows.append(ForgeGitDiffSplitRow(id: nextId, content: .pair(left: left, right: right)))
        nextId += 1
      }
      pendingRemoved.removeAll(keepingCapacity: true)
      pendingAdded.removeAll(keepingCapacity: true)
    }

    for line in lines {
      switch line.kind {
      case .removed:
        pendingRemoved.append(line)
      case .added:
        pendingAdded.append(line)
      case .hunkHeader:
        flushPendingChanges()
        rows.append(ForgeGitDiffSplitRow(id: nextId, content: .hunkHeader(line.text)))
        nextId += 1
      case .metaHeader:
        flushPendingChanges()
        rows.append(ForgeGitDiffSplitRow(id: nextId, content: .metaHeader(line.text)))
        nextId += 1
      case .context:
        flushPendingChanges()
        rows.append(ForgeGitDiffSplitRow(id: nextId, content: .pair(left: line, right: line)))
        nextId += 1
      }
    }
    flushPendingChanges()
    return rows
  }

  /// Case-insensitive substring filter for changed file paths.
  static func filterPaths(_ paths: [String], query: String) -> [String] {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return paths }
    return paths.filter { $0.localizedCaseInsensitiveContains(trimmed) }
  }

  /// Mirrors GitContextStore commit validation so Commit UI matches runtime rules accurately.
  static func commitEligibility(for snapshot: AgentGitDiff?) -> ForgeGitDiffCommitEligibility {
    guard let snapshot else { return .noSnapshot }
    if snapshot.truncated { return .truncated }
    if snapshot.nameOnly.isEmpty { return .noTrackedFiles }
    if snapshot.patch.isEmpty { return .emptyPatch }
    return .eligible(trackedCount: snapshot.nameOnly.count)
  }

  /// Computes aggregate + / - totals across combined snapshot sections and lazily loaded per-file sections.
  static func aggregateLineStats(
    paths: [String],
    sectionsByPath: [String: BotInspectorPanel.FileDiffSection],
    loadedSections: [String: BotInspectorPanel.FileDiffSection],
    scopeKey: (String) -> String
  ) -> (additions: Int, deletions: Int) {
    var seen = Set<String>()
    var additions = 0
    var deletions = 0
    for path in paths where seen.insert(path).inserted {
      if let section = sectionsByPath[path] ?? loadedSections[scopeKey(path)] {
        additions += section.additions
        deletions += section.deletions
      }
    }
    for (path, section) in sectionsByPath where seen.insert(path).inserted {
      additions += section.additions
      deletions += section.deletions
    }
    return (additions, deletions)
  }

  /// Returns ordered line IDs for hunk headers inside a unified diff.
  static func hunkIDs(from lines: [ForgeGitDiffLine]) -> [Int] {
    lines.compactMap { $0.kind == .hunkHeader ? $0.id : nil }
  }

  /// Returns ordered row IDs for hunk headers inside a split diff.
  static func hunkRowIDs(from rows: [ForgeGitDiffSplitRow]) -> [Int] {
    rows.compactMap { row in
      if case .hunkHeader = row.content { return row.id }
      return nil
    }
  }

  /// Keeps the previously selected path when it remains available after switching modes or refreshing.
  static func resolveSelectedPath(
    current: String?,
    allPaths: [String],
    filteredPaths: [String]
  ) -> String? {
    if let current, allPaths.contains(current) {
      return current
    }
    return filteredPaths.first ?? allPaths.first
  }

  /// Returns the adjacent file path offset by delta (-1 or +1), clamped to list bounds.
  static func adjacentPath(from current: String, in paths: [String], delta: Int) -> String? {
    guard !paths.isEmpty else { return nil }
    let idx = paths.firstIndex(of: current) ?? 0
    let target = min(max(idx + delta, 0), paths.count - 1)
    guard target != idx else { return nil }
    return paths[target]
  }

  /// Splits a repo-relative path into basename and optional parent directory for cleaner diff chrome.
  static func fileDisplayName(_ path: String) -> (name: String, directory: String?) {
    let ns = path as NSString
    let name = ns.lastPathComponent
    let dir = ns.deletingLastPathComponent
    if dir.isEmpty || dir == "." {
      return (name, nil)
    }
    return (name, dir)
  }
}
