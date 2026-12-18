import AppKit
import ForgeBrowserHost
import ForgeExtensionHost
import Foundation
import SwiftUI

enum ForgeArtifactKind: String, CaseIterable, Identifiable, Sendable {
  case markdown
  case htmlDesign
  case mermaid
  case component
  case externalDesign

  var id: String { rawValue }

  var iconName: String {
    switch self {
    case .markdown: return "doc.richtext"
    case .htmlDesign: return "chevron.left.forwardslash.chevron.right"
    case .mermaid: return "point.3.connected.trianglepath.dotted"
    case .component: return "square.grid.2x2.fill"
    case .externalDesign: return "globe"
    }
  }

  var label: String {
    L10n.t("artifacts.kind.\(rawValue)")
  }
}

enum ForgeArtifactFilter: String, CaseIterable, Identifiable {
  case all, documents, designs, components
  var id: String { rawValue }
  var title: String { L10n.t("artifacts.filter.\(rawValue)") }

  func matches(_ kind: ForgeArtifactKind) -> Bool {
    switch self {
    case .all: return true
    case .documents: return kind == .markdown
    case .designs: return kind == .htmlDesign || kind == .externalDesign
    case .components: return kind == .mermaid || kind == .component
    }
  }
}

struct ForgeCollectedArtifact: Identifiable, Equatable, Sendable {
  let id: String
  let kind: ForgeArtifactKind
  let title: String
  let subtitle: String
  let messageId: String?
  let content: String?
  let url: String?
  let botName: String
  let badge: String
}

enum BotArtifactsCollector {
  private static let htmlBlockRegex = try? NSRegularExpression(
    pattern: "```(?:html|htm)\\s*\\n([\\s\\S]*?)```",
    options: [.caseInsensitive]
  )
  private static let mermaidBlockRegex = try? NSRegularExpression(
    pattern: "```mermaid\\s*\\n([\\s\\S]*?)```",
    options: [.caseInsensitive]
  )
  private static let htmlTitleRegex = try? NSRegularExpression(
    pattern: "<title>\\s*([^<]+?)\\s*</title>",
    options: [.caseInsensitive]
  )
  private static let urlRegex = try? NSRegularExpression(
    pattern: "https?://[^\\s\\)\\]\"'<>]+",
    options: [.caseInsensitive]
  )

  static func extractFirstHTMLDesign(from text: String) -> (title: String, html: String)? {
    let nsRange = NSRange(text.startIndex..<text.endIndex, in: text)
    guard let match = htmlBlockRegex?.firstMatch(in: text, range: nsRange),
      match.numberOfRanges > 1,
      let bodyRange = Range(match.range(at: 1), in: text)
    else { return nil }
    let htmlBody = String(text[bodyRange]).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !htmlBody.isEmpty else { return nil }
    return (extractHTMLTitle(htmlBody) ?? L10n.t("artifacts.defaultHTMLTitle"), htmlBody)
  }

