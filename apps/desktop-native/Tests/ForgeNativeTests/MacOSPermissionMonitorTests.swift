import XCTest
@testable import ForgeNative

@MainActor
final class MacOSPermissionMonitorTests: XCTestCase {
  func testInitialSnapshotAndMissingPermissions() {
    let monitor = MacOSPermissionMonitor(
      checkAccessibility: { true },
      checkScreenRecording: { false },
      checkMicrophone: { true },
      checkSpeechRecognition: { true },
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
      checkMicrophone: { true },
      checkSpeechRecognition: { true },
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
      checkMicrophone: { true },
      checkSpeechRecognition: { true },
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
      checkMicrophone: { true },
      checkSpeechRecognition: { true },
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
      checkMicrophone: { true },
      checkSpeechRecognition: { true },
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

  func testVoicePermissionPanesAndSubsetHelpers() {
    XCTAssertEqual(
      MacOSPermissionKind.microphone.settingsURL?.absoluteString,
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
    )
    XCTAssertEqual(
      MacOSPermissionKind.speechRecognition.settingsURL?.absoluteString,
      "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition"
    )
    XCTAssertTrue(MacOSPermissionKind.accessibility.supportsDragToSettings)
    XCTAssertTrue(MacOSPermissionKind.screenRecording.supportsDragToSettings)
    XCTAssertFalse(MacOSPermissionKind.microphone.supportsDragToSettings)
    XCTAssertFalse(MacOSPermissionKind.speechRecognition.supportsDragToSettings)

    let snap = MacOSPermissionSnapshot(
      accessibilityGranted: true,
      screenRecordingGranted: true,
      microphoneGranted: false,
      speechRecognitionGranted: true
    )
    XCTAssertTrue(snap.computerUseGranted)
    XCTAssertFalse(snap.voiceGranted)
    XCTAssertFalse(snap.allGranted)
    XCTAssertEqual(snap.missingPermissions, [.microphone])
    XCTAssertTrue(snap.missingComputerUsePermissions.isEmpty)
  }

  func testScreenRecordingRelaunchHintAndClearPendingResume() {
    let sr = LockedFlag(false)
    let monitor = MacOSPermissionMonitor(
      checkAccessibility: { true },
      checkScreenRecording: { sr.value },
      checkMicrophone: { true },
      checkSpeechRecognition: { true },
      openURL: { _ in },
      pollIntervalNanoseconds: 60_000_000_000
    )
    defer { monitor.stopPolling() }

    XCTAssertFalse(monitor.needsScreenRecordingRelaunchHint)
    monitor.openSystemSettings(for: .screenRecording)
    XCTAssertTrue(monitor.needsScreenRecordingRelaunchHint)

    var fired = false
    monitor.registerPendingTaskResume(for: [.screenRecording], label: "Capture Screen") {
      fired = true
    }
    XCTAssertEqual(monitor.pendingTaskLabel, "Capture Screen")
    monitor.clearPendingTaskResume()
    XCTAssertNil(monitor.pendingTaskLabel)

    sr.value = true
    monitor.refresh()
    XCTAssertFalse(monitor.needsScreenRecordingRelaunchHint)
    XCTAssertFalse(fired)
  }

  func testIsAppBundleURLGuard() {
    XCTAssertTrue(MacOSPermissionMonitor.isAppBundleURL(URL(fileURLWithPath: "/Applications/Forge.app")))
    XCTAssertFalse(MacOSPermissionMonitor.isAppBundleURL(URL(fileURLWithPath: "/tmp/ForgeNativeTests")))
    XCTAssertFalse(MacOSPermissionMonitor.isAppBundleURL(URL(fileURLWithPath: "/usr/bin/swift")))
  }

  func testSnapshotCountsOrderingAndNextMissingPermission() {
    let partial = MacOSPermissionSnapshot(
      accessibilityGranted: true,
      screenRecordingGranted: false,
      microphoneGranted: false,
      speechRecognitionGranted: true
    )
    XCTAssertEqual(partial.totalCount, 4)
    XCTAssertEqual(partial.grantedCount, 2)
    XCTAssertEqual(partial.missingPermissionsOrdered, [.screenRecording, .microphone])
    XCTAssertEqual(partial.nextMissingPermission, .screenRecording)
    XCTAssertTrue(partial.hasMissingDragCapablePermission)

    let voiceOnly = MacOSPermissionSnapshot(
      accessibilityGranted: true,
      screenRecordingGranted: true,
      microphoneGranted: false,
      speechRecognitionGranted: true
    )
    XCTAssertEqual(voiceOnly.grantedCount, 3)
    XCTAssertEqual(voiceOnly.nextMissingPermission, .microphone)
    XCTAssertFalse(voiceOnly.hasMissingDragCapablePermission)

    let full = MacOSPermissionSnapshot(
      accessibilityGranted: true,
      screenRecordingGranted: true,
      microphoneGranted: true,
      speechRecognitionGranted: true
    )
    XCTAssertEqual(full.grantedCount, 4)
    XCTAssertNil(full.nextMissingPermission)
    XCTAssertTrue(full.missingPermissionsOrdered.isEmpty)
  }

  func testOpenNextMissingSettingsPrioritizesComputerUse() {
    var opened: [URL] = []
    let ax = LockedFlag(false)
    let sr = LockedFlag(false)
    let monitor = MacOSPermissionMonitor(
      checkAccessibility: { ax.value },
      checkScreenRecording: { sr.value },
      checkMicrophone: { false },
      checkSpeechRecognition: { true },
      openURL: { opened.append($0) },
      pollIntervalNanoseconds: 60_000_000_000
    )
    defer { monitor.stopPolling() }

    XCTAssertEqual(monitor.openNextMissingSettings(), .accessibility)
    ax.value = true
    XCTAssertEqual(monitor.openNextMissingSettings(), .screenRecording)
    XCTAssertTrue(monitor.needsScreenRecordingRelaunchHint)
    sr.value = true
    XCTAssertEqual(monitor.openNextMissingSettings(), .microphone)
    XCTAssertFalse(monitor.needsScreenRecordingRelaunchHint)
    XCTAssertEqual(opened.count, 3)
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
