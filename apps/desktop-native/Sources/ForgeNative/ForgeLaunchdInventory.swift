import Foundation

struct LaunchdCalendarInterval: Equatable, Sendable {
  let month: Int?
  let day: Int?
  let weekday: Int?
  let hour: Int?
  let minute: Int?

  init(
    month: Int? = nil,
    day: Int? = nil,
    weekday: Int? = nil,
    hour: Int? = nil,
    minute: Int? = nil
  ) {
    self.month = month
    self.day = day
    self.weekday = weekday
    self.hour = hour
    self.minute = minute
  }
}

/// Read-only projection of host macOS LaunchAgent services related to Forge.
/// Mirrors the ownership boundary in `src/runtime/platform/service-inventory.ts`
/// without introducing any writable second scheduler or lifecycle authority.
struct PersistentAutomationServiceMetadata: Equatable, Sendable {
  let startIntervalSeconds: Int?
  let keepAlive: Bool
  let runAtLoad: Bool
  let standardOutPath: String?
  let standardErrorPath: String?
  let workingDirectory: String?
  let lastLogModifiedAt: String?
  let calendarIntervals: [LaunchdCalendarInterval]
  let programCommand: String?
  let nextEligibleTriggerAt: String?

  init(
    startIntervalSeconds: Int?,
    keepAlive: Bool,
    runAtLoad: Bool,
    standardOutPath: String?,
    standardErrorPath: String?,
    workingDirectory: String?,
    lastLogModifiedAt: String?,
    calendarIntervals: [LaunchdCalendarInterval] = [],
    programCommand: String? = nil,
    nextEligibleTriggerAt: String? = nil
  ) {
    self.startIntervalSeconds = startIntervalSeconds
    self.keepAlive = keepAlive
    self.runAtLoad = runAtLoad
    self.standardOutPath = standardOutPath
    self.standardErrorPath = standardErrorPath
    self.workingDirectory = workingDirectory
    self.lastLogModifiedAt = lastLogModifiedAt
    self.calendarIntervals = calendarIntervals
    self.programCommand = programCommand
    self.nextEligibleTriggerAt = nextEligibleTriggerAt
  }

  static let empty = PersistentAutomationServiceMetadata(
    startIntervalSeconds: nil,
    keepAlive: false,
    runAtLoad: false,
    standardOutPath: nil,
    standardErrorPath: nil,
    workingDirectory: nil,
    lastLogModifiedAt: nil
  )

  var hasLogPath: Bool {
    (standardOutPath?.isEmpty == false) || (standardErrorPath?.isEmpty == false)
  }
}

struct PersistentAutomationService: Identifiable, Equatable, Sendable {
  enum Owner: String, Sendable {
    case forgeCore = "forge-core"
    case provider
    case external
  }

  enum InventoryState: String, Sendable {
    case current
    case retired
    case providerOwned = "provider-owned"
    case auxiliary
  }

  enum RuntimeState: Equatable, Sendable {
    case running(pid: Int)
    case loaded(lastExitStatus: Int?)
    case idle
    case unknown
  }

  var id: String { label }
  let label: String
  let owner: Owner
  let inventoryState: InventoryState
  let runtimeState: RuntimeState
  let observedAt: String
  let plistFileName: String
  let plistURL: URL?
  let metadata: PersistentAutomationServiceMetadata

  var isRunning: Bool {
    if case .running = runtimeState { return true }
    return false
  }
}

struct PersistentAutomationServiceSnapshot: Equatable, Sendable {
  enum Status: String, Sendable {
    case fresh
    case stale
    case unknown
  }

  let services: [PersistentAutomationService]
  let observedAt: String
  let status: Status
  let diagnosticDetail: String?

  static let empty = PersistentAutomationServiceSnapshot(
    services: [],
    observedAt: "",
    status: .unknown,
    diagnosticDetail: nil
  )
}

enum LaunchdLogTailResult: Equatable, Sendable {
  case loaded(text: String, modifiedAt: String?, truncated: Bool)
  case empty(modifiedAt: String?)
  case missing
  case unreadable(detail: String)
}

