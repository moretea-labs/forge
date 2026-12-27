import AppKit
import ForgeExtensionHost
import SwiftUI
import UniformTypeIdentifiers

enum ForgeExportFilename {
  static func sanitize(_ rawTitle: String, extension ext: String, fallback: String) -> String {
    var cleaned = rawTitle
      .replacingOccurrences(of: "/", with: "-")
      .replacingOccurrences(of: ":", with: "-")
      .replacingOccurrences(of: "\\", with: "-")
      .replacingOccurrences(of: "\0", with: "")
    cleaned = cleaned.components(separatedBy: .newlines).joined(separator: " ")
    cleaned = cleaned.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines)
    while cleaned.hasPrefix(".") {
      cleaned.removeFirst()
    }
    let extSuffix = ext.hasPrefix(".") ? ext : ".\(ext)"
    if cleaned.lowercased().hasSuffix(extSuffix.lowercased()) {
      cleaned = String(cleaned.dropLast(extSuffix.count))
        .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines)
    }
    let base = cleaned.isEmpty ? fallback : cleaned
    return "\(base)\(extSuffix)"
  }
}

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

/// Shared adaptive inline card shell for message-embedded artifacts (Markdown, HTML drafts, etc.).
struct BotArtifactActionCard: View {
  let iconName: String
  let title: String
  let subtitle: String
  let actionLabel: String
  let actionIconName: String
  var isPrimaryAction: Bool = false
  let onAction: () -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    Button(action: onAction) {
      HStack(spacing: 10) {
        ForgeIconBadge(systemName: iconName, tone: .accent, size: 28)
        VStack(alignment: .leading, spacing: 2) {
          Text(title)
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          Text(subtitle)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
        }
        Spacer(minLength: 8)
        let fgColor: Color = isPrimaryAction ? .white : theme.semantic.accent.color
        let bgColor: Color = isPrimaryAction
          ? theme.semantic.accent.color
          : theme.semantic.accent.color.opacity(0.11)
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 4) {
            Text(actionLabel)
              .font(.system(size: 11.5, weight: .medium))
              .lineLimit(1)
            ForgeIcon(systemName: actionIconName, size: 11.5)
          }
          .fixedSize(horizontal: true, vertical: false)
          .foregroundStyle(fgColor)
          .padding(.horizontal, 9)
          .padding(.vertical, 5)
          .background(bgColor, in: Capsule())

          ForgeIcon(systemName: actionIconName, size: 12)
            .foregroundStyle(fgColor)
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(bgColor, in: Capsule())
            .help(actionLabel)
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

/// Compact interactive Markdown document card shown inside Bot bubbles for rich Markdown replies.
struct BotMarkdownDocumentCard: View {
  let title: String
  let markdown: String
  let onOpenWorkspace: () -> Void

  private var sectionCount: Int {
    max(1, BotDocumentSection.parse(markdown).count)
  }

  var body: some View {
    BotArtifactActionCard(
      iconName: "doc.richtext",
      title: title,
      subtitle: L10n.t("docWorkspace.cardSubtitle", "\(sectionCount)"),
      actionLabel: L10n.t("docWorkspace.openInWorkspace"),
      actionIconName: "rectangle.righthalf.inset.filled",
      isPrimaryAction: true,
      onAction: onOpenWorkspace
    )
  }
}

/// Compact interactive HTML design draft card shown inside Bot bubbles for live workspace preview.
struct BotHTMLDesignCard: View {
  let title: String
  let charCount: Int
  let onOpenPreview: () -> Void

  var body: some View {
    BotArtifactActionCard(
      iconName: "chevron.left.forwardslash.chevron.right",
      title: title,
      subtitle: L10n.t("artifacts.htmlSubtitle", "\(charCount)"),
      actionLabel: L10n.t("artifacts.action.previewInWorkspace"),
      actionIconName: "play.rectangle.fill",
      isPrimaryAction: true,
      onAction: onOpenPreview
    )
  }
}
