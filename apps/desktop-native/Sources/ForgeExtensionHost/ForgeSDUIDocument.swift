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
  case tabs([ForgeSDUITabItem])
  case dataTable(ForgeSDUIDataTableSpec)
  case form(ForgeSDUIFormSpec)
  case chart(ForgeSDUIChartSpec)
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

}
