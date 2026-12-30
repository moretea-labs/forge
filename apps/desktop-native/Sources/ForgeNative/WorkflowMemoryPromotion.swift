import CryptoKit
import Foundation

/// Structured result of `execute_workflow`, preserving `runId` and `status` alongside
/// `ok` and `summary` so post-execution UI can jump directly into the live run or copy its ID.
struct WorkflowExecutionOutcome: Equatable, Sendable {
  let ok: Bool
  let summary: String
  let runId: String?
  let status: String?

  init(ok: Bool, summary: String, runId: String? = nil, status: String? = nil) {
    self.ok = ok
    self.summary = summary
    let trimmedRun = runId?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.runId = (trimmedRun?.isEmpty == false) ? trimmedRun : nil
    let trimmedStatus = status?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.status = (trimmedStatus?.isEmpty == false) ? trimmedStatus : nil
  }

  static func parse(from dict: [String: Any]) -> WorkflowExecutionOutcome {
    let run = dict["run"] as? [String: Any]
    let status = (run?["status"] as? String) ?? (dict["status"] as? String) ?? "completed"
    let rawRunId =
      (run?["runId"] as? String)
      ?? (run?["id"] as? String)
      ?? (dict["runId"] as? String)
      ?? ""
    let trimmedRunId = rawRunId.trimmingCharacters(in: .whitespacesAndNewlines)
    let detail =
      trimmedRunId.isEmpty
      ? L10n.t("requirementDetail.statusValue", "\(status)")
      : L10n.t("workflow.governance.runStatusSummary", "\(trimmedRunId)", "\(status)")
    return WorkflowExecutionOutcome(
      ok: true,
      summary: detail,
      runId: trimmedRunId.isEmpty ? nil : trimmedRunId,
      status: status
    )
  }
}

/// Codable representation of a saved input value in `WorkflowInputPresetStore`.
enum WorkflowInputPresetValue: Equatable, Codable, Sendable {
  case string(String)
  case number(Double)
  case bool(Bool)
  case json(String)

  init(from configValue: WorkflowConfigValue) {
    switch configValue {
    case .string(let s): self = .string(s)
    case .number(let n): self = .number(n)
    case .bool(let b): self = .bool(b)
    case .json(let j): self = .json(j)
    }
  }

  var toConfigValue: WorkflowConfigValue {
    switch self {
    case .string(let s): return .string(s)
    case .number(let n): return .number(n)
    case .bool(let b): return .bool(b)
    case .json(let j): return .json(j)
    }
  }
}

struct WorkflowInputPreset: Identifiable, Equatable, Codable, Sendable {
  let id: String
  var name: String
  var values: [String: WorkflowInputPresetValue]
  var updatedAt: Date
}

/// Persists per-workflow named and last-used input presets in `UserDefaults`.
/// Gracefully handles decode/encode failures without throwing or mutating unrelated workflows.
enum WorkflowInputPresetStore {
  private static let lastUsedKeyPrefix = "forge.workflow.inputs.lastUsed.v1."
  private static let presetsKeyPrefix = "forge.workflow.inputs.presets.v1."
  private static let maxNamedPresetsPerWorkflow = 12

