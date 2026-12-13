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
