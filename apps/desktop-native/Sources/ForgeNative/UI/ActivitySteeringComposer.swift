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

  @State private var draft = ""
  @State private var isSending = false
  @State private var notes: [BotSteeringNote] = []
  @State private var errorText: String? = nil
  @Environment(\.forgeTheme) private var theme

  private var canSend: Bool {
    !isSending && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      HStack(spacing: 6) {
        TextField(L10n.t("activityCorner.steer.placeholder"), text: $draft)
          .textFieldStyle(.plain)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.primary.color)
          .onSubmit {
            submit()
          }

        Button {
          submit()
        } label: {
          Group {
            if isSending {
              ProgressView()
                .controlSize(.mini)
            } else {
              ForgeIcon(systemName: "paperplane", size: 11)
            }
          }
          .frame(width: 22, height: 22)
          .foregroundStyle(canSend ? theme.semantic.accent.color : theme.ink.tertiary.color)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .help(L10n.t("activityCorner.steer.sendHint"))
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
          ForgeIcon(systemName: "exclamationmark.triangle", size: 10)
            .foregroundStyle(theme.semantic.decision.color)
          Text(errorText)
            .font(.system(size: 10.5))
            .foregroundStyle(theme.semantic.decision.color)
            .lineLimit(2)
            .frame(maxWidth: .infinity, alignment: .leading)
          Button {
            self.errorText = nil
          } label: {
            ForgeIcon(systemName: "xmark", size: 9)
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .buttonStyle(.plain)
        }
      }

      if !notes.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          ForEach(Array(notes.suffix(3).reversed()), id: \.noteId) { (note: BotSteeringNote) in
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
        }
        .padding(.top, 2)
      }
    }
    .padding(.top, 4)
    .task(id: runId) {
      guard let onLoad else { return }
      let loaded = await onLoad(runId)
      guard !Task.isCancelled else { return }
      notes = loaded
    }
  }

  private func submit() {
    let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, !isSending else { return }
    isSending = true
    errorText = nil
    Task {
      defer { isSending = false }
      do {
        let saved = try await onSend(runId, trimmed)
        notes.removeAll { $0.noteId == saved.noteId }
        notes.append(saved)
        draft = ""
      } catch {
        errorText = error.localizedDescription
      }
    }
  }
}
