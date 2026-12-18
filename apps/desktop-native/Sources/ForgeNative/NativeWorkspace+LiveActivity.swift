import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
  nonisolated static func activityOutputPresentation(
    for event: AgentLiveActivityEvent
  ) -> (text: String, truncationLabel: String?)? {
    guard let output = event.output, !output.isEmpty else { return nil }
    let knownTruncated = event.outputTruncated == true
    let mayBeTruncatedAtLimit = event.outputTruncated != true && output.count == 2_000
    let truncationLabel =
      knownTruncated
      ? L10n.t("workspace.liveActivity.outputTruncated")
      : mayBeTruncatedAtLimit ? L10n.t("workspace.liveActivity.outputMayBeTruncated") : nil
    guard event.label == "run_command",
      let data = output.data(using: .utf8),
      let payload = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let result = payload["result"] as? [String: Any]
    else {
      return (output, truncationLabel)
    }

    var sections: [String] = []
    if let stdout = result["stdoutTail"] as? String, !stdout.isEmpty {
      sections.append("stdout\n\(stdout)")
    }
    if let stderr = result["stderrTail"] as? String, !stderr.isEmpty {
      sections.append("stderr\n\(stderr)")
    }
    if let status = result["status"] as? String, !status.isEmpty {
      sections.append("Process: \(status)")
    }
    if let exitCode = result["exitCode"] as? Int {
      sections.append("Exit code: \(exitCode)")
    }
    if result["timedOut"] as? Bool == true { sections.append("Timed out") }
    if result["cancelled"] as? Bool == true { sections.append("Cancelled") }
    guard !sections.isEmpty else { return (output, truncationLabel) }
    let combined = sections.joined(separator: "\n\n")
    let transformedTruncated = combined.count > 2_000
    let transformedMayBeTruncated = combined.count == 2_000
    let label =
      (knownTruncated || transformedTruncated)
      ? L10n.t("workspace.liveActivity.outputTruncated")
      : (mayBeTruncatedAtLimit || transformedMayBeTruncated)
        ? L10n.t("workspace.liveActivity.outputMayBeTruncated") : nil
    return (String(combined.prefix(2_000)), label)
  }

  nonisolated static func activityOutputText(for event: AgentLiveActivityEvent) -> String? {
    activityOutputPresentation(for: event)?.text
  }

  nonisolated static func activityOutputTruncationLabel(for event: AgentLiveActivityEvent)
    -> String?
  {
    activityOutputPresentation(for: event)?.truncationLabel
  }

  nonisolated static func activitySummary(
    events: [AgentLiveActivityEvent],
    reportedCount: Int?
  ) -> AgentActivitySummary {
    let toolEvents = events.filter { $0.phase == "tool" }
    let runningCount = toolEvents.filter { ["running", "output"].contains($0.status) }.count
    let issueCount = toolEvents.filter { ["failed", "unknown"].contains($0.status) }.count
    let slowestDurationMs = toolEvents.compactMap { event -> Double? in
      if let duration = event.durationMs, duration.isFinite, duration > 0 { return duration }
      guard let completedAt = event.completedAt else { return nil }
      return AgentLiveActivityEvent.elapsedMilliseconds(
        startedAt: event.startedAt,
        completedAt: completedAt
      )
    }.max()
    return AgentActivitySummary(
      totalCount: max(reportedCount ?? toolEvents.count, toolEvents.count),
      retainedCount: toolEvents.count,
      runningCount: runningCount,
      issueCount: issueCount,
      slowestDurationMs: slowestDurationMs
    )
  }

  nonisolated static func orderedActivityEvents(
    _ events: [AgentLiveActivityEvent]
  ) -> [AgentLiveActivityEvent] {
    events.enumerated().sorted { lhs, rhs in
      switch (lhs.element.eventSeq, rhs.element.eventSeq) {
      case (let left?, let right?):
        return left == right ? lhs.offset < rhs.offset : left < right
      case (.some, nil):
        return true
      case (nil, .some):
        return false
      case (nil, nil):
        return lhs.offset < rhs.offset
      }
    }.map(\.element)
  }

  nonisolated static func boundedActivityEvents(
    _ events: [AgentLiveActivityEvent],
    limit: Int = 40
  ) -> [AgentLiveActivityEvent] {
    let ordered = orderedActivityEvents(events)
    guard limit > 0, ordered.count > limit else { return ordered }
    let activeIDs = Set(
      ordered.filter {
        $0.phase == "tool" && ["running", "output"].contains($0.status)
      }.map(\.id))
    let completedLimit = max(0, limit - activeIDs.count)
    let retainedIDs = activeIDs.union(
      ordered.filter { !activeIDs.contains($0.id) }.suffix(completedLimit).map(\.id)
    )
    return ordered.filter { retainedIDs.contains($0.id) }
  }

  nonisolated static func toolActivityCountAfterProgress(
    previousCount: Int,
    existingEvents: [AgentLiveActivityEvent],
    payload: [String: Any]
  ) -> Int {
    let phase = payload["phase"] as? String ?? "running"
    guard phase == "started" || phase == "running" else { return previousCount }
    if let callId = (payload["toolCallId"] as? String).flatMap({ $0.isEmpty ? nil : $0 }) {
      let alreadyObserved = existingEvents.contains {
        $0.phase == "tool" && $0.toolCallId == callId
      }
      return alreadyObserved ? previousCount : previousCount + 1
    }
    return previousCount + 1
  }

  nonisolated static func apiActivityEvents(_ raw: Any?) -> [AgentLiveActivityEvent]? {
    guard let rows = raw as? [[String: Any]], !rows.isEmpty else { return nil }
    let now = ForgeISO8601.nowString()
    let events = rows.compactMap { row -> AgentLiveActivityEvent? in
      guard let name = row["name"] as? String else { return nil }
      let ok = row["ok"] as? Bool == true
      let receiptStatus = row["status"] as? String
      let status =
        ["running", "unknown"].contains(receiptStatus ?? "")
        ? (receiptStatus ?? "unknown") : (ok ? "completed" : "failed")
      let startedAt = row["startedAt"] as? String ?? now
      let completedAt =
        ["running", "output"].contains(status) ? nil : (row["completedAt"] as? String ?? now)
      let rawOutput = row["output"] as? String
      let toolCallId = (row["toolCallId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
      let eventSeq =
        (row["eventSeq"] as? NSNumber)?.intValue
        ?? (row["sequence"] as? NSNumber)?.intValue
      let durationMs =
        (row["durationMs"] as? NSNumber)?.doubleValue
        ?? (row["duration_ms"] as? NSNumber)?.doubleValue
        ?? completedAt.flatMap {
          row["startedAt"] == nil
            ? nil
            : AgentLiveActivityEvent.elapsedMilliseconds(startedAt: startedAt, completedAt: $0)
        }
      let serverDurationMs = (row["serverDurationMs"] as? NSNumber)?.doubleValue
      let canonicalDurationMs = (row["canonicalDurationMs"] as? NSNumber)?.doubleValue
      return AgentLiveActivityEvent(
        phase: "tool", label: name,
        detail: row["processId"] as? String ?? row["requestId"] as? String,
        status: status, startedAt: startedAt, completedAt: completedAt,
        toolCallId: toolCallId,
        eventId: toolCallId == nil ? UUID().uuidString : nil,
        eventSeq: eventSeq,
        output: rawOutput.map { String($0.prefix(2_000)) },
        outputTruncated: rawOutput.map { $0.count > 2_000 },
        durationMs: durationMs,
        serverDurationMs: serverDurationMs,
        canonicalDurationMs: canonicalDurationMs
      )
    }
    let bounded = boundedActivityEvents(events)
    return bounded.isEmpty ? nil : bounded
  }

  nonisolated static func apiToolProgressEvents(
    _ existing: [AgentLiveActivityEvent],
    payload: [String: Any],
    now: String
  ) -> [AgentLiveActivityEvent] {
    guard let name = payload["name"] as? String else { return existing }
    let transportPhase = payload["phase"] as? String ?? "running"
    let status = transportPhase == "started" ? "running" : transportPhase
    let activeStatuses = ["running", "output"]
    let toolCallId = (payload["toolCallId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    let eventSeq =
      (payload["eventSeq"] as? NSNumber)?.intValue
      ?? (payload["sequence"] as? NSNumber)?.intValue
    if let toolCallId,
      let previous = existing.last(where: { $0.phase == "tool" && $0.toolCallId == toolCallId }),
      let previousSeq = previous.eventSeq,
      eventSeq.map({ $0 > previousSeq }) != true
    {
      return orderedActivityEvents(boundedActivityEvents(existing))
    }
    let detail = payload["processId"] as? String ?? payload["requestId"] as? String
    let rawOutput = payload["output"] as? String
    let output = rawOutput.map { String($0.prefix(2_000)) }
    let outputTruncated = rawOutput.map { $0.count > 2_000 }
    let serverDurationMs = (payload["serverDurationMs"] as? NSNumber)?.doubleValue
    let canonicalDurationMs = (payload["canonicalDurationMs"] as? NSNumber)?.doubleValue
    var events = existing
    let activeMatches = events.indices.filter { index in
      let event = events[index]
      return event.phase == "tool" && activeStatuses.contains(event.status) && event.label == name
    }
    let matchingIndex: Int?
    if let toolCallId {
      matchingIndex = events.lastIndex { event in
        event.phase == "tool" && event.toolCallId == toolCallId
          && activeStatuses.contains(event.status)
      }
    } else if status == "running" {
      // A new start without a call ID is kept distinct from earlier calls
      // with the same tool name; only a unique active call can receive output.
      matchingIndex = nil
    } else {
      matchingIndex = activeMatches.count == 1 ? activeMatches.first : nil
    }
    if let matchingIndex {
      let started = events[matchingIndex]
      let completedAt = activeStatuses.contains(status) ? nil : now
      events[matchingIndex] = AgentLiveActivityEvent(
        phase: "tool", label: name,
        detail: detail ?? started.detail,
        status: status, startedAt: started.startedAt,
        completedAt: completedAt,
        toolCallId: toolCallId ?? started.toolCallId,
        eventId: started.eventId,
        eventSeq: eventSeq ?? started.eventSeq,
        output: output ?? started.output,
        outputTruncated: outputTruncated ?? started.outputTruncated,
        durationMs: completedAt.flatMap {
          started.durationMs
            ?? AgentLiveActivityEvent.elapsedMilliseconds(
              startedAt: started.startedAt, completedAt: $0)
        },
        serverDurationMs: serverDurationMs ?? started.serverDurationMs,
        canonicalDurationMs: canonicalDurationMs ?? started.canonicalDurationMs
      )
      return orderedActivityEvents(boundedActivityEvents(events))
    }
    if let toolCallId,
      events.contains(where: { $0.phase == "tool" && $0.toolCallId == toolCallId })
    {
      return orderedActivityEvents(boundedActivityEvents(events))
    }
    let ambiguous = toolCallId == nil && status != "running" && activeMatches.count > 1
    let eventStatus = ambiguous ? "unknown" : status
    let eventDetail = detail ?? (ambiguous ? L10n.t("workspace.liveActivity.ambiguousToolCalls") : nil)
    events.append(
      AgentLiveActivityEvent(
        phase: "tool", label: name,
        detail: eventDetail, status: eventStatus,
        startedAt: now, completedAt: activeStatuses.contains(eventStatus) ? nil : now,
        toolCallId: toolCallId,
        eventId: toolCallId == nil ? UUID().uuidString : nil,
        eventSeq: eventSeq,
        output: output, outputTruncated: outputTruncated,
        serverDurationMs: serverDurationMs,
        canonicalDurationMs: canonicalDurationMs
      ))
    return orderedActivityEvents(boundedActivityEvents(events))
  }

  nonisolated static func finalizeFailedToolEvents(
    _ events: [AgentLiveActivityEvent],
    now: String
  ) -> [AgentLiveActivityEvent] {
    boundedActivityEvents(
      events.map { event in
        guard event.status == "running" || event.status == "output" else { return event }
        return AgentLiveActivityEvent(
          phase: event.phase, label: event.label, detail: event.detail,
          status: "unknown", startedAt: event.startedAt, completedAt: now,
          toolCallId: event.toolCallId, eventId: event.eventId,
          eventSeq: event.eventSeq,
          output: event.output, outputTruncated: event.outputTruncated,
          durationMs: event.durationMs
            ?? AgentLiveActivityEvent.elapsedMilliseconds(
              startedAt: event.startedAt, completedAt: now),
          serverDurationMs: event.serverDurationMs,
          canonicalDurationMs: event.canonicalDurationMs
        )
      })
  }

  func applyApiModelProgress(_ payload: [String: Any], conversationId: String) {
    guard let session = executionRegistry.session(for: conversationId),
      let kind = payload["kind"] as? String
    else { return }
    let state = session.streamState
    var title = state.liveActivity?.lastActivity ?? L10n.t("workspace.liveActivity.requestingModel")
    var phase = state.liveActivity?.phase ?? "thinking"
    var events = state.liveActivity?.events ?? []
    var eventsChanged = false
    switch kind {
    case "round_start":
      let now = ForgeISO8601.nowString()
      // Earlier model text is process narration, not the next round's
      // final answer. Retain a bounded UI event before resetting preview.
      if let narration = Self.modelNarrativeEvent(state.streamedAnswer, now: now) {
        events.append(narration)
        eventsChanged = true
      }
      state.clearTransientText()
      phase = "waiting"
      title = L10n.t("feedback.live.awaitingModelResponse")
    case "text_delta":
      guard let delta = payload["delta"] as? String else { return }
      state.streamedAnswer = Self.appendBoundedPreview(
        state.streamedAnswer, delta: delta, limit: 32_000)
      phase = "responding"
      title = L10n.t("feedback.live.generatingReply")
      if state.liveActivity?.phase == phase && state.liveActivity?.lastActivity == title { return }
    case "reasoning_delta":
      guard let delta = payload["delta"] as? String else { return }
      state.streamedReasoning = Self.appendBoundedPreview(
        state.streamedReasoning, delta: delta, limit: 4_000)
      phase = "thinking"
      title = L10n.t("workspace.liveActivity.receivingReasoning")
      if state.liveActivity?.phase == phase && state.liveActivity?.lastActivity == title { return }
    case "round_timing":
      if let timing = AgentProviderTiming.progressLabel(payload) {
        title = timing
        if (payload["timeToFirstTokenMs"] as? NSNumber) != nil { phase = "responding" }
      }
    default: return
    }
    let now = ForgeISO8601.nowString()
    if eventsChanged {
      events = Self.boundedActivityEvents(events)
    }
    state.liveActivity = AgentLiveActivity(
      conversationId: conversationId, status: "running", phase: phase,
      toolActivityCount: state.liveActivity?.toolActivityCount ?? 0,
      lastActivity: title,
      startedAt: state.liveActivity?.startedAt ?? now, updatedAt: now,
      events: events
    )
  }

  nonisolated static func modelNarrativeEvent(
    _ text: String, now: String
  ) -> AgentLiveActivityEvent? {
    let summary = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !summary.isEmpty else { return nil }
    return AgentLiveActivityEvent(
      phase: "message", label: L10n.t("workspace.liveActivity.modelProcessNotes"),
      detail: String(summary.prefix(800)), status: "completed",
      startedAt: now, completedAt: now, toolCallId: nil,
      eventId: UUID().uuidString
    )
  }

  /// Maps transport state to user-facing progress without claiming hidden reasoning when the provider is only waiting.
  nonisolated static func agentActivityTitle(
    phase: String?,
    lastActivity: String?,
    hasStreamedAnswer: Bool,
    hasStreamedReasoning: Bool
  ) -> String {
    switch phase {
    case "starting":
      return lastActivity ?? L10n.t("feedback.live.connectingToModel")
    case "waiting":
      return L10n.t("feedback.live.awaitingModelResponse")
    case "thinking", "model":
      return hasStreamedReasoning ? L10n.t("workspace.liveActivity.receivingReasoning") : L10n.t("workspace.liveActivity.modelProcessing")
    case "tool":
      return L10n.t("workspace.liveActivity.runningTool")
    case "responding":
      return L10n.t("feedback.live.generatingReply")
    default:
      return hasStreamedAnswer ? L10n.t("feedback.live.generatingReply") : (lastActivity ?? L10n.t("feedback.live.waitingForModel"))
    }
  }

  nonisolated static func mergeActivityReceipts(
    _ events: [AgentLiveActivityEvent],
    receipts: [AgentLiveActivityEvent]
  ) -> [AgentLiveActivityEvent] {
    var unused = receipts
    var result: [AgentLiveActivityEvent] = []
    let uncorrelatedEventCounts = Dictionary(
      grouping: events.filter { $0.phase == "tool" && $0.toolCallId == nil },
      by: \.label
    ).mapValues(\.count)
    let uncorrelatedReceiptCounts = Dictionary(
      grouping: receipts.filter { $0.toolCallId == nil },
      by: \.label
    ).mapValues(\.count)

    for event in events {
      guard event.phase == "tool" else {
        result.append(event)
        continue
      }
      let index: Int?
      if let call = event.toolCallId {
        index = unused.firstIndex { $0.toolCallId == call }
      } else if uncorrelatedEventCounts[event.label] == 1
        && uncorrelatedReceiptCounts[event.label] == 1
      {
        index = unused.firstIndex { $0.toolCallId == nil && $0.label == event.label }
      } else {
        index = nil
      }
      if let index {
        let receipt = unused.remove(at: index)
        // Preserve the canonical Process handle discovered while streaming
        // when the terminal tool receipt contains only a request ID.
        let processId =
          event.label == "run_command"
            && event.detail.map(Self.isCanonicalProcessId) == true
            && receipt.detail.map(Self.isCanonicalProcessId) != true
          ? event.detail : nil
        let completedAt = receipt.completedAt ?? event.completedAt
        let durationMs =
          event.durationMs ?? receipt.durationMs
          ?? completedAt.flatMap {
            AgentLiveActivityEvent.elapsedMilliseconds(startedAt: event.startedAt, completedAt: $0)
          }
        result.append(
          AgentLiveActivityEvent(
            phase: receipt.phase, label: receipt.label,
            detail: processId ?? receipt.detail,
            status: receipt.status, startedAt: event.startedAt,
            completedAt: completedAt, toolCallId: receipt.toolCallId ?? event.toolCallId,
            eventId: event.eventId ?? receipt.eventId,
            eventSeq: event.eventSeq ?? receipt.eventSeq,
            output: event.output ?? receipt.output,
            outputTruncated: event.outputTruncated ?? receipt.outputTruncated,
            durationMs: durationMs,
            serverDurationMs: event.serverDurationMs ?? receipt.serverDurationMs,
            canonicalDurationMs: event.canonicalDurationMs ?? receipt.canonicalDurationMs
          ))
      } else {
        // Missing or ambiguous correlation is an unknown outcome, never
        // promote an advisory progress event into a success claim.
        result.append(
          AgentLiveActivityEvent(
            phase: event.phase, label: event.label, detail: event.detail,
            status: "unknown", startedAt: event.startedAt,
            completedAt: event.completedAt, toolCallId: event.toolCallId,
            eventId: event.eventId,
            eventSeq: event.eventSeq,
            output: event.output, outputTruncated: event.outputTruncated,
            durationMs: event.durationMs,
            serverDurationMs: event.serverDurationMs,
            canonicalDurationMs: event.canonicalDurationMs
          ))
      }
    }
    return orderedActivityEvents(boundedActivityEvents(result + unused))
  }

  nonisolated static func appendBoundedPreview(_ current: String, delta: String, limit: Int)
    -> String
  {
    guard current.count < limit else { return current }
    return current + String(delta.prefix(limit - current.count))
  }

  func applyApiToolProgress(_ payload: [String: Any], conversationId: String) {
    guard let session = executionRegistry.session(for: conversationId),
      let name = payload["name"] as? String
    else { return }
    let state = session.streamState
    let now = ForgeISO8601.nowString()
    let previousEvents = state.liveActivity?.events ?? []
    let toolActivityCount = Self.toolActivityCountAfterProgress(
      previousCount: state.liveActivity?.toolActivityCount ?? 0,
      existingEvents: previousEvents,
      payload: payload
    )
    let events = Self.apiToolProgressEvents(previousEvents, payload: payload, now: now)
    state.liveActivity = AgentLiveActivity(
      conversationId: conversationId,
      status: "running", phase: "tool",
      toolActivityCount: toolActivityCount,
      lastActivity: AgentLiveActivityEvent.displayTitle(for: name),
      startedAt: state.liveActivity?.startedAt ?? now,
      updatedAt: now,
      events: events
    )
  }

}
