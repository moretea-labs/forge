import AppKit
import Foundation
import SwiftUI

public struct ForgeContentStyle: Sendable, Equatable {
  public let primaryInk: Color
  public let secondaryInk: Color
  public let tertiaryInk: Color
  public let accent: Color
  public let positiveInk: Color
  public let negativeInk: Color
  public let isDark: Bool
  public let recessedSurface: Color
  public let hairline: Color
  public let bodyFontSize: CGFloat
  public let blockSpacing: CGFloat
  public let compact: Bool

  public init(
    primaryInk: Color = .primary,
    secondaryInk: Color = .secondary,
    tertiaryInk: Color = Color.secondary.opacity(0.72),
    accent: Color = .accentColor,
    positiveInk: Color = .green,
    negativeInk: Color = .red,
    isDark: Bool = true,
    recessedSurface: Color = Color.primary.opacity(0.045),
    hairline: Color = Color.primary.opacity(0.10),
    bodyFontSize: CGFloat = 13,
    blockSpacing: CGFloat = 10,
    compact: Bool = false
  ) {
    self.primaryInk = primaryInk
    self.secondaryInk = secondaryInk
    self.tertiaryInk = tertiaryInk
    self.accent = accent
    self.positiveInk = positiveInk
    self.negativeInk = negativeInk
    self.isDark = isDark
    self.recessedSurface = recessedSurface
    self.hairline = hairline
    self.bodyFontSize = bodyFontSize
    self.blockSpacing = blockSpacing
    self.compact = compact
  }

  public static let `default` = ForgeContentStyle()
  public static let compact = ForgeContentStyle(bodyFontSize: 12, blockSpacing: 6, compact: true)
}

/// Shared inline unified-diff classifier and summarizer used by both
/// message-stream diff cards (`ForgeContentRenderView`) and the inspector Changes workbench.
public enum ForgeInlineDiffHelper {
  public enum LineKind: Equatable, Sendable {
    case added
    case removed
    case hunkHeader
    case metaHeader
    case context
  }

  public struct Summary: Equatable, Sendable {
    public let additions: Int
    public let deletions: Int
    public let filePaths: [String]
  }

  public static func isDiffBlock(language: String?, code: String) -> Bool {
    if let normalized = language?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
      !normalized.isEmpty
    {
      if normalized == "diff" || normalized == "patch" || normalized == "udiff" {
        return true
      }
      return false
    }
    let lines = code.components(separatedBy: .newlines)
    if lines.contains(where: { $0.hasPrefix("diff --git ") }) {
      return true
    }
    var sawHunk = false
    var sawChange = false
    for line in lines {
      if line.hasPrefix("@@ ") && line.contains(" @@") {
        sawHunk = true
      } else if (line.hasPrefix("+") && !line.hasPrefix("+++"))
        || (line.hasPrefix("-") && !line.hasPrefix("---"))
      {
        sawChange = true
      }
      if sawHunk && sawChange { return true }
    }
    return false
  }

  public static func classifyLine(_ line: String) -> LineKind {
    if line.hasPrefix("@@") {
      return .hunkHeader
    }
    if line.hasPrefix("diff --git ")
      || line.hasPrefix("index ")
      || line.hasPrefix("+++ ")
      || line.hasPrefix("--- ")
      || line.hasPrefix("new file mode ")
      || line.hasPrefix("deleted file mode ")
      || line.hasPrefix("rename from ")
      || line.hasPrefix("rename to ")
      || line.hasPrefix("similarity index ")
    {
      return .metaHeader
    }
    if line.hasPrefix("+") {
      return .added
    }
    if line.hasPrefix("-") {
      return .removed
    }
    return .context
  }

  public static func summarize(_ code: String) -> Summary {
    guard !code.isEmpty else { return Summary(additions: 0, deletions: 0, filePaths: []) }
    let lines = code.components(separatedBy: .newlines)
    var additions = 0
    var deletions = 0
    var paths: [String] = []
    var seen: Set<String> = []
    var pendingOldPath: String?

    func appendUnique(_ path: String) {
      let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty, trimmed != "/dev/null", seen.insert(trimmed).inserted else { return }
      paths.append(trimmed)
    }

    for line in lines {
      if line.hasPrefix("--- a/") {
        pendingOldPath = String(line.dropFirst("--- a/".count))
      } else if line.hasPrefix("+++ b/") {
        appendUnique(String(line.dropFirst("+++ b/".count)))
        pendingOldPath = nil
      } else if line == "+++ /dev/null", let old = pendingOldPath {
        appendUnique(old)
        pendingOldPath = nil
      }
      switch classifyLine(line) {
      case .added: additions += 1
      case .removed: deletions += 1
      default: break
      }
    }
    return Summary(additions: additions, deletions: deletions, filePaths: paths)
  }
}

