import Foundation

/// Read-only projection of host macOS LaunchAgent services related to Forge.
/// Mirrors the ownership boundary in `src/runtime/platform/service-inventory.ts`
/// without introducing any writable second scheduler or lifecycle authority.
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

  /// Redacts likely token/secret assignments before exposing diagnostics in UI.
  static func redactSensitiveText(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    let pattern = "(?i)(token|secret|password|authorization|api[_-]?key|cookie)\\s*[:=]\\s*[^\\s,;]+"
    guard let regex = try? NSRegularExpression(pattern: pattern) else { return trimmed }
    let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
    return regex.stringByReplacingMatches(in: trimmed, options: [], range: range, withTemplate: "$1=[REDACTED]")
  }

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
    let proc = Process()
    let launchctlPath = ProcessInfo.processInfo.environment["FORGE_LAUNCHCTL_PATH"]?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    proc.executableURL = URL(
      fileURLWithPath: (launchctlPath?.isEmpty == false ? launchctlPath! : "/bin/launchctl")
    )
    proc.arguments = ["list"]
    let outPipe = Pipe()
    let errPipe = Pipe()
    proc.standardOutput = outPipe
    proc.standardError = errPipe

    let exitSemaphore = DispatchSemaphore(value: 0)
    proc.terminationHandler = { _ in exitSemaphore.signal() }

    do {
      try proc.run()
    } catch {
      proc.terminationHandler = nil
      return (-1, "", error.localizedDescription)
    }

    let ioGroup = DispatchGroup()
    let lock = NSLock()
    var outData = Data()
    var errData = Data()

    ioGroup.enter()
    DispatchQueue.global(qos: .utility).async {
      let data = outPipe.fileHandleForReading.readDataToEndOfFile()
      lock.lock()
      outData = data
      lock.unlock()
      ioGroup.leave()
    }

    ioGroup.enter()
    DispatchQueue.global(qos: .utility).async {
      let data = errPipe.fileHandleForReading.readDataToEndOfFile()
      lock.lock()
      errData = data
      lock.unlock()
      ioGroup.leave()
    }

    let waitResult = exitSemaphore.wait(timeout: .now() + 5.0)
    if waitResult == .timedOut {
      if proc.isRunning { proc.terminate() }
      _ = exitSemaphore.wait(timeout: .now() + 1.0)
      if proc.isRunning {
        kill(proc.processIdentifier, SIGKILL)
        _ = exitSemaphore.wait(timeout: .now() + 0.5)
      }
      _ = ioGroup.wait(timeout: .now() + 1.0)
      try? outPipe.fileHandleForReading.close()
      try? errPipe.fileHandleForReading.close()
      return (-1, "", "launchctl list timed out")
    }

    proc.waitUntilExit()
    _ = ioGroup.wait(timeout: .now() + 1.0)
    try? outPipe.fileHandleForReading.close()
    try? errPipe.fileHandleForReading.close()

    lock.lock()
    let stdout = String(data: outData, encoding: .utf8) ?? ""
    let stderr = String(data: errData, encoding: .utf8) ?? ""
    lock.unlock()
    return (proc.terminationStatus, stdout, stderr)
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
        plistFileName: fileName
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