  static func collect(
    thread: ChatThread?,
    botName: String,
    browserTabs: [ForgeBrowserTabSnapshot] = []
  ) -> [ForgeCollectedArtifact] {
    var items: [ForgeCollectedArtifact] = []
    var seenURLs: Set<String> = []

    // 1. Live browser tabs (Figma, Framer, local previews, web design boards)
    for tab in browserTabs {
      let cleanURL = tab.url.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !cleanURL.isEmpty, cleanURL != "about:blank",
        let parsed = URL(string: cleanURL),
        let host = parsed.host?.lowercased()
      else { continue }
      let normalized = cleanURL.lowercased()
      guard !seenURLs.contains(normalized) else { continue }
      seenURLs.insert(normalized)
      let displayTitle = tab.title.trimmingCharacters(in: .whitespacesAndNewlines)
      items.append(
        ForgeCollectedArtifact(
          id: "tab-\(tab.id)",
          kind: .externalDesign,
          title: displayTitle.isEmpty ? host : displayTitle,
          subtitle: cleanURL,
          messageId: nil,
          content: nil,
          url: cleanURL,
          botName: botName,
          badge: externalBadge(for: host, isLiveTab: true)
        )
      )
    }

    // 2. Finalized assistant messages (newest first)
    let messages = (thread?.messages ?? []).reversed()
    for message in messages where message.role == "assistant" && message.incomplete != true {
      let text = message.text
      let nsRange = NSRange(text.startIndex..<text.endIndex, in: text)

      // 2a. HTML design drafts
      if let htmlMatches = htmlBlockRegex?.matches(in: text, range: nsRange) {
        for (idx, match) in htmlMatches.enumerated() {
          guard match.numberOfRanges > 1, let bodyRange = Range(match.range(at: 1), in: text) else {
            continue
          }
          let htmlBody = String(text[bodyRange]).trimmingCharacters(in: .whitespacesAndNewlines)
          guard !htmlBody.isEmpty else { continue }
          let title = extractHTMLTitle(htmlBody) ?? L10n.t("artifacts.defaultHTMLTitle")
          items.append(
            ForgeCollectedArtifact(
              id: "html-\(message.id)-\(idx)",
              kind: .htmlDesign,
              title: title,
              subtitle: L10n.t("artifacts.htmlSubtitle", "\(htmlBody.count)"),
              messageId: message.id,
              content: htmlBody,
              url: nil,
              botName: botName,
              badge: "HTML"
            )
          )
        }
      }

      // 2b. Mermaid diagrams
      if let mermaidMatches = mermaidBlockRegex?.matches(in: text, range: nsRange) {
        for (idx, match) in mermaidMatches.enumerated() {
          guard match.numberOfRanges > 1, let bodyRange = Range(match.range(at: 1), in: text) else {
            continue
          }
          let diagram = String(text[bodyRange]).trimmingCharacters(in: .whitespacesAndNewlines)
          guard !diagram.isEmpty else { continue }
          let firstLine = diagram.components(separatedBy: .newlines).first?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? "Mermaid"
          items.append(
            ForgeCollectedArtifact(
              id: "mermaid-\(message.id)-\(idx)",
              kind: .mermaid,
              title: L10n.t("extension.component.mermaidDiagram"),
              subtitle: firstLine,
              messageId: message.id,
              content: "```mermaid\n\(diagram)\n```",
              url: nil,
              botName: botName,
              badge: "Mermaid"
            )
          )
        }
      }

      // 2c. Forge components
      if text.range(of: "forge-component", options: .caseInsensitive) != nil {
        let blocks = ForgeContentBlock.parse(text)
        for (idx, block) in blocks.enumerated() {
          guard case .forgeComponent(let payload) = block else { continue }
          items.append(
            ForgeCollectedArtifact(
              id: "comp-\(message.id)-\(idx)",
              kind: .component,
              title: payload.componentId,
              subtitle: L10n.t("artifacts.componentSubtitle"),
              messageId: message.id,
              content: payload.payloadJSON,
              url: nil,
              botName: botName,
              badge: "Component"
            )
          )
        }
      }

      // 2d. External design / Figma / local preview URLs mentioned in chat
      if let urlMatches = urlRegex?.matches(in: text, range: nsRange) {
        for (idx, match) in urlMatches.enumerated() {
          guard let range = Range(match.range, in: text) else { continue }
          let rawURL = String(text[range]).trimmingCharacters(in: CharacterSet(charactersIn: ".,;:)"))
          guard let parsed = URL(string: rawURL), let host = parsed.host?.lowercased(),
            isDesignOrPreviewHost(host)
          else { continue }
          let normalized = rawURL.lowercased()
          guard !seenURLs.contains(normalized) else { continue }
          seenURLs.insert(normalized)
          items.append(
            ForgeCollectedArtifact(
              id: "url-\(message.id)-\(idx)",
              kind: .externalDesign,
              title: externalTitle(for: parsed, host: host),
              subtitle: rawURL,
              messageId: message.id,
              content: nil,
              url: rawURL,
              botName: botName,
              badge: externalBadge(for: host, isLiveTab: false)
            )
          )
        }
      }

      // 2e. Rich Markdown documents
      if BotMarkdownReaderSheet.hasRichMarkdown(text) {
        let title = BotMarkdownReaderSheet.suggestedTitle(from: text)
        let sections = max(1, BotDocumentSection.parse(text).count)
        items.append(
          ForgeCollectedArtifact(
            id: "md-\(message.id)",
            kind: .markdown,
            title: title,
            subtitle: L10n.t("artifacts.markdownSubtitle", "\(sections)"),
            messageId: message.id,
            content: text,
            url: nil,
            botName: botName,
            badge: "Markdown"
          )
        )
      }
    }

    return items
  }

