import XCTest
@testable import ForgeNative

@MainActor
final class MacOSPermissionMonitorTests: XCTestCase {
  func testInitialSnapshotAndMissingPermissions() {
    let monitor = MacOSPermissionMonitor(
      checkAccessibility: { true },
      checkScreenRecording: { false },
      openURL: { _ in }
    )
    XCTAssertTrue(monitor.snapshot.accessibilityGranted)
    XCTAssertFalse(monitor.snapshot.screenRecordingGranted)
    XCTAssertFalse(monitor.snapshot.allGranted)
    XCTAssertEqual(monitor.snapshot.missingPermissions, [.screenRecording])
  }

  func testRefreshDetectsNewlyGrantedTransitions() {
    let ax = LockedFlag(false)
    let sr = LockedFlag(false)
    let monitor = MacOSPermissionMonitor(
      checkAccessibility: { ax.value },
      checkScreenRecording: { sr.value },
      openURL: { _ in }
    )

    ax.value = true
    let first = monitor.refresh()
    XCTAssertEqual(first, [.accessibility])
    XCTAssertTrue(monitor.snapshot.accessibilityGranted)
    XCTAssertFalse(monitor.snapshot.screenRecordingGranted)

    let duplicate = monitor.refresh()
    XCTAssertTrue(duplicate.isEmpty)

    sr.value = true
    let second = monitor.refresh()
    XCTAssertEqual(second, [.screenRecording])
    XCTAssertTrue(monitor.snapshot.allGranted)
    XCTAssertTrue(monitor.snapshot.missingPermissions.isEmpty)
  }

  func testPendingTaskResumeFiresOnceWhenRequiredPermissionsGranted() {
    let ax = LockedFlag(false)
    let sr = LockedFlag(false)
    let monitor = MacOSPermissionMonitor(
      checkAccessibility: { ax.value },
      checkScreenRecording: { sr.value },
      openURL: { _ in },
      pollIntervalNanoseconds: 60_000_000_000
    )
    defer { monitor.stopPolling() }

    var resumeCount = 0
    monitor.registerPendingTaskResume(
      for: [.accessibility, .screenRecording],
      label: "Click Save"
    ) {
      resumeCount += 1
    }
    XCTAssertEqual(resumeCount, 0)
    XCTAssertEqual(monitor.pendingTaskLabel, "Click Save")

    ax.value = true
    monitor.refresh()
    XCTAssertEqual(resumeCount, 0)
    XCTAssertEqual(monitor.pendingTaskLabel, "Click Save")

    sr.value = true
    monitor.refresh()
    XCTAssertEqual(resumeCount, 1)
    XCTAssertNil(monitor.pendingTaskLabel)
    XCTAssertEqual(monitor.lastResumedTaskLabel, "Click Save")
    XCTAssertFalse(monitor.isPolling)

    monitor.refresh()
    XCTAssertEqual(resumeCount, 1)
  }

  func testRegisterPendingTaskResumeRunsImmediatelyWhenAlreadyGranted() {
    let monitor = MacOSPermissionMonitor(
      checkAccessibility: { true },
      checkScreenRecording: { true },
      openURL: { _ in }
    )
    var resumed = false
    monitor.registerPendingTaskResume(for: [.accessibility], label: "Immediate") {
      resumed = true
    }
    XCTAssertTrue(resumed)
    XCTAssertNil(monitor.pendingTaskLabel)
    XCTAssertEqual(monitor.lastResumedTaskLabel, "Immediate")
    XCTAssertFalse(monitor.isPolling)
  }

  func testOpenSystemSettingsUsesExpectedPaneAndStartsPolling() {
    var opened: [URL] = []
    let monitor = MacOSPermissionMonitor(
      checkAccessibility: { false },
      checkScreenRecording: { true },
      openURL: { opened.append($0) },
      pollIntervalNanoseconds: 60_000_000_000
    )
    defer { monitor.stopPolling() }

    monitor.openSystemSettings(for: .accessibility)
    XCTAssertEqual(
      opened.map(\.absoluteString),
      ["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"]
    )
    XCTAssertTrue(monitor.isPolling)
  }
}

private final class LockedFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var storage: Bool

  init(_ value: Bool) {
    self.storage = value
  }

  var value: Bool {
    get {
      lock.lock()
      defer { lock.unlock() }
      return storage
    }
    set {
      lock.lock()
      defer { lock.unlock() }
      storage = newValue
    }
  }
}
