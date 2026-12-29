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
    case .all: return L10n.t("funnel.filter.all")
    case .inbox: return L10n.t("funnel.filter.inbox")
    case .ready: return L10n.t("funnel.filter.ready")
    case .awaitingVerification: return L10n.t("funnel.filter.verify")
    case .deferred: return L10n.t("funnel.filter.deferred")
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

/// Supported repository stage options matching `bot.control(set_repo_policy)` contract.
enum BotProjectStageOption: String, CaseIterable, Identifiable, Sendable {
  case build
  case harden
  case releaseConverge = "release_converge"
  case discovery
  case betaHardening = "beta_hardening"
  case maintenance

  var id: String { rawValue }

  var title: String {
    switch self {
    case .build: return L10n.t("stageGovernance.stage.build")
    case .harden: return L10n.t("stageGovernance.stage.harden")
    case .releaseConverge: return L10n.t("stageGovernance.stage.releaseConverge")
    case .discovery: return L10n.t("stageGovernance.stage.discovery")
    case .betaHardening: return L10n.t("stageGovernance.stage.betaHardening")
    case .maintenance: return L10n.t("stageGovernance.stage.maintenance")
    }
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
  let enforcementMode: String
  let activeCount: Int
  let wipCap: Int?
  let wipCapReachedFlag: Bool
  let inboxCount: Int?
  let readyCount: Int?
  let awaitingVerificationCount: Int?
  let acceptanceBlockerCount: Int?
  let doneRequirementCount: Int?
  let botDiscoveryOpenCount: Int
  let discoveryBacklogCap: Int?
  let discoveryBackpressureFlag: Bool
  let focusScopes: [String]
  let stageDirective: String?
  let nextAuditJourney: String?
  let journeyCoverage: [BotJourneyCoverageEntryModel]

  var isDiscoveryBackpressured: Bool {
    if discoveryBackpressureFlag { return true }
    guard let cap = discoveryBacklogCap, cap > 0 else { return false }
    return botDiscoveryOpenCount >= cap
  }

  var isWipAtCap: Bool {
    if wipCapReachedFlag { return true }
    guard let cap = wipCap, cap > 0 else { return false }
    return activeCount >= cap
  }

  var hasAttention: Bool {
    isWipAtCap || isDiscoveryBackpressured || (acceptanceBlockerCount ?? 0) > 0
  }

  var displayStage: String {
    guard let stage, !stage.isEmpty else { return "build" }
    if let option = BotProjectStageOption(rawValue: stage) {
      return option.title
    }
    return stage
  }

  var staleJourneyCount: Int {
    journeyCoverage.filter(\.isStale).count
  }

  static func parse(_ payload: [String: Any]) -> BotStagePolicySnapshot? {
    let data = payload["data"] as? [String: Any] ?? payload
    let policy = data["policy"] as? [String: Any] ?? [:]
    let stagePolicy =
      data["stagePolicy"] as? [String: Any]
      ?? data["stageStatus"] as? [String: Any]
      ?? [:]
    let stage = (policy["stage"] as? String) ?? (stagePolicy["stage"] as? String)
    let enforcementMode = (policy["enforcementMode"] as? String) ?? "advisory"
    let activeCount =
      (stagePolicy["activeRequirementCount"] as? Int)
      ?? (stagePolicy["activeCount"] as? Int)
      ?? (data["activeRequirementCount"] as? Int)
      ?? (data["activeCount"] as? Int)
      ?? 0
    let wipCap = (policy["wipCap"] as? Int) ?? (stagePolicy["wipCap"] as? Int)
    let wipCapReachedFlag = (stagePolicy["wipCapReached"] as? Bool) ?? false
    let inboxCount = stagePolicy["inboxCount"] as? Int
    let readyCount = stagePolicy["readyCount"] as? Int
    let awaitingVerificationCount = stagePolicy["awaitingVerificationCount"] as? Int
    let acceptanceBlockerCount = stagePolicy["acceptanceBlockerCount"] as? Int
    let doneRequirementCount = stagePolicy["doneRequirementCount"] as? Int
    let discoveryOpen =
      (stagePolicy["botDiscoveryOpenCount"] as? Int)
      ?? (data["botDiscoveryOpenCount"] as? Int)
      ?? 0
    let discoveryCap =
      (policy["discoveryBacklogCap"] as? Int)
      ?? (stagePolicy["discoveryBacklogCap"] as? Int)
    let discoveryBackpressureFlag = (stagePolicy["discoveryBackpressureActive"] as? Bool) ?? false
    let focusScopes =
      (policy["focusScopes"] as? [String])
      ?? (stagePolicy["focusScopes"] as? [String])
      ?? []
    let rawDirective =
      (policy["stageDirective"] as? String)
      ?? (stagePolicy["stageDirective"] as? String)
    let trimmedDirective = rawDirective?.trimmingCharacters(in: .whitespacesAndNewlines)
    let stageDirective = (trimmedDirective?.isEmpty == false) ? trimmedDirective : nil
    let nextAuditJourney = (stagePolicy["nextAuditJourney"] as? String)
    let coverage = BotJourneyCoverageEntryModel.parseList(
      policy["journeyCoverage"] ?? stagePolicy["journeyCoverage"]
    )
    return BotStagePolicySnapshot(
      stage: stage,
      enforcementMode: enforcementMode,
      activeCount: activeCount,
      wipCap: wipCap,
      wipCapReachedFlag: wipCapReachedFlag,
      inboxCount: inboxCount,
      readyCount: readyCount,
      awaitingVerificationCount: awaitingVerificationCount,
      acceptanceBlockerCount: acceptanceBlockerCount,
      doneRequirementCount: doneRequirementCount,
      botDiscoveryOpenCount: discoveryOpen,
      discoveryBacklogCap: discoveryCap,
      discoveryBackpressureFlag: discoveryBackpressureFlag,
      focusScopes: focusScopes,
      stageDirective: stageDirective,
      nextAuditJourney: nextAuditJourney,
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
        ForgeMetaBadge(text: L10n.t("funnel.filter.inbox"), tone: .caution, showDot: true)
          .help(L10n.t("funnel.badge.inboxHelp"))
      }
      if origin == "bot_discovery" {
        ForgeMetaBadge(text: L10n.t("funnel.badge.ai"), tone: .neutral)
          .help(L10n.t("funnel.badge.aiHelp"))
      } else if origin == "acceptance_blocker" {
        ForgeMetaBadge(text: L10n.t("funnel.badge.blocker"), tone: .caution)
          .help(L10n.t("funnel.badge.blockerHelp"))
      }
      if let tag = journeyTag?.trimmingCharacters(in: .whitespacesAndNewlines), !tag.isEmpty {
        ForgeMetaBadge(text: tag, tone: .neutral)
          .help(L10n.t("funnel.badge.journeyHelp", tag))
      }
      if verificationState == "awaiting_verification" {
        ForgeMetaBadge(text: L10n.t("funnel.filter.verify"), tone: .caution, showDot: true)
          .help(L10n.t("funnel.badge.awaitingVerifyHelp"))
      } else if verificationState == "verified" {
        ForgeMetaBadge(text: L10n.t("funnel.badge.verified"), tone: .positive, showDot: true)
          .help(L10n.t("funnel.badge.verifiedHelp"))
      }
      if RequirementFunnelFilter.isDeferred(deferredUntil) {
        let tip = [deferredUntil, deferReason]
          .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
          .filter { !$0.isEmpty }
          .joined(separator: " · ")
        ForgeMetaBadge(text: L10n.t("funnel.filter.deferred"), tone: .neutral)
          .help(
            tip.isEmpty
              ? L10n.t("funnel.badge.deferredHelp")
              : L10n.t("funnel.badge.deferredUntilHelp", tip)
          )
      }
    }
  }
}