  private static func extractHTMLTitle(_ html: String) -> String? {
    let range = NSRange(html.startIndex..<html.endIndex, in: html)
    guard let match = htmlTitleRegex?.firstMatch(in: html, range: range),
      match.numberOfRanges > 1,
      let titleRange = Range(match.range(at: 1), in: html)
    else { return nil }
    let title = String(html[titleRange]).trimmingCharacters(in: .whitespacesAndNewlines)
    return title.isEmpty ? nil : title
  }

  private static func isDesignOrPreviewHost(_ host: String) -> Bool {
    host.contains("figma.com")
      || host.contains("framer.com")
      || host.contains("codepen.io")
      || host.contains("codesandbox.io")
      || host.contains("vercel.app")
      || host == "localhost"
      || host == "127.0.0.1"
  }

  private static func externalBadge(for host: String, isLiveTab: Bool) -> String {
    let base: String
    if host.contains("figma.com") {
      base = "Figma"
    } else if host.contains("framer.com") {
      base = "Framer"
    } else if host == "localhost" || host == "127.0.0.1" {
      base = L10n.t("artifacts.badge.localPreview")
    } else {
      base = L10n.t("artifacts.badge.web")
    }
    return isLiveTab ? "\(base) · Live" : base
  }

  private static func externalTitle(for url: URL, host: String) -> String {
    if host.contains("figma.com") {
      let parts = url.pathComponents.filter { $0 != "/" }
      if let last = parts.last, !last.isEmpty {
        return "Figma · \(last.removingPercentEncoding ?? last)"
      }
      return "Figma Design"
    }
    return url.path.isEmpty || url.path == "/" ? host : "\(host)\(url.path)"
  }
}

struct BotArtifactsPanelContent: View {
  let artifacts: [ForgeCollectedArtifact]
  let searchQuery: String
  let onOpenWorkspace: (ForgeDocumentWorkspaceRequest) -> Void
  let onOpenBrowserURL: (String) -> Void
  let onLocateMessage: (String) -> Void
  let onFollowUpPrompt: (String) -> Void

  @State private var filter: ForgeArtifactFilter = .all
  @Environment(\.forgeTheme) private var theme

  private var filteredArtifacts: [ForgeCollectedArtifact] {
    artifacts.filter { item in
      guard filter.matches(item.kind) else { return false }
      guard !searchQuery.isEmpty else { return true }
      return item.title.localizedCaseInsensitiveContains(searchQuery)
        || item.subtitle.localizedCaseInsensitiveContains(searchQuery)
        || item.badge.localizedCaseInsensitiveContains(searchQuery)
    }
  }

