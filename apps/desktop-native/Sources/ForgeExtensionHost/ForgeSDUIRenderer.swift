import Foundation
import SwiftUI

// MARK: - Strongly-Typed SDUI (declarative_json) Schema

public enum ForgeSDUITone: String, Sendable, Equatable {
  case neutral
  case accent
  case positive
  case negative
  case caution

  public init(raw: String?) {
    switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "accent", "primary", "info", "blue", "indigo": self = .accent
    case "positive", "success", "green", "ok", "up": self = .positive
    case "negative", "error", "danger", "red", "down": self = .negative
    case "caution", "warning", "warn", "orange", "yellow": self = .caution
    default: self = .neutral
    }
  }

  public var foregroundColor: Color {
    switch self {
    case .neutral: return .secondary
    case .accent: return .accentColor
    case .positive: return .green
    case .negative: return .red
    case .caution: return .orange
    }
  }

  public var tintBackground: Color {
    switch self {
    case .neutral: return Color.primary.opacity(0.05)
    case .accent: return Color.accentColor.opacity(0.11)
    case .positive: return Color.green.opacity(0.11)
    case .negative: return Color.red.opacity(0.11)
    case .caution: return Color.orange.opacity(0.11)
    }
  }
}

public struct ForgeSDUIActionSpec: Sendable, Equatable {
  public let label: String
  public let style: String
  public let actionType: String
  public let actionName: String?
  public let subsystemId: String?
  public let prompt: String?
  public let text: String?
  public let paramsJSON: String?

  public init(
    label: String,
    style: String = "secondary",
    actionType: String = "ask_bot",
    actionName: String? = nil,
    subsystemId: String? = nil,
    prompt: String? = nil,
    text: String? = nil,
    paramsJSON: String? = nil
  ) {
    self.label = label
    self.style = style
    self.actionType = actionType
    self.actionName = actionName
    self.subsystemId = subsystemId
    self.prompt = prompt
    self.text = text
    self.paramsJSON = paramsJSON
  }

  public var dispatchPayload: [String: Any] {
    var dict: [String: Any] = [
      "actionType": actionType,
      "label": label,
    ]
    if let actionName, !actionName.isEmpty { dict["actionName"] = actionName }
    if let subsystemId, !subsystemId.isEmpty { dict["subsystemId"] = subsystemId }
    if let prompt, !prompt.isEmpty { dict["prompt"] = prompt }
    if let text, !text.isEmpty { dict["text"] = text }
    if let paramsJSON,
      let data = paramsJSON.data(using: .utf8),
      let parsed = try? JSONSerialization.jsonObject(with: data)
    {
      dict["params"] = parsed
    }
    return dict
  }
}

public struct ForgeSDUIKPIItem: Sendable, Equatable {
  public let label: String
  public let value: String
  public let delta: String?
  public let tone: ForgeSDUITone
}

public struct ForgeSDUIKeyValueItem: Sendable, Equatable {
  public let label: String
  public let value: String
  public let monospace: Bool
  public let tone: ForgeSDUITone
}

public struct ForgeSDUIListItem: Sendable, Equatable {
  public let title: String
  public let subtitle: String?
  public let badge: String?
  public let tone: ForgeSDUITone
  public let action: ForgeSDUIActionSpec?
}

public enum ForgeSDUINode: Sendable, Equatable {
  case text(String, style: String, tone: ForgeSDUITone)
  case kpiRow([ForgeSDUIKPIItem])
  case keyValue([ForgeSDUIKeyValueItem])
  case list([ForgeSDUIListItem])
  case table(headers: [String], rows: [[String]])
  case progress(label: String, value: Double, max: Double, detail: String?, tone: ForgeSDUITone)
  case callout(title: String?, body: String, tone: ForgeSDUITone, icon: String?)
  case actions([ForgeSDUIActionSpec])
  case divider
  case stack(axis: String, spacing: CGFloat, children: [ForgeSDUINode])
}