/// Compact stage watermark + AI discovery backpressure + funnel counts + journey coverage map.
struct ProjectStageGovernanceSection: View {
  let snapshot: BotStagePolicySnapshot?
  var loading: Bool = false
  var updating: Bool = false
  var onSelectStage: ((BotProjectStageOption) -> Void)? = nil
  var onReconcile: (() -> Void)? = nil
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        if let snapshot {
          if let onSelectStage {
            ForgeFlatMenuTrigger(
              systemName: snapshot.hasAttention ? "exclamationmark.circle" : "circle.fill",
              helpText: L10n.t("stageGovernance.switchStageHelp"),
              title: snapshot.displayStage
            ) {
              ForEach(BotProjectStageOption.allCases) { option in
                Button {
                  onSelectStage(option)
                } label: {
                  if snapshot.stage == option.rawValue {
                    Label(option.title, systemImage: "checkmark")
                  } else {
                    Text(option.title)
                  }
                }
              }
            }
            .disabled(updating)
          } else {
            ForgeMetaBadge(text: snapshot.displayStage, tone: .neutral, showDot: true)
              .help(L10n.t("stageGovernance.stageHelp"))
          }
          if let wipCap = snapshot.wipCap {
            ForgeMetaBadge(
              text: "WIP \(snapshot.activeCount)/\(wipCap)",
              tone: snapshot.isWipAtCap ? .caution : .neutral
            )
            .help(L10n.t("stageGovernance.wipHelp"))
          }
          if let discCap = snapshot.discoveryBacklogCap {
            ForgeMetaBadge(
              text: "AI \(snapshot.botDiscoveryOpenCount)/\(discCap)",
              tone: snapshot.isDiscoveryBackpressured ? .caution : .positive,
              showDot: true
            )
            .help(L10n.t("stageGovernance.discoveryHelp"))
          }
        } else if loading {
          ProgressView().controlSize(.mini)
        }
        Spacer()
        if let onReconcile {
          Button(L10n.t("stageGovernance.reconcileButton")) { onReconcile() }
            .buttonStyle(.forgeGhost)
            .controlSize(.small)
            .disabled(loading || updating)
            .help(L10n.t("stageGovernance.reconcileHelp"))
        }
      }

      if let snapshot,
        snapshot.readyCount != nil || snapshot.inboxCount != nil
          || snapshot.awaitingVerificationCount != nil || snapshot.doneRequirementCount != nil
      {
        HStack(spacing: 5) {
          if let inbox = snapshot.inboxCount, inbox > 0 {
            ForgeMetaBadge(text: "\(L10n.t("funnel.filter.inbox")) \(inbox)", tone: .caution)
          }
          if let ready = snapshot.readyCount {
            ForgeMetaBadge(text: "\(L10n.t("funnel.filter.ready")) \(ready)", tone: .neutral)
          }
          if let verify = snapshot.awaitingVerificationCount, verify > 0 {
            ForgeMetaBadge(
              text: "\(L10n.t("funnel.filter.verify")) \(verify)",
              tone: .caution,
              showDot: true
            )
          }
          if let blockers = snapshot.acceptanceBlockerCount, blockers > 0 {
            ForgeMetaBadge(
              text: "\(L10n.t("funnel.badge.blocker")) \(blockers)",
              tone: .caution,
              showDot: true
            )
          }
          if let done = snapshot.doneRequirementCount {
            ForgeMetaBadge(text: "\(L10n.t("stageGovernance.doneCount")) \(done)", tone: .positive)
          }
          Spacer(minLength: 0)
        }
      }

      if let directive = snapshot?.stageDirective {
        Text(directive)
          .font(.system(size: 10.5))
          .foregroundStyle(theme.ink.tertiary.color)
          .lineLimit(2)
          .help(directive)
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
          Text(L10n.t("stageGovernance.noCoverage"))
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
              .help(coverageTooltip(entry, isNextAudit: snapshot.nextAuditJourney == entry.journey))
            }
          }
        }
      }
    }
  }

  private func coverageTooltip(_ entry: BotJourneyCoverageEntryModel, isNextAudit: Bool) -> String {
    var parts: [String] = [entry.journey]
    if let audited = entry.lastAuditedAt, !audited.isEmpty {
      parts.append(L10n.t("stageGovernance.coverageAudited", audited))
    } else {
      parts.append(L10n.t("stageGovernance.coverageNeverAudited"))
    }
    if let version = entry.lastDeliveredVersion, !version.isEmpty {
      parts.append("v\(version)")
    }
    if isNextAudit {
      parts.append(L10n.t("stageGovernance.coverageNextAudit"))
    }
    return parts.joined(separator: " · ")
  }
}
