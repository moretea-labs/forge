import Foundation

/// Built-in presentation action kinds emitted declaratively by artifact extractors.
/// Views render action buttons directly from these descriptors without switching on hardcoded artifact types.
public enum ForgeArtifactActionKind: String, Equatable, Sendable {
  case openWorkspaceMarkdown
  case openWorkspaceHTML
  case openBrowserURL
  case openExternalURL
  case locateMessage
  case followUpPrompt
}

public struct ForgeArtifactActionDescriptor: Identifiable, Equatable, Sendable {
  public let id: String
  public let kind: ForgeArtifactActionKind
  public let label: String
  public let prompt: String?
  public let isPrimary: Bool

  public init(
    id: String,
    kind: ForgeArtifactActionKind,
    label: String,
    prompt: String? = nil,
    isPrimary: Bool = false
  ) {
    self.id = id
    self.kind = kind
    self.label = label
    self.prompt = prompt
    self.isPrimary = isPrimary
  }
}

/// Generic, extension-friendly artifact descriptor produced by `ForgeArtifactRegistry`.
public struct ForgeArtifactDescriptor: Identifiable, Equatable, Sendable {
  public let id: String
  public let kindId: String
  public let category: String
  public let iconName: String
  public let title: String
  public let subtitle: String
  public let messageId: String?
  public let content: String?
  public let url: String?
  public let botName: String
  public let badge: String
  public let actions: [ForgeArtifactActionDescriptor]
  public let metadata: [String: String]

  public init(
    id: String,
    kindId: String,
    category: String,
    iconName: String,
    title: String,
    subtitle: String,
    messageId: String? = nil,
    content: String? = nil,
    url: String? = nil,
    botName: String,
    badge: String,
    actions: [ForgeArtifactActionDescriptor] = [],
    metadata: [String: String] = [:]
  ) {
    self.id = id
    self.kindId = kindId
    self.category = category
    self.iconName = iconName
    self.title = title
    self.subtitle = subtitle
    self.messageId = messageId
    self.content = content
    self.url = url
    self.botName = botName
    self.badge = badge
    self.actions = actions
    self.metadata = metadata
  }
}

/// Declarative rule for recognizing external design/preview URLs (e.g., Figma, Framer, localhost).
public struct ForgeExternalHostRule: Equatable, Sendable {
  public let id: String
  public let pattern: String
  public let isExactHost: Bool
  public let badge: String
  public let titlePrefix: String?

  public init(
    id: String,
    pattern: String,
    isExactHost: Bool = false,
    badge: String,
    titlePrefix: String? = nil
  ) {
    self.id = id
    self.pattern = pattern.lowercased()
    self.isExactHost = isExactHost
    self.badge = badge
    self.titlePrefix = titlePrefix
  }

  public func matches(host: String) -> Bool {
    let lower = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !lower.isEmpty, !lower.hasPrefix("."), !lower.contains("..") else { return false }
    if isExactHost { return lower == pattern }
    guard !pattern.isEmpty else { return false }
    return lower == pattern || lower.hasSuffix(".\(pattern)")
  }
}

public struct ForgeArtifactMessageContext: Sendable {
  public let messageId: String
  public let text: String
  public let blocks: [ForgeContentBlock]
  public let botName: String

  public init(messageId: String, text: String, blocks: [ForgeContentBlock], botName: String) {
    self.messageId = messageId
    self.text = text
    self.blocks = blocks
    self.botName = botName
  }
}

/// Pluggable extractor protocol backed by the unified `ForgeContentBlock` parser output.
public protocol ForgeArtifactExtractor: Sendable {
  var id: String { get }
  var priority: Int { get }
  func extract(
    from context: ForgeArtifactMessageContext,
    seenURLs: inout Set<String>,
    hostRules: [ForgeExternalHostRule]
  ) -> [ForgeArtifactDescriptor]
}

/// Declarative catalog entry for artifact file types supported by the right-side workspace.
public struct ForgeSupportedArtifactType: Identifiable, Equatable, Sendable {
  public let id: String
  public let labelKey: String
  public let iconName: String
  public let extensions: [String]

  public init(id: String, labelKey: String, iconName: String, extensions: [String]) {
    self.id = id
    self.labelKey = labelKey
    self.iconName = iconName
    self.extensions = extensions
  }
}

/// Thread-safe registry for built-in and extension-provided artifact extractors and host rules.
public final class ForgeArtifactRegistry: @unchecked Sendable {
  /// Canonical list of artifact/file types supported for right-side workspace opening.
  public static let supportedTypes: [ForgeSupportedArtifactType] = [
    ForgeSupportedArtifactType(
      id: "markdown", labelKey: "artifacts.type.markdown", iconName: "doc.richtext", extensions: ["md"]
    ),
    ForgeSupportedArtifactType(
      id: "htmlDesign", labelKey: "artifacts.type.htmlDesign", iconName: "chevron.left.forwardslash.chevron.right", extensions: ["html", "htm"]
    ),
    ForgeSupportedArtifactType(
      id: "mermaid", labelKey: "artifacts.type.mermaid", iconName: "point.3.connected.trianglepath.dotted", extensions: ["mmd"]
    ),
    ForgeSupportedArtifactType(
      id: "component", labelKey: "artifacts.type.component", iconName: "square.grid.2x2.fill", extensions: []
    ),
    ForgeSupportedArtifactType(
      id: "externalDesign", labelKey: "artifacts.type.externalDesign", iconName: "globe", extensions: []
    ),
  ]
  public static let shared = ForgeArtifactRegistry()

