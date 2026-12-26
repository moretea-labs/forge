import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

enum MacOSPermissionKind: String, CaseIterable, Hashable, Sendable {
  case accessibility
  case screenRecording

  var settingsPane: String {
    switch self {
    case .accessibility: return "Privacy_Accessibility"
    case .screenRecording: return "Privacy_ScreenCapture"
    }
  }

  var settingsURL: URL? {
    URL(string: "x-apple.systempreferences:com.apple.preference.security?\(settingsPane)")
  }
}

struct MacOSPermissionSnapshot: Equatable, Sendable {
  let accessibilityGranted: Bool
  let screenRecordingGranted: Bool

  func isGranted(_ kind: MacOSPermissionKind) -> Bool {
    switch kind {
    case .accessibility: return accessibilityGranted
    case .screenRecording: return screenRecordingGranted
    }
  }

  var allGranted: Bool {
    accessibilityGranted && screenRecordingGranted
  }

  var missingPermissions: Set<MacOSPermissionKind> {
    var missing = Set<MacOSPermissionKind>()
    if !accessibilityGranted { missing.insert(.accessibility) }
    if !screenRecordingGranted { missing.insert(.screenRecording) }
    return missing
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

  private let checkAccessibility: @Sendable () -> Bool
  private let checkScreenRecording: @Sendable () -> Bool
  private let openURL: @MainActor (URL) -> Void
  private let pollIntervalNanoseconds: UInt64
  private var pollTask: Task<Void, Never>?
  private var pendingResume: PendingTaskResume?

  init(
    checkAccessibility: @escaping @Sendable () -> Bool = { AXIsProcessTrusted() },
    checkScreenRecording: @escaping @Sendable () -> Bool = { CGPreflightScreenCaptureAccess() },
    openURL: @escaping @MainActor (URL) -> Void = { NSWorkspace.shared.open($0) },
    pollIntervalNanoseconds: UInt64 = 1_200_000_000
  ) {
    self.checkAccessibility = checkAccessibility
    self.checkScreenRecording = checkScreenRecording
    self.openURL = openURL
    self.pollIntervalNanoseconds = pollIntervalNanoseconds
    self.snapshot = MacOSPermissionSnapshot(
      accessibilityGranted: checkAccessibility(),
      screenRecordingGranted: checkScreenRecording()
    )
  }

  deinit {
    pollTask?.cancel()
  }

  @discardableResult
  func refresh() -> Set<MacOSPermissionKind> {
    let previous = snapshot
    let next = MacOSPermissionSnapshot(
      accessibilityGranted: checkAccessibility(),
      screenRecordingGranted: checkScreenRecording()
    )

    var newlyGranted = Set<MacOSPermissionKind>()
    for kind in MacOSPermissionKind.allCases where !previous.isGranted(kind) && next.isGranted(kind) {
      newlyGranted.insert(kind)
    }

    // Only publish when state changes to avoid redundant SwiftUI re-renders.
    if next != previous {
      snapshot = next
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
    if let url = kind.settingsURL {
      openURL(url)
    }
    startPollingIfNeeded()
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
