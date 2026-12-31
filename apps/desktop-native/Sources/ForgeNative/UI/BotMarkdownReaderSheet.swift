import AppKit
import ForgeExtensionHost
import SwiftUI
import UniformTypeIdentifiers

enum BotMarkdownReaderMode: String, CaseIterable, Identifiable {
  case rendered
  case raw
  var id: String { rawValue }
  var title: String {
    switch self {
    case .rendered: return L10n.t("markdownReader.mode.rendered")
    case .raw: return L10n.t("markdownReader.mode.raw")
    }
  }
}

/// Clean standalone Markdown reader & export sheet opened directly from a Bot message.
struct BotMarkdownReaderSheet: View {
  let markdown: String
  let botName: String
  @ObservedObject var extensionHost: ForgeExtensionHostCoordinator
  let onReplySelection: (String) -> Void
  let onComponentAction: (String, Any?) -> Void
  let onComponentInvoke: (String, Any?) async throws -> Any?
  let onClose: () -> Void

  @State private var mode: BotMarkdownReaderMode = .rendered
  @State private var copied = false
  @State private var saveStatus: String?
  @Environment(\.forgeTheme) private var theme

  private struct FenceMarker {
    let char: Character
    let count: Int
    let infoToken: String
  }

  private static func parseOpeningFence(_ line: String) -> FenceMarker? {
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
    let count = trimmed.prefix(while: { $0 == first }).count
    guard count >= 3 else { return nil }
    let rest = trimmed.dropFirst(count).trimmingCharacters(in: .whitespaces)
    let token = rest.split(whereSeparator: { $0.isWhitespace }).first.map { String($0).lowercased() } ?? ""
    if first == "`" && rest.contains("`") { return nil }
    return FenceMarker(char: first, count: count, infoToken: token)
  }

  private static func isClosingFence(_ line: String, for open: FenceMarker) -> Bool {
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    guard trimmed.count >= open.count else { return false }
    return trimmed.allSatisfy { $0 == open.char }
  }

  private static func isDocumentFenceToken(_ token: String) -> Bool {
    token == "markdown" || token == "md" || token == "forge-doc"
  }

  private static func isInlineWidgetFenceToken(_ token: String) -> Bool {
    token == "forge-component" || token == "forge-options"
  }

  /// Extracts inner bodies of top-level explicit Markdown document fences (`markdown`, `md`, `forge-doc`),
  /// respecting outer non-document code fences and CommonMark marker/length closing rules.
  static func extractMarkdownDocumentBlocks(from text: String) -> [String] {
    let stripped = stripInlineWidgetFences(text).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !stripped.isEmpty else { return [] }
    var blocks: [String] = []
    var activeFence: FenceMarker?
    var capturingDocument = false
    var capturedLines: [String] = []

    for line in stripped.components(separatedBy: .newlines) {
      if let open = activeFence {
        if isClosingFence(line, for: open) {
          if capturingDocument {
            let body = capturedLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !body.isEmpty { blocks.append(body) }
            capturedLines.removeAll(keepingCapacity: true)
            capturingDocument = false
          }
          activeFence = nil
        } else if capturingDocument {
          capturedLines.append(line)
        }
        continue
      }
      if let opening = parseOpeningFence(line) {
        activeFence = opening
        capturingDocument = isDocumentFenceToken(opening.infoToken)
        capturedLines.removeAll(keepingCapacity: true)
      }
    }

    if capturingDocument {
      let body = capturedLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
      if !body.isEmpty { blocks.append(body) }
    }
    return blocks
  }

  /// Returns the primary (longest) explicit Markdown document block without wrapper fences or chatter.
  static func extractPrimaryMarkdownDocument(from text: String) -> String? {
    extractMarkdownDocumentBlocks(from: text).max(by: { $0.count < $1.count })
  }

  static func hasRichMarkdown(_ text: String) -> Bool {
    !extractMarkdownDocumentBlocks(from: text).isEmpty
  }

  static func stripInlineWidgetFences(_ text: String) -> String {
    guard text.contains("forge-component") || text.contains("forge-options") else { return text }
    var output: [String] = []
    var skippingFence: FenceMarker?
    var passthroughFence: FenceMarker?
    for line in text.components(separatedBy: .newlines) {
      if let skip = skippingFence {
        if isClosingFence(line, for: skip) { skippingFence = nil }
        continue
      }
      if let open = passthroughFence {
        output.append(line)
        if isClosingFence(line, for: open) { passthroughFence = nil }
        continue
      }
      if let opening = parseOpeningFence(line) {
        if isInlineWidgetFenceToken(opening.infoToken) {
          skippingFence = opening
          continue
        }
        passthroughFence = opening
      }
      output.append(line)
    }
    return output.joined(separator: "\n")
  }

