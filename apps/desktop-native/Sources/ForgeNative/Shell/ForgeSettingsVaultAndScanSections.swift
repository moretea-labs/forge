import AppKit
import SwiftUI

/// Live Brokered Credential Vault section for `ForgeSettingsCredentialsView` (Forge #288).
/// Manages connection metadata, origin bindings, and least-privilege scopes without ever
/// exposing raw secret material to the UI or model context.
struct ForgeBrokeredCredentialVaultSection: View {
  @ObservedObject var model: NativeWorkspace
  @Environment(\.forgeTheme) private var theme

  @State private var showEnrollForm = false
  @State private var originInput = ""
  @State private var providerInput = ""
  @State private var accountInput = ""
  @State private var selectedProtocol = "browser_session"
  @State private var selectedScopes: Set<String> = ["read"]
  @State private var mfaRequiredForHighRisk = true
  @State private var busyRef: String?
  @State private var pendingRevoke: BrokeredCredentialConnectionItem?

  private static let protocolOptions: [(id: String, label: String)] = [
    ("browser_session", "浏览器会话"),
    ("oauth2", "OAuth 2.0"),
    ("api_key", "API Key"),
    ("local_vault", "本地凭据库"),
    ("imap_smtp", "IMAP / SMTP"),
    ("totp", "TOTP"),
  ]

  private static let scopeOptions: [(id: String, label: String, highRisk: Bool)] = [
    ("read", "读取", false),
    ("write", "写入", false),
    ("publish", "发布", true),
    ("delete", "删除", true),
    ("payment", "支付", true),
  ]

  private var activeCount: Int {
    model.brokeredCredentials.filter(\.isActive).count
  }

  private var hasHighRiskSelected: Bool {
    !selectedScopes.isDisjoint(with: ["publish", "delete", "payment"])
  }

  private var canSubmitEnrollment: Bool {
    let trimmedOrigin = originInput.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedProvider = providerInput.trimmingCharacters(in: .whitespacesAndNewlines)
    return !trimmedOrigin.isEmpty && !trimmedProvider.isEmpty && !selectedScopes.isEmpty
      && !model.brokeredCredentialsLoading
  }