enum ForgeLaunchdInventory {
  /// Exact retired Forge core labels aligned with `src/runtime/platform/service-inventory.ts`.
  static let retiredCoreLabels: Set<String> = [
    "com.moretea.forge.runtime",
    "com.moretea.forge.mcp-gateway",
    "com.moretea.forge-bootstrap-supervisor",
    "com.moretea.forge-evolution-supervisor",
    "com.moretea.forge-recovery-gateway",
    "com.moretea.forge-recovery-watchdog",
  ]

  /// Exact provider-owned labels outside Forge core lifecycle authority.
  static let providerOwnedLabels: Set<String> = [
    "com.moretea.forge.desktop-operator",
    "com.moretea.desktop-operator",
  ]

  /// Returns true only for active `.plist` entries that reference Forge.
  /// Backup/disabled files (e.g. `.plist.disabled-*`, `.plist.bak-*`) are excluded.
  static func isRelevantActivePlist(_ fileName: String) -> Bool {
    guard fileName.hasSuffix(".plist") else { return false }
    return fileName.localizedCaseInsensitiveContains("forge")
  }

  /// Classifies a LaunchAgent label against the canonical ownership boundary.
  static func classify(label: String) -> (
    owner: PersistentAutomationService.Owner,
    inventoryState: PersistentAutomationService.InventoryState
  ) {
    if providerOwnedLabels.contains(label) {
      return (.provider, .providerOwned)
    }
    if retiredCoreLabels.contains(label) {
      return (.forgeCore, .retired)
    }
    if label == "com.moretea.forge-recovery"
      || label.hasPrefix("com.moretea.forge.runtime.")
      || label.hasPrefix("com.moretea.forge.mcp-gateway.")
    {
      return (.forgeCore, .current)
    }
    return (.external, .auxiliary)
  }

  /// Parses `launchctl list` tabular output (`PID\tStatus\tLabel`).
  static func parseLaunchctlList(_ stdout: String) -> [String: (pid: Int?, lastExitStatus: Int?)] {
    var result: [String: (pid: Int?, lastExitStatus: Int?)] = [:]
    for rawLine in stdout.split(whereSeparator: \.isNewline) {
      let line = rawLine.trimmingCharacters(in: .whitespaces)
      if line.isEmpty || line.hasPrefix("PID") { continue }
      let parts = line.split(whereSeparator: { $0 == "\t" || $0 == " " })
        .map(String.init)
      guard parts.count >= 3 else { continue }
      let pid = Int(parts[0])
      let status = Int(parts[1])
      let label = parts[2...].joined(separator: " ")
      if !label.isEmpty {
        result[label] = (pid: pid, lastExitStatus: status)
      }
    }
    return result
  }

  /// Redacts likely token/secret assignments and Bearer headers before exposing diagnostics/logs in UI.
  static func redactSensitiveText(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    var output = trimmed
    let patterns: [(pattern: String, template: String)] = [
      ("(?i)(Bearer)\\s+[A-Za-z0-9._~+/=-]{8,}", "$1 [REDACTED]"),
      ("(?i)(authorization)\\s*[:=]\\s*(?!Bearer\\s+\\[REDACTED\\])[^\\s,;]+", "$1=[REDACTED]"),
      ("(?i)(token|secret|password|api[_-]?key|cookie)\\s*[:=]\\s*[^\\s,;]+", "$1=[REDACTED]"),
    ]
    for entry in patterns {
      if let regex = try? NSRegularExpression(pattern: entry.pattern) {
        let range = NSRange(output.startIndex..<output.endIndex, in: output)
        output = regex.stringByReplacingMatches(in: output, options: [], range: range, withTemplate: entry.template)
      }
    }
    return output
  }