  /// Returns the primary extracted Markdown document body only when it meets standalone
  /// document promotion thresholds (preventing short conversational snippets from becoming doc cards).
  static func promotedMarkdownDocument(from text: String) -> String? {
    guard let doc = extractPrimaryMarkdownDocument(from: text) else { return nil }
    if doc.count >= 1200 { return doc }
    let nonEmptyLines = doc.components(separatedBy: .newlines)
      .map { $0.trimmingCharacters(in: .whitespaces) }
      .filter { !$0.isEmpty }
    let longEnough = doc.count >= 600 || nonEmptyLines.count >= 16
    guard longEnough else { return nil }
    let hasMultipleHeadings = headingCount(in: doc) >= 2
    let hasTable = doc.contains("| ---") || doc.contains("|---")
    let hasSubstantialCodeBlock = maxFencedCodeLines(in: doc) >= 8
    return (hasMultipleHeadings || hasTable || hasSubstantialCodeBlock) ? doc : nil
  }

  /// Determines whether an assistant message is genuinely a standalone Markdown document
  /// rather than an ordinary conversational reply that happens to contain a heading, quote, or short code block.
  static func shouldPromoteToDocumentCard(_ text: String) -> Bool {
    promotedMarkdownDocument(from: text) != nil
  }

  private static func maxFencedCodeLines(in text: String) -> Int {
    var maxLines = 0
    var current = 0
    var activeFence: FenceMarker?
    for rawLine in text.components(separatedBy: .newlines) {
      if let open = activeFence {
        if isClosingFence(rawLine, for: open) {
          maxLines = max(maxLines, current)
          current = 0
          activeFence = nil
        } else {
          current += 1
        }
        continue
      }
      if let opening = parseOpeningFence(rawLine) {
        activeFence = opening
        current = 0
      }
    }
    return max(maxLines, current)
  }

  /// Splits a long Bot reply into concise conversational bubbles while keeping code fences,
  /// tables, and inline widget blocks intact and avoiding orphan headings.
  static func splitIntoBubbles(_ text: String, targetBubbleChars: Int = 260) -> [String] {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return [] }
    guard trimmed.count > 360 || trimmed.contains("\n\n") else { return [trimmed] }

    var atomicBlocks: [String] = []
    var currentLines: [String] = []
    var activeFence: FenceMarker?

    func flushCurrent() {
      let joined = currentLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
      if !joined.isEmpty { atomicBlocks.append(joined) }
      currentLines.removeAll(keepingCapacity: true)
    }

    for line in trimmed.components(separatedBy: .newlines) {
      if let open = activeFence {
        currentLines.append(line)
        if isClosingFence(line, for: open) { activeFence = nil }
        continue
      }
      if let opening = parseOpeningFence(line) {
        activeFence = opening
        currentLines.append(line)
        continue
      }
      let clean = line.trimmingCharacters(in: .whitespaces)
      if clean.isEmpty {
        flushCurrent()
      } else if (clean.hasPrefix("# ") || clean.hasPrefix("## ") || clean.hasPrefix("### "))
        && !currentLines.isEmpty
      {
        flushCurrent()
        currentLines.append(line)
      } else {
        currentLines.append(line)
      }
    }
    flushCurrent()

    guard atomicBlocks.count > 1 else { return [trimmed] }

