import AppKit
import ForgeExtensionHost
import SwiftUI
import UniformTypeIdentifiers

struct BotDocumentSection: Identifiable, Equatable {
  let id: String
  let index: Int
  let heading: String?
  let markdown: String

  var excerpt: String {
    let firstLine = markdown
      .components(separatedBy: .newlines)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { !$0.isEmpty && !$0.hasPrefix("```") && !$0.hasPrefix("~~~") } ?? ""
    let cleaned = firstLine
      .replacingOccurrences(of: "#", with: "")
      .replacingOccurrences(of: "**", with: "")
      .trimmingCharacters(in: .whitespaces)
    if cleaned.count <= 68 { return cleaned }
    return String(cleaned.prefix(67)) + "…"
  }

  /// Splits Markdown into logical annotatable sections (respecting fenced code blocks).
  static func parse(_ source: String) -> [BotDocumentSection] {
    let lines = source.components(separatedBy: "\n")
    var rawSections: [(heading: String?, lines: [String])] = []
    var currentHeading: String?
    var currentLines: [String] = []
    var activeFence: (marker: Character, count: Int)?

    func flush() {
      let joined = currentLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
      if !joined.isEmpty {
        rawSections.append((currentHeading, [joined]))
      }
      currentHeading = nil
      currentLines.removeAll(keepingCapacity: true)
    }

    for line in lines {
      let trimmed = line.trimmingCharacters(in: .whitespaces)
      if let fence = activeFence {
        currentLines.append(line)
        if trimmed.count >= fence.count && trimmed.allSatisfy({ $0 == fence.marker }) {
          activeFence = nil
        }
        continue
      }
      if let first = trimmed.first, first == "`" || first == "~" {
        let count = trimmed.prefix(while: { $0 == first }).count
        if count >= 3 {
          if !currentLines.isEmpty { flush() }
          activeFence = (first, count)
          currentLines.append(line)
          continue
        }
      }
      let hashes = trimmed.prefix(while: { $0 == "#" })
      if (1...6).contains(hashes.count), trimmed.dropFirst(hashes.count).first == " " {
        if !currentLines.isEmpty { flush() }
        currentHeading = trimmed.dropFirst(hashes.count).trimmingCharacters(in: .whitespaces)
        currentLines.append(line)
        continue
      }
      if trimmed.isEmpty {
        if !currentLines.isEmpty { flush() }
        continue
      }
      currentLines.append(line)
    }
    flush()

    return rawSections.enumerated().map { idx, item in
      BotDocumentSection(
        id: "sec-\(idx)",
        index: idx,
        heading: item.heading,
        markdown: item.lines.joined(separator: "\n")
      )
    }
  }
}

struct BotDocumentAnnotation: Identifiable, Equatable {
  let id: String
  let sectionIndex: Int
  let excerpt: String
  let instruction: String

  static func compileInstructionPrompt(
    title: String,
    annotations: [BotDocumentAnnotation]
  ) -> String {
    let header = L10n.t("docWorkspace.compiledPromptHeader", title)
    let body = annotations.enumerated().map { idx, item in
      let note = item.instruction.trimmingCharacters(in: .whitespacesAndNewlines)
      if note.isEmpty {
        return "\(idx + 1). 「\(item.excerpt)」"
      }
      return "\(idx + 1). 「\(item.excerpt)」→ \(note)"
    }.joined(separator: "\n")
    return "\(header)\n\(body)"
  }
}

/// Compact interactive Markdown document card shown inside Bot bubbles for rich Markdown replies.
struct BotMarkdownDocumentCard: View {
  let title: String
  let markdown: String
  let onOpenWorkspace: () -> Void
  @Environment(\.forgeTheme) private var theme

  private var sectionCount: Int {
    max(1, BotDocumentSection.parse(markdown).count)
  }

  var body: some View {
    Button(action: onOpenWorkspace) {
      HStack(spacing: 10) {
        ForgeIconBadge(systemName: "doc.richtext", tone: .accent, size: 28)
        VStack(alignment: .leading, spacing: 2) {
          Text(title)
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          Text(L10n.t("docWorkspace.cardSubtitle", "\(sectionCount)"))
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
        }
        Spacer(minLength: 8)
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 4) {
            Text(L10n.t("docWorkspace.openInWorkspace"))
              .font(.system(size: 11.5, weight: .medium))
              .lineLimit(1)
            ForgeIcon(systemName: "rectangle.righthalf.inset.filled", size: 11.5)
          }
          .fixedSize(horizontal: true, vertical: false)
          .foregroundStyle(theme.semantic.accent.color)
          .padding(.horizontal, 9)
          .padding(.vertical, 5)
          .background(theme.semantic.accent.color.opacity(0.11), in: Capsule())

          ForgeIcon(systemName: "rectangle.righthalf.inset.filled", size: 12)
            .foregroundStyle(theme.semantic.accent.color)
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(theme.semantic.accent.color.opacity(0.11), in: Capsule())
            .help(L10n.t("docWorkspace.openInWorkspace"))
        }
        .layoutPriority(1)
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 9)
      .background(
        theme.surfaces.canvasRecessed.color.opacity(0.75),
        in: RoundedRectangle(cornerRadius: 11, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 11, style: .continuous)
          .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}

/// Compact interactive HTML design draft card shown inside Bot bubbles for live workspace preview.
struct BotHTMLDesignCard: View {
  let title: String
  let charCount: Int
  let onOpenPreview: () -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    Button(action: onOpenPreview) {
      HStack(spacing: 10) {
        ForgeIconBadge(systemName: "chevron.left.forwardslash.chevron.right", tone: .accent, size: 28)
        VStack(alignment: .leading, spacing: 2) {
          Text(title)
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          Text(L10n.t("artifacts.htmlSubtitle", "\(charCount)"))
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
        }
        Spacer(minLength: 8)
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 4) {
            Text(L10n.t("artifacts.action.previewInWorkspace"))
              .font(.system(size: 11.5, weight: .medium))
              .lineLimit(1)
            ForgeIcon(systemName: "play.rectangle.fill", size: 11.5)
          }
          .fixedSize(horizontal: true, vertical: false)
          .foregroundStyle(Color.white)
          .padding(.horizontal, 9)
          .padding(.vertical, 5)
          .background(theme.semantic.accent.color, in: Capsule())

          ForgeIcon(systemName: "play.rectangle.fill", size: 12)
            .foregroundStyle(Color.white)
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(theme.semantic.accent.color, in: Capsule())
            .help(L10n.t("artifacts.action.previewInWorkspace"))
        }
        .layoutPriority(1)
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 9)
      .background(
        theme.surfaces.canvasRecessed.color.opacity(0.75),
        in: RoundedRectangle(cornerRadius: 11, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 11, style: .continuous)
          .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}