  /// Formats a human-readable cadence summary from plist trigger metadata.
  static func cadenceSummary(for metadata: PersistentAutomationServiceMetadata) -> String {
    if let seconds = metadata.startIntervalSeconds, seconds > 0 {
      if seconds % 3600 == 0 {
        return "Every \(seconds / 3600)h"
      }
      if seconds % 60 == 0 {
        return "Every \(seconds / 60)m"
      }
      return "Every \(seconds)s"
    }
    if !metadata.calendarIntervals.isEmpty {
      if metadata.calendarIntervals.count > 1 {
        return "Calendar (\(metadata.calendarIntervals.count))"
      }
      let entry = metadata.calendarIntervals[0]
      let hhmm: String? = {
        guard let hour = entry.hour else { return nil }
        let minute = entry.minute ?? 0
        return String(format: "%02d:%02d", hour, minute)
      }()
      if let weekday = entry.weekday {
        let names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
        let dayName = names[max(0, min(6, weekday % 7))]
        if let hhmm {
          return "Weekly \(dayName) \(hhmm)"
        }
        return "Weekly \(dayName)"
      }
      if let hhmm {
        return "Daily \(hhmm)"
      }
      if let minute = entry.minute {
        return String(format: "Hourly :%02d", minute)
      }
      return "Calendar"
    }
    if metadata.keepAlive {
      return "KeepAlive"
    }
    if metadata.runAtLoad {
      return "RunAtLoad"
    }
    return "On demand"
  }

  /// Estimates the next eligible trigger timestamp when determinable from plist cadence.
  static func computeNextEligibleTrigger(
    startIntervalSeconds: Int?,
    calendarIntervals: [LaunchdCalendarInterval],
    lastLogModifiedDate: Date?,
    now: Date = Date(),
    calendar: Calendar = .current
  ) -> String? {
    if let seconds = startIntervalSeconds, seconds > 0, let lastLog = lastLogModifiedDate {
      let candidate = lastLog.addingTimeInterval(TimeInterval(seconds))
      if candidate > now {
        return isoFormatter.string(from: candidate)
      }
    }
    if !calendarIntervals.isEmpty {
      let candidates: [Date] = calendarIntervals.compactMap { entry in
        var comps = DateComponents()
        if let month = entry.month { comps.month = month }
        if let day = entry.day { comps.day = day }
        if let weekday = entry.weekday {
          // launchd Weekday: 0 and 7 are Sunday; Calendar weekday: 1 is Sunday.
          comps.weekday = (weekday % 7) + 1
        }
        if let hour = entry.hour { comps.hour = hour }
        if let minute = entry.minute { comps.minute = minute }
        comps.second = 0
        guard comps.month != nil || comps.day != nil || comps.weekday != nil
          || comps.hour != nil || comps.minute != nil
        else { return nil }
        return calendar.nextDate(
          after: now,
          matching: comps,
          matchingPolicy: .nextTimePreservingSmallerComponents
        )
      }
      if let earliest = candidates.min() {
        return isoFormatter.string(from: earliest)
      }
    }
    return nil
  }

  private static func parseCalendarIntervalDict(_ dict: [String: Any]) -> LaunchdCalendarInterval? {
    func intVal(_ key: String) -> Int? {
      if let val = dict[key] as? Int { return val }
      if let num = dict[key] as? NSNumber { return num.intValue }
      return nil
    }
    let item = LaunchdCalendarInterval(
      month: intVal("Month"),
      day: intVal("Day"),
      weekday: intVal("Weekday"),
      hour: intVal("Hour"),
      minute: intVal("Minute")
    )
    if item.month == nil && item.day == nil && item.weekday == nil
      && item.hour == nil && item.minute == nil
    {
      return nil
    }
    return item
  }

  /// Parses read-only metadata from a LaunchAgent plist file without invoking subprocesses.
  static func parsePlistMetadata(
    at plistURL: URL,
    now: Date = Date(),
    fileManager: FileManager = .default
  ) -> PersistentAutomationServiceMetadata {
    guard let data = try? Data(contentsOf: plistURL), !data.isEmpty,
      let plist = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any]
    else {
      return .empty
    }

    let startInterval: Int?
    if let intervalInt = plist["StartInterval"] as? Int, intervalInt > 0 {
      startInterval = intervalInt
    } else if let intervalNum = plist["StartInterval"] as? NSNumber, intervalNum.intValue > 0 {
      startInterval = intervalNum.intValue
    } else {
      startInterval = nil
    }

