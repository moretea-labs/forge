import AVFoundation
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import Speech

enum MacOSPermissionKind: String, CaseIterable, Hashable, Sendable {
  case accessibility
  case screenRecording
  case microphone
  case speechRecognition

  static let computerUseSet: Set<MacOSPermissionKind> = [.accessibility, .screenRecording]
  static let voiceSet: Set<MacOSPermissionKind> = [.speechRecognition, .microphone]

  var settingsPane: String {
    switch self {
    case .accessibility: return "Privacy_Accessibility"
    case .screenRecording: return "Privacy_ScreenCapture"
    case .microphone: return "Privacy_Microphone"
    case .speechRecognition: return "Privacy_SpeechRecognition"
    }
  }

  var settingsURL: URL? {
    URL(string: "x-apple.systempreferences:com.apple.preference.security?\(settingsPane)")
  }

  var supportsDragToSettings: Bool {
    switch self {
    case .accessibility, .screenRecording: return true
    case .microphone, .speechRecognition: return false
    }
  }

  var titleKey: String {
    switch self {
    case .accessibility: return "settings.permissions.macos.accessibilityTitle"
    case .screenRecording: return "settings.permissions.macos.screenRecordingTitle"
    case .microphone: return "settings.permissions.macos.microphoneTitle"
    case .speechRecognition: return "settings.permissions.macos.speechRecognitionTitle"
    }
  }

  var descriptionKey: String {
    switch self {
    case .accessibility: return "settings.permissions.macos.accessibilityDesc"
    case .screenRecording: return "settings.permissions.macos.screenRecordingDesc"
    case .microphone: return "settings.permissions.macos.microphoneDesc"
    case .speechRecognition: return "settings.permissions.macos.speechRecognitionDesc"
    }
  }
}

struct MacOSPermissionSnapshot: Equatable, Sendable {
  let accessibilityGranted: Bool
  let screenRecordingGranted: Bool
  let microphoneGranted: Bool
  let speechRecognitionGranted: Bool

  init(
    accessibilityGranted: Bool,
    screenRecordingGranted: Bool,
    microphoneGranted: Bool = true,
    speechRecognitionGranted: Bool = true
  ) {
    self.accessibilityGranted = accessibilityGranted
    self.screenRecordingGranted = screenRecordingGranted
    self.microphoneGranted = microphoneGranted
    self.speechRecognitionGranted = speechRecognitionGranted
  }

  func isGranted(_ kind: MacOSPermissionKind) -> Bool {
    switch kind {
    case .accessibility: return accessibilityGranted
    case .screenRecording: return screenRecordingGranted
    case .microphone: return microphoneGranted
    case .speechRecognition: return speechRecognitionGranted
    }
  }

  var allGranted: Bool {
    accessibilityGranted && screenRecordingGranted && microphoneGranted && speechRecognitionGranted
  }

  var computerUseGranted: Bool {
    accessibilityGranted && screenRecordingGranted
  }

  var voiceGranted: Bool {
    microphoneGranted && speechRecognitionGranted
  }

  var missingPermissions: Set<MacOSPermissionKind> {
    var missing = Set<MacOSPermissionKind>()
    if !accessibilityGranted { missing.insert(.accessibility) }
    if !screenRecordingGranted { missing.insert(.screenRecording) }
    if !microphoneGranted { missing.insert(.microphone) }
    if !speechRecognitionGranted { missing.insert(.speechRecognition) }
    return missing
  }

  var missingComputerUsePermissions: [MacOSPermissionKind] {
    var result: [MacOSPermissionKind] = []
    if !accessibilityGranted { result.append(.accessibility) }
    if !screenRecordingGranted { result.append(.screenRecording) }
    return result
  }

  var totalCount: Int {
    MacOSPermissionKind.allCases.count
  }

  var grantedCount: Int {
    MacOSPermissionKind.allCases.reduce(0) { $0 + (isGranted($1) ? 1 : 0) }
  }

  var missingPermissionsOrdered: [MacOSPermissionKind] {
    MacOSPermissionKind.allCases.filter { !isGranted($0) }
  }

  var hasMissingDragCapablePermission: Bool {
    missingPermissionsOrdered.contains { $0.supportsDragToSettings }
  }

  /// Prioritizes Computer Use permissions (Accessibility, Screen Recording) before Voice.
  var nextMissingPermission: MacOSPermissionKind? {
    missingPermissionsOrdered.first
  }

  func satisfies(_ required: Set<MacOSPermissionKind>) -> Bool {
    required.allSatisfy { isGranted($0) }
  }
}

@MainActor
final class MacOSPermissionMonitor: ObservableObject {
  static let shared = MacOSPermissionMonitor()

  struct PendingTaskResume {
    let required: Set<MacOSPermissionKind>
    let label: String
    let action: @MainActor () -> Void
  }

  @Published private(set) var snapshot: MacOSPermissionSnapshot
  @Published private(set) var isPolling: Bool = false
  @Published private(set) var pendingTaskLabel: String?
  @Published private(set) var lastResumedTaskLabel: String?
  @Published private(set) var screenRecordingOpenedSettings: Bool = false

  private let checkAccessibility: @Sendable () -> Bool
  private let checkScreenRecording: @Sendable () -> Bool
  private let checkMicrophone: @Sendable () -> Bool
  private let checkSpeechRecognition: @Sendable () -> Bool
  private let openURL: @MainActor (URL) -> Void
  private let pollIntervalNanoseconds: UInt64
  private var pollTask: Task<Void, Never>?
  private var pendingResume: PendingTaskResume?

