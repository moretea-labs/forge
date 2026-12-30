import CryptoKit
import Foundation

extension WorkflowPromotionDraft {
  /// Builds a schema-valid `WorkflowPackageBundleV1` (`engine: sequence_v1`)
  /// with SHA-256 `contentDigest`, `inputContractDigest`, and `packageDigest`
  /// matching `packages/workflow-runtime/domain/workflow-package.ts`.
  func buildInstallBundle(version: String = "1.0.0") -> [String: Any] {
    let cleanWorkflowId = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanDescriptionRaw = description.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanDescription = cleanDescriptionRaw.isEmpty ? nil : String(cleanDescriptionRaw.prefix(4000))
    let inputContract = parseInputContract()
    let tags = buildLineageTags()
    let resources = buildLineageResources()

    var assetDraft: [String: Any] = [
      "schemaVersion": 1,
      "workflowId": cleanWorkflowId,
      "version": version,
      "inputContract": inputContract,
      "scripts": [
        "run_procedure": [
          "runtime": "shell",
          "deterministic": true,
          "outputFormat": "text",
          "body": "printf '%s\\n' \"$FORGE_WORKFLOW_ID\"",
        ]
      ],
      "steps": [
        [
          "stepId": "step-1",
          "kind": "script",
          "scriptRef": "run_procedure",
        ]
      ],
    ]
    if !cleanTitle.isEmpty {
      assetDraft["title"] = String(cleanTitle.prefix(256))
    }
    if let cleanDescription {
      assetDraft["description"] = cleanDescription
      assetDraft["prompts"] = ["procedure": cleanDescription]
    }
    if !resources.isEmpty {
      assetDraft["resources"] = resources
    }

    let contentDigest = Self.canonicalSHA256Digest(assetDraft)
    var asset = assetDraft
    asset["contentDigest"] = contentDigest

    let inputContractDigest = Self.canonicalSHA256Digest(inputContract)
    var manifestDraft: [String: Any] = [
      "schemaVersion": 1,
      "workflowId": cleanWorkflowId,
      "workflowVersion": version,
      "contentDigest": contentDigest,
      "engine": "sequence_v1",
      "tags": tags,
      "runtimeCompatibility": [String: Any](),
      "inputContractDigest": inputContractDigest,
      "requiredCapabilities": [String](),
      "requiredWorkflows": [[String: Any]](),
      "risk": [
        "level": "read",
        "requiresApproval": false,
      ],
      "publisher": [
        "kind": "user",
        "id": "forge-client",
      ],
    ]
    if !cleanTitle.isEmpty {
      manifestDraft["title"] = String(cleanTitle.prefix(256))
    }
    if let cleanDescription {
      manifestDraft["description"] = cleanDescription
    }

    let packageDigest = Self.canonicalSHA256Digest(manifestDraft)
    var manifest = manifestDraft
    manifest["packageDigest"] = packageDigest

    return [
      "schemaVersion": 1,
      "manifest": manifest,
      "asset": asset,
    ]
  }

  static func sanitizeWorkflowKey(_ raw: String, maxLength: Int) -> String {
    var result: [Character] = []
    var lastWasDash = false
    for ch in raw.lowercased() {
      let isAsciiAlphaNum = ch.isASCII && (ch.isLetter || ch.isNumber)
      if isAsciiAlphaNum {
        result.append(ch)
        lastWasDash = false
      } else if (ch == "." || ch == "-" || ch == "_") && !result.isEmpty && !lastWasDash {
        result.append(ch)
        lastWasDash = true
      } else if !result.isEmpty && !lastWasDash {
        result.append("-")
        lastWasDash = true
      }
      if result.count >= maxLength { break }
    }
    while let last = result.last, last == "-" || last == "." || last == "_" {
      result.removeLast()
    }
    return String(result)
  }

  static func canonicalSHA256Digest(_ value: Any) -> String {
    let json = canonicalJSONString(value)
    let digest = SHA256.hash(data: Data(json.utf8))
    let hex = digest.map { String(format: "%02x", $0) }.joined()
    return "sha256:\(hex)"
  }

  static func canonicalJSONString(_ value: Any) -> String {
    if value is NSNull { return "null" }
    if let boolVal = value as? Bool { return boolVal ? "true" : "false" }
    if let numVal = value as? NSNumber {
      // Distinguish booleans encoded as NSNumber on Apple platforms.
      if CFGetTypeID(numVal) == CFBooleanGetTypeID() {
        return numVal.boolValue ? "true" : "false"
      }
      return numVal.stringValue
    }
    if let strVal = value as? String {
      return escapeJSONString(strVal)
    }
    if let arr = value as? [Any] {
      return "[" + arr.map(canonicalJSONString).joined(separator: ",") + "]"
    }
    if let dict = value as? [String: Any] {
      let sortedKeys = dict.keys.sorted { $0.localizedCompare($1) == .orderedAscending }
      let pairs = sortedKeys.compactMap { key -> String? in
        guard let entry = dict[key], !(entry is NSNull && false) else { return nil }
        return "\(escapeJSONString(key)):\(canonicalJSONString(entry))"
      }
      return "{" + pairs.joined(separator: ",") + "}"
    }
    return escapeJSONString(String(describing: value))
  }