  private let lock = NSLock()
  private var extractors: [String: any ForgeArtifactExtractor] = [:]
  private var hostRulesStorage: [ForgeExternalHostRule] = []

  public init(registerDefaults: Bool = true) {
    if registerDefaults {
      registerDefaultHostRules()
      registerDefaultExtractors()
    }
  }

  public func register(_ extractor: any ForgeArtifactExtractor) {
    lock.lock()
    defer { lock.unlock() }
    extractors[extractor.id] = extractor
  }

  public func unregister(id: String) {
    lock.lock()
    defer { lock.unlock() }
    extractors.removeValue(forKey: id)
  }

  public func registerHostRule(_ rule: ForgeExternalHostRule) {
    lock.lock()
    defer { lock.unlock() }
    hostRulesStorage.removeAll { $0.id == rule.id }
    hostRulesStorage.append(rule)
  }

  public func hostRules() -> [ForgeExternalHostRule] {
    lock.lock()
    defer { lock.unlock() }
    return hostRulesStorage
  }

  public func matchingHostRule(for host: String) -> ForgeExternalHostRule? {
    let rules = hostRules()
    return rules.first { $0.matches(host: host) }
  }

  public func extractArtifacts(
    messageId: String,
    text: String,
    botName: String,
    seenURLs: inout Set<String>,
    preparsedBlocks: [ForgeContentBlock]? = nil
  ) -> [ForgeArtifactDescriptor] {
    let blocks = preparsedBlocks ?? ForgeContentBlock.parse(text)
    let context = ForgeArtifactMessageContext(
      messageId: messageId,
      text: text,
      blocks: blocks,
      botName: botName
    )
    let snapshot: [any ForgeArtifactExtractor]
    let rules: [ForgeExternalHostRule]
    lock.lock()
    snapshot = extractors.values.sorted {
      if $0.priority != $1.priority { return $0.priority < $1.priority }
      return $0.id < $1.id
    }
    rules = hostRulesStorage
    lock.unlock()

    var collected: [ForgeArtifactDescriptor] = []
    for extractor in snapshot {
      collected.append(contentsOf: extractor.extract(from: context, seenURLs: &seenURLs, hostRules: rules))
    }
    return collected
  }

  /// Extracts the first HTML fenced code block using the shared `ForgeContentBlock` parser.
  public static func extractFirstHTMLDesign(from text: String) -> (title: String, html: String)? {
    let blocks = ForgeContentBlock.parse(text)
    for block in blocks {
      guard case .code(let lang, let raw) = block,
        let lower = lang?.lowercased(),
        lower == "html" || lower == "htm"
      else { continue }
      let htmlBody = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !htmlBody.isEmpty else { continue }
      let title = extractHTMLTitle(htmlBody) ?? L10n.t("artifacts.defaultHTMLTitle")
      return (title, htmlBody)
    }
    return nil
  }

  public static func extractHTMLTitle(_ html: String) -> String? {
    guard let start = html.range(of: "<title>", options: [.caseInsensitive]),
      let end = html.range(of: "</title>", options: [.caseInsensitive], range: start.upperBound..<html.endIndex)
    else { return nil }
    let raw = String(html[start.upperBound..<end.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
    return raw.isEmpty ? nil : raw
  }

  private func registerDefaultHostRules() {
    let defaults: [ForgeExternalHostRule] = [
      ForgeExternalHostRule(id: "figma", pattern: "figma.com", badge: "Figma", titlePrefix: "Figma"),
      ForgeExternalHostRule(id: "framer", pattern: "framer.com", badge: "Framer", titlePrefix: "Framer"),
      ForgeExternalHostRule(id: "codepen", pattern: "codepen.io", badge: L10n.t("artifacts.badge.web")),
      ForgeExternalHostRule(id: "codesandbox", pattern: "codesandbox.io", badge: L10n.t("artifacts.badge.web")),
      ForgeExternalHostRule(id: "vercel", pattern: "vercel.app", badge: L10n.t("artifacts.badge.web")),
      ForgeExternalHostRule(id: "localhost", pattern: "localhost", isExactHost: true, badge: L10n.t("artifacts.badge.localPreview")),
      ForgeExternalHostRule(id: "loopback", pattern: "127.0.0.1", isExactHost: true, badge: L10n.t("artifacts.badge.localPreview")),
    ]
    hostRulesStorage = defaults
  }

  private func registerDefaultExtractors() {
    register(ForgeHTMLArtifactExtractor())
    register(ForgeMermaidArtifactExtractor())
    register(ForgeComponentArtifactExtractor())
    register(ForgeExternalURLArtifactExtractor())
  }
}
