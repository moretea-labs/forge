import SwiftUI

/// Governance funnel slice filter for RequirementsWorkspaceView.
enum RequirementFunnelFilter: String, CaseIterable, Identifiable, Sendable {
  case all
  case inbox
  case ready
  case awaitingVerification = "awaiting_verification"
  case deferred

  var id: String { rawValue }

  var title: String {
    switch self {
    case .all: return "All"
    case .inbox: return "Inbox"
    case .ready: return "Ready"
    case .awaitingVerification: return "Verify"
    case .deferred: return "Deferred"
    }
  }

  func matches(_ record: ForgeRecord, now: Date = Date()) -> Bool {
    switch self {
    case .all:
      return true
    case .inbox:
      return (record.triageStage ?? "ready") == "inbox"
    case .ready:
      return (record.triageStage ?? "ready") != "inbox"
    case .awaitingVerification:
      return record.verificationState == "awaiting_verification"
    case .deferred:
      return Self.isDeferred(record.deferredUntil, now: now)
    }
  }

  static func isDeferred(_ rawISO: String?, now: Date = Date()) -> Bool {
    guard let raw = rawISO?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
      return false
    }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let parsed = formatter.date(from: raw) {
      return parsed > now
    }
    formatter.formatOptions = [.withInternetDateTime]
    if let parsed = formatter.date(from: raw) {
      return parsed > now
    }
    return true
  }
}

/// Authoritative journey coverage entry projected from BotRepoPolicy.journeyCoverage.
struct BotJourneyCoverageEntryModel: Identifiable, Equatable, Sendable {
  let journey: String
  let label: String?
  let lastAuditedAt: String?
  let lastDeliveredVersion: String?

  var id: String { journey }

  var displayName: String {
    let trimmed = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return trimmed.isEmpty ? journey : trimmed
  }

  var isStale: Bool {
    guard let raw = lastAuditedAt?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty
    else { return true }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let date = formatter.date(from: raw) ?? {
      formatter.formatOptions = [.withInternetDateTime]
      return formatter.date(from: raw)
    }()
    guard let date else { return true }
    return Date().timeIntervalSince(date) > 7 * 24 * 3600
  }

  static func parseList(_ raw: Any?) -> [BotJourneyCoverageEntryModel] {
    guard let rows = raw as? [[String: Any]] else { return [] }
    return rows.compactMap { row in
      guard let journey = row["journey"] as? String, !journey.isEmpty else { return nil }
      return BotJourneyCoverageEntryModel(
        journey: journey,
        label: row["label"] as? String,
        lastAuditedAt: row["lastAuditedAt"] as? String,
        lastDeliveredVersion: row["lastDeliveredVersion"] as? String
      )
    }
  }
}

/// Authoritative project stage & backpressure snapshot from bot.control(get_repo_policy).
/// Distinct from local UserDefaults ProjectAutopilotPolicyStore model/budget overrides.
struct BotStagePolicySnapshot: Equatable, Sendable {
  let stage: String?
  let activeCount: Int
  let wipCap: Int?
  let botDiscoveryOpenCount: Int
  let discoveryBacklogCap: Int?
  let focusScopes: [String]
  let journeyCoverage: [BotJourneyCoverageEntryModel]

  var isDiscoveryBackpressured: Bool {
    guard let cap = discoveryBacklogCap, cap > 0 else { return false }
    return botDiscoveryOpenCount >= cap
  }

  var isWipAtCap: Bool {
    guard let cap = wipCap, cap > 0 else { return false }
    return activeCount >= cap
  }

  var displayStage: String {
    guard let stage, !stage.isEmpty else { return "build" }
    return stage
  }

  static func parse(_ payload: [String: Any]) -> BotStagePolicySnapshot? {
    let data = payload["data"] as? [String: Any] ?? payload
    let policy = data["policy"] as? [String: Any] ?? [:]
    let stagePolicy = data["stagePolicy"] as? [String: Any] ?? data["stageStatus"] as? [String: Any] ?? [:]
    let stage = (policy["stage"] as? String) ?? (stagePolicy["stage"] as? String)
    let activeCount = (stagePolicy["activeCount"] as? Int) ?? (data["activeCount"] as? Int) ?? 0
    let wipCap = (policy["wipCap"] as? Int) ?? (stagePolicy["wipCap"] as? Int)
    let discoveryOpen =
      (stagePolicy["botDiscoveryOpenCount"] as? Int)
      ?? (data["botDiscoveryOpenCount"] as? Int)
      ?? 0
    let discoveryCap =
      (policy["discoveryBacklogCap"] as? Int)
      ?? (stagePolicy["discoveryBacklogCap"] as? Int)
    let focusScopes =
      (policy["focusScopes"] as? [String])
      ?? (stagePolicy["focusScopes"] as? [String])
      ?? []
    let coverage = BotJourneyCoverageEntryModel.parseList(
      policy["journeyCoverage"] ?? stagePolicy["journeyCoverage"]
    )
    return BotStagePolicySnapshot(
      stage: stage,
      activeCount: activeCount,
      wipCap: wipCap,
      botDiscoveryOpenCount: discoveryOpen,
      discoveryBacklogCap: discoveryCap,
      focusScopes: focusScopes,
      journeyCoverage: coverage
    )
  }
}

