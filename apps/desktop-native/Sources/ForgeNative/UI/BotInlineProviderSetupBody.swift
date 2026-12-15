import ForgeExtensionHost
import SwiftUI

struct BotInlineProviderSetupBody: View {
  let item: BotInlineSystemItem
  let context: BotInlineCardContext

  @State private var labelText = "OpenAI"
  @State private var endpointText = "https://api.openai.com/v1"
  @State private var modelText = "gpt-4o"
  @State private var apiProtocol = "openai_responses"
  @State private var selectedCredentialRef: String = ""
  @State private var saving = false
  @State private var codexBusy = false
  @State private var feedback: (text: String, isError: Bool)?
  @Environment(\.forgeTheme) private var theme

  private let protocols: [(id: String, title: String)] = [
    ("openai_responses", "Responses"),
    ("openai_chat", "Chat Completions"),
    ("anthropic_messages", "Anthropic"),
  ]

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if let resolved = item.resolvedSummary {
        HStack(spacing: 6) {
          ForgeIcon(.checkCircle, size: 13)
            .foregroundStyle(theme.semantic.delivered.color)
          Text(resolved)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
        }
      }

      if let feedback {
        HStack(spacing: 6) {
          ForgeIcon(
            systemName: feedback.isError ? "exclamationmark.triangle" : "checkmark.circle",
            size: 11.5
          )
          .foregroundStyle(
            feedback.isError ? theme.semantic.decision.color : theme.semantic.delivered.color)
          Text(feedback.text)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
      }

      // 1. ChatGPT · Codex quick status row
      HStack(spacing: 8) {
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            Text("ChatGPT · Codex")
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            if context.codexStatus?.signedIn == true {
              ForgeMetaBadge(
                text: context.codexStatus?.planType ?? "已登录",
                tone: .positive,
                showDot: true
              )
            } else {
              ForgeMetaBadge(
                text: context.codexStatus?.installed == true ? "未登录" : "未检测",
                tone: .caution,
                showDot: true
              )
            }
          }
          Text(context.codexStatus?.email ?? "使用 Codex 订阅额度直接对话")
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
        }
        Spacer(minLength: 4)
        Button(codexBusy ? "处理中…" : "检查") {
          codexBusy = true
          Task {
            await context.onCheckCodexStatus()
            codexBusy = false
          }
        }
        .buttonStyle(.forgeGhost)
        .disabled(codexBusy)

        if context.codexStatus?.signedIn == true {
          Button("启用") {
            context.onSelectModelRoute(
              BotModelRouteOption(
                id: "codex_chatgpt",
                providerId: "codex_chatgpt",
                title: "ChatGPT · Codex",
                subtitle: "Codex OAuth 会话",
                isActive: true,
                cooldownSeconds: nil
              )
            )
            feedback = ("已切换为 ChatGPT · Codex 会话。", false)
          }
          .buttonStyle(.forgeSecondary)
        } else if context.codexStatus?.installed == true {
          Button(codexBusy ? "登录中…" : "登录") {
            codexBusy = true
            Task {
              let err = await context.onLoginCodex()
              codexBusy = false
              if let err {
                feedback = (err, true)
              } else {
                feedback = ("ChatGPT · Codex 登录成功。", false)
              }
            }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(codexBusy)
        }
      }
      .padding(10)
      .background(
        theme.surfaces.canvasRecessed.color,
        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
      )

      // 2. Quick API Provider inline form
      VStack(alignment: .leading, spacing: 7) {
        Text("快速配置 API Provider")
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(theme.ink.secondary.color)

        HStack(spacing: 6) {
          TextField("名称（如 OpenAI）", text: $labelText)
            .textFieldStyle(.plain)
            .font(.system(size: 12))
            .padding(.horizontal, 9)
            .frame(height: 28)
            .background(
              theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))

          TextField("模型（如 gpt-4o）", text: $modelText)
            .textFieldStyle(.plain)
            .font(.system(size: 12, design: .monospaced))
            .padding(.horizontal, 9)
            .frame(height: 28)
            .background(
              theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }

        TextField("Endpoint URL（如 https://api.openai.com/v1）", text: $endpointText)
          .textFieldStyle(.plain)
          .font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 9)
          .frame(height: 28)
          .background(
            theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))

        HStack(spacing: 5) {
          ForEach(protocols, id: \.id) { proto in
            let selected = apiProtocol == proto.id
            Button(proto.title) {
              apiProtocol = proto.id
              if proto.id == "anthropic_messages" && modelText == "gpt-4o" {
                modelText = "claude-sonnet-4-20250514"
              }
            }
            .buttonStyle(.plain)
            .font(.system(size: 10.5, weight: selected ? .semibold : .medium))
            .foregroundStyle(selected ? theme.semantic.accent.color : theme.ink.secondary.color)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
              selected ? theme.semantic.accentSoft.color : theme.surfaces.canvasRecessed.color,
              in: Capsule()
            )
          }
        }

        if !context.managedCredentials.isEmpty {
          HStack(spacing: 6) {
            Text("关联凭据：")
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
            ForgeFlatMenuTrigger(
              systemName: "key",
              helpText: "选择已登记的受管 API 密钥",
              title: context.managedCredentials.first(where: {
                $0.credentialRef == selectedCredentialRef
              })?.label ?? "暂不绑定（仅本机）"
            ) {
              Button("暂不绑定（仅本机）") { selectedCredentialRef = "" }
              Divider()
              ForEach(context.managedCredentials, id: \.credentialRef) { cred in
                Button(cred.label) { selectedCredentialRef = cred.credentialRef }
              }
            }
            Spacer(minLength: 0)
            Button("凭据管理") { context.onOpenCredentialVault() }
              .buttonStyle(.forgeGhost)
          }
        }
      }

      HStack(spacing: 8) {
        Button(saving ? "保存中…" : "保存并启用") {
          let label = labelText.trimmingCharacters(in: .whitespacesAndNewlines)
          let ep = endpointText.trimmingCharacters(in: .whitespacesAndNewlines)
          let mod = modelText.trimmingCharacters(in: .whitespacesAndNewlines)
          guard !ep.isEmpty, !mod.isEmpty else {
            feedback = ("请填写 Endpoint URL 和模型名称。", true)
            return
          }
          saving = true
          Task {
            let err = await context.onSaveQuickProvider(
              label.isEmpty ? mod : label,
              ep,
              mod,
              apiProtocol,
              selectedCredentialRef.isEmpty ? nil : selectedCredentialRef
            )
            saving = false
            if let err {
              feedback = (err, true)
            } else {
              feedback = ("已保存并启用 \(label.isEmpty ? mod : label)（\(mod)）。", false)
            }
          }
        }
        .buttonStyle(.forgePrimary)
        .disabled(saving)

        Button("前往设置详细配置 →") {
          context.onOpenSettingsModels()
        }
        .buttonStyle(.forgeSecondary)
      }
    }
  }
}