  private static func escapeJSONString(_ value: String) -> String {
    var out = "\""
    out.reserveCapacity(value.count + 2)
    for scalar in value.unicodeScalars {
      switch scalar.value {
      case 0x22: out += "\\\""
      case 0x5C: out += "\\\\"
      case 0x08: out += "\\b"
      case 0x0C: out += "\\f"
      case 0x0A: out += "\\n"
      case 0x0D: out += "\\r"
      case 0x09: out += "\\t"
      case 0x00...0x1F:
        out += String(format: "\\u%04x", scalar.value)
      default:
        out.unicodeScalars.append(scalar)
      }
    }
    out += "\""
    return out
  }
}

/// Shared indexing, ordering, and filtering helpers linking Runtime Workflow Memories
/// and Cognitive Knowledge Memories to promoted Workflow Catalog items via `originMemoryId`.
enum WorkflowMemoryPromotionLookup {
  struct Candidate: Identifiable, Equatable, Sendable {
    let item: RuntimeBotWorkflowMemoryItem
    let isRecalled: Bool
    let promotedWorkflows: [WorkflowCatalogItem]

    var id: String { item.id }
    var isPromoted: Bool { !promotedWorkflows.isEmpty }
    var primaryPromotedWorkflow: WorkflowCatalogItem? { promotedWorkflows.first }
  }

  /// Indexes catalog workflows by lowercased, trimmed `originMemoryId`, deduplicating by `workflowId`.
  static func promotedWorkflowsByMemoryId(
    from catalog: [WorkflowCatalogItem]
  ) -> [String: [WorkflowCatalogItem]] {
    var result: [String: [WorkflowCatalogItem]] = [:]
    var seen: [String: Set<String>] = [:]
    for item in catalog {
      guard let rawOrigin = item.originMemoryId?.trimmingCharacters(in: .whitespacesAndNewlines),
        !rawOrigin.isEmpty
      else { continue }
      let key = rawOrigin.lowercased()
      if seen[key, default: []].insert(item.workflowId).inserted {
        result[key, default: []].append(item)
      }
    }
    return result
  }

  static func promotedWorkflows(
    for memoryId: String,
    in catalog: [WorkflowCatalogItem]
  ) -> [WorkflowCatalogItem] {
    let key = memoryId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !key.isEmpty else { return [] }
    return promotedWorkflowsByMemoryId(from: catalog)[key] ?? []
  }

  /// Deduplicates recalled and recorded workflow memories and prioritizes:
  /// unpromoted recalled -> unpromoted other -> promoted recalled -> promoted other.
  static func deduplicatedCandidates(
    recalled: [RuntimeBotWorkflowMemoryItem],
    all: [RuntimeBotWorkflowMemoryItem],
    catalog: [WorkflowCatalogItem]
  ) -> [Candidate] {
    let promotedMap = promotedWorkflowsByMemoryId(from: catalog)
    var seen = Set<String>()
    var raw: [Candidate] = []

    func appendItems(_ items: [RuntimeBotWorkflowMemoryItem], isRecalled: Bool) {
      for item in items {
        let key = item.memory.memoryId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !key.isEmpty, seen.insert(key).inserted else { continue }
        raw.append(
          Candidate(
            item: item,
            isRecalled: isRecalled,
            promotedWorkflows: promotedMap[key] ?? []
          )
        )
      }
    }

    appendItems(recalled, isRecalled: true)
    appendItems(all, isRecalled: false)

    return raw.enumerated().sorted { lhs, rhs in
      let a = lhs.element
      let b = rhs.element
      if a.isPromoted != b.isPromoted { return !a.isPromoted }
      if a.isRecalled != b.isRecalled { return a.isRecalled }
      if a.isRecalled, let sa = a.item.score, let sb = b.item.score, sa != sb {
        return sa > sb
      }
      return lhs.offset < rhs.offset
    }.map(\.element)
  }

  static func filterCandidates(
    _ candidates: [Candidate],
    query: String
  ) -> [Candidate] {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return candidates }
    return candidates.filter { candidate in
      let mem = candidate.item.memory
      if mem.displayTitle.localizedCaseInsensitiveContains(q) { return true }
      if mem.memoryId.localizedCaseInsensitiveContains(q) { return true }
      if mem.botId.localizedCaseInsensitiveContains(q) { return true }
      if let stage = mem.stage, stage.localizedCaseInsensitiveContains(q) { return true }
      if let summary = mem.displaySummary, summary.localizedCaseInsensitiveContains(q) { return true }
      if mem.allowedPaths.contains(where: { $0.localizedCaseInsensitiveContains(q) }) { return true }
      if mem.triggerKeywords.contains(where: { $0.localizedCaseInsensitiveContains(q) }) { return true }
      if candidate.item.matchReasons.contains(where: { $0.localizedCaseInsensitiveContains(q) }) { return true }
      if candidate.promotedWorkflows.contains(where: {
        $0.displayTitle.localizedCaseInsensitiveContains(q)
          || $0.workflowId.localizedCaseInsensitiveContains(q)
      }) {
        return true
      }
      return false
    }
  }
}
