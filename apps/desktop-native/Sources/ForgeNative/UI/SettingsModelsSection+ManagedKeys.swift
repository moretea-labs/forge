import SwiftUI

extension SettingsModelsSection {
  var managedApiKeysSection: some View {
      ForgeOpenSection(
        "受管 API 密钥",
        subtitle: "由本地受管凭据存储安全保管的模型接口密钥，支持轮换、启停授权与删除。",
        showTopDivider: true
      ) {
        HStack {
          Button(showNewKeyForm ? "收起新建表单" : "新建受管密钥") {
            showNewKeyForm.toggle()
          }
          .buttonStyle(.forgeSecondary)
          Spacer()
        }

        if let notice = managedKeyNotice {
          HStack(spacing: 8) {
            ForgeIcon(
              systemName: notice.isError ? "exclamationmark.triangle" : "checkmark.circle",
              size: 11.5
            )
            .foregroundStyle(
              notice.isError ? theme.semantic.decision.color : theme.semantic.delivered.color)
            Text(notice.text)
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
            Spacer()
            Button("关闭") { managedKeyNotice = nil }
              .buttonStyle(.forgeGhost)
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          .background(
            theme.surfaces.canvasRecessed.color,
            in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          )
        }

        if showNewKeyForm {
          VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
              TextField("Endpoint URL（例如 https://api.openai.com/v1）", text: $newKeyEndpoint)
                .textFieldStyle(.plain)
                .font(.system(size: 12))
                .padding(.horizontal, 10)
                .frame(height: 30)
                .background(
                  theme.surfaces.input.color,
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous))

              TextField("标签名称（可选）", text: $newKeyLabel)
                .textFieldStyle(.plain)
                .font(.system(size: 12))
                .padding(.horizontal, 10)
                .frame(width: 180, height: 30)
                .background(
                  theme.surfaces.input.color,
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous))

              Button("创建并授权") {
                let ep = newKeyEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !ep.isEmpty else { return }
                managedKeyNotice = nil
                Task {
                  if let ref = await model.createManagedApiCredential(
                    endpoint: ep,
                    label: newKeyLabel.isEmpty ? nil : newKeyLabel
                  ) {
                    managedKeyNotice = ("已创建受管密钥：\(ref)", false)
                    newKeyEndpoint = ""
                    newKeyLabel = ""
                    showNewKeyForm = false
                  } else {
                    managedKeyNotice = (model.error ?? "创建受管密钥失败，请重试。", true)
                  }
                }
              }
              .buttonStyle(.forgePrimary)
              .disabled(
                newKeyEndpoint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                  || settingsStore.loading)
            }
          }
          .padding(12)
          .background(
            theme.surfaces.canvasRecessed.color,
            in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          )
        }

        if settingsStore.managedApiCredentials.isEmpty {
          ForgeInlineEmptyNotice("暂无受管 API 密钥。")
        } else {
          ForgeListContainer {
            ForEach(
              Array(settingsStore.managedApiCredentials.enumerated()), id: \.element.credentialRef
            ) {
              idx, cred in
              ForgeListRow(
                showDivider: idx < settingsStore.managedApiCredentials.count - 1, verticalPadding: 9
              ) {
                HStack(spacing: 10) {
                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                      Text(cred.label)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(theme.ink.primary.color)
                      ForgeMetaBadge(
                        text: cred.authorized ? "已授权" : "未授权",
                        tone: cred.authorized ? .positive : .neutral,
                        showDot: true
                      )
                    }
                    Text("\(cred.endpoint) · \(cred.credentialRef)")
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.tertiary.color)
                      .lineLimit(1)
                      .truncationMode(.middle)
                  }
                  Spacer()
                  Button(cred.authorized ? "撤销授权" : "授权") {
                    let targetAuthorized = !cred.authorized
                    managedKeyNotice = nil
                    Task {
                      let ok = await model.setManagedApiCredentialAuthorization(
                        cred.credentialRef, authorized: targetAuthorized)
                      if ok {
                        managedKeyNotice = (
                          targetAuthorized
                            ? "已授权受管密钥「\(cred.label)」。"
                            : "已撤销受管密钥「\(cred.label)」授权。",
                          false
                        )
                      } else {
                        managedKeyNotice = (
                          model.error
                            ?? (targetAuthorized ? "授权受管密钥失败，请重试。" : "撤销授权失败，请重试。"),
                          true
                        )
                      }
                    }
                  }
                  .buttonStyle(.forgeGhost)
                  .disabled(settingsStore.loading)
                  Button("轮换") {
                    managedKeyNotice = nil
                    Task {
                      let ok = await model.rotateManagedApiCredential(cred.credentialRef)
                      if ok {
                        managedKeyNotice = ("已轮换受管密钥「\(cred.label)」。", false)
                      } else {
                        managedKeyNotice = (model.error ?? "轮换受管密钥失败，请重试。", true)
                      }
                    }
                  }
                  .buttonStyle(.forgeGhost)
                  .disabled(settingsStore.loading)
                  Button("删除") {
                    managedKeyNotice = nil
                    Task {
                      let ok = await model.deleteManagedApiCredential(cred.credentialRef)
                      if ok {
                        managedKeyNotice = ("已删除受管密钥「\(cred.label)」。", false)
                      } else {
                        managedKeyNotice = (model.error ?? "删除受管密钥失败，请重试。", true)
                      }
                    }
                  }
                  .buttonStyle(.forgeDestructive)
                  .disabled(settingsStore.loading)
                }
              }
            }
          }
        }
      }
  }
}
