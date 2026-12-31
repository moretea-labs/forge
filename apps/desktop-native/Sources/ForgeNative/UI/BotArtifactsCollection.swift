import AppKit
import ForgeBrowserHost
import ForgeExtensionHost
import Foundation
import SwiftUI

typealias ForgeCollectedArtifact = ForgeArtifactDescriptor

enum ForgeArtifactFilter: String, CaseIterable, Identifiable {
  case all, documents, designs, components
  var id: String { rawValue }
  var title: String { L10n.t("artifacts.filter.\(rawValue)") }

  func matches(_ item: ForgeCollectedArtifact) -> Bool {
    switch self {
    case .all: return true
    case .documents: return item.category == "documents"
    case .designs: return item.category == "designs"
    case .components: return item.category == "components"
    }
  }
}

enum BotArtifactsCollector {
  static func extractFirstHTMLDesign(from text: String) -> (title: String, html: String)? {
    ForgeArtifactRegistry.extractFirstHTMLDesign(from: text)
  }

  static func collect(
    thread: ChatThread?,
    botName: String,
    browserTabs: [ForgeBrowserTabSnapshot] = [],
    registry: ForgeArtifactRegistry = .shared
  ) -> [ForgeCollectedArtifact] {
    var items: [ForgeCollectedArtifact] = []
    var seenURLs: Set<String> = []

    // 1. Live browser tabs matched through declarative host rules in ForgeArtifactRegistry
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
      let title = displayTitle.isEmpty ? host : displayTitle
      let rule = registry.matchingHostRule(for: host)
      let baseBadge = rule?.badge ?? L10n.t("artifacts.badge.web")
      items.append(
        ForgeArtifactDescriptor(
          id: "tab-\(tab.id)",
          kindId: "externalDesign",
          category: "designs",
          iconName: "globe",
          title: title,
          subtitle: cleanURL,
          url: cleanURL,
          botName: botName,
          badge: "\(baseBadge) · \(L10n.t("artifacts.badge.live"))",
          actions: [
            ForgeArtifactActionDescriptor(
              id: "forge-browser",
              kind: .openBrowserURL,
              label: L10n.t("artifacts.action.openInForgeBrowser"),
              isPrimary: true
            ),
            ForgeArtifactActionDescriptor(
              id: "external",
              kind: .openExternalURL,
              label: L10n.t("artifacts.action.openExternal")
            ),
            ForgeArtifactActionDescriptor(
              id: "iterate",
              kind: .followUpPrompt,
              label: L10n.t("artifacts.action.directBot"),
              prompt: L10n.t("artifacts.prompt.iterateExternal", title, cleanURL)
            ),
          ]
        )
      )
    }

    // 2. Finalized assistant messages (newest first), parsed once via ForgeContentBlock.parse
    let messages = (thread?.messages ?? []).reversed()
    for message in messages where message.role == "assistant" && message.incomplete != true {
      let text = message.text
      let blocks = ForgeContentBlock.parse(text)
      items.append(
        contentsOf: registry.extractArtifacts(
          messageId: message.id,
          text: text,
          botName: botName,
          seenURLs: &seenURLs,
          preparsedBlocks: blocks
        )
      )

      if let docBody = BotMarkdownReaderSheet.extractPrimaryMarkdownDocument(from: text) {
        let title = BotMarkdownReaderSheet.suggestedTitle(from: docBody)
        let sections = max(1, BotDocumentSection.parse(docBody).count)
        items.append(
          ForgeArtifactDescriptor(
            id: "md-\(message.id)",
            kindId: "markdown",
            category: "documents",
            iconName: "doc.richtext",
            title: title,
            subtitle: L10n.t("artifacts.markdownSubtitle", "\(sections)"),
            messageId: message.id,
            content: docBody,
            botName: botName,
            badge: "Markdown",
            actions: [
              ForgeArtifactActionDescriptor(
                id: "workspace",
                kind: .openWorkspaceMarkdown,
                label: L10n.t("docWorkspace.openInWorkspace"),
                isPrimary: true
              ),
              ForgeArtifactActionDescriptor(
                id: "locate",
                kind: .locateMessage,
                label: L10n.t("activityCorner.locateMessage")
              ),
            ]
          )
        )
      }
    }

    return items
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