    var bubbles: [String] = []
    var buffer = ""
    for block in atomicBlocks {
      let isHeadingOnly =
        (block.hasPrefix("# ") || block.hasPrefix("## ") || block.hasPrefix("### "))
        && !block.contains("\n")
      if buffer.isEmpty {
        buffer = block
        continue
      }
      let bufferIsHeadingOnly =
        (buffer.hasPrefix("# ") || buffer.hasPrefix("## ") || buffer.hasPrefix("### "))
        && !buffer.contains("\n")
      let bufferIsTiny = buffer.count < 80
      let startsNewSection =
        block.hasPrefix("# ") || block.hasPrefix("## ") || block.hasPrefix("### ")
      if bufferIsHeadingOnly || (bufferIsTiny && !startsNewSection) {
        buffer += "\n\n" + block
      } else if isHeadingOnly || startsNewSection || buffer.count >= targetBubbleChars {
        bubbles.append(buffer)
        buffer = block
      } else {
        buffer += "\n\n" + block
      }
    }
    if !buffer.isEmpty {
      if bubbles.count > 0 && buffer.count < 40 {
        bubbles[bubbles.count - 1] += "\n\n" + buffer
      } else {
        bubbles.append(buffer)
      }
    }
    return bubbles.isEmpty ? [trimmed] : bubbles
  }

  /// Counts Markdown ATX headings (`# `, `## `, `### `) outside fenced code blocks.
  static func headingCount(in text: String) -> Int {
    var count = 0
    var activeFence: FenceMarker?
    for rawLine in text.components(separatedBy: .newlines) {
      if let open = activeFence {
        if isClosingFence(rawLine, for: open) { activeFence = nil }
        continue
      }
      if let opening = parseOpeningFence(rawLine) {
        activeFence = opening
        continue
      }
      let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
      if trimmed.hasPrefix("# ") || trimmed.hasPrefix("## ") || trimmed.hasPrefix("### ") {
        count += 1
      }
    }
    return count
  }

  static func suggestedTitle(from markdown: String) -> String {
    for rawLine in markdown.components(separatedBy: .newlines) {
      let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { continue }
      if parseOpeningFence(trimmed) != nil { continue }
      let hashes = trimmed.prefix(while: { $0 == "#" })
      if (1...6).contains(hashes.count), trimmed.dropFirst(hashes.count).first == " " {
        let heading = trimmed.dropFirst(hashes.count).trimmingCharacters(in: .whitespaces)
        if !heading.isEmpty {
          return heading.count <= 48 ? heading : String(heading.prefix(47)) + "…"
        }
      }
      let cleaned = trimmed
        .replacingOccurrences(of: "**", with: "")
        .replacingOccurrences(of: "`", with: "")
      return cleaned.count <= 48 ? cleaned : String(cleaned.prefix(47)) + "…"
    }
    return L10n.t("markdownReader.defaultTitle")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 10) {
        ForgeIcon(.fileText, size: 13)
          .foregroundStyle(theme.semantic.accent.color)
        VStack(alignment: .leading, spacing: 1) {
          Text(Self.suggestedTitle(from: markdown))
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          Text(botName)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer(minLength: 8)

        HStack(spacing: 2) {
          ForEach(BotMarkdownReaderMode.allCases) { tab in
            let active = mode == tab
            Button {
              mode = tab
            } label: {
              Text(tab.title)
                .font(.system(size: 11.5, weight: active ? .semibold : .regular))
                .foregroundStyle(active ? theme.ink.primary.color : theme.ink.tertiary.color)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(
                  active ? theme.surfaces.card.color : Color.clear,
                  in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                )
            }
            .buttonStyle(.plain)
          }
        }
        .padding(2)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )

        Button {
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString(markdown, forType: .string)
          copied = true
          Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.5))
            copied = false
          }
        } label: {
          HStack(spacing: 4) {
            ForgeIcon(copied ? .check : .copy, size: 11.5)
            Text(copied ? L10n.t("botAssistantRow.copied") : L10n.t("markdownReader.copyMarkdown"))
          }
        }
        .buttonStyle(.forgeSecondary)

        Button(L10n.t("markdownReader.saveFile")) {
          exportMarkdownFile()
        }
        .buttonStyle(.forgeSecondary)

        Button {
          onClose()
        } label: {
          ForgeIcon(.x, size: 11.5)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 28, height: 28)
            .background(theme.surfaces.card.color, in: Circle())
            .overlay(Circle().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.75))
        }
        .buttonStyle(.plain)
        .keyboardShortcut(.cancelAction)
        .help(L10n.t("markdownReader.close"))
        .accessibilityLabel(L10n.t("markdownReader.close"))
      }
      .padding(.horizontal, 18)
      .padding(.vertical, 12)

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      ForgeScrollView {
        Group {
          switch mode {
          case .rendered:
            ForgeContentRenderView(
              text: markdown,
              style: .from(theme),
              componentResolver: { extensionHost.resolveActiveComponent(id: $0) },
              onReplySelection: { value in
                onReplySelection(value)
                onClose()
              },
              onComponentAction: onComponentAction,
              onComponentInvoke: onComponentInvoke
            )
          case .raw:
            Text(markdown)
              .font(.system(size: 12.5, design: .monospaced))
              .foregroundStyle(theme.ink.primary.color)
              .textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(14)
              .background(
                theme.surfaces.canvasRecessed.color,
                in: RoundedRectangle(cornerRadius: 10, style: .continuous)
              )
          }
        }
        .padding(20)
      }

      if let saveStatus {
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)
        HStack {
          Text(saveStatus)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer()
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 8)
      }
    }
    .frame(minWidth: 640, idealWidth: 720, minHeight: 460, idealHeight: 580)
    .background(theme.surfaces.warmCanvas.color)
  }

  private func exportMarkdownFile() {
    let panel = NSSavePanel()
    panel.allowedContentTypes = [UTType(filenameExtension: "md") ?? .plainText]
    panel.nameFieldStringValue = ForgeExportFilename.sanitize(
      Self.suggestedTitle(from: markdown), extension: "md", fallback: "forge-document")
    guard panel.runModal() == .OK, let url = panel.url else { return }
    do {
      try markdown.write(to: url, atomically: true, encoding: .utf8)
      saveStatus = L10n.t("markdownReader.savedTo", url.lastPathComponent)
    } catch {
      saveStatus = L10n.t(
        "markdownReader.saveFailedDetail",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
    }
  }
}