private final class ForgeContentBlocksBox: NSObject {
  let blocks: [ForgeContentBlock]
  init(_ blocks: [ForgeContentBlock]) { self.blocks = blocks }
}

private final class ForgeAttributedStringBox: NSObject {
  let value: AttributedString
  init(_ value: AttributedString) { self.value = value }
}

private enum ForgeContentParseCache {
  static let shared: NSCache<NSString, ForgeContentBlocksBox> = {
    let cache = NSCache<NSString, ForgeContentBlocksBox>()
    cache.countLimit = 400
    return cache
  }()

  static let inlineCache: NSCache<NSString, ForgeAttributedStringBox> = {
    let cache = NSCache<NSString, ForgeAttributedStringBox>()
    cache.countLimit = 1000
    return cache
  }()

  static func blocks(for text: String) -> [ForgeContentBlock] {
    let key = text as NSString
    if let cached = shared.object(forKey: key) {
      return cached.blocks
    }
    let parsed = ForgeContentBlock.parse(text)
    if text.count <= 32_768 {
      shared.setObject(ForgeContentBlocksBox(parsed), forKey: key)
    }
    return parsed
  }

  static func inlineAttributed(for source: String) -> AttributedString? {
    let key = source as NSString
    if let cached = inlineCache.object(forKey: key) {
      return cached.value
    }
    let normalized = ForgeInlineMarkdownCache.normalizeCJKFlanking(source)
    guard
      let parsed = try? AttributedString(
        markdown: normalized,
        options: AttributedString.MarkdownParsingOptions(
          interpretedSyntax: .inlineOnlyPreservingWhitespace)
      )
    else { return nil }
    if source.count <= 8_192 {
      inlineCache.setObject(ForgeAttributedStringBox(parsed), forKey: key)
    }
    return parsed
  }
}

/// Shared Content Rendering Subsystem view reused across Bot, Agent, Requirement,
/// Activity, Inbox/Result, and Library surfaces.
/// Pure presentation: renders validated blocks and delegates actions through typed callbacks.
public struct ForgeContentRenderView: View, Equatable {
  public static func == (lhs: ForgeContentRenderView, rhs: ForgeContentRenderView) -> Bool {
    lhs.text == rhs.text && lhs.style == rhs.style
  }
  public let text: String
  public var style: ForgeContentStyle
  public var componentResolver: ((String) -> ForgeComponentManifest?)?
  public var onReplySelection: ((String) -> Void)?
  public var onComponentAction: ((String, Any?) -> Void)?
  public var onComponentInvoke: ((String, Any?) async throws -> Any?)?
  public var onComponentRepair: ((String, String) -> Void)?
  public var onComponentPinAsMicroApp: ((String, String) -> Void)?
  @State private var copiedCodeKey: String?

  public init(
    text: String,
    style: ForgeContentStyle = .default,
    componentResolver: ((String) -> ForgeComponentManifest?)? = nil,
    onReplySelection: ((String) -> Void)? = nil,
    onComponentAction: ((String, Any?) -> Void)? = nil,
    onComponentInvoke: ((String, Any?) async throws -> Any?)? = nil,
    onComponentRepair: ((String, String) -> Void)? = nil,
    onComponentPinAsMicroApp: ((String, String) -> Void)? = nil
  ) {
    self.text = text
    self.style = style
    self.componentResolver = componentResolver
    self.onReplySelection = onReplySelection
    self.onComponentAction = onComponentAction
    self.onComponentInvoke = onComponentInvoke
    self.onComponentRepair = onComponentRepair
    self.onComponentPinAsMicroApp = onComponentPinAsMicroApp
  }