  private var normalizedQuery: String {
    searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private var filteredArtifacts: [ForgeCollectedArtifact] {
    let query = normalizedQuery
    return artifacts.filter { item in
      guard filter.matches(item) else { return false }
      guard !query.isEmpty else { return true }
      return Self.matchesQuery(item, query: query)
    }
  }

  static func matchesQuery(_ item: ForgeCollectedArtifact, query: String) -> Bool {
    let clean = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !clean.isEmpty else { return true }
    if item.title.localizedCaseInsensitiveContains(clean)
      || item.subtitle.localizedCaseInsensitiveContains(clean)
      || item.badge.localizedCaseInsensitiveContains(clean)
      || item.botName.localizedCaseInsensitiveContains(clean)
    {
      return true
    }
    if let url = item.url, url.localizedCaseInsensitiveContains(clean) {
      return true
    }
    if let content = item.content, content.localizedCaseInsensitiveContains(clean) {
      return true
    }
    return false
  }

  private func count(for tab: ForgeArtifactFilter) -> Int {
    let query = normalizedQuery
    return artifacts.filter { item in
      tab.matches(item) && (query.isEmpty || Self.matchesQuery(item, query: query))
    }.count
  }

  var body: some View {
    VStack(spacing: 0) {
      ForgeScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 4) {
          ForEach(ForgeArtifactFilter.allCases) { tab in
            let active = filter == tab
            let tabCount = count(for: tab)
            Button { filter = tab } label: {
              HStack(spacing: 4) {
                Text(tab.title)
                  .font(.system(size: 11.5, weight: active ? .medium : .regular))
                  .foregroundStyle(active ? theme.ink.primary.color : theme.ink.tertiary.color)
                  .lineLimit(1)
                if tabCount > 0 {
                  Text("\(tabCount)")
                    .font(.system(size: 10, weight: .medium).monospacedDigit())
                    .foregroundStyle(active ? theme.ink.secondary.color : theme.ink.tertiary.color.opacity(0.85))
                }
              }
              .fixedSize(horizontal: true, vertical: false)
              .padding(.horizontal, 8)
              .padding(.vertical, 4)
              .background(
                active ? theme.surfaces.canvasRecessed.color : .clear,
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
              )
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("artifacts.filter.\(tab.rawValue)")
          }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
      }

      Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)

      ForgeScrollView {
        LazyVStack(alignment: .leading, spacing: 8) {
          if filteredArtifacts.isEmpty {
            emptyStateView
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
  private var emptyStateView: some View {
    VStack(alignment: .leading, spacing: 10) {
      if !normalizedQuery.isEmpty {
        Text(L10n.t("artifacts.emptySearchTitle", normalizedQuery))
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        if filter != .all && count(for: .all) > 0 {
          Button(L10n.t("artifacts.showAllFilter")) {
            filter = .all
          }
          .buttonStyle(.forgeSecondary(size: .sm))
        }
      } else if filter != .all && !artifacts.isEmpty {
        Text(L10n.t("artifacts.emptyFilterTitle"))
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        Button(L10n.t("artifacts.showAllFilter")) {
          filter = .all
        }
        .buttonStyle(.forgeSecondary(size: .sm))
      } else {
        Text(L10n.t("artifacts.emptyTitle"))
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        Text(L10n.t("artifacts.emptySubtitle"))
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
        supportedTypesSection
      }
    }
    .padding(.vertical, 12)
  }

  private var supportedTypesSection: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(L10n.t("artifacts.supportedTypesLabel"))
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(theme.ink.tertiary.color)
      ForgeFlowLayout(alignment: .leading, spacing: 6) {
        ForEach(ForgeArtifactRegistry.supportedTypes) { type in
          HStack(spacing: 5) {
            ForgeIcon(systemName: type.iconName, size: 11)
              .foregroundStyle(theme.semantic.accent.color)
            Text(L10n.t(type.labelKey))
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.secondary.color)
              .lineLimit(1)
          }
          .padding(.horizontal, 8)
          .padding(.vertical, 4)
          .background(theme.surfaces.canvasRecessed.color, in: Capsule())
        }
      }
    }
    .padding(.top, 4)
  }

  @ViewBuilder
  private func artifactCard(_ item: ForgeCollectedArtifact) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .top, spacing: 8) {
        ForgeIconBadge(systemName: item.iconName, tone: .accent, size: 26)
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
    ForEach(item.actions) { action in
      switch action.kind {
      case .openWorkspaceMarkdown:
        if let content = item.content {
          styledButton(action.label, isPrimary: action.isPrimary, isGhost: false) {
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
        }
      case .openWorkspaceHTML:
        if let content = item.content {
          styledButton(action.label, isPrimary: action.isPrimary, isGhost: false) {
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
        }
      case .openBrowserURL:
        if let urlStr = item.url {
          styledButton(action.label, isPrimary: action.isPrimary, isGhost: false) {
            onOpenBrowserURL(urlStr)
          }
        }
      case .openExternalURL:
        if let urlStr = item.url {
          styledButton(action.label, isPrimary: false, isGhost: true) {
            if let url = URL(string: urlStr) { NSWorkspace.shared.open(url) }
          }
        }
      case .locateMessage:
        if let msgId = item.messageId {
          styledButton(action.label, isPrimary: false, isGhost: true) {
            onLocateMessage(msgId)
          }
        }
      case .followUpPrompt:
        if let prompt = action.prompt {
          styledButton(action.label, isPrimary: action.isPrimary, isGhost: !action.isPrimary && action.id != "adjust") {
            onFollowUpPrompt(prompt)
          }
        }
      }
    }
  }

  @ViewBuilder
  private func styledButton(
    _ label: String,
    isPrimary: Bool,
    isGhost: Bool,
    action: @escaping () -> Void
  ) -> some View {
    if isPrimary {
      Button(label, action: action)
        .buttonStyle(.forgePrimary)
        .fixedSize(horizontal: true, vertical: false)
    } else if isGhost {
      Button(label, action: action)
        .buttonStyle(.forgeGhost)
        .fixedSize(horizontal: true, vertical: false)
    } else {
      Button(label, action: action)
        .buttonStyle(.forgeSecondary)
        .fixedSize(horizontal: true, vertical: false)
    }
  }
}
