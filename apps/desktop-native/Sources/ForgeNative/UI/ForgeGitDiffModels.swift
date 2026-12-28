import ForgeExtensionHost
import Foundation

enum ForgeGitDiffViewMode: String, CaseIterable, Identifiable, Sendable {
  case unified
  case split

  var id: String { rawValue }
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
