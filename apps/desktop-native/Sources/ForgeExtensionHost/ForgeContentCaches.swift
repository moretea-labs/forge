import Foundation

/// View-local memoization for streaming & static Markdown content.
public final class ForgeContentBlockCache {
  private let parser: (String) -> [ForgeContentBlock]
  private var cachedSource = ""
  private var cachedBlocks: [ForgeContentBlock] = []
  private var stableOffset = 0
  private var stableBlocks: [ForgeContentBlock] = []

  public init(parser: @escaping (String) -> [ForgeContentBlock] = ForgeContentBlock.parse) {
    self.parser = parser
  }

  public func blocks(for source: String) -> [ForgeContentBlock] {
    if source == cachedSource { return cachedBlocks }
    let trimmed = source.trimmingCharacters(in: .whitespacesAndNewlines)
    let isWholeJSON = trimmed.hasPrefix("{") || trimmed.hasPrefix("[")
    let canReusePrefix =
      !isWholeJSON
      && !cachedSource.isEmpty
      && source.hasPrefix(cachedSource)
      && stableOffset > 0
      && stableOffset <= source.count

    let result: [ForgeContentBlock]
    if canReusePrefix {
      let tailStart = source.index(source.startIndex, offsetBy: stableOffset)
      let tail = String(source[tailStart...])
      let tailBlocks = parser(tail)
      result = stableBlocks + tailBlocks
      let (newStableOffset, completedTailBlocks) = Self.findStableBoundary(
        in: tail,
        blocks: tailBlocks,
        baseOffset: stableOffset
      )
      if newStableOffset > stableOffset {
        stableOffset = newStableOffset
        stableBlocks += completedTailBlocks
      }
    } else {
      result = parser(source)
      let (newStableOffset, completedBlocks) = Self.findStableBoundary(
        in: source,
        blocks: result,
        baseOffset: 0
      )
      stableOffset = newStableOffset
      stableBlocks = completedBlocks
    }

    cachedSource = source
    cachedBlocks = result
    return result
  }

  private static func findStableBoundary(
    in text: String,
    blocks: [ForgeContentBlock],
    baseOffset: Int
  ) -> (offset: Int, stablePrefix: [ForgeContentBlock]) {
    guard blocks.count > 1 else { return (baseOffset, []) }
    var lastSplitIndex: String.Index?
    var inFence: (marker: Character, count: Int)?
    var index = text.startIndex
    var previousWasBlankOutsideFence = false
    while index < text.endIndex {
      let lineEnd = text[index...].firstIndex(of: "\n") ?? text.endIndex
      let line = text[index..<lineEnd]
      let clean = line.trimmingCharacters(in: .whitespaces)
      if let fence = inFence {
        if clean.count >= fence.count && clean.allSatisfy({ $0 == fence.marker }) {
          inFence = nil
        }
        previousWasBlankOutsideFence = false
      } else if let first = clean.first, first == "\u{60}" || first == "~",
        clean.prefix(while: { $0 == first }).count >= 3
      {
        inFence = (first, clean.prefix(while: { $0 == first }).count)
        previousWasBlankOutsideFence = false
      } else if clean.isEmpty {
        previousWasBlankOutsideFence = true
      } else if previousWasBlankOutsideFence {
        lastSplitIndex = index
        previousWasBlankOutsideFence = false
      }
      index = lineEnd < text.endIndex ? text.index(after: lineEnd) : text.endIndex
    }
    guard let split = lastSplitIndex else { return (baseOffset, []) }
    let prefixText = String(text[..<split])
    let prefixBlocks = ForgeContentBlock.parse(prefixText)
    guard prefixBlocks.count < blocks.count,
      Array(blocks.prefix(prefixBlocks.count)) == prefixBlocks
    else { return (baseOffset, []) }
    return (baseOffset + text.distance(from: text.startIndex, to: split), prefixBlocks)
  }
}

public final class ForgeInlineMarkdownCache {
  private var entries: [String: AttributedString] = [:]
  private var order: [String] = []
  private let limit = 256

  public init() {}

  private static let cjkFlankingRegex = try? NSRegularExpression(
    pattern: #"([：，。、；！？）】」》”’])\*\*(?=[^\s\*：，。、；！？）】」》”’])"#)
  private static let paddedBoldRegex = try? NSRegularExpression(
    pattern: #"\*\*[ \t]+([^\*\n]+?)[ \t]*\*\*|\*\*([^\*\n]+?)[ \t]+\*\*"#)

  public static func normalizeCJKFlanking(_ source: String) -> String {
    guard source.contains("**") else { return source }
    let trimmed = Self.trimBoldInnerSpacesOutsideCode(source)
    guard let regex = Self.cjkFlankingRegex else { return trimmed }
    let nsRange = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
    return regex.stringByReplacingMatches(
      in: trimmed, options: [], range: nsRange, withTemplate: "$1** ")
  }

  private static func trimBoldInnerSpacesOutsideCode(_ source: String) -> String {
    guard let regex = Self.paddedBoldRegex else { return source }
    var result = ""
    var inCode = false
    var segmentStart = source.startIndex
    var index = source.startIndex
    while index < source.endIndex {
      if source[index] == "`" {
        let segment = String(source[segmentStart..<index])
        result += inCode ? segment : Self.trimBoldMatches(in: segment, regex: regex)
        result.append("`")
        inCode.toggle()
        index = source.index(after: index)
        segmentStart = index
      } else {
        index = source.index(after: index)
      }
    }
    if segmentStart < source.endIndex {
      let segment = String(source[segmentStart...])
      result += inCode ? segment : Self.trimBoldMatches(in: segment, regex: regex)
    }
    return result
  }

  private static func trimBoldMatches(in segment: String, regex: NSRegularExpression) -> String {
    guard segment.contains("**") else { return segment }
    let ns = segment as NSString
    let matches = regex.matches(in: segment, range: NSRange(location: 0, length: ns.length))
    guard !matches.isEmpty else { return segment }
    let mutable = NSMutableString(string: segment)
    for match in matches.reversed() {
      let captureRange = match.range(at: 1).location != NSNotFound ? match.range(at: 1) : match.range(at: 2)
      guard captureRange.location != NSNotFound else { continue }
      let inner = ns.substring(with: captureRange).trimmingCharacters(in: .whitespaces)
      guard !inner.isEmpty else { continue }
      mutable.replaceCharacters(in: match.range, with: "**\(inner)**")
    }
    return mutable as String
  }

  public func attributedString(for source: String) -> AttributedString? {
    if let cached = entries[source] { return cached }
    let normalized = Self.normalizeCJKFlanking(source)
    guard
      let parsed = try? AttributedString(
        markdown: normalized,
        options: AttributedString.MarkdownParsingOptions(
          interpretedSyntax: .inlineOnlyPreservingWhitespace)
      )
    else { return nil }
    if order.count >= limit {
      let oldest = order.removeFirst()
      entries.removeValue(forKey: oldest)
    }
    entries[source] = parsed
    order.append(source)
    return parsed
  }
}
