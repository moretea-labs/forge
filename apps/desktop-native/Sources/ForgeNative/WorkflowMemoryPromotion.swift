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
