import Foundation

/// Persistent user steering note attached to an active `bot.control` session run.
struct BotSteeringNote: Identifiable, Equatable, Sendable {
  let noteId: String
  let text: String
  let source: String
  let createdAt: String
  let acknowledgedAt: String?

  var id: String { noteId }
  var isAcknowledged: Bool {
    guard let acknowledgedAt else { return false }
    return !acknowledgedAt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
}

/// Pure parsers for `bot.control(session_steer)` and `bot.control(get_run)` steering note payloads.
enum RuntimeBotSteeringNoteIO {
  static func parseNote(fromDictionary raw: [String: Any]) -> BotSteeringNote? {
    let noteId = ((raw["noteId"] as? String) ?? (raw["note_id"] as? String))?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let text = (raw["text"] as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !noteId.isEmpty, !text.isEmpty else { return nil }
    let source = ((raw["source"] as? String) ?? "user")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let createdAt = ((raw["createdAt"] as? String) ?? (raw["created_at"] as? String) ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let ackRaw = ((raw["acknowledgedAt"] as? String) ?? (raw["acknowledged_at"] as? String))?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let acknowledgedAt = (ackRaw?.isEmpty == false) ? ackRaw : nil
    return BotSteeringNote(
      noteId: noteId,
      text: text,
      source: source.isEmpty ? "user" : source,
      createdAt: createdAt,
      acknowledgedAt: acknowledgedAt
    )
  }

  static func parseNote(fromSteerResponse response: [String: Any]) -> BotSteeringNote? {
    if let direct = response["steeringNote"] as? [String: Any],
      let parsed = parseNote(fromDictionary: direct)
    {
      return parsed
    }
    if let data = response["data"] as? [String: Any],
      let nested = data["steeringNote"] as? [String: Any],
      let parsed = parseNote(fromDictionary: nested)
    {
      return parsed
    }
    return nil
  }

  static func parseNotes(fromRunResponse response: [String: Any]) -> [BotSteeringNote] {
    let runDict: [String: Any]? = {
      if let direct = response["run"] as? [String: Any] { return direct }
      if let data = response["data"] as? [String: Any], let nested = data["run"] as? [String: Any] {
        return nested
      }
      return response
    }()
    guard let rawNotes = runDict?["steeringNotes"] as? [[String: Any]] else { return [] }
    return rawNotes.compactMap(parseNote(fromDictionary:))
  }
}

enum RuntimeBotSteeringError: LocalizedError, Equatable {
  case emptyRunId
  case emptyText
  case malformedReceipt

  var errorDescription: String? {
    switch self {
    case .emptyRunId:
      return L10n.t("activityCorner.steer.errorMissingRun")
    case .emptyText:
      return L10n.t("activityCorner.steer.errorEmpty")
    case .malformedReceipt:
      return L10n.t("activityCorner.steer.errorInvalidReceipt")
    }
  }
}

extension RuntimeBotControlStore {
  func fetchSteeringNotesThrowing(runId: String) async throws -> [BotSteeringNote] {
    let cleanRunId = runId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanRunId.isEmpty else { return [] }
    let response = try await transport("get_run", ["run_id": cleanRunId])
    return RuntimeBotSteeringNoteIO.parseNotes(fromRunResponse: response)
  }

  func fetchSteeringNotes(runId: String) async -> [BotSteeringNote] {
    (try? await fetchSteeringNotesThrowing(runId: runId)) ?? []
  }

  func sendSteeringNote(runId: String, text: String) async throws -> BotSteeringNote {
    let cleanRunId = runId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanRunId.isEmpty else { throw RuntimeBotSteeringError.emptyRunId }
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { throw RuntimeBotSteeringError.emptyText }
    let response = try await transport(
      "session_steer",
      [
        "run_id": cleanRunId,
        "text": trimmed,
        "source": "user",
      ]
    )
    guard let note = RuntimeBotSteeringNoteIO.parseNote(fromSteerResponse: response) else {
      throw RuntimeBotSteeringError.malformedReceipt
    }
    return note
  }
}
