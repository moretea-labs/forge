import SwiftUI

/// Shared presentation of canonical UserRequest actions.
/// Recording a product decision is not a permission grant or delivery acceptance.
struct UserRequestDecisionActions: View {
  let request: UserRequestDetail
  let isBusy: Bool
  let onDecision: (String) -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    if request.status == "pending" {
      if request.supportsGenericDecision {
        Button(isBusy ? "处理中…" : "同意") { onDecision("approved") }
          .buttonStyle(.forgePrimary)
          .disabled(isBusy)
        Button("拒绝") { onDecision("rejected") }
          .buttonStyle(.forgeSecondary)
          .disabled(isBusy)
      } else {
        switch request.actionRequired {
        case "login":
          Button("前往连接设置") {
            NotificationCenter.default.post(
              name: .forgeOpenSettingsTab, object: SettingsTab.credentials)
          }
          .buttonStyle(.forgeSecondary)
        case "grant_permission":
          Button("前往权限设置") {
            NotificationCenter.default.post(
              name: .forgeOpenSettingsTab, object: SettingsTab.security)
          }
          .buttonStyle(.forgeSecondary)
        case "confirm_destructive":
          Text("请在原操作中核对影响并确认")
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
        default:
          Text("请在对应的可信操作界面处理")
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
        }
      }
    }
  }
}