  var body: some View {
    ForgeSurfaceCard {
      VStack(alignment: .leading, spacing: 10) {
        HStack(alignment: .center, spacing: 10) {
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
              Text("服务账号与 Workflow 凭据库")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              ForgeStatusPill(
                status: activeCount > 0 ? .delivered : .idleRequirement,
                detail: activeCount > 0 ? "\(activeCount) 个有效连接" : "尚未登记"
              )
            }
            Text("按域名与最小业务作用域登记外部账号连接（Forge #288）；原始 Cookie、密码或 Token 绝不进入模型上下文或界面。")
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .fixedSize(horizontal: false, vertical: true)
          }
          Spacer(minLength: 10)
          HStack(spacing: 6) {
            Button(showEnrollForm ? "收起表单" : "登记连接") {
              withAnimation(.easeInOut(duration: 0.16)) {
                showEnrollForm.toggle()
              }
            }
            .buttonStyle(.forgePrimary)

            Button {
              Task { await model.loadBrokeredCredentials() }
            } label: {
              if model.brokeredCredentialsLoading {
                ProgressView().controlSize(.small)
              } else {
                Label("刷新", systemImage: "arrow.clockwise")
              }
            }
            .buttonStyle(.forgeSecondary)
            .disabled(model.brokeredCredentialsLoading)
          }
        }

        if let error = model.brokeredCredentialsError, !error.isEmpty {
          Text(error)
            .font(.system(size: 11))
            .foregroundStyle(theme.semantic.decision.color)
        }

        if showEnrollForm {
          enrollmentForm
        }

        if model.brokeredCredentials.isEmpty {
          HStack(spacing: 10) {
            Image(systemName: "person.badge.key")
              .font(.system(size: 14))
              .foregroundStyle(theme.ink.tertiary.color)
            Text("暂无已登记的服务连接。点击右上角「登记连接」，可为浏览器会话、OAuth 或 Workflow 绑定受控凭据引用。")
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .fixedSize(horizontal: false, vertical: true)
          }
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(
            theme.surfaces.canvasOpaque.color,
            in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          )
        } else {
          VStack(alignment: .leading, spacing: 8) {
            ForEach(model.brokeredCredentials) { item in
              connectionRow(item)
            }
          }
          .padding(.top, 2)
        }
      }
    }
    .task {
      await model.loadBrokeredCredentials()
    }
    .confirmationDialog(
      "吊销此项凭据连接？",
      isPresented: Binding(
        get: { pendingRevoke != nil },
        set: { if !$0 { pendingRevoke = nil } }
      ),
      titleVisibility: .visible
    ) {
      if let item = pendingRevoke {
        Button("确认吊销", role: .destructive) {
          pendingRevoke = nil
          busyRef = item.credentialRef
          Task {
            await model.revokeBrokeredCredential(item.credentialRef, reason: "由用户在设置中心手动吊销")
            busyRef = nil
          }
        }
      }
      Button("取消", role: .cancel) { pendingRevoke = nil }
    } message: {
      if let item = pendingRevoke {
        Text("吊销「\(item.provider)（\(item.origin)）」后，依赖该引用的 Workflow 将无法继续自动使用此连接。")
      }
    }
  }

  private var enrollmentForm: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 6) {
        Text("快捷模板：")
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        presetChip("浏览器发布态") {
          selectedProtocol = "browser_session"
          providerInput = "内容发布平台"
          selectedScopes = ["read", "write", "publish"]
          mfaRequiredForHighRisk = true
        }
        presetChip("外部 OAuth 服务") {
          selectedProtocol = "oauth2"
          providerInput = "外部 OAuth 服务"
          selectedScopes = ["read", "write"]
          mfaRequiredForHighRisk = true
        }
        presetChip("只读 API 连接") {
          selectedProtocol = "api_key"
          providerInput = "只读数据源"
          selectedScopes = ["read"]
          mfaRequiredForHighRisk = false
        }
        Spacer(minLength: 0)
      }

      HStack(spacing: 10) {
        styledInputField(title: "服务名称", placeholder: "例如：创作平台 / 邮件服务", text: $providerInput)
        styledInputField(title: "来源 Origin（HTTPS）", placeholder: "https://example.com", text: $originInput)
      }

      styledInputField(title: "账号标识（选填）", placeholder: "例如：work-account 或 @handle", text: $accountInput)

      VStack(alignment: .leading, spacing: 5) {
        Text("凭据协议")
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        HStack(spacing: 6) {
          ForEach(Self.protocolOptions, id: \.id) { option in
            let active = selectedProtocol == option.id
            Button {
              selectedProtocol = option.id
            } label: {
              Text(option.label)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(active ? theme.semantic.accent.color : theme.ink.secondary.color)
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(
                  active ? theme.semantic.accentSoft.color : theme.surfaces.cardElevated.color,
                  in: Capsule()
                )
            }
            .buttonStyle(.plain)
          }
        }
      }

      VStack(alignment: .leading, spacing: 5) {
        Text("允许的业务作用域（最小权限）")
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        HStack(spacing: 6) {
          ForEach(Self.scopeOptions, id: \.id) { scope in
            let active = selectedScopes.contains(scope.id)
            Button {
              if active {
                if selectedScopes.count > 1 {
                  selectedScopes.remove(scope.id)
                }
              } else {
                selectedScopes.insert(scope.id)
                if scope.highRisk {
                  mfaRequiredForHighRisk = true
                }
              }
            } label: {
              HStack(spacing: 4) {
                Image(systemName: active ? "checkmark.circle.fill" : "circle")
                  .font(.system(size: 10))
                Text(scope.highRisk ? "\(scope.label)·高风险" : scope.label)
                  .font(.system(size: 11, weight: .medium))
              }
              .foregroundStyle(
                active
                  ? (scope.highRisk ? theme.semantic.decision.color : theme.semantic.accent.color)
                  : theme.ink.secondary.color
              )
              .padding(.horizontal, 9)
              .padding(.vertical, 5)
              .background(
                active
                  ? (scope.highRisk
                    ? theme.semantic.decision.color.opacity(0.14)
                    : theme.semantic.accentSoft.color)
                  : theme.surfaces.cardElevated.color,
                in: Capsule()
              )
            }
            .buttonStyle(.plain)
          }
        }
      }

      HStack(spacing: 8) {
        Button {
          if !hasHighRiskSelected {
            mfaRequiredForHighRisk.toggle()
          }
        } label: {
          HStack(spacing: 6) {
            Image(
              systemName: (hasHighRiskSelected || mfaRequiredForHighRisk)
                ? "checkmark.shield.fill"
                : "shield"
            )
            .font(.system(size: 11))
            Text(
              hasHighRiskSelected
                ? "已强制开启高风险操作人工确认 / MFA 闸门"
                : "高风险操作前要求人工确认 / MFA 闸门"
            )
            .font(.system(size: 11, weight: .medium))
          }
          .foregroundStyle(
            (hasHighRiskSelected || mfaRequiredForHighRisk)
              ? theme.semantic.delivered.color
              : theme.ink.secondary.color
          )
        }
        .buttonStyle(.plain)
        .disabled(hasHighRiskSelected)

        Spacer(minLength: 8)

        Button("取消") {
          showEnrollForm = false
        }
        .buttonStyle(.forgeGhost)

        Button("保存登记") {
          let orderedScopes = Self.scopeOptions.map(\.id).filter { selectedScopes.contains($0) }
          let effectiveMFA = hasHighRiskSelected ? true : mfaRequiredForHighRisk
          Task {
            let ok = await model.enrollBrokeredCredential(
              origin: originInput,
              protocolKind: selectedProtocol,
              provider: providerInput,
              account: accountInput.isEmpty ? nil : accountInput,
              allowedBusinessScopes: orderedScopes,
              mfaOrHumanGateRequiredForHighRisk: effectiveMFA
            )
            if ok {
              originInput = ""
              providerInput = ""
              accountInput = ""
              selectedScopes = ["read"]
              mfaRequiredForHighRisk = true
              showEnrollForm = false
            }
          }
        }
        .buttonStyle(.forgePrimary)
        .disabled(!canSubmitEnrollment)
      }
    }
    .padding(12)
    .background(
      theme.surfaces.canvasOpaque.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 1)
    )
  }

  private func connectionRow(_ item: BrokeredCredentialConnectionItem) -> some View {
    let isBusy = busyRef == item.credentialRef || model.brokeredCredentialsLoading
    return HStack(alignment: .top, spacing: 10) {
      ForgeStatusDot(status: item.isActive ? .delivered : .idleRequirement, size: 7)
        .padding(.top, 5)
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 7) {
          Text(item.provider)
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text(item.protocolLabel)
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(theme.surfaces.canvasOpaque.color, in: Capsule())
          ForgeStatusPill(
            status: item.isActive ? .delivered : .idleRequirement,
            detail: item.isActive ? "有效" : "已吊销"
          )
        }

        HStack(spacing: 8) {
          Text(item.origin)
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
            .truncationMode(.middle)
          if let account = item.account, !account.isEmpty {
            Text("· \(account)")
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.secondary.color)
          }
          if let expiry = item.expirySummary, item.isActive {
            Text("· \(expiry)")
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.tertiary.color)
          }
        }

        HStack(spacing: 5) {
          ForEach(item.allowedBusinessScopes, id: \.self) { scope in
            let highRisk = ["publish", "delete", "payment"].contains(scope)
            Text(scope)
              .font(.system(size: 10, weight: .medium, design: .monospaced))
              .foregroundStyle(highRisk ? theme.semantic.decision.color : theme.ink.secondary.color)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(
                highRisk
                  ? theme.semantic.decision.color.opacity(0.14)
                  : theme.surfaces.canvasOpaque.color,
                in: Capsule()
              )
          }
          if item.mfaOrHumanGateRequiredForHighRisk {
            Text("高风险人工闸门")
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(theme.semantic.delivered.color)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(theme.semantic.delivered.color.opacity(0.12), in: Capsule())
          }
        }

        if let reason = item.revokedReason, !reason.isEmpty, !item.isActive {
          Text("吊销说明：\(reason)")
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }
      Spacer(minLength: 8)

      if item.isActive {
        HStack(spacing: 6) {
          Button("续期 90 天") {
            busyRef = item.credentialRef
            Task {
              await model.refreshBrokeredCredential(item.credentialRef, ttlDays: 90)
              busyRef = nil
            }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(isBusy)

          Button("吊销") {
            pendingRevoke = item
          }
          .buttonStyle(.forgeGhost)
          .foregroundStyle(theme.semantic.failed.color)
          .disabled(isBusy)
        }
      }
    }
    .padding(11)
    .background(
      theme.surfaces.cardElevated.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
  }

  private func styledInputField(
    title: String,
    placeholder: String,
    text: Binding<String>
  ) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(title)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
      TextField(placeholder, text: text)
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .foregroundStyle(theme.ink.primary.color)
        .padding(.horizontal, 9)
        .padding(.vertical, 6)
        .background(
          theme.surfaces.input.color,
          in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
            .strokeBorder(theme.strokes.hairline.color, lineWidth: 1)
        )
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func presetChip(_ title: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(title)
        .font(.system(size: 10.5, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(theme.surfaces.cardElevated.color, in: Capsule())
    }
    .buttonStyle(.plain)
  }
}

