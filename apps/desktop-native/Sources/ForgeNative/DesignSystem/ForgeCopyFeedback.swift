import AppKit
import Combine
import Foundation

/// Centralized clipboard write helper for Forge Native client.
@MainActor
enum ForgeClipboard {
  static func write(_ text: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
  }
}

/// Manages transient "Copied" feedback state with deterministic Task cancellation.
/// Rapid re-clicks or item changes cancel any prior reset timer so checkmarks never
/// flicker off early or linger across unrelated items.
@MainActor
final class ForgeCopyFeedbackController: ObservableObject {
  @Published private(set) var copiedKey: String?

  private var resetTask: Task<Void, Never>?
  private let writer: @MainActor (String) -> Void
  private let sleep: (UInt64) async throws -> Void

  init(
    writer: (@MainActor (String) -> Void)? = nil,
    sleep: @escaping (UInt64) async throws -> Void = { try await Task.sleep(nanoseconds: $0) }
  ) {
    self.writer = writer ?? { ForgeClipboard.write($0) }
    self.sleep = sleep
  }

  deinit {
    resetTask?.cancel()
  }

  func isCopied(_ key: String = "default") -> Bool {
    copiedKey == key
  }

  func copy(
    _ text: String,
    key: String = "default",
    durationNanoseconds: UInt64 = 1_500_000_000
  ) {
    writer(text)
    copiedKey = key
    resetTask?.cancel()
    let sleepFn = sleep
    resetTask = Task { @MainActor [weak self] in
      do {
        try await sleepFn(durationNanoseconds)
      } catch {
        return
      }
      guard !Task.isCancelled else { return }
      guard let self, self.copiedKey == key else { return }
      self.copiedKey = nil
      self.resetTask = nil
    }
  }

  func reset() {
    resetTask?.cancel()
    resetTask = nil
    copiedKey = nil
  }
}