public struct ForgeSDUIDocument: Sendable, Equatable {
  public let title: String?
  public let subtitle: String?
  public let badge: String?
  public let tone: ForgeSDUITone
  public let nodes: [ForgeSDUINode]

  public init(
    title: String? = nil,
    subtitle: String? = nil,
    badge: String? = nil,
    tone: ForgeSDUITone = .neutral,
    nodes: [ForgeSDUINode]
  ) {
    self.title = title
    self.subtitle = subtitle
    self.badge = badge
    self.tone = tone
    self.nodes = nodes
  }

  /// Resolves a `declarative_json` manifest template (if present) with `payloadJSON`,
  /// or parses `payloadJSON` directly into a native SDUI tree.
  public static func parse(payloadJSON: String, manifestTemplate: String? = nil) -> ForgeSDUIDocument? {
    guard let payloadData = payloadJSON.data(using: .utf8),
      let payloadObj = try? JSONSerialization.jsonObject(with: payloadData)
    else {
      return nil
    }

    if let template = manifestTemplate?.trimmingCharacters(in: .whitespacesAndNewlines),
      !template.isEmpty,
      template.hasPrefix("{") || template.hasPrefix("[")
    {
      let substituted = substituteTemplate(template, with: payloadObj)
      if let templatedData = substituted.data(using: .utf8),
        let templatedObj = try? JSONSerialization.jsonObject(with: templatedData),
        let doc = buildDocument(from: templatedObj)
      {
        return doc
      }
    }

    return buildDocument(from: payloadObj)
  }

  private static func substituteTemplate(_ template: String, with payload: Any) -> String {
    guard let dict = payload as? [String: Any] else { return template }
    var out = template
    for (key, value) in dict {
      let replacement = stringify(value)
      out = out.replacingOccurrences(of: "{{\(key)}}", with: escapeJSONStringContent(replacement))
    }
    return out
  }

  private static func escapeJSONStringContent(_ raw: String) -> String {
    raw
      .replacingOccurrences(of: "\\", with: "\\\\")
      .replacingOccurrences(of: "\"", with: "\\\"")
      .replacingOccurrences(of: "\n", with: "\\n")
      .replacingOccurrences(of: "\r", with: "\\r")
      .replacingOccurrences(of: "\t", with: "\\t")
  }