    let calendarIntervals: [LaunchdCalendarInterval]
    if let singleDict = plist["StartCalendarInterval"] as? [String: Any] {
      calendarIntervals = parseCalendarIntervalDict(singleDict).map { [$0] } ?? []
    } else if let dictArray = plist["StartCalendarInterval"] as? [[String: Any]] {
      calendarIntervals = dictArray.compactMap(parseCalendarIntervalDict)
    } else {
      calendarIntervals = []
    }

    let keepAlive: Bool
    if let flag = plist["KeepAlive"] as? Bool {
      keepAlive = flag
    } else if let dict = plist["KeepAlive"] as? [String: Any], !dict.isEmpty {
      keepAlive = true
    } else {
      keepAlive = false
    }

    let runAtLoad = (plist["RunAtLoad"] as? Bool) ?? false
    let stdoutPath = normalizedNonEmpty(plist["StandardOutPath"] as? String)
    let stderrPath = normalizedNonEmpty(plist["StandardErrorPath"] as? String)
    let workingDir = normalizedNonEmpty(plist["WorkingDirectory"] as? String)

    let programCommand: String?
    if let args = plist["ProgramArguments"] as? [String], !args.isEmpty {
      let joined = args.joined(separator: " ")
      programCommand = normalizedNonEmpty(redactSensitiveText(joined))
    } else if let program = normalizedNonEmpty(plist["Program"] as? String) {
      programCommand = normalizedNonEmpty(redactSensitiveText(program))
    } else {
      programCommand = nil
    }

    let latestLogDate = [stdoutPath, stderrPath]
      .compactMap { $0 }
      .compactMap { path -> Date? in
        guard let attrs = try? fileManager.attributesOfItem(atPath: path) else { return nil }
        return attrs[.modificationDate] as? Date
      }
      .max()

    let nextTrigger = computeNextEligibleTrigger(
      startIntervalSeconds: startInterval,
      calendarIntervals: calendarIntervals,
      lastLogModifiedDate: latestLogDate,
      now: now
    )

