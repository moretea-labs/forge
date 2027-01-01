import Foundation
import XCTest

@testable import ForgeNative

final class ForgeLaunchdInventoryTests: XCTestCase {
  func testClassifyMatchesServiceInventoryOwnershipBoundary() {
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge.runtime.0eb21203824c").owner,
      .forgeCore
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge.runtime.0eb21203824c").inventoryState,
      .current
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge.mcp-gateway.0eb21203824c").inventoryState,
      .current
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge-recovery").inventoryState,
      .current
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge-bootstrap-supervisor").inventoryState,
      .retired
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge.desktop-operator").owner,
      .provider
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge.desktop-operator").inventoryState,
      .providerOwned
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge.dispatch-server").owner,
      .external
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge.dispatch-server").inventoryState,
      .auxiliary
    )
  }

  func testIsRelevantActivePlistExcludesBackupsAndUnrelatedAgents() {
    XCTAssertTrue(ForgeLaunchdInventory.isRelevantActivePlist("com.moretea.forge.runtime.abc.plist"))
    XCTAssertTrue(ForgeLaunchdInventory.isRelevantActivePlist("com.greyson.Forge-Helper.plist"))
    XCTAssertFalse(ForgeLaunchdInventory.isRelevantActivePlist("com.moretea.forge.runtime.abc.plist.bak-123"))
    XCTAssertFalse(ForgeLaunchdInventory.isRelevantActivePlist("com.moretea.forge-unified-supervisor.plist.disabled-20261126"))
    XCTAssertFalse(ForgeLaunchdInventory.isRelevantActivePlist("com.apple.spotlight.plist"))
  }

  func testParseLaunchctlListParsesRunningIdleAndFailedRows() {
    let stdout = """
    PID\tStatus\tLabel
    1234\t0\tcom.moretea.forge.runtime.0eb21203824c
    -\t0\tcom.moretea.forge.sync-main
    -\t78\tcom.moretea.forge.dispatch-guard
    malformed-line
    """
    let parsed = ForgeLaunchdInventory.parseLaunchctlList(stdout)
    XCTAssertEqual(parsed["com.moretea.forge.runtime.0eb21203824c"]?.pid, 1234)
    XCTAssertEqual(parsed["com.moretea.forge.runtime.0eb21203824c"]?.lastExitStatus, 0)
    XCTAssertNil(parsed["com.moretea.forge.sync-main"]?.pid)
    XCTAssertEqual(parsed["com.moretea.forge.sync-main"]?.lastExitStatus, 0)
    XCTAssertNil(parsed["com.moretea.forge.dispatch-guard"]?.pid)
    XCTAssertEqual(parsed["com.moretea.forge.dispatch-guard"]?.lastExitStatus, 78)
    XCTAssertNil(parsed["malformed-line"])
  }

  func testCadenceSummaryFormatsIntervalsAndLifecycleFlags() {
    XCTAssertEqual(
      ForgeLaunchdInventory.cadenceSummary(
        for: PersistentAutomationServiceMetadata(
          startIntervalSeconds: 30, keepAlive: false, runAtLoad: true,
          standardOutPath: nil, standardErrorPath: nil, workingDirectory: nil, lastLogModifiedAt: nil
        )
      ),
      "Every 30s"
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.cadenceSummary(
        for: PersistentAutomationServiceMetadata(
          startIntervalSeconds: 300, keepAlive: false, runAtLoad: true,
          standardOutPath: nil, standardErrorPath: nil, workingDirectory: nil, lastLogModifiedAt: nil
        )
      ),
      "Every 5m"
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.cadenceSummary(
        for: PersistentAutomationServiceMetadata(
          startIntervalSeconds: 3600, keepAlive: false, runAtLoad: false,
          standardOutPath: nil, standardErrorPath: nil, workingDirectory: nil, lastLogModifiedAt: nil
        )
      ),
      "Every 1h"
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.cadenceSummary(
        for: PersistentAutomationServiceMetadata(
          startIntervalSeconds: nil, keepAlive: true, runAtLoad: true,
          standardOutPath: nil, standardErrorPath: nil, workingDirectory: nil, lastLogModifiedAt: nil
        )
      ),
      "KeepAlive"
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.cadenceSummary(
        for: PersistentAutomationServiceMetadata(
          startIntervalSeconds: nil, keepAlive: false, runAtLoad: true,
          standardOutPath: nil, standardErrorPath: nil, workingDirectory: nil, lastLogModifiedAt: nil
        )
      ),
      "RunAtLoad"
    )
    XCTAssertEqual(ForgeLaunchdInventory.cadenceSummary(for: .empty), "On demand")
  }

  func testParsePlistMetadataHandlesIntervalDictKeepAliveAndLogMtime() throws {
    let fm = FileManager.default
    let tempDir = fm.temporaryDirectory.appendingPathComponent("forge-launchd-meta-\(UUID().uuidString)")
    try fm.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tempDir) }

    let outLog = tempDir.appendingPathComponent("out.log")
    try "hello world\n".data(using: .utf8)!.write(to: outLog)
    let errLog = tempDir.appendingPathComponent("err.log")
    try "".data(using: .utf8)!.write(to: errLog)

    let plistURL = tempDir.appendingPathComponent("com.moretea.forge.sync-main.plist")
    let dict: [String: Any] = [
      "Label": "com.moretea.forge.sync-main",
      "StartInterval": 300,
      "KeepAlive": ["SuccessfulExit": false],
      "RunAtLoad": true,
      "StandardOutPath": outLog.path,
      "StandardErrorPath": errLog.path,
      "WorkingDirectory": tempDir.path,
    ]
    let plistData = try PropertyListSerialization.data(fromPropertyList: dict, format: .xml, options: 0)
    try plistData.write(to: plistURL)

    let meta = ForgeLaunchdInventory.parsePlistMetadata(at: plistURL)
    XCTAssertEqual(meta.startIntervalSeconds, 300)
    XCTAssertTrue(meta.keepAlive)
    XCTAssertTrue(meta.runAtLoad)
    XCTAssertEqual(meta.standardOutPath, outLog.path)
    XCTAssertEqual(meta.standardErrorPath, errLog.path)
    XCTAssertEqual(meta.workingDirectory, tempDir.path)
    XCTAssertNotNil(meta.lastLogModifiedAt)
    XCTAssertTrue(meta.hasLogPath)

    let emptyPlist = tempDir.appendingPathComponent("empty.plist")
    try Data().write(to: emptyPlist)
    XCTAssertEqual(ForgeLaunchdInventory.parsePlistMetadata(at: emptyPlist), .empty)
  }

  func testReadRedactedLogTailBoundsOutputAndRedactsSecrets() throws {
    let fm = FileManager.default
    let tempDir = fm.temporaryDirectory.appendingPathComponent("forge-launchd-log-\(UUID().uuidString)")
    try fm.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tempDir) }

    let missing = tempDir.appendingPathComponent("missing.log")
    XCTAssertEqual(ForgeLaunchdInventory.readRedactedLogTail(at: missing.path), .missing)

    let empty = tempDir.appendingPathComponent("empty.log")
    try Data().write(to: empty)
    if case .empty = ForgeLaunchdInventory.readRedactedLogTail(at: empty.path) {
      // expected
    } else {
      XCTFail("Expected .empty result for 0-byte log")
    }

    let logFile = tempDir.appendingPathComponent("daemon.log")
    var lines = (0..<150).map { "line \($0) ok" }
    lines.append("Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload")
    lines.append("api_key=sk-supersecret123456")
    try (lines.joined(separator: "\n") + "\n").data(using: .utf8)!.write(to: logFile)

    let result = ForgeLaunchdInventory.readRedactedLogTail(at: logFile.path, maxBytes: 1024, maxLines: 10)
    guard case .loaded(let text, let modifiedAt, let truncated) = result else {
      return XCTFail("Expected .loaded result, got \(result)")
    }
    XCTAssertTrue(truncated)
    XCTAssertNotNil(modifiedAt)
    XCTAssertFalse(text.contains("sk-supersecret123456"))
    XCTAssertFalse(text.contains("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"))
    XCTAssertTrue(text.contains("REDACTED"))
    XCTAssertLessThanOrEqual(text.split(separator: "\n").count, 10)
  }

  func testLoadSnapshotFreshStaleAndUnknownStates() throws {
    let fm = FileManager.default
    let tempDir = fm.temporaryDirectory.appendingPathComponent("forge-launchd-inv-\(UUID().uuidString)")
    try fm.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tempDir) }

    for file in [
      "com.moretea.forge.runtime.0eb21203824c.plist",
      "com.moretea.forge.desktop-operator.plist",
      "com.moretea.forge.sync-main.plist",
      "com.moretea.forge.runtime.old.plist.disabled-20261101",
      "com.unrelated.app.plist",
    ] {
      try Data().write(to: tempDir.appendingPathComponent(file))
    }

    let fresh = ForgeLaunchdInventory.loadSnapshot(
      launchAgentsDir: tempDir,
      launchctlRunner: {
        (0, "PID\tStatus\tLabel\n4321\t0\tcom.moretea.forge.runtime.0eb21203824c\n-\t1\tcom.moretea.forge.sync-main\n", "")
      },
      now: "2027-01-01T00:00:00Z"
    )
    XCTAssertEqual(fresh.status, .fresh)
    XCTAssertEqual(fresh.observedAt, "2027-01-01T00:00:00Z")
    XCTAssertEqual(fresh.services.count, 3)
    XCTAssertEqual(fresh.services.map(\.label), [
      "com.moretea.forge.runtime.0eb21203824c",
      "com.moretea.forge.desktop-operator",
      "com.moretea.forge.sync-main",
    ])
    XCTAssertEqual(fresh.services[0].runtimeState, .running(pid: 4321))
    XCTAssertEqual(fresh.services[1].runtimeState, .idle)
    XCTAssertEqual(fresh.services[2].runtimeState, .loaded(lastExitStatus: 1))
    XCTAssertEqual(fresh.services[0].plistURL?.lastPathComponent, "com.moretea.forge.runtime.0eb21203824c.plist")

    let stale = ForgeLaunchdInventory.loadSnapshot(
      launchAgentsDir: tempDir,
      launchctlRunner: {
        (1, "", "permission denied token=secret12345")
      },
      now: "2027-01-01T00:01:00Z"
    )
    XCTAssertEqual(stale.status, .stale)
    XCTAssertTrue(stale.services.allSatisfy { $0.runtimeState == .unknown })
    XCTAssertFalse(stale.diagnosticDetail?.contains("secret12345") ?? false)
    XCTAssertTrue(stale.diagnosticDetail?.contains("REDACTED") ?? false)

    let missingDir = tempDir.appendingPathComponent("does-not-exist")
    let unknown = ForgeLaunchdInventory.loadSnapshot(
      launchAgentsDir: missingDir,
      launchctlRunner: { (0, "", "") },
      now: "2027-01-01T00:02:00Z"
    )
    XCTAssertEqual(unknown.status, .unknown)
    XCTAssertTrue(unknown.services.isEmpty)
    XCTAssertNotNil(unknown.diagnosticDetail)
  }

  func testCalendarIntervalCadenceProgramRedactionAndNextEligibleTrigger() throws {
    let fm = FileManager.default
    let tempDir = fm.temporaryDirectory.appendingPathComponent("forge-launchd-cal-\(UUID().uuidString)")
    try fm.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tempDir) }

    let dailyPlist = tempDir.appendingPathComponent("com.moretea.forge.daily.plist")
    let dailyDict: [String: Any] = [
      "Label": "com.moretea.forge.daily",
      "StartCalendarInterval": ["Hour": 9, "Minute": 30],
      "ProgramArguments": ["/usr/bin/env", "bun", "run", "sync", "--token=supersecretvalue123"],
    ]
    try PropertyListSerialization.data(fromPropertyList: dailyDict, format: .xml, options: 0)
      .write(to: dailyPlist)

    let now = Date(timeIntervalSince1970: 1_798_761_600) // 2027-01-01T00:00:00Z
    let dailyMeta = ForgeLaunchdInventory.parsePlistMetadata(at: dailyPlist, now: now)
    XCTAssertEqual(dailyMeta.calendarIntervals.count, 1)
    XCTAssertEqual(ForgeLaunchdInventory.cadenceSummary(for: dailyMeta), "Daily 09:30")
    XCTAssertNotNil(dailyMeta.nextEligibleTriggerAt)
    XCTAssertFalse(dailyMeta.programCommand?.contains("supersecretvalue123") ?? false)
    XCTAssertTrue(dailyMeta.programCommand?.contains("[REDACTED]") ?? false)

    let multiMeta = PersistentAutomationServiceMetadata(
      startIntervalSeconds: nil,
      keepAlive: false,
      runAtLoad: false,
      standardOutPath: nil,
      standardErrorPath: nil,
      workingDirectory: nil,
      lastLogModifiedAt: nil,
      calendarIntervals: [
        LaunchdCalendarInterval(hour: 8, minute: 0),
        LaunchdCalendarInterval(hour: 20, minute: 0),
      ]
    )
    XCTAssertEqual(ForgeLaunchdInventory.cadenceSummary(for: multiMeta), "Calendar (2)")

    let weeklyMeta = PersistentAutomationServiceMetadata(
      startIntervalSeconds: nil,
      keepAlive: false,
      runAtLoad: false,
      standardOutPath: nil,
      standardErrorPath: nil,
      workingDirectory: nil,
      lastLogModifiedAt: nil,
      calendarIntervals: [LaunchdCalendarInterval(weekday: 1, hour: 3, minute: 15)]
    )
    XCTAssertEqual(ForgeLaunchdInventory.cadenceSummary(for: weeklyMeta), "Weekly Mon 03:15")

    let futureTrigger = ForgeLaunchdInventory.computeNextEligibleTrigger(
      startIntervalSeconds: 300,
      calendarIntervals: [],
      lastLogModifiedDate: now.addingTimeInterval(-60),
      now: now
    )
    XCTAssertEqual(futureTrigger, "2027-01-01T00:04:00Z")
  }

  func testProjectScheduleRowsAttachesSortedRedactedOccurrences() {
    let payload: [String: Any] = [
      "data": [
        "schedules": [
          [
            "scheduleId": "sched_1",
            "name": "Nightly Sync",
            "enabled": true,
            "revision": 4,
            "operation": "workflow_invoke",
            "lastOccurrenceId": "OCC-2",
            "consecutiveFailures": 1,
            "lastObservationStatus": "changed",
            "trigger": ["type": "interval", "everyMinutes": 30],
          ]
        ],
        "occurrences": [
          [
            "occurrenceId": "OCC-1",
            "scheduleId": "sched_1",
            "status": "succeeded",
            "decision": "execute",
            "createdAt": "2027-01-01T00:00:00Z",
            "updatedAt": "2027-01-01T00:01:00Z",
            "jobId": "job_1",
          ],
          [
            "occurrenceId": "OCC-2",
            "scheduleId": "sched_1",
            "status": "failed",
            "decision": "execute",
            "reason": "auth failed api_key=secret_token_999",
            "createdAt": "2027-01-01T00:30:00Z",
            "updatedAt": "2027-01-01T00:31:00Z",
            "handoffId": "handoff_9",
          ],
          [
            "occurrenceId": "OCC-OTHER",
            "scheduleId": "sched_other",
            "status": "skipped",
            "decision": "cooldown",
            "createdAt": "2027-01-01T00:40:00Z",
            "updatedAt": "2027-01-01T00:40:00Z",
          ],
        ],
      ]
    ]

    let rows = AutomationWorkspaceStore.projectScheduleRows(payload, repoId: "repo_demo")
    XCTAssertEqual(rows.count, 1)
    let row = rows[0]
    XCTAssertEqual(row.revision, 4)
    XCTAssertEqual(row.lastOccurrenceId, "OCC-2")
    XCTAssertEqual(row.consecutiveFailures, 1)
    XCTAssertEqual(row.lastObservationStatus, "changed")
    XCTAssertEqual(row.recentOccurrences.map(\.occurrenceId), ["OCC-2", "OCC-1"])
    XCTAssertEqual(row.recentOccurrences[0].handoffId, "handoff_9")
    XCTAssertFalse(row.recentOccurrences[0].reason?.contains("secret_token_999") ?? false)
    XCTAssertTrue(row.recentOccurrences[0].reason?.contains("[REDACTED]") ?? false)
  }
}
