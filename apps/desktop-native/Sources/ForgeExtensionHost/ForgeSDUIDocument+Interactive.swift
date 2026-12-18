import Foundation
import SwiftUI

// MARK: - Interactive & Data-Bound Native SDUI Contracts (Tabs, Live DataTable, Forms, Charts)

public struct ForgeSDUITabItem: Sendable, Equatable, Identifiable {
  public let id: String
  public let label: String
  public let icon: String?
  public let children: [ForgeSDUINode]

  public init(id: String, label: String, icon: String? = nil, children: [ForgeSDUINode]) {
    self.id = id
    self.label = label
    self.icon = icon
    self.children = children
  }
}

public struct ForgeSDUIDataColumn: Sendable, Equatable {
  public let key: String
  public let label: String
  public let monospace: Bool

  public init(key: String, label: String, monospace: Bool = false) {
    self.key = key
    self.label = label
    self.monospace = monospace
  }
}

public struct ForgeSDUIDataTableSpec: Sendable, Equatable {
  public let title: String?
  public let actionName: String
  public let paramsJSON: String?
  public let columns: [ForgeSDUIDataColumn]
  public let emptyText: String
  public let searchable: Bool

  public init(
    title: String? = nil,
    actionName: String,
    paramsJSON: String? = nil,
    columns: [ForgeSDUIDataColumn] = [],
    emptyText: String = L10n.t("extension.sdui.noData"),
    searchable: Bool = true
  ) {
    self.title = title
    self.actionName = actionName
    self.paramsJSON = paramsJSON
    self.columns = columns
    self.emptyText = emptyText
    self.searchable = searchable
  }
}

public struct ForgeSDUIFormFieldOption: Sendable, Equatable {
  public let value: String
  public let label: String

  public init(value: String, label: String) {
    self.value = value
    self.label = label
  }
}

public struct ForgeSDUIFormFieldSpec: Sendable, Equatable {
  public let name: String
  public let label: String
  public let kind: String  // text | number | multiline | select | timestamp
  public let placeholder: String
  public let defaultValue: String
  public let required: Bool
  public let options: [ForgeSDUIFormFieldOption]

  public init(
    name: String,
    label: String,
    kind: String = "text",
    placeholder: String = "",
    defaultValue: String = "",
    required: Bool = false,
    options: [ForgeSDUIFormFieldOption] = []
  ) {
    self.name = name
    self.label = label
    self.kind = kind
    self.placeholder = placeholder
    self.defaultValue = defaultValue
    self.required = required
    self.options = options
  }
}

public struct ForgeSDUIFormSpec: Sendable, Equatable {
  public let title: String?
  public let actionName: String
  public let submitLabel: String
  public let fields: [ForgeSDUIFormFieldSpec]

  public init(
    title: String? = nil,
    actionName: String,
    submitLabel: String = L10n.t("extension.sdui.submit"),
    fields: [ForgeSDUIFormFieldSpec]
  ) {
    self.title = title
    self.actionName = actionName
    self.submitLabel = submitLabel
    self.fields = fields
  }
}

public struct ForgeSDUIChartPoint: Sendable, Equatable {
  public let label: String
  public let value: Double
  public let displayValue: String?
  public let tone: ForgeSDUITone

  public init(
    label: String, value: Double, displayValue: String? = nil, tone: ForgeSDUITone = .accent
  ) {
    self.label = label
    self.value = value
    self.displayValue = displayValue
    self.tone = tone
  }
}

public struct ForgeSDUIChartSpec: Sendable, Equatable {
  public let title: String?
  public let style: String  // bar | line
  public let points: [ForgeSDUIChartPoint]
  public let actionName: String?
  public let labelKey: String?
  public let valueKey: String?

  public init(
    title: String? = nil,
    style: String = "bar",
    points: [ForgeSDUIChartPoint] = [],
    actionName: String? = nil,
    labelKey: String? = nil,
    valueKey: String? = nil
  ) {
    self.title = title
    self.style = style
    self.points = points
    self.actionName = actionName
    self.labelKey = labelKey
    self.valueKey = valueKey
  }
}

