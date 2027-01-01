import SwiftUI

/// Determines whether an Activity item supports non-disruptive live steering notes.
enum ActivitySteeringEligibility {
  static func isEligible(_ item: DetaillessActivityItem) -> Bool {
    guard let runId = item.runId?.trimmingCharacters(in: .whitespacesAndNewlines), !runId.isEmpty else {
      return false
    }
    return item.actuallyRunning || item.status == .running || item.status == .queued
  }
}

/// Compact inline live steering composer & timeline receipt inside an active BotRun card.
struct ActivitySteeringComposer: View {
  let runId: String
  let onSend: (String, String) async throws -> BotSteeringNote
  let onLoad: ((String) async -> [BotSteeringNote])?
  var onLoadThrowing: ((String) async throws -> [BotSteeringNote])? = nil

  @State private var draft = ""
  @StateObject private var voiceDictation = AgentVoiceDictation()
  @State private var isSending = false
  @State private var isLoading = false
  @State private var refreshToken = 0
  @State private var showAllNotes = false
  @State private var notes: [BotSteeringNote] = []
  @State private var errorText: String? = nil
  @Environment(\.forgeTheme) private var theme

  private var canSend: Bool {
    !isSending && !voiceDictation.blocksSend && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private var visibleNotes: [BotSteeringNote] {
    let ordered = Array(notes.reversed())
    return showAllNotes ? ordered : Array(ordered.prefix(3))
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      VoiceDictationInlineAccessory(voiceDictation: voiceDictation) { transcript in
        draft = AgentVoiceDictation.mergedDraft(draft, transcript: transcript)
      }

      HStack(spacing: 6) {
        TextField(L10n.t("activityCorner.steer.placeholder"), text: $draft)
          .textFieldStyle(.plain)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.primary.color)
          .onSubmit {
            submit()
          }

        VoiceDictationTriggerButton(
          voiceDictation: voiceDictation,
          onInsertTranscript: { transcript in
            draft = AgentVoiceDictation.mergedDraft(draft, transcript: transcript)
          },
          targetSize: 22,
          iconSize: 10.5,
          cornerRadius: 6,
          accessibilityId: "activityCorner.steer.voiceDictation"
        )

        Button {
          submit()
        } label: {
          Group {
            if isSending {
              ProgressView()
                .controlSize(.mini)
            } else {
              ForgeIcon(.arrowUp, size: 11)
            }
          }
          .frame(width: 22, height: 22)
          .foregroundStyle(canSend ? theme.semantic.accent.color : theme.ink.tertiary.color)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .help(L10n.t("activityCorner.steer.sendHint"))
        .accessibilityLabel(L10n.t("activityCorner.steer.sendHint"))

        if onLoadThrowing != nil || onLoad != nil {
          Button {
            refreshToken &+= 1
          } label: {
            Group {
              if isLoading {
                ProgressView()
                  .controlSize(.mini)
              } else {
                ForgeIcon(.rotateCw, size: 10.5)
              }
            }
            .frame(width: 20, height: 22)
            .foregroundStyle(theme.ink.tertiary.color)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(isLoading)
          .help(L10n.t("activityCorner.steer.refreshHint"))
          .accessibilityLabel(L10n.t("activityCorner.steer.refreshHint"))
        }
      }
      .padding(.horizontal, 8)
      .padding(.vertical, 4)
      .background(
        theme.surfaces.card.color,
        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 7, style: .continuous)
          .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
      )

      if let errorText {
        HStack(spacing: 5) {
          ForgeIcon(.alertTriangle, size: 10)
            .foregroundStyle(theme.semantic.decision.color)
          Text(errorText)
            .font(.system(size: 10.5))
            .foregroundStyle(theme.semantic.decision.color)
            .lineLimit(2)
            .frame(maxWidth: .infinity, alignment: .leading)
          Button {
            self.errorText = nil
          } label: {
            ForgeIcon(.x, size: 9)
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .buttonStyle(.plain)
          .help(L10n.t("botComposerRouting.close"))
          .accessibilityLabel(L10n.t("botComposerRouting.close"))
        }
      }

      if !notes.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          ForEach(visibleNotes, id: \.noteId) { (note: BotSteeringNote) in
            HStack(alignment: .top, spacing: 6) {
              Circle()
                .fill(
                  note.isAcknowledged
                    ? theme.semantic.delivered.color
                    : theme.semantic.accent.color
                )
                .frame(width: 5, height: 5)
                .padding(.top, 5)
              VStack(alignment: .leading, spacing: 1) {
                Text(note.text)
                  .font(.system(size: 10.5))
                  .foregroundStyle(theme.ink.secondary.color)
                  .lineLimit(2)
                  .frame(maxWidth: .infinity, alignment: .leading)
                Text(
                  [
                    note.isAcknowledged
                      ? L10n.t("activityCorner.steer.acknowledged")
                      : L10n.t("activityCorner.steer.pending"),
                    TaskRelativeTimeFormatter.relativeLabel(for: note.createdAt) ?? "",
                  ]
                  .filter { !$0.isEmpty }
                  .joined(separator: " · ")
                )
                .font(.system(size: 9.5))
                .foregroundStyle(theme.ink.tertiary.color)
              }
            }
          }
          if notes.count > 3 {
            Button {
              showAllNotes.toggle()
            } label: {
              HStack(spacing: 4) {
                Text(
                  showAllNotes
                    ? L10n.t("activityCorner.steer.showLess")
                    : L10n.t("activityCorner.steer.showAll", "\(notes.count)")
                )
                .font(.system(size: 10, weight: .medium))
                ForgeIcon(showAllNotes ? .chevronUp : .chevronDown, size: 9)
              }
              .foregroundStyle(theme.semantic.accent.color)
              .padding(.top, 2)
            }
            .buttonStyle(.plain)
          }
        }
        .padding(.top, 2)
      }
    }
    .padding(.top, 4)
    .task(id: "\(runId)-\(refreshToken)") {
      await loadNotes()
    }
  }

  static func presentableError(
    _ rawMessage: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> String {
    ForgeBridgeErrorLocalizer.presentableNotice(rawMessage, language: language).message
  }

  private func loadNotes() async {
    guard onLoadThrowing != nil || onLoad != nil else { return }
    let targetRunId = runId
    isLoading = true
    defer {
      if runId == targetRunId {
        isLoading = false
      }
    }
    if let onLoadThrowing {
      do {
        let loaded = try await onLoadThrowing(targetRunId)
        guard !Task.isCancelled, runId == targetRunId else { return }
        notes = loaded
        errorText = nil
      } catch {
        guard !Task.isCancelled, runId == targetRunId else { return }
        errorText = Self.presentableError(error.localizedDescription)
      }
    } else if let onLoad {
      let loaded = await onLoad(targetRunId)
      guard !Task.isCancelled, runId == targetRunId else { return }
      notes = loaded
    }
  }

  private func submit() {
    let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, !isSending, !voiceDictation.blocksSend else { return }
    let targetRunId = runId
    isSending = true
    errorText = nil
    Task {
      defer {
        if runId == targetRunId {
          isSending = false
        }
      }
      do {
        let saved = try await onSend(targetRunId, trimmed)
        guard !Task.isCancelled, runId == targetRunId else { return }
        notes.removeAll { $0.noteId == saved.noteId }
        notes.append(saved)
        draft = ""
      } catch {
        guard !Task.isCancelled, runId == targetRunId else { return }
        errorText = Self.presentableError(error.localizedDescription)
      }
    }
  }
}