/// Compact, de-SaaS-ified funnel metadata badges for board cards and detail headers.
struct RequirementFunnelBadges: View {
  let origin: String?
  let triageStage: String?
  let journeyTag: String?
  let verificationState: String?
  let deferredUntil: String?
  var deferReason: String? = nil

  var body: some View {
    HStack(spacing: 4) {
      if triageStage == "inbox" {
        ForgeMetaBadge(text: "Inbox", tone: .caution, showDot: true)
          .help("Awaiting triage before entering Ready queue")
      }
      if origin == "bot_discovery" {
        ForgeMetaBadge(text: "AI", tone: .neutral)
          .help("Discovered autonomously by Bot")
      } else if origin == "acceptance_blocker" {
        ForgeMetaBadge(text: "Blocker", tone: .caution)
          .help("Independent acceptance blocker")
      }
      if let tag = journeyTag?.trimmingCharacters(in: .whitespacesAndNewlines), !tag.isEmpty {
        ForgeMetaBadge(text: tag, tone: .neutral)
          .help("Journey cluster: \(tag)")
      }
      if verificationState == "awaiting_verification" {
        ForgeMetaBadge(text: "Verify", tone: .caution, showDot: true)
          .help("Implementation merged; awaiting independent verification")
      } else if verificationState == "verified" {
        ForgeMetaBadge(text: "Verified", tone: .positive, showDot: true)
          .help("Independently verified")
      }
      if RequirementFunnelFilter.isDeferred(deferredUntil) {
        let tip = [deferredUntil, deferReason]
          .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
          .filter { !$0.isEmpty }
          .joined(separator: " · ")
        ForgeMetaBadge(text: "Deferred", tone: .neutral)
          .help(tip.isEmpty ? "Temporarily deferred" : "Deferred until \(tip)")
      }
    }
  }
}

/// Compact stage watermark + AI discovery backpressure + journey coverage map.
struct ProjectStageGovernanceSection: View {
  let snapshot: BotStagePolicySnapshot?
  var loading: Bool = false
  var onTriggerAudit: (() -> Void)? = nil
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        if let snapshot {
          ForgeMetaBadge(text: snapshot.displayStage, tone: .neutral, showDot: true)
            .help("Authoritative BotRepoPolicy stage")
          if let wipCap = snapshot.wipCap {
            ForgeMetaBadge(
              text: "WIP \(snapshot.activeCount)/\(wipCap)",
              tone: snapshot.isWipAtCap ? .caution : .neutral
            )
            .help("Active items vs WIP cap")
          }
          if let discCap = snapshot.discoveryBacklogCap {
            ForgeMetaBadge(
              text: "AI \(snapshot.botDiscoveryOpenCount)/\(discCap)",
              tone: snapshot.isDiscoveryBackpressured ? .caution : .positive,
              showDot: true
            )
            .help("Open AI-discovered items vs discovery backlog cap")
          }
        } else if loading {
          ProgressView().controlSize(.mini)
        }
        Spacer()
        if let onTriggerAudit {
          Button("Audit") { onTriggerAudit() }
            .buttonStyle(.forgeGhost)
            .controlSize(.small)
            .help("Trigger readonly journey coverage audit")
        }
      }

      if let snapshot, !snapshot.focusScopes.isEmpty {
        HStack(spacing: 4) {
          ForEach(snapshot.focusScopes.prefix(6), id: \.self) { scope in
            ForgeMetaBadge(text: scope, tone: .neutral)
          }
        }
      }

      if let snapshot {
        if snapshot.journeyCoverage.isEmpty {
          Text("No journey coverage configured")
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
        } else {
          LazyVGrid(
            columns: [GridItem(.adaptive(minimum: 96, maximum: 180), spacing: 6)],
            alignment: .leading,
            spacing: 6
          ) {
            ForEach(snapshot.journeyCoverage) { entry in
              ForgeMetaBadge(
                text: entry.displayName,
                tone: entry.isStale ? .caution : .positive,
                showDot: true
              )
              .help(coverageTooltip(entry))
            }
          }
        }
      }
    }
  }

  private func coverageTooltip(_ entry: BotJourneyCoverageEntryModel) -> String {
    var parts: [String] = [entry.journey]
    if let audited = entry.lastAuditedAt, !audited.isEmpty {
      parts.append("audited \(audited)")
    } else {
      parts.append("never audited")
    }
    if let version = entry.lastDeliveredVersion, !version.isEmpty {
      parts.append("v\(version)")
    }
    return parts.joined(separator: " · ")
  }
}
