import SwiftUI

/// Scheme 1 Precision Graphite Settings card for #743 Intelligent Model Routing,
/// #288 brokered connections summary, and #723 Autopilot readiness (#649 item 5).
struct DetaillessModelRoutingSection: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject var routingStore: DetaillessRoutingPolicyStore = .shared
  @Environment(\.forgeTheme) private var theme

  private var availableModels: [String] {
    let current = model.selectedApiModel.trimmingCharacters(in: .whitespacesAndNewlines)
    return current.isEmpty ? [] : [current]
  }

  var body: some View {
    ForgeSurfaceCard {
      HStack(spacing: 8) {
        VStack(alignment: .leading, spacing: 3) {
          Text("智能模型路由（#743）")
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text("默认 Auto 自动匹配最合适模型，仅在必要时使用全局偏好或严格锁定。")
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
        }
        Spacer(minLength: 8)
        ForgeStatusPill(
          status: model.selectedProviderReady ? .delivered : .waitingDecision,
          detail: model.selectedProviderReady ? "Provider 就绪" : "待配置 Provider"
        )
      }

      HStack(spacing: 12) {
        Text("路由模式")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 72, alignment: .leading)
        Picker("路由模式", selection: $routingStore.policy.selectionMode) {
          ForEach(DetaillessRoutingSelectionMode.allCases) { mode in
            Text(mode.label).tag(mode)
          }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
      }

      if routingStore.policy.selectionMode == .auto {
        HStack(spacing: 12) {
          Text("Auto 目标")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 72, alignment: .leading)
          Picker("Auto 目标", selection: $routingStore.policy.optimizeFor) {
            ForEach(DetaillessAutoOptimizeTarget.allCases) { target in
              Text(target.label).tag(target)
            }
          }
          .pickerStyle(.segmented)
          .labelsHidden()
        }
      }

      VStack(alignment: .leading, spacing: 5) {
        Text("生效优先级")
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(theme.ink.tertiary.color)
        Text(DetaillessRoutingPolicy.precedenceOrder.joined(separator: "  >  "))
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.75)

      HStack(spacing: 16) {
        ForgeClientMetadataRow(
          label: "当前生效",
          value: routingStore.policy.resolveEffectiveSelection(
            availableModelIds: availableModels
          ).precedence
        )
        ForgeClientMetadataRow(
          label: "凭据隔离 (#288)",
          value: "运行时 Broker 托管（不向模型暴露明文密钥）"
        )
      }
    }
    .accessibilityIdentifier("settings.detailless.model_routing")
  }
}
