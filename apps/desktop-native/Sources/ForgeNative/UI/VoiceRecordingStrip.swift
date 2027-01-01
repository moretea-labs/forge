import SwiftUI

struct VoiceRecordingStrip: View {
  @ObservedObject var voiceDictation: AgentVoiceDictation
  let finishVoiceDictation: () -> Void
  @Environment(\.forgeTheme) private var theme
  var body: some View {
    HStack(spacing: 10) {
      if voiceDictation.isStarting {
        ProgressView().controlSize(.small)
      } else {
        ForgeStatusDot(status: .running)
      }
      VStack(alignment: .leading, spacing: 1) {
        Text(voiceDictation.isStarting ? L10n.t("voice.recording.preparingMicrophone") : L10n.t("voice.recording.dictating"))
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .accessibilityIdentifier("agent.voice.recording")
        if !voiceDictation.transcript.isEmpty {
          Text(voiceDictation.transcript)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(2)
        } else {
          Text(L10n.t("voice.recording.draftOnlyNotice"))
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }
      Spacer()
      Button(L10n.t("voice.recording.done")) {
        finishVoiceDictation()
      }
      .buttonStyle(.forgePrimary)
      .disabled(!voiceDictation.isRecording)
      .accessibilityIdentifier("agent.voice.finish")
      Button(L10n.t("voice.recording.cancel")) {
        voiceDictation.cancel()
      }
      .buttonStyle(.forgeGhost)
      .accessibilityIdentifier("agent.voice.cancel")
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
  }
}

/// Reusable draft-only voice dictation trigger button shared across Bot composers.
/// Captures transcript into the editable draft without ever auto-sending.
struct VoiceDictationTriggerButton: View {
  @ObservedObject var voiceDictation: AgentVoiceDictation
  let onInsertTranscript: (String) -> Void
  var targetSize: CGFloat = 28
  var iconSize: CGFloat = 12.5
  var cornerRadius: CGFloat = 14
  var accessibilityId: String = "composer.voiceDictation"
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    Button {
      if voiceDictation.isRecording {
        let captured = voiceDictation.transcript
        voiceDictation.stop()
        onInsertTranscript(captured)
      } else if voiceDictation.isStarting {
        voiceDictation.cancel()
      } else {
        Task { await voiceDictation.start() }
      }
    } label: {
      Group {
        if voiceDictation.isStarting {
          ProgressView()
            .controlSize(.mini)
        } else {
          ForgeIcon(
            systemName: voiceDictation.isRecording ? "mic.fill" : "mic",
            size: iconSize
          )
          .foregroundStyle(
            voiceDictation.isRecording
              ? theme.semantic.accent.color
              : theme.ink.secondary.color
          )
        }
      }
      .frame(width: targetSize, height: targetSize)
      .background(
        voiceDictation.isRecording
          ? theme.semantic.accent.color.opacity(0.14)
          : Color.clear,
        in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
      )
      .forgeHoverFill(cornerRadius: cornerRadius)
    }
    .buttonStyle(.plain)
    .help(
      voiceDictation.isRecording
        ? L10n.t("botComposer.finishVoiceInput")
        : L10n.t("botComposer.startVoiceInput")
    )
    .accessibilityLabel(
      voiceDictation.isRecording
        ? L10n.t("botComposer.finishVoiceInput")
        : L10n.t("botComposer.startVoiceInput")
    )
    .accessibilityIdentifier(accessibilityId)
  }
}

/// Shared inline voice dictation strip + macOS permission-recovery error banner for compact composers.
struct VoiceDictationInlineAccessory: View {
  @ObservedObject var voiceDictation: AgentVoiceDictation
  let onInsertTranscript: (String) -> Void
  @Environment(\.forgeTheme) private var theme

  private func finishDictation() {
    let captured = voiceDictation.transcript
    voiceDictation.stop()
    onInsertTranscript(captured)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if let error = voiceDictation.error, !error.isEmpty {
        HStack(spacing: 8) {
          Text(error)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(2)
            .textSelection(.enabled)
          Spacer(minLength: 4)
          if let missingPermission = voiceDictation.missingPermission {
            Button(L10n.t("settings.permissions.macos.openSettings")) { [weak voiceDictation] in
              MacOSPermissionMonitor.shared.registerPendingTaskResume(
                for: [missingPermission],
                label: L10n.t(missingPermission.titleKey)
              ) {
                voiceDictation?.cancel()
              }
              MacOSPermissionMonitor.shared.openSystemSettings(for: missingPermission)
            }
            .buttonStyle(.forgeGhost)
            .accessibilityIdentifier("voiceDictation.permissions.open.\(missingPermission.settingsPane)")
          }
          Button(L10n.t("botComposerRouting.close")) {
            voiceDictation.cancel()
          }
          .buttonStyle(.forgeGhost)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        )
      }

      if voiceDictation.isStarting || voiceDictation.isRecording {
        VoiceRecordingStrip(
          voiceDictation: voiceDictation,
          finishVoiceDictation: finishDictation
        )
      }
    }
  }
}