  private static func buildDocument(from raw: Any) -> ForgeSDUIDocument? {
    if let array = raw as? [Any] {
      let nodes = array.compactMap(parseNode)
      if !nodes.isEmpty {
        return ForgeSDUIDocument(nodes: nodes)
      }
      let rows = array.enumerated().map { idx, item in
        ForgeSDUIKeyValueItem(
          label: "#\(idx + 1)",
          value: stringify(item),
          monospace: false,
          tone: .neutral
        )
      }
      return rows.isEmpty ? nil : ForgeSDUIDocument(nodes: [.keyValue(rows)])
    }

    guard let dict = raw as? [String: Any] else { return nil }
    let title = stringValue(dict["title"])
    let subtitle = stringValue(dict["subtitle"]) ?? stringValue(dict["summary"])
    let badge = stringValue(dict["badge"]) ?? stringValue(dict["status"])
    let tone = ForgeSDUITone(raw: stringValue(dict["tone"]))

    if let rawChildren = (dict["sections"] as? [Any])
      ?? (dict["blocks"] as? [Any])
      ?? (dict["children"] as? [Any])
      ?? (dict["nodes"] as? [Any])
    {
      let nodes = rawChildren.compactMap(parseNode)
      if !nodes.isEmpty {
        return ForgeSDUIDocument(
          title: title, subtitle: subtitle, badge: badge, tone: tone, nodes: nodes)
      }
    }

    if let single = parseNode(dict) {
      return ForgeSDUIDocument(
        title: title, subtitle: subtitle, badge: badge, tone: tone, nodes: [single])
    }

    // Graceful structured fallback for arbitrary JSON objects (never raw JSON dump).
    var nodes: [ForgeSDUINode] = []
    var kvItems: [ForgeSDUIKeyValueItem] = []
    let metadataKeys: Set<String> = ["title", "subtitle", "summary", "badge", "status", "tone"]
    for key in dict.keys.sorted() {
      if metadataKeys.contains(key), title != nil || subtitle != nil { continue }
      guard let val = dict[key] else { continue }
      if let nestedDict = val as? [String: Any], !nestedDict.isEmpty {
        if !kvItems.isEmpty {
          nodes.append(.keyValue(kvItems))
          kvItems.removeAll()
        }
        let nestedRows = nestedDict.keys.sorted().compactMap { k -> ForgeSDUIKeyValueItem? in
          guard let v = nestedDict[k] else { return nil }
          return ForgeSDUIKeyValueItem(label: k, value: stringify(v), monospace: false, tone: .neutral)
        }
        nodes.append(.stack(axis: "vstack", spacing: 6, children: [
          .text(key, style: "subtitle", tone: .neutral),
          .keyValue(nestedRows),
        ]))
      } else if let arr = val as? [Any], !arr.isEmpty {
        if !kvItems.isEmpty {
          nodes.append(.keyValue(kvItems))
          kvItems.removeAll()
        }
        if let listItems = parseListItems(arr) {
          nodes.append(.stack(axis: "vstack", spacing: 6, children: [
            .text(key, style: "subtitle", tone: .neutral),
            .list(listItems),
          ]))
        } else {
          kvItems.append(
            ForgeSDUIKeyValueItem(label: key, value: stringify(val), monospace: false, tone: .neutral))
        }
      } else {
        kvItems.append(
          ForgeSDUIKeyValueItem(label: key, value: stringify(val), monospace: false, tone: .neutral))
      }
    }
    if !kvItems.isEmpty {
      nodes.append(.keyValue(kvItems))
    }
    if nodes.isEmpty {
      return nil
    }
    return ForgeSDUIDocument(title: title, subtitle: subtitle, badge: badge, tone: tone, nodes: nodes)
  }