    return PersistentAutomationServiceMetadata(
      startIntervalSeconds: startInterval,
      keepAlive: keepAlive,
      runAtLoad: runAtLoad,
      standardOutPath: stdoutPath,
      standardErrorPath: stderrPath,
      workingDirectory: workingDir,
      lastLogModifiedAt: latestLogDate.map { isoFormatter.string(from: $0) },
      calendarIntervals: calendarIntervals,
      programCommand: programCommand,
      nextEligibleTriggerAt: nextTrigger
    )
  }

  /// Reads a bounded, redacted tail from a LaunchAgent stdout/stderr log file.
  static func readRedactedLogTail(
    at path: String,
    maxBytes: Int = 16_384,
    maxLines: Int = 120,
    fileManager: FileManager = .default
  ) -> LaunchdLogTailResult {
    let trimmedPath = path.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedPath.isEmpty, fileManager.fileExists(atPath: trimmedPath) else {
      return .missing
    }
    let attrs = try? fileManager.attributesOfItem(atPath: trimmedPath)
    let modifiedAt = (attrs?[.modificationDate] as? Date).map { isoFormatter.string(from: $0) }
    let fileSize = (attrs?[.size] as? NSNumber)?.uint64Value ?? 0
    if fileSize == 0 {
      return .empty(modifiedAt: modifiedAt)
    }

    let safeMaxBytes = UInt64(max(256, maxBytes))
    let truncated = fileSize > safeMaxBytes
    let offset = truncated ? (fileSize - safeMaxBytes) : 0

    do {
      let handle = try FileHandle(forReadingFrom: URL(fileURLWithPath: trimmedPath))
      defer { try? handle.close() }
      if offset > 0 {
        try handle.seek(toOffset: offset)
      }
      let data = handle.readDataToEndOfFile()
      let rawText = String(decoding: data, as: UTF8.self)
      var lines = rawText.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(String.init)
      if truncated && lines.count > 1 {
        lines.removeFirst()
      }
      while let last = lines.last, last.isEmpty {
        lines.removeLast()
      }
      let lineTruncated = lines.count > maxLines
      if lineTruncated {
        lines = Array(lines.suffix(maxLines))
      }
      let joined = lines.joined(separator: "\n")
      let redacted = redactSensitiveText(joined)
      if redacted.isEmpty {
        return .empty(modifiedAt: modifiedAt)
      }
      return .loaded(text: redacted, modifiedAt: modifiedAt, truncated: truncated || lineTruncated)
    } catch {
      return .unreadable(detail: redactSensitiveText(error.localizedDescription))
    }
  }

  private static func normalizedNonEmpty(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    return trimmed
  }

  private static let isoFormatter: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime]
    return formatter
  }()

  private static func sortPriority(_ service: PersistentAutomationService) -> (Int, String) {
    let rank: Int
    switch service.inventoryState {
    case .current: rank = 0
    case .providerOwned: rank = 1
    case .auxiliary: rank = 2
    case .retired: rank = 3
    }
    return (rank, service.label)
  }

  static func defaultLaunchAgentsDirectory() -> URL {
    FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/LaunchAgents")
  }

  static func defaultLaunchctlList() -> (exitCode: Int32, stdout: String, stderr: String) {
    ForgeBridge.runLaunchctlWithStderr(["list"])
  }

  /// Builds a read-only snapshot from LaunchAgents directory and `launchctl list`.
  static func loadSnapshot(
    launchAgentsDir: URL = defaultLaunchAgentsDirectory(),
    launchctlRunner: () -> (exitCode: Int32, stdout: String, stderr: String) = defaultLaunchctlList,
    now: String = ForgeISO8601.nowString(),
    fileManager: FileManager = .default
  ) -> PersistentAutomationServiceSnapshot {
    let items: [String]
    do {
      items = try fileManager.contentsOfDirectory(atPath: launchAgentsDir.path)
    } catch {
      return PersistentAutomationServiceSnapshot(
        services: [],
        observedAt: now,
        status: .unknown,
        diagnosticDetail: redactSensitiveText(error.localizedDescription)
      )
    }

    let launchctlResult = launchctlRunner()
    let launchctlAvailable = launchctlResult.exitCode == 0
    let loadedMap = launchctlAvailable ? parseLaunchctlList(launchctlResult.stdout) : [:]

    let relevantFiles = items.filter(isRelevantActivePlist).sorted()
    let services: [PersistentAutomationService] = relevantFiles.map { fileName in
      let label = String(fileName.dropLast(".plist".count))
      let classification = classify(label: label)
      let plistURL = launchAgentsDir.appendingPathComponent(fileName)
      let metadata = parsePlistMetadata(at: plistURL, fileManager: fileManager)
      let runtimeState: PersistentAutomationService.RuntimeState
      if !launchctlAvailable {
        runtimeState = .unknown
      } else if let entry = loadedMap[label] {
        if let pid = entry.pid, pid > 0 {
          runtimeState = .running(pid: pid)
        } else {
          runtimeState = .loaded(lastExitStatus: entry.lastExitStatus)
        }
      } else {
        runtimeState = .idle
      }
      return PersistentAutomationService(
        label: label,
        owner: classification.owner,
        inventoryState: classification.inventoryState,
        runtimeState: runtimeState,
        observedAt: now,
        plistFileName: fileName,
        plistURL: plistURL,
        metadata: metadata
      )
    }
    .sorted { sortPriority($0) < sortPriority($1) }

    let status: PersistentAutomationServiceSnapshot.Status = launchctlAvailable ? .fresh : .stale
    let diagnostic: String? = launchctlAvailable
      ? nil
      : redactSensitiveText(
        launchctlResult.stderr.isEmpty
          ? "launchctl exit \(launchctlResult.exitCode)"
          : launchctlResult.stderr
      )

    return PersistentAutomationServiceSnapshot(
      services: services,
      observedAt: now,
      status: status,
      diagnosticDetail: diagnostic
    )
  }
}