  var body: some View {
    VStack(spacing: 0) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 4) {
          ForEach(ForgeArtifactFilter.allCases) { tab in
            let active = filter == tab
            Button { filter = tab } label: {
              Text(tab.title)
                .font(.system(size: 11.5, weight: active ? .medium : .regular))
                .foregroundStyle(active ? theme.ink.primary.color : theme.ink.tertiary.color)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(
                  active ? theme.surfaces.canvasRecessed.color : .clear,
                  in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                )
            }
            .buttonStyle(.plain)
          }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
      }

      Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)

      ForgeScrollView {
        LazyVStack(alignment: .leading, spacing: 8) {
          if filteredArtifacts.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
              Text(L10n.t("artifacts.emptyTitle"))
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
              Text(L10n.t("artifacts.emptySubtitle"))
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            .padding(.vertical, 16)
          } else {
            ForEach(filteredArtifacts) { item in
              artifactCard(item)
            }
          }
        }
        .padding(14)
      }
    }
  }

  @ViewBuilder
  private func artifactCard(_ item: ForgeCollectedArtifact) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .top, spacing: 8) {
        ForgeIconBadge(systemName: item.kind.iconName, tone: .accent, size: 26)
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            Text(item.title)
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)
            Spacer(minLength: 4)
            Text(item.badge)
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
              .fixedSize(horizontal: true, vertical: false)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(theme.surfaces.canvasRecessed.color, in: Capsule())
          }
          Text(item.subtitle)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
            .truncationMode(.middle)
        }
      }

      ViewThatFits(in: .horizontal) {
        HStack(spacing: 6) {
          artifactActionButtons(item)
          Spacer(minLength: 0)
        }
        VStack(alignment: .leading, spacing: 4) {
          artifactActionButtons(item)
        }
      }
    }
    .padding(11)
    .background(theme.surfaces.card.color, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
  }

  @ViewBuilder
  private func artifactActionButtons(_ item: ForgeCollectedArtifact) -> some View {
    switch item.kind {
    case .markdown, .mermaid:
      if let content = item.content {
        Button(L10n.t("docWorkspace.openInWorkspace")) {
          onOpenWorkspace(
            ForgeDocumentWorkspaceRequest(
              messageId: item.messageId ?? "",
              title: item.title,
              markdown: content,
              botName: item.botName,
              kind: .markdown
            )
          )
        }
        .buttonStyle(.forgeSecondary)
        .fixedSize(horizontal: true, vertical: false)
      }
      if let msgId = item.messageId {
        Button(L10n.t("activityCorner.locateMessage")) { onLocateMessage(msgId) }
          .buttonStyle(.forgeGhost)
          .fixedSize(horizontal: true, vertical: false)
      }
    case .htmlDesign:
      if let content = item.content {
        Button(L10n.t("artifacts.action.previewInWorkspace")) {
          onOpenWorkspace(
            ForgeDocumentWorkspaceRequest(
              messageId: item.messageId ?? "",
              title: item.title,
              markdown: content,
              botName: item.botName,
              kind: .htmlDesign
            )
          )
        }
        .buttonStyle(.forgePrimary)
        .fixedSize(horizontal: true, vertical: false)
      }
      Button(L10n.t("artifacts.action.directBot")) {
        onFollowUpPrompt(L10n.t("artifacts.prompt.iterateHTML", item.title))
      }
      .buttonStyle(.forgeGhost)
      .fixedSize(horizontal: true, vertical: false)
    case .component:
      Button(L10n.t("extension.component.adjustStyle")) {
        onFollowUpPrompt(L10n.t("artifacts.prompt.iterateComponent", item.title))
      }
      .buttonStyle(.forgeSecondary)
      .fixedSize(horizontal: true, vertical: false)
      if let msgId = item.messageId {
        Button(L10n.t("activityCorner.locateMessage")) { onLocateMessage(msgId) }
          .buttonStyle(.forgeGhost)
          .fixedSize(horizontal: true, vertical: false)
      }
    case .externalDesign:
      if let urlStr = item.url {
        Button(L10n.t("artifacts.action.openInForgeBrowser")) {
          onOpenBrowserURL(urlStr)
        }
        .buttonStyle(.forgeSecondary)
        .fixedSize(horizontal: true, vertical: false)

        Button(L10n.t("artifacts.action.openExternal")) {
          if let url = URL(string: urlStr) { NSWorkspace.shared.open(url) }
        }
        .buttonStyle(.forgeGhost)
        .fixedSize(horizontal: true, vertical: false)

        Button(L10n.t("artifacts.action.directBot")) {
          onFollowUpPrompt(L10n.t("artifacts.prompt.iterateExternal", item.title, urlStr))
        }
        .buttonStyle(.forgeGhost)
        .fixedSize(horizontal: true, vertical: false)
      }
    }
  }
}
