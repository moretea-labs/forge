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
