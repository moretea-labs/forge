import Foundation

/// Structured summary of a single command or tool execution within an assistant turn.
struct TurnCommandOutputSummary: Identifiable, Equatable {
  let id: String
  let title: String
  let rawLabel: String
  let status: String
  let detail: String?
  let durationLabel: String?
  let output: String?
  let outputTruncated: Bool
  let processId: String?

  var hasInlineOutput: Bool {
    guard let output else { return false }
    return !output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var isFailure: Bool {
    status == "failed" || status == "cancelled"
  }

  var outputPreviewLines: [String] {
    guard let output else { return [] }
    return output
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .components(separatedBy: .newlines)
  }
}

/// Safe, transparent plan computed before executing a turn-level checkpoint rewind.
struct TurnRewindPlan: Equatable {
  let restorableCodePaths: [String]
  let untrackedTouchedPaths: [String]
  let headMismatch: Bool
  let stagedChangesPresent: Bool
  let browserRestoreURL: String?
  let canRewindConversation: Bool

  var hasCodeToRevert: Bool {
    !restorableCodePaths.isEmpty && !headMismatch && !stagedChangesPresent
  }

  var hasAnyAction: Bool {
    hasCodeToRevert || browserRestoreURL != nil || canRewindConversation
  }
}

/// Result returned after executing a turn-level checkpoint rewind.
struct TurnRewindResult: Equatable {
  let revertedCodePaths: [String]
  let failedCodePaths: [String]
  let browserRestored: Bool
  let conversationRewound: Bool
  let errorMessage: String?

  var succeeded: Bool {
    failedCodePaths.isEmpty && errorMessage == nil
  }
}

/// Durable pre/post-turn snapshot enabling dialogue/code/browser checkpoint rewind
/// and per-turn impact scope inspection.
struct TurnCheckpointSnapshot: Codable, Equatable {
  let turnId: String
  let capturedAt: Date
  var repoId: String?
  var checkoutId: String?
  var gitBranch: String?
  var gitHead: String?
  /// Tracked + untracked paths that were already dirty BEFORE this turn started.
  var preTurnChangedPaths: [String]
  /// Tracked + untracked paths dirty AFTER this turn finished.
  var postTurnChangedPaths: [String]?
  /// Exact files newly modified or referenced as edited during this turn.
  var touchedPaths: [String]
  /// Active browser tab state captured at turn start for linked rewind.
  var browserTabId: String?
  var browserURL: String?
  var browserTitle: String?
  /// Timestamp recorded when the user safely rewound to this checkpoint.
  var rewoundAt: Date?

  private static let commandToolLabels: Set<String> = [
    "execute_command",
    "run_command",
    "run_check",
    "ios.xcode_test",
    "repository_safe_patch_apply",
    "apply_patch",
    "repository_direct_edit",
    "repository_git_commit",
    "git_commit",
    "git_commit_paths",
    "plugin_action_execute",
    "computer",
  ]

  private static let editToolLabels: Set<String> = [
    "repository_safe_patch_apply",
    "apply_patch",
    "repository_direct_edit",
  ]

  /// Computes deterministic newly-touched file paths for a single turn without blaming
  /// pre-existing dirty files that were already modified before the turn started.
  static func computeTouchedPaths(
    preTurn: [String],
    postTurn: [String],
    activityEvents: [AgentLiveActivityEvent]
  ) -> [String] {
    let preSet = Set(preTurn.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
    var touched = Set(
      postTurn
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty && !preSet.contains($0) }
    )
    for event in activityEvents {
      guard editToolLabels.contains(event.label),
            let detail = event.detail?.trimmingCharacters(in: .whitespacesAndNewlines),
            !detail.isEmpty,
            !detail.hasPrefix("proc_"),
            !detail.hasPrefix("mcp-call:"),
            !detail.hasPrefix("forge-desktop-api-"),
            !detail.contains(" ")
      else { continue }
      touched.insert(detail)
    }
    return touched.sorted()
  }

  /// Extracts command & terminal output summaries from a turn's activity events.
  static func commandOutputSummaries(from events: [AgentLiveActivityEvent]) -> [TurnCommandOutputSummary] {
    var summaries: [TurnCommandOutputSummary] = []
    for event in events {
      let hasOutput = !(event.output?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
      let hasProcess = event.runtimeProcessId != nil
      let isCommandTool = commandToolLabels.contains(event.label)
      guard hasOutput || hasProcess || isCommandTool else { continue }
      summaries.append(
        TurnCommandOutputSummary(
          id: event.id,
          title: event.displayTitle,
          rawLabel: event.label,
          status: event.status,
          detail: event.detail,
          durationLabel: event.durationLabel,
          output: event.output,
          outputTruncated: event.outputTruncated == true,
          processId: event.runtimeProcessId
        )
      )
    }
    return summaries
  }

  /// Computes a safe rewind plan against the live workspace diff and browser state.
  static func rewindPlan(
    for checkpoint: TurnCheckpointSnapshot,
    currentDiff: AgentGitDiff?,
    currentBrowserURL: String?,
    canRewindConversation: Bool = true
  ) -> TurnRewindPlan {
    var restorableCodePaths: [String] = []
    var untrackedTouchedPaths: [String] = []
    var headMismatch = false
    var stagedChangesPresent = false

    if let diff = currentDiff,
       let cpRepo = checkpoint.repoId,
       let cpCheckout = checkpoint.checkoutId,
       diff.repoId == cpRepo,
       diff.checkoutId == cpCheckout
    {
      if let cpHead = checkpoint.gitHead, !cpHead.isEmpty, !diff.head.isEmpty, cpHead != diff.head {
        headMismatch = true
      }
      if diff.staged {
        stagedChangesPresent = true
      }
      if !headMismatch && !stagedChangesPresent {
        let trackedSet = Set(diff.nameOnly)
        let untrackedSet = Set(diff.untrackedFiles)
        let candidatePaths = checkpoint.touchedPaths
        restorableCodePaths = candidatePaths.filter { trackedSet.contains($0) }.sorted()
        untrackedTouchedPaths = candidatePaths.filter { untrackedSet.contains($0) }.sorted()
      }
    }

    let browserRestoreURL: String? = {
      guard let saved = checkpoint.browserURL?.trimmingCharacters(in: .whitespacesAndNewlines),
            !saved.isEmpty,
            saved != "about:blank"
      else { return nil }
      let current = currentBrowserURL?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return saved != current ? saved : nil
    }()

    return TurnRewindPlan(
      restorableCodePaths: restorableCodePaths,
      untrackedTouchedPaths: untrackedTouchedPaths,
      headMismatch: headMismatch,
      stagedChangesPresent: stagedChangesPresent,
      browserRestoreURL: browserRestoreURL,
      canRewindConversation: canRewindConversation
    )
  }

  /// Preserves conversation history and the checkpoint card when any requested code revert fails,
  /// so the user retains visibility and can retry restoring the failed files.
  static func shouldRewindConversation(requested: Bool, failedCodePaths: [String]) -> Bool {
    requested && failedCodePaths.isEmpty
  }

  /// Marks a checkpoint as rewound only when at least one revert/restore action succeeded with no failures.
  static func shouldMarkRewound(
    revertedCodePaths: [String],
    failedCodePaths: [String],
    browserRestored: Bool
  ) -> Bool {
    failedCodePaths.isEmpty && (!revertedCodePaths.isEmpty || browserRestored)
  }
}
