import SwiftUI

/// Lightweight, deterministic single-line syntax highlighter used across
/// message-stream code blocks, inline unified diff cards, and the inspector Changes workbench.
public enum ForgeSyntaxHighlighter {
  public enum Language: String, Equatable, Sendable, CaseIterable {
    case swift
    case typescript
    case javascript
    case python
    case rust
    case go
    case json
    case shell
    case sql
    case config
  }

  public enum TokenKind: Equatable, Sendable {
    case plain
    case keyword
    case string
    case comment
    case number
    case type
    case directive
  }

  public struct Token: Equatable, Sendable {
    public let kind: TokenKind
    public let text: String

    public init(kind: TokenKind, text: String) {
      self.kind = kind
      self.text = text
    }
  }

  public static func detectLanguage(hint: String?) -> Language? {
    guard let raw = hint?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
      !raw.isEmpty
    else { return nil }
    switch raw {
    case "swift": return .swift
    case "ts", "tsx", "typescript": return .typescript
    case "js", "jsx", "mjs", "cjs", "javascript": return .javascript
    case "py", "python": return .python
    case "rs", "rust": return .rust
    case "go", "golang": return .go
    case "json", "jsonc": return .json
    case "sh", "bash", "zsh", "shell": return .shell
    case "sql": return .sql
    case "yaml", "yml", "toml", "ini", "env": return .config
    default: return nil
    }
  }

  public static func detectLanguage(filePath: String?) -> Language? {
    guard let path = filePath?.trimmingCharacters(in: .whitespacesAndNewlines),
      !path.isEmpty
    else { return nil }
    let ext = (path as NSString).pathExtension.lowercased()
    return detectLanguage(hint: ext)
  }