  private static func parseNode(_ raw: Any) -> ForgeSDUINode? {
    guard let dict = raw as? [String: Any] else { return nil }
    let kind = (stringValue(dict["type"]) ?? stringValue(dict["kind"]) ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()

    switch kind {
    case "divider", "separator":
      return .divider

    case "text", "markdown", "heading":
      guard let text = stringValue(dict["text"]) ?? stringValue(dict["content"]) ?? stringValue(dict["value"])
      else { return nil }
      let style = stringValue(dict["style"]) ?? (kind == "heading" ? "title" : "body")
      return .text(text, style: style, tone: ForgeSDUITone(raw: stringValue(dict["tone"])))

    case "kpi_row", "kpi", "metrics", "stats":
      guard let rawItems = (dict["items"] as? [Any]) ?? (dict["metrics"] as? [Any]) else { return nil }
      let items = rawItems.compactMap { item -> ForgeSDUIKPIItem? in
        guard let d = item as? [String: Any],
          let label = stringValue(d["label"]) ?? stringValue(d["title"]),
          let val = d["value"].map(stringify)
        else { return nil }
        return ForgeSDUIKPIItem(
          label: label,
          value: val,
          delta: stringValue(d["delta"]) ?? stringValue(d["change"]),
          tone: ForgeSDUITone(raw: stringValue(d["tone"]))
        )
      }
      return items.isEmpty ? nil : .kpiRow(items)

    case "key_value", "kv", "facts", "properties":
      guard let rawItems = (dict["items"] as? [Any]) ?? (dict["rows"] as? [Any]) else { return nil }
      let items = rawItems.compactMap { item -> ForgeSDUIKeyValueItem? in
        guard let d = item as? [String: Any],
          let label = stringValue(d["label"]) ?? stringValue(d["key"]),
          let val = (d["value"] ?? d["text"]).map(stringify)
        else { return nil }
        return ForgeSDUIKeyValueItem(
          label: label,
          value: val,
          monospace: (d["mono"] as? Bool) ?? (d["monospace"] as? Bool) ?? false,
          tone: ForgeSDUITone(raw: stringValue(d["tone"]))
        )
      }
      return items.isEmpty ? nil : .keyValue(items)

    case "list", "items":
      guard let rawItems = (dict["items"] as? [Any]) ?? (dict["rows"] as? [Any]),
        let items = parseListItems(rawItems)
      else { return nil }
      return .list(items)

    case "table":
      let headers = (dict["headers"] as? [Any] ?? dict["columns"] as? [Any] ?? []).map(stringify)
      let rawRows = (dict["rows"] as? [[Any]]) ?? []
      let rows = rawRows.map { $0.map(stringify) }
      guard !headers.isEmpty || !rows.isEmpty else { return nil }
      return .table(headers: headers, rows: rows)

    case "progress", "status_bar", "meter":
      let label = stringValue(dict["label"]) ?? stringValue(dict["title"]) ?? "进度"
      let value = doubleValue(dict["value"]) ?? 0
      let maxVal = max(0.0001, doubleValue(dict["max"]) ?? 100)
      let detail = stringValue(dict["detail"]) ?? stringValue(dict["subtitle"])
      return .progress(
        label: label,
        value: value,
        max: maxVal,
        detail: detail,
        tone: ForgeSDUITone(raw: stringValue(dict["tone"]) ?? "accent")
      )

    case "callout", "notice", "banner", "alert":
      let body = stringValue(dict["body"]) ?? stringValue(dict["text"]) ?? stringValue(dict["message"]) ?? ""
      guard !body.isEmpty else { return nil }
      return .callout(
        title: stringValue(dict["title"]),
        body: body,
        tone: ForgeSDUITone(raw: stringValue(dict["tone"])),
        icon: stringValue(dict["icon"])
      )

    case "actions", "button_row", "buttons":
      guard let rawItems = (dict["items"] as? [Any]) ?? (dict["actions"] as? [Any]) else { return nil }
      let specs = rawItems.compactMap(parseActionSpec)
      return specs.isEmpty ? nil : .actions(specs)

    case "vstack", "hstack", "stack", "section":
      let axis = kind == "hstack" ? "hstack" : (stringValue(dict["axis"]) ?? "vstack")
      let spacing = CGFloat(doubleValue(dict["spacing"]) ?? 8)
      let rawChildren = (dict["children"] as? [Any])
        ?? (dict["blocks"] as? [Any])
        ?? (dict["nodes"] as? [Any])
        ?? []
      var children = rawChildren.compactMap(parseNode)
      if let sectionTitle = stringValue(dict["title"]), !sectionTitle.isEmpty {
        children.insert(.text(sectionTitle, style: "subtitle", tone: .neutral), at: 0)
      }
      return children.isEmpty ? nil : .stack(axis: axis, spacing: spacing, children: children)

    default:
      // Implicit detection when `type` is omitted
      if dict["metrics"] != nil, let parsed = parseNode(merging(dict, type: "kpi_row")) {
        return parsed
      }
      if dict["headers"] != nil && dict["rows"] != nil,
        let parsed = parseNode(merging(dict, type: "table"))
      {
        return parsed
      }
      if dict["actions"] != nil, let parsed = parseNode(merging(dict, type: "actions")) {
        return parsed
      }
      return nil
    }
  }

  private static func merging(_ dict: [String: Any], type: String) -> [String: Any] {
    var copy = dict
    copy["type"] = type
    return copy
  }

  private static func parseListItems(_ rawItems: [Any]) -> [ForgeSDUIListItem]? {
    let items = rawItems.compactMap { raw -> ForgeSDUIListItem? in
      if let str = raw as? String {
        return ForgeSDUIListItem(title: str, subtitle: nil, badge: nil, tone: .neutral, action: nil)
      }
      guard let d = raw as? [String: Any] else { return nil }
      guard let title = stringValue(d["title"]) ?? stringValue(d["label"]) ?? stringValue(d["name"])
      else { return nil }
      let subtitle = stringValue(d["subtitle"]) ?? stringValue(d["description"]) ?? stringValue(d["detail"])
      let badge = stringValue(d["badge"]) ?? stringValue(d["status"]) ?? stringValue(d["value"])
      let action = (d["action"] as? [String: Any]).flatMap(parseActionSpec)
      return ForgeSDUIListItem(
        title: title,
        subtitle: subtitle,
        badge: badge,
        tone: ForgeSDUITone(raw: stringValue(d["tone"])),
        action: action
      )
    }
    return items.isEmpty ? nil : items
  }

  private static func parseActionSpec(_ raw: Any) -> ForgeSDUIActionSpec? {
    guard let d = raw as? [String: Any],
      let label = stringValue(d["label"]) ?? stringValue(d["title"])
    else { return nil }
    let style = stringValue(d["style"]) ?? "secondary"
    let actionType = stringValue(d["actionType"]) ?? stringValue(d["type"]) ?? "ask_bot"
    let actionName = stringValue(d["actionName"]) ?? stringValue(d["action"])
    let subsystemId = stringValue(d["subsystemId"])
    let prompt = stringValue(d["prompt"])
    let text = stringValue(d["text"])
    var paramsJSON: String?
    if let params = d["params"], JSONSerialization.isValidJSONObject(params),
      let data = try? JSONSerialization.data(withJSONObject: params, options: [.sortedKeys]),
      let str = String(data: data, encoding: .utf8)
    {
      paramsJSON = str
    }
    return ForgeSDUIActionSpec(
      label: label,
      style: style,
      actionType: actionType,
      actionName: actionName,
      subsystemId: subsystemId,
      prompt: prompt,
      text: text,
      paramsJSON: paramsJSON
    )
  }

  private static func stringValue(_ raw: Any?) -> String? {
    if let s = raw as? String {
      let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
      return trimmed.isEmpty ? nil : trimmed
    }
    return nil
  }

  private static func doubleValue(_ raw: Any?) -> Double? {
    if let n = raw as? NSNumber { return n.doubleValue }
    if let s = raw as? String { return Double(s.trimmingCharacters(in: .whitespacesAndNewlines)) }
    return nil
  }

  private static func stringify(_ raw: Any) -> String {
    if let s = raw as? String { return s }
    if let b = raw as? Bool { return b ? "true" : "false" }
    if let n = raw as? NSNumber { return n.stringValue }
    if raw is NSNull { return "—" }
    if JSONSerialization.isValidJSONObject(raw),
      let data = try? JSONSerialization.data(withJSONObject: raw, options: [.sortedKeys]),
      let str = String(data: data, encoding: .utf8)
    {
      return str
    }
    return String(describing: raw)
  }
}

// MARK: - Native SwiftUI SDUI Renderer

public struct ForgeSDUIRenderView: View {
  public let document: ForgeSDUIDocument
  public var onAction: ((String, Any?) -> Void)?
  public var onInvoke: ((String, Any?) async throws -> Any?)?
  @State private var copiedFeedback: String?

