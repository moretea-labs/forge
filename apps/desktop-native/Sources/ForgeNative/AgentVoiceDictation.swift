import AVFoundation
import Foundation
import Speech

private final class VoiceAuthorizationWaiter<Value>: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Value?, Never>?

  init(_ continuation: CheckedContinuation<Value?, Never>) {
    self.continuation = continuation
  }

  func resolve(_ value: Value?) {
    lock.lock()
    let continuation = self.continuation
    self.continuation = nil
    lock.unlock()
    continuation?.resume(returning: value)
  }
}

// Draft-only voice input. Speech never sends a message or executes a tool.
@MainActor
final class AgentVoiceDictation: ObservableObject {
  @Published private(set) var isRecording = false
  @Published private(set) var isStarting = false
  @Published private(set) var transcript = ""
  @Published private(set) var error: String?
  @Published private(set) var missingPermission: MacOSPermissionKind?

  var blocksSend: Bool {
    Self.sendIsBlocked(isStarting: isStarting, isRecording: isRecording)
  }

  nonisolated static func sendIsBlocked(isStarting: Bool, isRecording: Bool) -> Bool {
    isStarting || isRecording
  }

  private let engine = AVAudioEngine()
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var recognitionTask: SFSpeechRecognitionTask?
  private var sessionID = UUID()
  private static let authorizationTimeout: TimeInterval = 15

  nonisolated static func awaitAuthorization<Value>(
    timeout: TimeInterval,
    request: (@escaping @Sendable (Value) -> Void) -> Void
  ) async -> Value? {
    await withCheckedContinuation { continuation in
      let waiter = VoiceAuthorizationWaiter<Value>(continuation)
      request { value in waiter.resolve(value) }
      DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + max(timeout, 0)) {
        waiter.resolve(nil)
      }
    }
  }

  nonisolated static func mergedDraft(_ existing: String, transcript: String) -> String {
    let words = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !words.isEmpty else { return existing }
    guard !existing.isEmpty else { return words }
    return existing + (existing.last?.isWhitespace == true ? "" : "\n") + words
  }

  func beginStart() -> UUID? {
    guard !isRecording, !isStarting else { return nil }
    let attemptID = UUID()
    sessionID = attemptID
    isStarting = true
    error = nil
    missingPermission = nil
    transcript = ""
    return attemptID
  }

  func finishStarting(_ attemptID: UUID) {
    guard sessionID == attemptID else { return }
    isStarting = false
  }

  func receiveTranscript(_ value: String, for attemptID: UUID) {
    guard sessionID == attemptID else { return }
    transcript = value
  }

  func cancel() {
    stop()
    transcript = ""
    error = nil
    missingPermission = nil
  }

  func start() async {
    guard let attemptID = beginStart() else { return }
    defer { finishStarting(attemptID) }

    guard
      let recognizer = SFSpeechRecognizer(locale: Locale.current)
        ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US")),
      recognizer.isAvailable
    else {
      error = L10n.t("voice.dictation.localeUnavailable")
      return
    }

    let speechPermission = await Self.awaitAuthorization(timeout: Self.authorizationTimeout) {
      completion in
      SFSpeechRecognizer.requestAuthorization(completion)
    }
    guard sessionID == attemptID else { return }
    _ = MacOSPermissionMonitor.shared.refresh()
    guard let speechPermission else {
      missingPermission = .speechRecognition
      error = L10n.t("voice.dictation.speechPermissionTimeout")
      return
    }
    guard speechPermission == .authorized else {
      missingPermission = .speechRecognition
      error = L10n.t("voice.dictation.speechPermissionRequired")
      return
    }
    let microphoneAllowed = await Self.awaitAuthorization(timeout: Self.authorizationTimeout) {
      completion in
      AVCaptureDevice.requestAccess(for: .audio, completionHandler: completion)
    }
    guard sessionID == attemptID else { return }
    _ = MacOSPermissionMonitor.shared.refresh()
    guard let microphoneAllowed else {
      missingPermission = .microphone
      error = L10n.t("voice.dictation.microphonePermissionTimeout")
      return
    }
    guard microphoneAllowed else {
      missingPermission = .microphone
      error = L10n.t("voice.dictation.microphonePermissionRequired")
      return
    }

    let input = engine.inputNode
    let audioFormat = input.outputFormat(forBus: 0)
    guard audioFormat.sampleRate > 0, audioFormat.channelCount > 0 else {
      error = L10n.t("voice.dictation.audioFormatUnavailable")
      return
    }
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = true
    if recognizer.supportsOnDeviceRecognition {
      request.requiresOnDeviceRecognition = true
    }

    let session = attemptID
    self.request = request
    input.installTap(onBus: 0, bufferSize: 1024, format: audioFormat) { buffer, _ in
      request.append(buffer)
    }
    do {
      engine.prepare()
      try engine.start()
    } catch {
      input.removeTap(onBus: 0)
      self.request = nil
      self.error =
        L10n.t("voice.dictation.microphoneStartFailedPrefix")
        + ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      return
    }
    isRecording = true
    recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, failure in
      Task { @MainActor [weak self] in
        guard let self, self.sessionID == session else { return }
        if let result {
          self.receiveTranscript(result.bestTranscription.formattedString, for: session)
          if result.isFinal { self.stop() }
        }
        if let failure {
          self.error =
            L10n.t("voice.dictation.interruptedPrefix")
            + ForgeBridgeErrorLocalizer.presentableNotice(failure.localizedDescription).message
          self.stop()
        }
      }
    }
  }

  func stop() {
    sessionID = UUID()
    isStarting = false
    if engine.isRunning { engine.stop() }
    if request != nil { engine.inputNode.removeTap(onBus: 0) }
    request?.endAudio()
    recognitionTask?.cancel()
    recognitionTask = nil
    request = nil
    isRecording = false
  }
}