extension ForgeSDUIDocument {
  static func parseInteractiveNode(_ kind: String, dict: [String: Any]) -> ForgeSDUINode? {
    switch kind {
    case "tabs", "tab_group":
      guard let rawItems = (dict["items"] as? [Any]) ?? (dict["tabs"] as? [Any]) else { return nil }
      let tabs: [ForgeSDUITabItem] = rawItems.enumerated().compactMap { idx, raw in
        guard let d = raw as? [String: Any],
          let label = stringValue(d["label"]) ?? stringValue(d["title"])
        else { return nil }
        let id = stringValue(d["id"]) ?? "tab-\(idx)"
        let rawChildren =
          (d["children"] as? [Any])
          ?? (d["blocks"] as? [Any])
          ?? (d["nodes"] as? [Any])
          ?? []
        let children = rawChildren.compactMap(parseNode)
        return ForgeSDUITabItem(
          id: id, label: label, icon: stringValue(d["icon"]), children: children)
      }
      return tabs.isEmpty ? nil : .tabs(tabs)

    case "data_table", "live_table", "query_table":
      guard let actionName = stringValue(dict["actionName"]) ?? stringValue(dict["action"]) else {
        return nil
      }
      var paramsJSON: String?
      if let params = dict["params"], JSONSerialization.isValidJSONObject(params),
        let data = try? JSONSerialization.data(withJSONObject: params, options: [.sortedKeys])
      {
        paramsJSON = String(data: data, encoding: .utf8)
      }
      let rawCols = (dict["columns"] as? [Any]) ?? []
      let cols: [ForgeSDUIDataColumn] = rawCols.compactMap { raw in
        if let s = stringValue(raw) {
          return ForgeSDUIDataColumn(key: s, label: s)
        }
        guard let d = raw as? [String: Any],
          let key = stringValue(d["key"]) ?? stringValue(d["field"])
        else { return nil }
        let label = stringValue(d["label"]) ?? stringValue(d["title"]) ?? key
        let mono = (d["mono"] as? Bool) ?? (d["monospace"] as? Bool) ?? false
        return ForgeSDUIDataColumn(key: key, label: label, monospace: mono)
      }
      return .dataTable(
        ForgeSDUIDataTableSpec(
          title: stringValue(dict["title"]),
          actionName: actionName,
          paramsJSON: paramsJSON,
          columns: cols,
          emptyText: stringValue(dict["emptyText"]) ?? L10n.t("extension.sdui.noData"),
          searchable: (dict["searchable"] as? Bool) ?? true
        )
      )

    case "form", "input_form":
      guard let actionName = stringValue(dict["actionName"]) ?? stringValue(dict["action"]),
        let rawFields = dict["fields"] as? [Any]
      else { return nil }
      let fields: [ForgeSDUIFormFieldSpec] = rawFields.compactMap { raw in
        guard let d = raw as? [String: Any],
          let name = stringValue(d["name"]) ?? stringValue(d["key"])
        else { return nil }
        let label = stringValue(d["label"]) ?? name
        let kind = (stringValue(d["kind"]) ?? stringValue(d["type"]) ?? "text").lowercased()
        let placeholder = stringValue(d["placeholder"]) ?? ""
        let defaultValue = d["defaultValue"].map(stringify) ?? ""
        let required = (d["required"] as? Bool) ?? false
        let rawOpts = (d["options"] as? [Any]) ?? []
        let options: [ForgeSDUIFormFieldOption] = rawOpts.compactMap { opt in
          if let s = stringValue(opt) {
            return ForgeSDUIFormFieldOption(value: s, label: s)
          }
          guard let od = opt as? [String: Any],
            let v = od["value"].map(stringify)
          else { return nil }
          return ForgeSDUIFormFieldOption(value: v, label: stringValue(od["label"]) ?? v)
        }
        return ForgeSDUIFormFieldSpec(
          name: name,
          label: label,
          kind: kind,
          placeholder: placeholder,
          defaultValue: defaultValue,
          required: required,
          options: options
        )
      }
      guard !fields.isEmpty else { return nil }
      return .form(
        ForgeSDUIFormSpec(
          title: stringValue(dict["title"]),
          actionName: actionName,
          submitLabel: stringValue(dict["submitLabel"]) ?? L10n.t("extension.sdui.submit"),
          fields: fields
        )
      )

    case "chart", "bar_chart", "line_chart":
      let style = kind == "line_chart" ? "line" : (stringValue(dict["style"]) ?? "bar").lowercased()
      let rawPoints = (dict["points"] as? [Any]) ?? (dict["data"] as? [Any]) ?? []
      let points: [ForgeSDUIChartPoint] = rawPoints.compactMap { raw in
        guard let d = raw as? [String: Any],
          let label = stringValue(d["label"]) ?? stringValue(d["x"]) ?? stringValue(d["name"])
        else { return nil }
        let val: Double
        if let n = d["value"] as? NSNumber {
          val = n.doubleValue
        } else if let n = d["y"] as? NSNumber {
          val = n.doubleValue
        } else if let s = d["value"] as? String, let parsed = Double(s) {
          val = parsed
        } else {
          return nil
        }
        return ForgeSDUIChartPoint(
          label: label,
          value: val,
          displayValue: stringValue(d["displayValue"]),
          tone: ForgeSDUITone(raw: stringValue(d["tone"]) ?? "accent")
        )
      }
      let actionName = stringValue(dict["actionName"]) ?? stringValue(dict["action"])
      guard !points.isEmpty || actionName != nil else { return nil }
      return .chart(
        ForgeSDUIChartSpec(
          title: stringValue(dict["title"]),
          style: style,
          points: points,
          actionName: actionName,
          labelKey: stringValue(dict["labelKey"]),
          valueKey: stringValue(dict["valueKey"])
        )
      )

    default:
      return nil
    }
  }

  /// Extracts row dictionaries from a subsystem action response (`[row]` or `{"data": [row]}`).
  public static func extractRows(from raw: Any?) -> [[String: Any]] {
    if let arr = raw as? [[String: Any]] { return arr }
    if let arr = raw as? [Any] {
      return arr.compactMap { $0 as? [String: Any] }
    }
    if let dict = raw as? [String: Any] {
      if let data = dict["data"] as? [[String: Any]] { return data }
      if let data = dict["data"] as? [Any] {
        return data.compactMap { $0 as? [String: Any] }
      }
    }
    return []
  }
}
