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
              Text("\(botName) · 子系统助手")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              Text("针对「\(subsystemTitle)」提问或提交反馈")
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
            .help("回到原入口页")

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
            .help("收起悬浮助手")
          }

          if let sentQuestion {
            VStack(alignment: .leading, spacing: 6) {
              Text("你：\(sentQuestion)")
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.secondary.color)
                .lineLimit(2)

              if isBusy {
                HStack(spacing: 6) {
                  ProgressView()
                    .controlSize(.mini)
                  Text("正在结合子系统数据思考…")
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
            TextField("提问数据、优化视图或提交反馈…", text: $promptText)
              .textFieldStyle(.plain)
              .font(.system(size: 12))
              .onSubmit { submitQuestion() }

            Button {
              submitQuestion()
            } label: {
              ForgeIcon(systemName: "paperplane.fill", size: 11.5)
                .foregroundStyle(.white)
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
        .background(
          theme.surfaces.canvasOpaque.color,
          in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 14, style: .continuous)
            .stroke(theme.strokes.hairline.color.opacity(0.9), lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.14), radius: 16, x: 0, y: 6)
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
            Text("向 \(botName) 提问 / 反馈")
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
          .shadow(color: Color.black.opacity(0.12), radius: 10, x: 0, y: 4)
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