  public init(
    document: ForgeSDUIDocument,
    onAction: ((String, Any?) -> Void)? = nil,
    onInvoke: ((String, Any?) async throws -> Any?)? = nil
  ) {
    self.document = document
    self.onAction = onAction
    self.onInvoke = onInvoke
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if document.title != nil || document.subtitle != nil || document.badge != nil {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          VStack(alignment: .leading, spacing: 2) {
            if let title = document.title {
              Text(title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.primary)
            }
            if let subtitle = document.subtitle {
              Text(subtitle)
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)
            }
          }
          Spacer(minLength: 4)
          if let badge = document.badge {
            Text(badge)
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(document.tone.foregroundColor)
              .padding(.horizontal, 7)
              .padding(.vertical, 2.5)
              .background(document.tone.tintBackground, in: Capsule())
          }
        }
      }

      ForEach(Array(document.nodes.enumerated()), id: \.offset) { _, node in
        renderNode(node)
      }

      if let copiedFeedback {
        Text(copiedFeedback)
          .font(.system(size: 10.5))
          .foregroundStyle(.green)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func renderNode(_ node: ForgeSDUINode) -> AnyView {
    switch node {
    case .divider:
      return AnyView(
        Rectangle()
          .fill(Color.primary.opacity(0.08))
          .frame(height: 0.5)
          .padding(.vertical, 2)
      )

    case .text(let text, let style, let tone):
      let font: Font = {
        switch style.lowercased() {
        case "title": return .system(size: 13, weight: .semibold)
        case "subtitle": return .system(size: 11.5, weight: .semibold)
        case "caption": return .system(size: 10.5)
        case "mono": return .system(size: 11.5, design: .monospaced)
        default: return .system(size: 12)
        }
      }()
      let color: Color = tone == .neutral
        ? (style.lowercased() == "caption" ? .secondary : .primary)
        : tone.foregroundColor
      return AnyView(
        Text(text)
          .font(font)
          .foregroundStyle(color)
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
      )

    case .kpiRow(let items):
      let cols = Array(
        repeating: GridItem(.flexible(minimum: 90), spacing: 8, alignment: .top),
        count: min(max(items.count, 1), 4)
      )
      return AnyView(
        LazyVGrid(columns: cols, spacing: 8) {
          ForEach(Array(items.enumerated()), id: \.offset) { _, item in
            VStack(alignment: .leading, spacing: 3) {
              Text(item.label)
                .font(.system(size: 10.5))
                .foregroundStyle(.secondary)
                .lineLimit(1)
              Text(item.value)
                .font(.system(size: 15, weight: .semibold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(.primary)
                .lineLimit(1)
              if let delta = item.delta {
                Text(delta)
                  .font(.system(size: 10, weight: .medium))
                  .monospacedDigit()
                  .foregroundStyle(item.tone.foregroundColor)
              }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(
              Color.primary.opacity(0.035),
              in: RoundedRectangle(cornerRadius: 8, style: .continuous)
            )
          }
        }
      )

    case .keyValue(let items):
      return AnyView(
        VStack(alignment: .leading, spacing: 0) {
          ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
            HStack(alignment: .firstTextBaseline, spacing: 10) {
              Text(item.label)
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)
                .frame(minWidth: 88, alignment: .leading)
              Spacer(minLength: 8)
              Text(item.value)
                .font(
                  item.monospace
                    ? .system(size: 11.5, design: .monospaced)
                    : .system(size: 11.5, weight: .medium)
                )
                .foregroundStyle(item.tone == .neutral ? .primary : item.tone.foregroundColor)
                .multilineTextAlignment(.trailing)
                .textSelection(.enabled)
            }
            .padding(.vertical, 5)
            if idx + 1 < items.count {
              Rectangle()
                .fill(Color.primary.opacity(0.06))
                .frame(height: 0.5)
            }
          }
        }
      )

    case .list(let items):
      return AnyView(
        VStack(alignment: .leading, spacing: 0) {
          ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
            let rowContent = HStack(alignment: .center, spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                Text(item.title)
                  .font(.system(size: 12, weight: .medium))
                  .foregroundStyle(.primary)
                  .frame(maxWidth: .infinity, alignment: .leading)
                if let subtitle = item.subtitle {
                  Text(subtitle)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
              }
              if let badge = item.badge {
                Text(badge)
                  .font(.system(size: 10.5, weight: .medium))
                  .foregroundStyle(item.tone.foregroundColor)
                  .padding(.horizontal, 7)
                  .padding(.vertical, 2)
                  .background(item.tone.tintBackground, in: Capsule())
              }
              if item.action != nil {
                Image(systemName: "chevron.right")
                  .font(.system(size: 10, weight: .medium))
                  .foregroundStyle(.tertiary)
              }
            }
            .padding(.vertical, 6)
            .contentShape(Rectangle())

            if let action = item.action {
              Button {
                triggerAction(action)
              } label: {
                rowContent
              }
              .buttonStyle(.plain)
            } else {
              rowContent
            }

            if idx + 1 < items.count {
              Rectangle()
                .fill(Color.primary.opacity(0.06))
                .frame(height: 0.5)
            }
          }
        }
      )

    case .table(let headers, let rows):
      return AnyView(
        ScrollView(.horizontal, showsIndicators: false) {
          VStack(alignment: .leading, spacing: 0) {
            if !headers.isEmpty {
              HStack(spacing: 12) {
                ForEach(Array(headers.enumerated()), id: \.offset) { _, header in
                  Text(header)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(minWidth: 72, alignment: .leading)
                }
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 6)
              .background(Color.primary.opacity(0.04))
            }
            ForEach(Array(rows.enumerated()), id: \.offset) { rIdx, row in
              HStack(spacing: 12) {
                ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                  Text(cell)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.primary)
                    .frame(minWidth: 72, alignment: .leading)
                    .textSelection(.enabled)
                }
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 5.5)
              if rIdx + 1 < rows.count {
                Rectangle()
                  .fill(Color.primary.opacity(0.06))
                  .frame(height: 0.5)
              }
            }
          }
          .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
      )

    case .progress(let label, let value, let maxVal, let detail, let tone):
      let fraction = Swift.min(Swift.max(value / maxVal, 0), 1)
      return AnyView(
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 6) {
            Text(label)
              .font(.system(size: 11.5, weight: .medium))
            Spacer()
            Text(detail ?? "\(Int((fraction * 100).rounded()))%")
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(.secondary)
          }
          GeometryReader { proxy in
            ZStack(alignment: .leading) {
              Capsule()
                .fill(Color.primary.opacity(0.08))
              Capsule()
                .fill(tone.foregroundColor)
                .frame(width: proxy.size.width * fraction)
            }
          }
          .frame(height: 6)
        }
      )