  static func storageKey(prefix: String, workflowId: String) -> String {
    prefix + workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  @discardableResult
  static func saveLastUsed(
    workflowId: String,
    values: [String: WorkflowConfigValue],
    defaults: UserDefaults = .standard
  ) -> Bool {
    let trimmed = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    let encodedMap = values.mapValues { WorkflowInputPresetValue(from: $0) }
    guard let data = try? JSONEncoder().encode(encodedMap) else { return false }
    defaults.set(data, forKey: storageKey(prefix: lastUsedKeyPrefix, workflowId: trimmed))
    return true
  }

  static func loadLastUsed(
    workflowId: String,
    defaults: UserDefaults = .standard
  ) -> [String: WorkflowConfigValue] {
    let trimmed = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
      let data = defaults.data(forKey: storageKey(prefix: lastUsedKeyPrefix, workflowId: trimmed)),
      let decoded = try? JSONDecoder().decode([String: WorkflowInputPresetValue].self, from: data)
    else {
      return [:]
    }
    return decoded.mapValues(\.toConfigValue)
  }

  static func loadPresets(
    workflowId: String,
    defaults: UserDefaults = .standard
  ) -> [WorkflowInputPreset] {
    let trimmed = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
      let data = defaults.data(forKey: storageKey(prefix: presetsKeyPrefix, workflowId: trimmed)),
      let decoded = try? JSONDecoder().decode([WorkflowInputPreset].self, from: data)
    else {
      return []
    }
    return decoded.sorted { $0.updatedAt > $1.updatedAt }
  }

  @discardableResult
  static func savePreset(
    workflowId: String,
    name: String,
    values: [String: WorkflowConfigValue],
    defaults: UserDefaults = .standard,
    now: Date = Date()
  ) -> [WorkflowInputPreset] {
    let trimmedId = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty, !cleanName.isEmpty else {
      return loadPresets(workflowId: workflowId, defaults: defaults)
    }
    var existing = loadPresets(workflowId: trimmedId, defaults: defaults)
    let encodedMap = values.mapValues { WorkflowInputPresetValue(from: $0) }
    if let idx = existing.firstIndex(where: {
      $0.name.caseInsensitiveCompare(cleanName) == .orderedSame
    }) {
      existing[idx].name = cleanName
      existing[idx].values = encodedMap
      existing[idx].updatedAt = now
    } else {
      existing.insert(
        WorkflowInputPreset(
          id: "preset-\(UUID().uuidString.lowercased())",
          name: cleanName,
          values: encodedMap,
          updatedAt: now
        ),
        at: 0
      )
    }
    existing.sort { $0.updatedAt > $1.updatedAt }
    if existing.count > maxNamedPresetsPerWorkflow {
      existing = Array(existing.prefix(maxNamedPresetsPerWorkflow))
    }
    if let data = try? JSONEncoder().encode(existing) {
      defaults.set(data, forKey: storageKey(prefix: presetsKeyPrefix, workflowId: trimmedId))
    }
    return existing
  }

  @discardableResult
  static func deletePreset(
    workflowId: String,
    presetId: String,
    defaults: UserDefaults = .standard
  ) -> [WorkflowInputPreset] {
    let trimmedId = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty else { return [] }
    var existing = loadPresets(workflowId: trimmedId, defaults: defaults)
    existing.removeAll { $0.id == presetId }
    if let data = try? JSONEncoder().encode(existing) {
      defaults.set(data, forKey: storageKey(prefix: presetsKeyPrefix, workflowId: trimmedId))
    }
    return existing
  }
}

/// Structured draft used to promote a Cognitive Knowledge memory or a verified
/// Runtime Workflow memory into a parameterized, schedulable Workflow Catalog item
/// with bidirectional origin lineage (`originMemoryId` / `originRunId`).
struct WorkflowPromotionDraft: Identifiable, Equatable, Sendable {
  enum SourceKind: String, Equatable, Sendable {
    case knowledgeMemory
    case workflowMemory
  }

  let id: String
  let sourceKind: SourceKind
  var workflowId: String
  var title: String
  var description: String
  var scheduleCadence: String
  var parameterSummary: String
  let originMemoryId: String?
  let originRunId: String?
  let originBotId: String?
  let concepts: [String]
  let allowedPaths: [String]

  static func slugify(_ raw: String, fallback: String = "custom.workflow") -> String {
    let lowered = raw.lowercased()
    var scalars: [UnicodeScalar] = []
    var lastWasSeparator = false
    for scalar in lowered.unicodeScalars {
      if CharacterSet.alphanumerics.contains(scalar) && scalar.isASCII {
        scalars.append(scalar)
        lastWasSeparator = false
      } else if scalar == "." || scalar == "-" || scalar == "_" {
        if !scalars.isEmpty && !lastWasSeparator {
          scalars.append(scalar == "_" ? "-" : scalar)
          lastWasSeparator = true
        }
      } else if !scalars.isEmpty && !lastWasSeparator {
        scalars.append("-")
        lastWasSeparator = true
      }
    }
    while scalars.last == "-" || scalars.last == "." {
      scalars.removeLast()
    }
    let slug = String(String.UnicodeScalarView(scalars)).prefix(48)
    let cleaned = String(slug).trimmingCharacters(in: CharacterSet(charactersIn: "-."))
    if cleaned.count >= 3 {
      return cleaned.contains(".") ? cleaned : "memory.\(cleaned)"
    }
    return fallback
  }