  /// Extracts a file path update from a unified diff header line (`diff --git`, `+++ b/`, `--- a/`).
  public static func updatedFilePath(fromDiffHeaderLine line: String, current: String?) -> String? {
    if line.hasPrefix("+++ b/") {
      let path = String(line.dropFirst("+++ b/".count)).trimmingCharacters(in: .whitespacesAndNewlines)
      return path.isEmpty || path == "/dev/null" ? current : path
    }
    if line.hasPrefix("diff --git a/") {
      let remainder = line.dropFirst("diff --git a/".count)
      if let split = remainder.range(of: " b/", options: .backwards) {
        let bPath = String(remainder[split.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        if !bPath.isEmpty { return bPath }
      }
    }
    if line.hasPrefix("--- a/") {
      let oldPath = String(line.dropFirst("--- a/".count)).trimmingCharacters(in: .whitespacesAndNewlines)
      if !oldPath.isEmpty && oldPath != "/dev/null" { return oldPath }
    }
    return current
  }

  public static func tokenize(_ line: String, language: Language?) -> [Token] {
    guard !line.isEmpty else { return [] }
    guard let language else { return [Token(kind: .plain, text: line)] }

    let chars = Array(line)
    let count = chars.count
    var i = 0
    var tokens: [Token] = []
    var plainBuffer = ""

    func flushPlain() {
      if !plainBuffer.isEmpty {
        tokens.append(Token(kind: .plain, text: plainBuffer))
        plainBuffer.removeAll(keepingCapacity: true)
      }
    }

    let hashComments = language == .python || language == .shell || language == .config
    let slashComments = language == .swift || language == .typescript || language == .javascript
      || language == .rust || language == .go || language == .json
    let dashComments = language == .sql
    let keywords = keywordSet(for: language)

    while i < count {
      let ch = chars[i]

      if slashComments && ch == "/" && i + 1 < count && chars[i + 1] == "/" {
        flushPlain()
        tokens.append(Token(kind: .comment, text: String(chars[i..<count])))
        break
      }
      if dashComments && ch == "-" && i + 1 < count && chars[i + 1] == "-" {
        flushPlain()
        tokens.append(Token(kind: .comment, text: String(chars[i..<count])))
        break
      }
      if hashComments && ch == "#" {
        flushPlain()
        tokens.append(Token(kind: .comment, text: String(chars[i..<count])))
        break
      }

      if ch == "\"" || (ch == "'" && language != .rust) || (ch == "`" && (language == .typescript || language == .javascript || language == .go)) {
        flushPlain()
        let quote = ch
        var j = i + 1
        while j < count {
          if chars[j] == "\\" && j + 1 < count {
            j += 2
            continue
          }
          if chars[j] == quote {
            j += 1
            break
          }
          j += 1
        }
        tokens.append(Token(kind: .string, text: String(chars[i..<j])))
        i = j
        continue
      }

      if (ch == "@" || ch == "#") && !hashComments && i + 1 < count && isIdentStart(chars[i + 1]) {
        flushPlain()
        var j = i + 1
        while j < count && isIdentContinue(chars[j]) { j += 1 }
        tokens.append(Token(kind: .directive, text: String(chars[i..<j])))
        i = j
        continue
      }

      if ch.isNumber && (i == 0 || !isIdentContinue(chars[i - 1])) {
        flushPlain()
        var j = i + 1
        if ch == "0" && j < count && (chars[j] == "x" || chars[j] == "X" || chars[j] == "b" || chars[j] == "o") {
          j += 1
          while j < count && (chars[j].isHexDigit || chars[j] == "_") { j += 1 }
        } else {
          while j < count && (chars[j].isNumber || chars[j] == "." || chars[j] == "_") { j += 1 }
        }
        tokens.append(Token(kind: .number, text: String(chars[i..<j])))
        i = j
        continue
      }

      if isIdentStart(ch) {
        flushPlain()
        var j = i + 1
        while j < count && isIdentContinue(chars[j]) { j += 1 }
        let word = String(chars[i..<j])
        if keywords.contains(word) {
          tokens.append(Token(kind: .keyword, text: word))
        } else if ch.isUppercase && word.count >= 2 {
          tokens.append(Token(kind: .type, text: word))
        } else {
          tokens.append(Token(kind: .plain, text: word))
        }
        i = j
        continue
      }

      plainBuffer.append(ch)
      i += 1
    }

    flushPlain()
    return tokens
  }

  public static func attributedLine(
    _ line: String,
    language: Language?,
    isDark: Bool,
    baseColor: Color
  ) -> AttributedString {
    if line.isEmpty { return AttributedString(" ") }
    guard let language else {
      var result = AttributedString(line)
      result.foregroundColor = baseColor
      return result
    }
    var result = AttributedString()
    for token in tokenize(line, language: language) {
      var part = AttributedString(token.text)
      part.foregroundColor = color(for: token.kind, isDark: isDark, baseColor: baseColor)
      result.append(part)
    }
    return result
  }

  public static func diffAttributedLine(
    _ line: String,
    kind: ForgeInlineDiffHelper.LineKind,
    language: Language?,
    isDark: Bool,
    baseColor: Color,
    prefixColor: Color,
    emphasizedRanges: [Range<Int>] = [],
    emphasisBackground: Color? = nil
  ) -> AttributedString {
    if line.isEmpty { return AttributedString(" ") }
    switch kind {
    case .hunkHeader, .metaHeader:
      var result = AttributedString(line)
      result.foregroundColor = prefixColor
      return result
    case .added, .removed, .context:
      guard let first = line.first, first == "+" || first == "-" || first == " " else {
        var result = AttributedString(line)
        result.foregroundColor = baseColor
        return result
      }
      var result = AttributedString(String(first))
      result.foregroundColor = prefixColor
      let body = String(line.dropFirst())
      if !body.isEmpty {
        var bodyAttr: AttributedString
        if let language {
          bodyAttr = attributedLine(body, language: language, isDark: isDark, baseColor: baseColor)
        } else {
          bodyAttr = AttributedString(body)
          bodyAttr.foregroundColor = baseColor
        }
        if let emphasisBackground, !emphasizedRanges.isEmpty {
          let totalChars = bodyAttr.characters.count
          for range in emphasizedRanges {
            let lower = max(0, min(range.lowerBound, totalChars))
            let upper = max(lower, min(range.upperBound, totalChars))
            guard upper > lower else { continue }
            let startIdx = bodyAttr.characters.index(bodyAttr.startIndex, offsetBy: lower)
            let endIdx = bodyAttr.characters.index(bodyAttr.startIndex, offsetBy: upper)
            bodyAttr[startIdx..<endIdx].backgroundColor = emphasisBackground
          }
        }
        result.append(bodyAttr)
      }
      return result
    }
  }

  private static func color(for kind: TokenKind, isDark: Bool, baseColor: Color) -> Color {
    switch kind {
    case .plain: return baseColor
    case .keyword:
      return isDark
        ? Color(red: 0.78, green: 0.56, blue: 0.96)
        : Color(red: 0.56, green: 0.16, blue: 0.72)
    case .string:
      return isDark
        ? Color(red: 0.94, green: 0.66, blue: 0.44)
        : Color(red: 0.74, green: 0.28, blue: 0.08)
    case .comment:
      return baseColor.opacity(0.55)
    case .number:
      return isDark
        ? Color(red: 0.55, green: 0.80, blue: 0.96)
        : Color(red: 0.08, green: 0.42, blue: 0.72)
    case .type:
      return isDark
        ? Color(red: 0.52, green: 0.86, blue: 0.78)
        : Color(red: 0.05, green: 0.48, blue: 0.46)
    case .directive:
      return isDark
        ? Color(red: 0.92, green: 0.78, blue: 0.42)
        : Color(red: 0.62, green: 0.42, blue: 0.02)
    }
  }

  private static func isIdentStart(_ ch: Character) -> Bool {
    ch.isLetter || ch == "_" || ch == "$"
  }

  private static func isIdentContinue(_ ch: Character) -> Bool {
    ch.isLetter || ch.isNumber || ch == "_" || ch == "$"
  }

  private static func keywordSet(for language: Language) -> Set<String> {
    switch language {
    case .swift:
      return [
        "import", "struct", "class", "enum", "protocol", "extension", "func", "let", "var",
        "if", "else", "guard", "switch", "case", "default", "for", "in", "while", "repeat",
        "return", "throw", "throws", "rethrows", "try", "catch", "do", "async", "await",
        "public", "private", "internal", "fileprivate", "open", "static", "final", "override",
        "init", "deinit", "self", "Self", "nil", "true", "false", "where", "as", "is", "some", "any",
      ]
    case .typescript, .javascript:
      return [
        "import", "export", "from", "const", "let", "var", "function", "return", "if", "else",
        "switch", "case", "default", "for", "of", "in", "while", "try", "catch", "finally",
        "throw", "new", "class", "extends", "implements", "interface", "type", "enum", "async",
        "await", "true", "false", "null", "undefined", "this", "typeof", "as", "readonly",
      ]
    case .python:
      return [
        "import", "from", "as", "def", "class", "return", "if", "elif", "else", "for", "in",
        "while", "try", "except", "finally", "raise", "with", "yield", "lambda", "pass", "break",
        "continue", "and", "or", "not", "is", "None", "True", "False", "async", "await",
      ]
    case .rust:
      return [
        "use", "mod", "pub", "fn", "let", "mut", "const", "struct", "enum", "trait", "impl",
        "match", "if", "else", "for", "in", "loop", "while", "return", "async", "await",
        "where", "self", "Self", "true", "false", "ref", "move", "type",
      ]
    case .go:
      return [
        "package", "import", "func", "var", "const", "type", "struct", "interface", "map",
        "chan", "go", "defer", "return", "if", "else", "switch", "case", "default", "for",
        "range", "select", "nil", "true", "false",
      ]
    case .json:
      return ["true", "false", "null"]
    case .shell:
      return [
        "if", "then", "elif", "else", "fi", "for", "in", "do", "done", "while", "case", "esac",
        "function", "export", "local", "return", "exit", "echo", "set", "unset", "true", "false",
      ]
    case .sql:
      return [
        "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE",
        "CREATE", "TABLE", "ALTER", "DROP", "JOIN", "LEFT", "RIGHT", "INNER", "ON", "AND",
        "OR", "NOT", "NULL", "ORDER", "BY", "GROUP", "LIMIT", "AS",
        "select", "from", "where", "insert", "into", "values", "update", "set", "delete",
        "create", "table", "alter", "drop", "join", "left", "right", "inner", "on", "and",
        "or", "not", "null", "order", "by", "group", "limit", "as",
      ]
    case .config:
      return ["true", "false", "null", "yes", "no"]
    }
  }
}
