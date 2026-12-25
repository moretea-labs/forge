import ForgeExtensionHost
import Foundation

/// Parses `/subs`, `/subs <query>`, `/subs(<query>)`, and full-width `/subs（<query>）`.
enum ForgeSubsSlashCommandParser {
  static func parseQuery(_ input: String) -> String? {
    let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
    let lower = trimmed.lowercased()
    let isParenInvocation: Bool
    if lower == "/subs" || lower.hasPrefix("/subs ") {
      isParenInvocation = false
    } else if lower.hasPrefix("/subs(") || lower.hasPrefix("/subs（") {
      isParenInvocation = true
    } else {
      return nil
    }

    let rawArg = String(trimmed.dropFirst(5))
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return isParenInvocation ? unwrapOuterParens(rawArg) : rawArg
  }

  /// Unwraps a leading outer `(` / `（` and removes a trailing `)` / `）`
  /// only when that trailing delimiter actually balances the leading opener.
  static func unwrapOuterParens(_ raw: String) -> String {
    var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let first = s.first, first == "(" || first == "（" else {
      return s
    }
    s.removeFirst()
    if let last = s.last, last == ")" || last == "）" {
      var depth = 1
      var closesAtEnd = false
      let lastIndex = s.index(before: s.endIndex)
      for idx in s.indices {
        let ch = s[idx]
        if ch == "(" || ch == "（" {
          depth += 1
        } else if ch == ")" || ch == "）" {
          depth -= 1
          if depth == 0 {
            closesAtEnd = (idx == lastIndex)
            break
          }
        }
      }
      if closesAtEnd {
        s.removeLast()
      }
    }
    return s.trimmingCharacters(in: .whitespacesAndNewlines)
  }
}

extension NativeWorkspace {
  /// Handles `/subs` and `/subs(<query>)` / `/subs <query>` to quickly launch an enabled subsystem.
  func handleSubsSlashCommand(_ trimmed: String) -> Bool {
    guard let rawArg = ForgeSubsSlashCommandParser.parseQuery(trimmed) else {
      return false
    }
    let enabledSubs = extensionHost.entries.filter { $0.kind == .subsystem && $0.enabled }
    if !rawArg.isEmpty {
      if let target = enabledSubs.first(where: {
        $0.id.localizedCaseInsensitiveContains(rawArg)
          || $0.title.localizedCaseInsensitiveContains(rawArg)
      }) {
        draft = ""
        ForgeWindowRouter.shared.openSubsystem(target.id)
        return true
      }
    } else if enabledSubs.count == 1, let only = enabledSubs.first {
      draft = ""
      ForgeWindowRouter.shared.openSubsystem(only.id)
      return true
    }
    return false
  }
}