    case .callout(let title, let bodyText, let tone, let icon):
      return AnyView(
        HStack(alignment: .top, spacing: 8) {
          Image(systemName: icon ?? (tone == .caution ? "exclamationmark.triangle" : "info.circle"))
            .font(.system(size: 12))
            .foregroundStyle(tone.foregroundColor)
            .padding(.top, 1)
          VStack(alignment: .leading, spacing: 2) {
            if let title {
              Text(title)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(.primary)
            }
            Text(bodyText)
              .font(.system(size: 11.5))
              .foregroundStyle(.secondary)
              .textSelection(.enabled)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
          tone.tintBackground,
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
      )

    case .actions(let specs):
      return AnyView(
        HStack(spacing: 8) {
          ForEach(Array(specs.enumerated()), id: \.offset) { _, spec in
            Button {
              triggerAction(spec)
            } label: {
              Text(spec.label)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(spec.style == "primary" ? .white : .primary)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(
                  spec.style == "primary"
                    ? Color.accentColor
                    : (spec.style == "ghost" ? Color.clear : Color.primary.opacity(0.07)),
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
            }
            .buttonStyle(.plain)
          }
        }
      )

    case .stack(let axis, let spacing, let children):
      if axis == "hstack" {
        return AnyView(
          HStack(alignment: .top, spacing: spacing) {
            ForEach(Array(children.enumerated()), id: \.offset) { _, child in
              renderNode(child)
            }
          }
        )
      }
      return AnyView(
        VStack(alignment: .leading, spacing: spacing) {
          ForEach(Array(children.enumerated()), id: \.offset) { _, child in
            renderNode(child)
          }
        }
      )
    }
  }

  private func triggerAction(_ spec: ForgeSDUIActionSpec) {
    let type = spec.actionType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if type == "copy", let text = spec.text ?? spec.prompt {
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(text, forType: .string)
      copiedFeedback = "已复制"
      Task { @MainActor in
        try? await Task.sleep(for: .seconds(1.5))
        copiedFeedback = nil
      }
      return
    }

    if type == "invoke_subsystem", let actionName = spec.actionName, let onInvoke {
      Task { @MainActor in
        var payload = spec.dispatchPayload
        if let subsystemId = spec.subsystemId {
          payload["subsystemId"] = subsystemId
        }
        _ = try? await onInvoke(actionName, payload)
      }
      return
    }

    onAction?(type, spec.dispatchPayload)
  }
}