  private var blocks: [ForgeContentBlock] {
    ForgeContentParseCache.blocks(for: text)
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: style.blockSpacing) {
      ForEach(Array(blocks.enumerated()), id: \.offset) { blockIndex, block in
        blockView(block, blockIndex: blockIndex)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder
  private func blockView(_ block: ForgeContentBlock, blockIndex: Int) -> some View {
    switch block {
    case .markdown(let content):
      markdownText(content)
    case .heading(let level, let content):
      let size: CGFloat =
        style.compact
        ? (level <= 1 ? 13.5 : 12.5)
        : (level <= 1 ? 16 : (level == 2 ? 14.5 : 13.5))
      Text(content)
        .font(.system(size: size, weight: .semibold))
        .foregroundStyle(style.primaryInk)
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.top, level <= 2 ? 4 : 2)
    case .list(let items):
      VStack(alignment: .leading, spacing: style.compact ? 3 : 4) {
        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
          HStack(alignment: .firstTextBaseline, spacing: 6) {
            if let checked = item.checked {
              Image(systemName: checked ? "checkmark.square.fill" : "square")
                .font(.system(size: style.compact ? 10.5 : 11))
                .foregroundStyle(checked ? style.accent : style.tertiaryInk)
            } else {
              Text(item.marker)
                .font(.system(size: style.bodyFontSize - 0.5))
                .foregroundStyle(style.tertiaryInk)
            }
            VStack(alignment: .leading, spacing: 2) {
              HStack(alignment: .firstTextBaseline, spacing: 6) {
                markdownText(item.text)
                if let status = item.status {
                  Text(status)
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(style.accent)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1.5)
                    .background(style.accent.opacity(0.12), in: Capsule())
                }
                if let ref = item.ref {
                  Text(ref)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(style.tertiaryInk)
                }
              }
              if let detail = item.detail {
                Text(detail)
                  .font(.system(size: style.bodyFontSize - 1.5))
                  .foregroundStyle(style.secondaryInk)
                  .fixedSize(horizontal: false, vertical: true)
              }
            }
          }
          .padding(.leading, CGFloat(min(item.indent, 4)) * 12)
        }
      }
    case .quote(let content):
      HStack(alignment: .top, spacing: 10) {
        Rectangle()
          .fill(style.hairline)
          .frame(width: 2)
        markdownText(content)
          .foregroundStyle(style.secondaryInk)
      }
      .padding(.vertical, 2)
    case .table(let headers, let rows):
      ScrollView(.horizontal, showsIndicators: true) {
        LazyVStack(alignment: .leading, spacing: 0) {
          HStack(spacing: 12) {
            ForEach(Array(headers.enumerated()), id: \.offset) { _, header in
              Text(header)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(style.primaryInk)
                .frame(minWidth: 84, alignment: .leading)
            }
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 7)
          .background(style.recessedSurface)

          ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
            Rectangle()
              .fill(style.hairline)
              .frame(height: 0.5)
            HStack(spacing: 12) {
              ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                markdownText(cell, fontSize: 12, color: style.secondaryInk, expandWidth: false)
                  .frame(minWidth: 84, alignment: .leading)
              }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
              rowIdx % 2 == 1 ? style.recessedSurface.opacity(0.45) : Color.clear)
          }
        }
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
      }
    case .divider:
      Rectangle()
        .fill(style.hairline)
        .frame(height: 0.5)
        .padding(.vertical, 2)
    case .image(let label, let urlText):
      if let url = validatedRemoteImageURL(urlText) {
        ForgeRenderedImageBlock(url: url, label: label, style: style)
      }
    case .choices(let prompt, let options):
      VStack(alignment: .leading, spacing: 8) {
        if !prompt.isEmpty {
          Text(prompt)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(style.primaryInk)
        }
        HStack(spacing: 8) {
          ForEach(Array(options.enumerated()), id: \.offset) { _, option in
            Button(option.label) {
              onReplySelection?(option.value)
            }
            .buttonStyle(.bordered)
          }
        }
      }
    case .mermaid(let diagram):
      ForgeMermaidBlockView(
        diagram: diagram,
        onPinToLibrary: onReplySelection.map { reply in
          { source in
            reply(L10n.t("extension.renderer.saveMermaidComponentPrompt", "\(source)"))
          }
        }
      )
    case .forgeComponent(let payload):
      ForgeComponentHostBlockView(
        payload: payload,
        manifest: componentResolver?(payload.componentId),
        onAction: onComponentAction,
        onInvoke: onComponentInvoke,
        onAskAgentRestyle: onReplySelection.map { reply in
          { componentId in
            reply(L10n.t("extension.renderer.adjustComponentStylePrompt", "\(componentId)"))
          }
        },
        onRepairComponent: onComponentRepair,
        onPinAsMicroApp: onComponentPinAsMicroApp
      )
    case .code(let language, let code):
      let codeKey = "\(blockIndex):\(code.hashValue)"
      let isDiff = ForgeInlineDiffHelper.isDiffBlock(language: language, code: code)
      let diffSummary = isDiff ? ForgeInlineDiffHelper.summarize(code) : nil
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          Text(
            language?.isEmpty == false
              ? (language ?? "code")
              : (isDiff ? "diff" : "code")
          )
            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
            .foregroundStyle(style.tertiaryInk)
          if let diffSummary {
            if let firstPath = diffSummary.filePaths.first {
              let label = diffSummary.filePaths.count > 1
                ? "\((firstPath as NSString).lastPathComponent) +\(diffSummary.filePaths.count - 1)"
                : firstPath
              Text(label)
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(style.secondaryInk)
                .lineLimit(1)
                .truncationMode(.middle)
            }
            if diffSummary.additions > 0 {
              Text("+\(diffSummary.additions)")
                .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(style.positiveInk)
            }
            if diffSummary.deletions > 0 {
              Text("-\(diffSummary.deletions)")
                .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(style.negativeInk)
            }
          }
          Spacer()
          Button(copiedCodeKey == codeKey ? L10n.t("extension.renderer.copiedCheckmark") : L10n.t("extension.renderer.copyCode")) {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(code, forType: .string)
            copiedCodeKey = codeKey
            Task {
              try? await Task.sleep(for: .seconds(1.5))
              if copiedCodeKey == codeKey { copiedCodeKey = nil }
            }
          }
          .buttonStyle(.plain)
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(style.secondaryInk)
        }
        if isDiff {
          let lines = code.components(separatedBy: .newlines)
          let highlightedLines = diffLinesWithLanguages(lines)
          ScrollView(.horizontal, showsIndicators: true) {
            LazyVStack(alignment: .leading, spacing: 0) {
              ForEach(Array(highlightedLines.enumerated()), id: \.offset) { _, entry in
                Text(
                  ForgeSyntaxHighlighter.diffAttributedLine(
                    entry.line,
                    kind: entry.kind,
                    language: entry.language,
                    isDark: style.isDark,
                    baseColor: diffCodeBaseColor(for: entry.kind),
                    prefixColor: diffForeground(for: entry.kind)
                  )
                )
                  .font(.system(size: style.compact ? 11 : 11.5, design: .monospaced))
                  .textSelection(.enabled)
                  .padding(.horizontal, 6)
                  .padding(.vertical, 1)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .background(diffBackground(for: entry.kind))
              }
            }
          }
        } else {
          let codeLanguage = ForgeSyntaxHighlighter.detectLanguage(hint: language)
          ScrollView(.horizontal, showsIndicators: true) {
            if let codeLanguage {
              let lines = code.components(separatedBy: .newlines)
              LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                  Text(
                    ForgeSyntaxHighlighter.attributedLine(
                      line,
                      language: codeLanguage,
                      isDark: style.isDark,
                      baseColor: style.primaryInk
                    )
                  )
                    .font(.system(size: 12, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
              }
            } else {
              Text(code)
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(style.primaryInk)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
          }
        }
      }
      .padding(10)
      .background(
        style.recessedSurface,
        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
      )
    }
  }

  private func diffLinesWithLanguages(
    _ lines: [String]
  ) -> [(line: String, kind: ForgeInlineDiffHelper.LineKind, language: ForgeSyntaxHighlighter.Language?)] {
    var activePath: String?
    return lines.map { line in
      activePath = ForgeSyntaxHighlighter.updatedFilePath(fromDiffHeaderLine: line, current: activePath)
      let kind = ForgeInlineDiffHelper.classifyLine(line)
      return (line: line, kind: kind, language: ForgeSyntaxHighlighter.detectLanguage(filePath: activePath))
    }
  }

  private func diffCodeBaseColor(for kind: ForgeInlineDiffHelper.LineKind) -> Color {
    switch kind {
    case .added, .removed: return style.primaryInk
    case .hunkHeader: return style.accent
    case .metaHeader: return style.tertiaryInk
    case .context: return style.secondaryInk
    }
  }

  private func diffForeground(for kind: ForgeInlineDiffHelper.LineKind) -> Color {
    switch kind {
    case .added: return style.positiveInk
    case .removed: return style.negativeInk
    case .hunkHeader: return style.accent
    case .metaHeader: return style.tertiaryInk
    case .context: return style.secondaryInk
    }
  }

  private func diffBackground(for kind: ForgeInlineDiffHelper.LineKind) -> Color {
    switch kind {
    case .added: return style.positiveInk.opacity(style.isDark ? 0.14 : 0.08)
    case .removed: return style.negativeInk.opacity(style.isDark ? 0.14 : 0.08)
    case .hunkHeader: return style.accent.opacity(style.isDark ? 0.12 : 0.06)
    case .metaHeader, .context: return .clear
    }
  }

  @ViewBuilder
  private func markdownText(
    _ source: String,
    fontSize: CGFloat? = nil,
    color: Color? = nil,
    expandWidth: Bool = true
  ) -> some View {
    let resolvedSize = fontSize ?? style.bodyFontSize
    let resolvedColor = color ?? style.primaryInk
    if let attributed = ForgeContentParseCache.inlineAttributed(for: source) {
      Text(attributed)
        .font(.system(size: resolvedSize))
        .foregroundStyle(resolvedColor)
        .lineSpacing(style.compact ? 2.5 : 3.5)
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: expandWidth ? .infinity : nil, alignment: .leading)
    } else {
      Text(source)
        .font(.system(size: resolvedSize))
        .foregroundStyle(resolvedColor)
        .lineSpacing(style.compact ? 2.5 : 3.5)
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: expandWidth ? .infinity : nil, alignment: .leading)
    }
  }
}

