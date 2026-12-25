import Foundation

struct ForgeHTMLArtifactExtractor: ForgeArtifactExtractor {
  let id = "builtin.html_design"
  let priority = 10

  func extract(
    from context: ForgeArtifactMessageContext,
    seenURLs: inout Set<String>,
    hostRules: [ForgeExternalHostRule]
  ) -> [ForgeArtifactDescriptor] {
    var items: [ForgeArtifactDescriptor] = []
    var idx = 0
    for block in context.blocks {
      guard case .code(let lang, let raw) = block,
        let lower = lang?.lowercased(),
        lower == "html" || lower == "htm"
      else { continue }
      let htmlBody = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !htmlBody.isEmpty else { continue }
      let title = ForgeArtifactRegistry.extractHTMLTitle(htmlBody) ?? L10n.t("artifacts.defaultHTMLTitle")
      items.append(
        ForgeArtifactDescriptor(
          id: "html-\(context.messageId)-\(idx)",
          kindId: "htmlDesign",
          category: "designs",
          iconName: "chevron.left.forwardslash.chevron.right",
          title: title,
          subtitle: L10n.t("artifacts.htmlSubtitle", "\(htmlBody.count)"),
          messageId: context.messageId,
          content: htmlBody,
          botName: context.botName,
          badge: "HTML",
          actions: [
            ForgeArtifactActionDescriptor(
              id: "preview",
              kind: .openWorkspaceHTML,
              label: L10n.t("artifacts.action.previewInWorkspace"),
              isPrimary: true
            ),
            ForgeArtifactActionDescriptor(
              id: "iterate",
              kind: .followUpPrompt,
              label: L10n.t("artifacts.action.directBot"),
              prompt: L10n.t("artifacts.prompt.iterateHTML", title)
            ),
          ]
        )
      )
      idx += 1
    }
    return items
  }
}

struct ForgeMermaidArtifactExtractor: ForgeArtifactExtractor {
  let id = "builtin.mermaid"
  let priority = 20

  func extract(
    from context: ForgeArtifactMessageContext,
    seenURLs: inout Set<String>,
    hostRules: [ForgeExternalHostRule]
  ) -> [ForgeArtifactDescriptor] {
    var items: [ForgeArtifactDescriptor] = []
    var idx = 0
    for block in context.blocks {
      guard case .mermaid(let raw) = block else { continue }
      let diagram = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !diagram.isEmpty else { continue }
      let firstLine = diagram.components(separatedBy: .newlines).first?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? "Mermaid"
      let title = L10n.t("extension.component.mermaidDiagram")
      items.append(
        ForgeArtifactDescriptor(
          id: "mermaid-\(context.messageId)-\(idx)",
          kindId: "mermaid",
          category: "components",
          iconName: "point.3.connected.trianglepath.dotted",
          title: title,
          subtitle: firstLine,
          messageId: context.messageId,
          content: "```mermaid\n\(diagram)\n```",
          botName: context.botName,
          badge: "Mermaid",
          actions: [
            ForgeArtifactActionDescriptor(
              id: "workspace",
              kind: .openWorkspaceMarkdown,
              label: L10n.t("docWorkspace.openInWorkspace")
            ),
            ForgeArtifactActionDescriptor(
              id: "locate",
              kind: .locateMessage,
              label: L10n.t("activityCorner.locateMessage")
            ),
          ]
        )
      )
      idx += 1
    }
    return items
  }
}

struct ForgeComponentArtifactExtractor: ForgeArtifactExtractor {
  let id = "builtin.forge_component"
  let priority = 30

  func extract(
    from context: ForgeArtifactMessageContext,
    seenURLs: inout Set<String>,
    hostRules: [ForgeExternalHostRule]
  ) -> [ForgeArtifactDescriptor] {
    var items: [ForgeArtifactDescriptor] = []
    for (idx, block) in context.blocks.enumerated() {
      guard case .forgeComponent(let payload) = block else { continue }
      items.append(
        ForgeArtifactDescriptor(
          id: "comp-\(context.messageId)-\(idx)",
          kindId: "component",
          category: "components",
          iconName: "square.grid.2x2.fill",
          title: payload.componentId,
          subtitle: L10n.t("artifacts.componentSubtitle"),
          messageId: context.messageId,
          content: payload.payloadJSON,
          botName: context.botName,
          badge: "Component",
          actions: [
            ForgeArtifactActionDescriptor(
              id: "adjust",
              kind: .followUpPrompt,
              label: L10n.t("extension.component.adjustStyle"),
              prompt: L10n.t("artifacts.prompt.iterateComponent", payload.componentId)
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
    return items
  }
}

struct ForgeExternalURLArtifactExtractor: ForgeArtifactExtractor {
  let id = "builtin.external_url"
  let priority = 40

  /// Trims trailing sentence punctuation and only removes trailing `)` when unbalanced.
  static func trimTrailingURLPunctuation(_ raw: String) -> String {
    var result = raw
    let trailingPunctuation: Set<Character> = [".", ",", ";", ":"]
    while let last = result.last {
      if trailingPunctuation.contains(last) {
        result.removeLast()
        continue
      }
      if last == ")" {
        let openCount = result.filter { $0 == "(" }.count
        let closeCount = result.filter { $0 == ")" }.count
        if closeCount > openCount {
          result.removeLast()
          continue
        }
      }
      break
    }
    return result
  }


  private static let urlRegex = try? NSRegularExpression(
    pattern: "https?://[^\\s\\]\"'<>]+",
    options: [.caseInsensitive]
  )

  func extract(
    from context: ForgeArtifactMessageContext,
    seenURLs: inout Set<String>,
    hostRules: [ForgeExternalHostRule]
  ) -> [ForgeArtifactDescriptor] {
    guard let regex = Self.urlRegex else { return [] }
    let text = context.text
    let nsRange = NSRange(text.startIndex..<text.endIndex, in: text)
    var items: [ForgeArtifactDescriptor] = []
    for (idx, match) in regex.matches(in: text, range: nsRange).enumerated() {
      guard let range = Range(match.range, in: text) else { continue }
      let rawURL = Self.trimTrailingURLPunctuation(String(text[range]))
      guard let parsed = URL(string: rawURL), let host = parsed.host?.lowercased(),
        let rule = hostRules.first(where: { $0.matches(host: host) })
      else { continue }
      let normalized = rawURL.lowercased()
      guard !seenURLs.contains(normalized) else { continue }
      seenURLs.insert(normalized)
      let title: String
      if let prefix = rule.titlePrefix {
        let last = parsed.pathComponents.filter { $0 != "/" }.last
        if let last, !last.isEmpty {
          title = "\(prefix) · \(last.removingPercentEncoding ?? last)"
        } else {
          title = "\(prefix) Design"
        }
      } else {
        title = parsed.path.isEmpty || parsed.path == "/" ? host : "\(host)\(parsed.path)"
      }
      items.append(
        ForgeArtifactDescriptor(
          id: "url-\(context.messageId)-\(idx)",
          kindId: "externalDesign",
          category: "designs",
          iconName: "globe",
          title: title,
          subtitle: rawURL,
          messageId: context.messageId,
          url: rawURL,
          botName: context.botName,
          badge: rule.badge,
          actions: [
            ForgeArtifactActionDescriptor(
              id: "forge-browser",
              kind: .openBrowserURL,
              label: L10n.t("artifacts.action.openInForgeBrowser")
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
              prompt: L10n.t("artifacts.prompt.iterateExternal", title, rawURL)
            ),
          ]
        )
      )
    }
    return items
  }
}