/// Live read-only local security configuration scanner card for `ForgeSettingsAuthorizationsView`.
/// Mirrors `forge security scan` directly inside Settings while preserving the CLI copy action.
struct ForgeLocalSecurityScanSection: View {
  @ObservedObject var model: NativeWorkspace
  @Environment(\.forgeTheme) private var theme
  @State private var copiedSecurityCmd = false
  @State private var showScannedFiles = false

  private var pillStatus: ForgeTaskStatus {
    guard let report = model.securityScanReport else { return .idleRequirement }
    switch report.status {
    case "ok": return .delivered
    case "warn": return .waitingDecision
    case "fail": return .failed
    default: return .idleRequirement
    }
  }

  var body: some View {
    ForgeSurfaceCard {
      VStack(alignment: .leading, spacing: 10) {
        HStack(alignment: .center, spacing: 10) {
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
              Text("本机安全配置扫描")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              ForgeStatusPill(
                status: pillStatus,
                detail: model.securityScanReport?.statusLabel ?? "未扫描"
              )
            }
            Text("只读审计 ~/.claude/settings.json、~/.codex/hooks.json 与当前仓库 .vscode/tasks.json 中的高风险自动执行命令。")
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .fixedSize(horizontal: false, vertical: true)
          }
          Spacer(minLength: 10)
          HStack(spacing: 6) {
            Button {
              Task { await model.runLocalSecurityScan() }
            } label: {
              if model.securityScanLoading {
                ProgressView().controlSize(.small)
              } else {
                Label(
                  model.securityScanReport == nil ? "立即扫描" : "重新扫描",
                  systemImage: "shield.lefthalf.filled.badge.checkmark"
                )
              }
            }
            .buttonStyle(.forgePrimary)
            .disabled(model.securityScanLoading)

            Button(copiedSecurityCmd ? "已复制命令" : "复制 CLI") {
              NSPasteboard.general.clearContents()
              NSPasteboard.general.setString("forge security scan", forType: .string)
              copiedSecurityCmd = true
            }
            .buttonStyle(.forgeSecondary)
          }
        }

        if let error = model.securityScanError, !error.isEmpty {
          Text(error)
            .font(.system(size: 11))
            .foregroundStyle(theme.semantic.decision.color)
        }

        if let report = model.securityScanReport {
          HStack(spacing: 12) {
            metricBadge("已审计文件", value: "\(report.existingFileCount)/\(report.scannedFiles.count)", tone: theme.ink.primary.color)
            metricBadge("高风险", value: "\(report.activeHigh)", tone: report.activeHigh > 0 ? theme.semantic.failed.color : theme.semantic.delivered.color)
            metricBadge("中风险", value: "\(report.activeMedium)", tone: report.activeMedium > 0 ? theme.semantic.decision.color : theme.ink.secondary.color)
            metricBadge("已豁免", value: "\(report.reviewedCount)", tone: theme.ink.secondary.color)
            Spacer(minLength: 0)
            Button(showScannedFiles ? "隐藏文件列表" : "查看文件列表") {
              withAnimation(.easeInOut(duration: 0.14)) {
                showScannedFiles.toggle()
              }
            }
            .buttonStyle(.forgeGhost)
          }

          if showScannedFiles {
            VStack(alignment: .leading, spacing: 5) {
              ForEach(report.scannedFiles) { file in
                HStack(spacing: 8) {
                  ForgeStatusDot(
                    status: !file.exists ? .idleRequirement : (file.parseOk ? .delivered : .waitingDecision),
                    size: 6
                  )
                  Text(file.filePath)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(file.exists ? theme.ink.secondary.color : theme.ink.tertiary.color)
                    .lineLimit(1)
                    .truncationMode(.middle)
                  Spacer(minLength: 8)
                  Text(!file.exists ? "不存在" : (file.parseOk ? "已读取" : "JSON 异常"))
                    .font(.system(size: 10))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
              }
            }
            .padding(9)
            .background(
              theme.surfaces.canvasOpaque.color,
              in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
            )
          }

          if report.findings.isEmpty {
            HStack(spacing: 8) {
              Image(systemName: "checkmark.shield.fill")
                .font(.system(size: 12))
                .foregroundStyle(theme.semantic.delivered.color)
              Text("未发现高风险自动执行规则或异常配置。")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
              theme.surfaces.canvasOpaque.color,
              in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
            )
          } else {
            VStack(alignment: .leading, spacing: 8) {
              ForEach(report.findings) { finding in
                findingRow(finding)
              }
            }
          }
        } else {
          Text("forge security scan")
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
              theme.surfaces.cardElevated.color,
              in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
            )
            .textSelection(.enabled)
        }
      }
    }
  }

  private func metricBadge(_ label: String, value: String, tone: Color) -> some View {
    HStack(spacing: 5) {
      Text(label)
        .font(.system(size: 10.5))
        .foregroundStyle(theme.ink.tertiary.color)
      Text(value)
        .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
        .foregroundStyle(tone)
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 4)
    .background(theme.surfaces.cardElevated.color, in: Capsule())
  }

  private func findingRow(_ finding: LocalSecurityFindingItem) -> some View {
    let isHigh = finding.severity.lowercased() == "high"
    return VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 7) {
        ForgeStatusPill(
          status: finding.reviewed ? .idleRequirement : (isHigh ? .failed : .waitingDecision),
          detail: finding.reviewed ? "已豁免" : (isHigh ? "高风险" : "中风险")
        )
        Text(finding.title)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer(minLength: 8)
        Text(finding.ruleId)
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      Text(finding.filePath)
        .font(.system(size: 10.5, design: .monospaced))
        .foregroundStyle(theme.ink.tertiary.color)
        .lineLimit(1)
        .truncationMode(.middle)
      if !finding.detail.isEmpty {
        Text(finding.detail)
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }
      if !finding.snippet.isEmpty {
        Text(finding.snippet)
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(theme.ink.secondary.color)
          .padding(.horizontal, 8)
          .padding(.vertical, 5)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(
            theme.surfaces.cardElevated.color,
            in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          )
          .textSelection(.enabled)
      }
    }
    .padding(10)
    .background(
      theme.surfaces.canvasOpaque.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
  }
}