private struct ForgeRenderedImageBlock: View {
  let url: URL
  let label: String
  let style: ForgeContentStyle
  @State private var downloading = false
  @State private var downloadStatus: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      AsyncImage(url: url) { phase in
        switch phase {
        case .empty:
          HStack(spacing: 6) {
            ProgressView().controlSize(.small)
            Text(label.isEmpty ? url.lastPathComponent : label)
              .font(.system(size: 11.5))
              .foregroundStyle(style.tertiaryInk)
          }
          .padding(8)
        case .success(let image):
          image
            .resizable()
            .scaledToFit()
            .frame(maxHeight: 280)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        case .failure:
          HStack(spacing: 6) {
            Image(systemName: "exclamationmark.triangle")
              .font(.system(size: 11))
              .foregroundStyle(style.secondaryInk)
            Text(L10n.t("extension.renderer.imageLoadFailed", "\(label.isEmpty ? url.lastPathComponent : label)"))
              .font(.system(size: 11.5))
              .foregroundStyle(style.tertiaryInk)
              .lineLimit(1)
          }
          .padding(8)
        @unknown default:
          EmptyView()
        }
      }

      HStack(spacing: 10) {
        if !label.isEmpty {
          Text(label)
            .font(.system(size: 10.5))
            .foregroundStyle(style.tertiaryInk)
            .lineLimit(1)
        }
        Spacer(minLength: 0)
        if let downloadStatus {
          Text(downloadStatus)
            .font(.system(size: 10.5))
            .foregroundStyle(style.secondaryInk)
        }
        Button(L10n.t("extension.renderer.open")) {
          NSWorkspace.shared.open(url)
        }
        .buttonStyle(.plain)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(style.accent)

        Button(downloading ? L10n.t("extension.renderer.downloading") : L10n.t("enum.browserToolsPanel.downloads")) {
          downloadImage()
        }
        .buttonStyle(.plain)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(style.accent)
        .disabled(downloading)
      }
    }
  }

  private func downloadImage() {
    let panel = NSSavePanel()
    let suggested = url.lastPathComponent.isEmpty ? "forge-image.png" : url.lastPathComponent
    panel.nameFieldStringValue = suggested
    guard panel.runModal() == .OK, let destination = panel.url else { return }
    downloading = true
    downloadStatus = nil
    Task {
      defer { downloading = false }
      do {
        let request = URLRequest(url: url, timeoutInterval: 20)
        let (data, response) = try await URLSession.shared.data(for: request)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
          downloadStatus = L10n.t("extension.renderer.downloadFailedHttp", "\(http.statusCode)")
          return
        }
        guard !data.isEmpty else {
          downloadStatus = L10n.t("extension.renderer.downloadFailed")
          return
        }
        try data.write(to: destination, options: .atomic)
        downloadStatus = L10n.t("extension.renderer.saved")
      } catch {
        downloadStatus = L10n.t("extension.renderer.downloadFailed")
      }
    }
  }
}
