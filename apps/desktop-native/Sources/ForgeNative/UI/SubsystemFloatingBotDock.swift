import SwiftUI

/// Floating Bot feedback & Q&A overlay anchored on top of an active Subsystem workspace.
struct SubsystemFloatingBotDock: View {
  let botName: String
  let mascotStyle: ForgeBotMascotStyle
  let isBusy: Bool
  let latestAssistantReply: String?
  let subsystemTitle: String
  let onSubmitQuestion: (String) -> Void
  let onReturnToChat: () -> Void
  var onDismiss: (() -> Void)? = nil

  @State private var expanded = true
  @State private var promptText = ""
  @State private var sentQuestion: String?
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .trailing, spacing: 8) {
      if expanded {
        VStack(alignment: .leading, spacing: 10) {
          HStack(spacing: 8) {
            ForgeBotMascotView(
              isTyping: isBusy,
              overrideStyle: mascotStyle,
              scale: 0.22
            )
            .frame(width: 22, height: 22)

            VStack(alignment: .leading, spacing: 1) {
              Text(L10n.t("subsystem.botDock.titleFormat", "\(botName)"))
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              Text(L10n.t("subsystem.botDock.askOrFeedbackForSubsystem", "\(subsystemTitle)"))
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.secondary.color)
                .lineLimit(1)
            }

            Spacer(minLength: 4)

            Button {
              onReturnToChat()
            } label: {
              ForgeIcon(systemName: "arrow.up.left.and.arrow.down.right", size: 10.5)
                .foregroundStyle(theme.ink.secondary.color)
                .frame(width: 24, height: 24)
                .forgeHoverFill(cornerRadius: 6)
            }
            .buttonStyle(.plain)
            .help(L10n.t("subsystem.botDock.returnToOriginPage"))
            .accessibilityLabel(L10n.t("subsystem.botDock.returnToOriginPage"))

            Button {
              if let onDismiss {
                onDismiss()
              } else {
                withAnimation(.easeInOut(duration: 0.16)) {
                  expanded = false
                }
              }
            } label: {
              ForgeIcon(.chevronDown, size: 10.5)
                .foregroundStyle(theme.ink.secondary.color)
                .frame(width: 24, height: 24)
                .forgeHoverFill(cornerRadius: 6)
            }
            .buttonStyle(.plain)
            .help(L10n.t("subsystem.botDock.collapseFloatingAssistant"))
            .accessibilityLabel(L10n.t("subsystem.botDock.collapseFloatingAssistant"))
          }

          if let sentQuestion {
            VStack(alignment: .leading, spacing: 6) {
              Text(L10n.t("subsystem.botDock.userMessagePrefix", "\(sentQuestion)"))
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.secondary.color)
                .lineLimit(2)

              if isBusy {
                HStack(spacing: 6) {
                  ProgressView()
                    .controlSize(.mini)
                  Text(L10n.t("subsystem.botDock.thinkingWithData"))
                    .font(.system(size: 11))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
              } else if let reply = latestAssistantReply, !reply.isEmpty {
                ForgeScrollView {
                  Text(reply)
                    .font(.system(size: 11.5))
                    .foregroundStyle(theme.ink.primary.color)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 110)
              }
            }
            .padding(9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 9, style: .continuous)
            )
          }

          HStack(spacing: 6) {
            TextField(L10n.t("subsystem.botDock.inputPlaceholder"), text: $promptText)
              .textFieldStyle(.plain)
              .font(.system(size: 12))
              .onSubmit { submitQuestion() }

            Button {
              submitQuestion()
            } label: {
              ForgeIcon(systemName: "paperplane.fill", size: 11.5)
                .foregroundStyle(theme.semantic.primaryButtonForeground.color)
                .frame(width: 26, height: 26)
                .background(
                  promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? theme.ink.tertiary.color.opacity(0.4)
                    : theme.semantic.accent.color,
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
            }
            .buttonStyle(.plain)
            .disabled(promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isBusy)
            .help(L10n.t("botSpotlight.sendEnter"))
            .accessibilityLabel(L10n.t("botSpotlight.sendEnter"))
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
          .background(
            theme.surfaces.canvasRecessed.color,
            in: RoundedRectangle(cornerRadius: 9, style: .continuous)
          )
        }
        .padding(12)
        .frame(width: 340)
        .forgeElevatedSurface(
          cornerRadius: 14,
          surfaceColor: theme.surfaces.canvasOpaque.color
        )
        .transition(.move(edge: .bottom).combined(with: .opacity))
      } else {
        Button {
          withAnimation(.easeInOut(duration: 0.16)) {
            expanded = true
          }
        } label: {
          HStack(spacing: 7) {
            ForgeBotMascotView(
              isTyping: isBusy,
              overrideStyle: mascotStyle,
              scale: 0.21
            )
            .frame(width: 20, height: 20)
            Text(L10n.t("subsystem.botDock.askOrFeedbackButton", "\(botName)"))
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          .background(
            theme.surfaces.canvasOpaque.color,
            in: Capsule()
          )
          .overlay(
            Capsule()
              .stroke(theme.strokes.hairline.color.opacity(0.9), lineWidth: 1)
          )
          .shadow(
            color: theme.elevatedShadow.key.color.color,
            radius: theme.elevatedShadow.key.radius,
            x: 0,
            y: theme.elevatedShadow.key.y
          )
        }
        .buttonStyle(.plain)
      }
    }
    .padding(.trailing, 18)
    .padding(.bottom, 18)
  }

  private func submitQuestion() {
    let trimmed = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    sentQuestion = trimmed
    promptText = ""
    onSubmitQuestion(trimmed)
  }
}