  static func fromKnowledgeMemory(_ memory: KnowledgeMemoryDetail) -> WorkflowPromotionDraft {
    let trimmedText = memory.canonicalText.trimmingCharacters(in: .whitespacesAndNewlines)
    let firstLine =
      trimmedText
      .components(separatedBy: .newlines)
      .first?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let cleanTitle: String = {
      let cleaned = firstLine
        .replacingOccurrences(of: #"^#{1,6}\s*"#, with: "", options: .regularExpression)
        .replacingOccurrences(of: "**", with: "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      if cleaned.count > 64 {
        return String(cleaned.prefix(64)) + "…"
      }
      return cleaned.isEmpty ? memory.id : cleaned
    }()
    let slugSeed = memory.concepts.first ?? cleanTitle
    let shortSuffix = String(memory.id.suffix(6)).lowercased().filter { $0.isLetter || $0.isNumber }
    let fallbackId = "memory.workflow-\(shortSuffix.isEmpty ? "draft" : shortSuffix)"
    let wfId = slugify(slugSeed, fallback: fallbackId)
    let params =
      memory.concepts.isEmpty
      ? ""
      : memory.concepts.prefix(4).joined(separator: ", ")
    return WorkflowPromotionDraft(
      id: "promote-knowledge-\(memory.id)",
      sourceKind: .knowledgeMemory,
      workflowId: wfId,
      title: cleanTitle,
      description: trimmedText,
      scheduleCadence: "",
      parameterSummary: params,
      originMemoryId: memory.id,
      originRunId: nil,
      originBotId: nil,
      concepts: memory.concepts,
      allowedPaths: []
    )
  }

  static func fromWorkflowMemory(_ item: RuntimeBotWorkflowMemoryItem) -> WorkflowPromotionDraft {
    let mem = item.memory
    let baseTitle = mem.displayTitle
    let wfId: String = {
      if let existing = mem.workflowId?.trimmingCharacters(in: .whitespacesAndNewlines),
        !existing.isEmpty
      {
        return existing
      }
      let seed = mem.stage.map { "\(mem.botId).\($0)" } ?? mem.botId
      return slugify(seed, fallback: "memory.\(mem.memoryId)")
    }()
    let summary = mem.displaySummary ?? mem.checkpointSummaries.joined(separator: "\n")
    let paramHints = (mem.focusScopes + mem.allowedPaths).prefix(4).joined(separator: ", ")
    return WorkflowPromotionDraft(
      id: "promote-wfmem-\(mem.memoryId)",
      sourceKind: .workflowMemory,
      workflowId: wfId,
      title: baseTitle,
      description: summary,
      scheduleCadence: "",
      parameterSummary: paramHints,
      originMemoryId: mem.memoryId,
      originRunId: mem.lastRunId.isEmpty ? nil : mem.lastRunId,
      originBotId: mem.botId,
      concepts: mem.triggerKeywords,
      allowedPaths: mem.allowedPaths
    )
  }

  struct ScheduleSpec: Equatable, Sendable {
    let triggerType: String
    let everyMinutes: Int?
    let cronExpression: String?
  }

  /// Maps UI schedule preset values (`""`, `"hourly"`, `"daily 09:00"`,
  /// `"weekly mon 09:00"`) into structured `create_project_schedule` trigger specs.
  func resolvedScheduleSpec() -> ScheduleSpec? {
    switch scheduleCadence.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "hourly":
      return ScheduleSpec(triggerType: "interval", everyMinutes: 60, cronExpression: nil)
    case "daily 09:00", "daily":
      return ScheduleSpec(triggerType: "cron", everyMinutes: nil, cronExpression: "0 9 * * *")
    case "weekly mon 09:00", "weekly":
      return ScheduleSpec(triggerType: "cron", everyMinutes: nil, cronExpression: "0 9 * * 1")
    default:
      return nil
    }
  }

  /// Parses `parameterSummary` (comma, semicolon, or whitespace separated names)
  /// into valid `WorkflowInputContract` entries.
  func parseInputContract() -> [String: [String: Any]] {
    let separators = CharacterSet(charactersIn: ",;\n\t ")
    let rawTokens = parameterSummary
      .components(separatedBy: separators)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    var seen = Set<String>()
    var contract: [String: [String: Any]] = [:]
    for raw in rawTokens {
      let cleaned = Self.sanitizeWorkflowKey(raw, maxLength: 64)
      guard !cleaned.isEmpty, seen.insert(cleaned).inserted else { continue }
      contract[cleaned] = [
        "type": "string",
        "required": false,
        "title": raw,
      ]
      if contract.count >= 32 { break }
    }
    return contract
  }

