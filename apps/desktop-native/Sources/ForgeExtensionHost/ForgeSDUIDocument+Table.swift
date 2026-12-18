import Foundation

extension ForgeSDUIDocument {
  static func parseTableNode(_ dict: [String: Any]) -> ForgeSDUINode? {
    let rawCols = dict["headers"] as? [Any] ?? dict["columns"] as? [Any] ?? []
    var headers: [String] = []
    var colKeys: [String] = []
    for col in rawCols {
      if let colDict = col as? [String: Any] {
        let label =
          stringValue(colDict["label"])
          ?? stringValue(colDict["title"])
          ?? stringValue(colDict["name"])
          ?? stringValue(colDict["key"])
          ?? ""
        let key = stringValue(colDict["key"]) ?? stringValue(colDict["field"]) ?? label
        let resolvedLabel = label.isEmpty ? key : label
        let resolvedKey = key.isEmpty ? label : key
        if !resolvedLabel.isEmpty {
          headers.append(resolvedLabel)
          colKeys.append(resolvedKey)
        }
      } else {
        let s = stringify(col)
        if !s.isEmpty {
          headers.append(s)
          colKeys.append(s)
        }
      }
    }
    let rows: [[String]]
    if let matrix = dict["rows"] as? [[Any]] {
      rows = matrix.map { $0.map(stringify) }
    } else if let objRows = dict["rows"] as? [[String: Any]] {
      rows = objRows.map { rowObj in
        if !colKeys.isEmpty {
          return colKeys.map { key in rowObj[key].map(stringify) ?? "—" }
        }
        return rowObj.keys.sorted().map { key in rowObj[key].map(stringify) ?? "—" }
      }
    } else {
      rows = []
    }
    guard !headers.isEmpty || !rows.isEmpty else { return nil }
    return .table(headers: headers, rows: rows)
  }
}