  init(
    checkAccessibility: @escaping @Sendable () -> Bool = { AXIsProcessTrusted() },
    checkScreenRecording: @escaping @Sendable () -> Bool = { CGPreflightScreenCaptureAccess() },
    checkMicrophone: @escaping @Sendable () -> Bool = {
      AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
    },
    checkSpeechRecognition: @escaping @Sendable () -> Bool = {
      SFSpeechRecognizer.authorizationStatus() == .authorized
    },
    openURL: @escaping @MainActor (URL) -> Void = { NSWorkspace.shared.open($0) },
    pollIntervalNanoseconds: UInt64 = 1_200_000_000
  ) {
    self.checkAccessibility = checkAccessibility
    self.checkScreenRecording = checkScreenRecording
    self.checkMicrophone = checkMicrophone
    self.checkSpeechRecognition = checkSpeechRecognition
    self.openURL = openURL
    self.pollIntervalNanoseconds = pollIntervalNanoseconds
    self.snapshot = MacOSPermissionSnapshot(
      accessibilityGranted: checkAccessibility(),
      screenRecordingGranted: checkScreenRecording(),
      microphoneGranted: checkMicrophone(),
      speechRecognitionGranted: checkSpeechRecognition()
    )
  }

  deinit {
    pollTask?.cancel()
  }

  nonisolated static func isAppBundleURL(_ url: URL) -> Bool {
    url.pathExtension.lowercased() == "app" && !url.path.isEmpty
  }

  var isRunningFromAppBundle: Bool {
    Self.isAppBundleURL(Bundle.main.bundleURL)
  }

  var needsScreenRecordingRelaunchHint: Bool {
    screenRecordingOpenedSettings && !snapshot.screenRecordingGranted
  }

  func revealAppInFinder() {
    let url = Bundle.main.bundleURL
    if Self.isAppBundleURL(url) {
      NSWorkspace.shared.activateFileViewerSelecting([url])
    } else {
      let execURL = Bundle.main.executableURL ?? url
      NSWorkspace.shared.activateFileViewerSelecting([execURL])
    }
  }

  func relaunchApplication() {
    let bundleURL = Bundle.main.bundleURL
    guard Self.isAppBundleURL(bundleURL) else { return }
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.createsNewApplicationInstance = true
    NSWorkspace.shared.openApplication(at: bundleURL, configuration: configuration) { [weak self] _, error in
      Task { @MainActor in
        if error != nil {
          self?.revealAppInFinder()
        } else {
          NSApp.terminate(nil)
        }
      }
    }
  }

  @discardableResult
  func refresh() -> Set<MacOSPermissionKind> {
    let previous = snapshot
    let next = MacOSPermissionSnapshot(
      accessibilityGranted: checkAccessibility(),
      screenRecordingGranted: checkScreenRecording(),
      microphoneGranted: checkMicrophone(),
      speechRecognitionGranted: checkSpeechRecognition()
    )

    var newlyGranted = Set<MacOSPermissionKind>()
    for kind in MacOSPermissionKind.allCases where !previous.isGranted(kind) && next.isGranted(kind) {
      newlyGranted.insert(kind)
    }

    if next != previous {
      snapshot = next
    }

    if next.screenRecordingGranted && screenRecordingOpenedSettings {
      screenRecordingOpenedSettings = false
    }

    if let pending = pendingResume, next.satisfies(pending.required) {
      pendingResume = nil
      pendingTaskLabel = nil
      lastResumedTaskLabel = pending.label
      pending.action()
    }

    if next.allGranted && isPolling {
      stopPolling()
    }

    return newlyGranted
  }

  func registerPendingTaskResume(
    for required: Set<MacOSPermissionKind>,
    label: String,
    action: @escaping @MainActor () -> Void
  ) {
    let _ = refresh()
    if snapshot.satisfies(required) {
      lastResumedTaskLabel = label
      action()
      return
    }
    pendingResume = PendingTaskResume(required: required, label: label, action: action)
    pendingTaskLabel = label
    startPollingIfNeeded()
  }

  func clearPendingTaskResume() {
    pendingResume = nil
    pendingTaskLabel = nil
  }

  func openSystemSettings(for kind: MacOSPermissionKind) {
    if kind == .screenRecording && !snapshot.screenRecordingGranted {
      screenRecordingOpenedSettings = true
    }
    if let url = kind.settingsURL {
      openURL(url)
    }
    startPollingIfNeeded()
  }

  @discardableResult
  func openNextMissingSettings() -> MacOSPermissionKind? {
    _ = refresh()
    guard let next = snapshot.nextMissingPermission else { return nil }
    openSystemSettings(for: next)
    return next
  }

  func startPollingIfNeeded() {
    guard !snapshot.allGranted, pollTask == nil else { return }
    isPolling = true
    let interval = pollIntervalNanoseconds
    pollTask = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: interval)
        guard let self, !Task.isCancelled else { break }
        _ = self.refresh()
        if self.snapshot.allGranted {
          break
        }
      }
      if !Task.isCancelled {
        self?.pollTask = nil
        self?.isPolling = false
      }
    }
  }

  func stopPolling() {
    pollTask?.cancel()
    pollTask = nil
    isPolling = false
  }
}