  /// Produces manifest tags matching `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`
  /// while carrying sanitized `origin-memory.*` / `origin-run.*` lineage tags.
  func buildLineageTags() -> [String] {
    var tags = Set<String>()
    func addTag(_ prefix: String, _ raw: String?) {
      guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return }
      let maxSuffix = max(1, 63 - prefix.count - 1)
      let suffix = Self.sanitizeWorkflowKey(raw, maxLength: maxSuffix)
      guard !suffix.isEmpty else { return }
      tags.insert("\(prefix).\(suffix)")
    }
    addTag("origin-memory", originMemoryId)
    addTag("origin-run", originRunId)
    addTag("origin-bot", originBotId)
    tags.insert("promoted-from-memory")
    return Array(tags.prefix(32)).sorted()
  }

  /// Preserves exact un-truncated lineage identifiers inside `asset.resources`.
  func buildLineageResources() -> [String: String] {
    var resources: [String: String] = [:]
    if let originMemoryId, !originMemoryId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      resources["origin.memoryId"] = originMemoryId.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let originRunId, !originRunId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      resources["origin.runId"] = originRunId.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let originBotId, !originBotId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      resources["origin.botId"] = originBotId.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return resources
  }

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

  func buildBotPromotionPrompt() -> String {
    var lines: [String] = []
    lines.append(
      L10n.t(
        "workflow.promotion.botPromptHeader",
        title.trimmingCharacters(in: .whitespacesAndNewlines),
        workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
      )
    )
    if let originMemoryId, !originMemoryId.isEmpty {
      lines.append("- origin.memoryId: `\(originMemoryId)` (tag: `origin-memory:\(originMemoryId)`)")
    }
    if let originRunId, !originRunId.isEmpty {
      lines.append("- origin.runId: `\(originRunId)` (tag: `origin-run:\(originRunId)`)")
    }
    if let originBotId, !originBotId.isEmpty {
      lines.append("- botId: `\(originBotId)`")
    }
    let cleanParams = parameterSummary.trimmingCharacters(in: .whitespacesAndNewlines)
    if !cleanParams.isEmpty {
      lines.append("- inputContract / parameters: \(cleanParams)")
    }
    let cleanCadence = scheduleCadence.trimmingCharacters(in: .whitespacesAndNewlines)
    if !cleanCadence.isEmpty {
      lines.append("- schedule: \(cleanCadence)")
    }
    if !allowedPaths.isEmpty {
      lines.append("- allowedPaths: \(allowedPaths.joined(separator: ", "))")
    }
    if !concepts.isEmpty {
      lines.append("- concepts: \(concepts.prefix(8).joined(separator: ", "))")
    }
    let cleanDesc = description.trimmingCharacters(in: .whitespacesAndNewlines)
    if !cleanDesc.isEmpty {
      lines.append("")
      lines.append(cleanDesc)
    }
    return lines.joined(separator: "\n")
  }

  static func parseOriginLineage(
    entry: [String: Any],
    descriptor: [String: Any],
    packageMeta: [String: Any],
    tags: [String]
  ) -> (memoryId: String?, runId: String?) {
    let candidateDicts: [[String: Any]] = [
      descriptor["origin"] as? [String: Any],
      descriptor["metadata"] as? [String: Any],
      packageMeta["origin"] as? [String: Any],
      packageMeta["metadata"] as? [String: Any],
      entry["origin"] as? [String: Any],
      descriptor,
      entry,
    ].compactMap { $0 }

    func firstString(_ keys: [String]) -> String? {
      for dict in candidateDicts {
        for key in keys {
          if let val = dict[key] as? String {
            let trimmed = val.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
          }
        }
      }
      return nil
    }

    var memoryId = firstString(["originMemoryId", "memoryId", "sourceMemoryId"])
    var runId = firstString(["originRunId", "runId", "sourceRunId"])

    if memoryId == nil {
      for tag in tags {
        let trimmed = tag.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("origin-memory:") {
          let val = String(trimmed.dropFirst("origin-memory:".count))
            .trimmingCharacters(in: .whitespacesAndNewlines)
          if !val.isEmpty {
            memoryId = val
            break
          }
        }
      }
    }
    if runId == nil {
      for tag in tags {
        let trimmed = tag.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("origin-run:") {
          let val = String(trimmed.dropFirst("origin-run:".count))
            .trimmingCharacters(in: .whitespacesAndNewlines)
          if !val.isEmpty {
            runId = val
            break
          }
        }
      }
    }
    return (memoryId, runId)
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
