import AppKit
import ApplicationServices
import CoreGraphics
import SwiftUI

/// Dedicated Credentials & Keychain Vault management view inside Settings.
/// Wires live managed API credentials in macOS Keychain and lays out the
/// upcoming Workflow / Service Credential Vault architecture clearly.
struct ForgeSettingsCredentialsView: View {
  @ObservedObject var model: NativeWorkspace
  @Environment(\.forgeTheme) private var theme
  @State private var busyCredentialRef: String?
  @State private var credentialToDelete: ManagedApiCredentialDetail?

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: theme.metrics.sectionGap) {
        // Section 1: Live macOS Keychain API Credentials
        ForgeSurfaceCard {
          HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
              HStack(spacing: 8) {
                Text("已托管 API 密钥（macOS 钥匙串）")
                  .font(.system(size: 13.5, weight: .semibold))
                  .foregroundStyle(theme.ink.primary.color)
                ForgeStatusPill(
                  status: model.managedApiCredentials.isEmpty ? .idleRequirement : .delivered,
                  detail: "\(model.managedApiCredentials.count) 项"
                )
              }
              Text("所有密钥仅保存在本机 macOS Keychain 中，绝不注入模型上下文；可在此统一轮换、撤销授权或删除。")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 10)
            Button {
              Task { await model.loadSettingsPage() }
            } label: {
              if model.settingsLoading {
                ProgressView().controlSize(.small)
              } else {
                Label("刷新", systemImage: "arrow.clockwise")
              }
            }
            .buttonStyle(.forgeSecondary)
            .disabled(model.settingsLoading)
          }

          if model.managedApiCredentials.isEmpty {
            HStack(spacing: 10) {
              Image(systemName: "key.horizontal")
                .font(.system(size: 14))
                .foregroundStyle(theme.ink.tertiary.color)
              Text("暂无托管密钥。前往「模型与路由」添加协议配置后，可从剪贴板安全导入 API Key。")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
            }
            .padding(.top, 4)
          } else {
            VStack(alignment: .leading, spacing: 8) {
              ForEach(model.managedApiCredentials) { credential in
                credentialRow(credential)
              }
            }
            .padding(.top, 4)
          }
        }

        // Section 2: Live Brokered Service & Workflow Credential Vault (Forge #288)
        ForgeBrokeredCredentialVaultSection(model: model)
      }
      .padding(theme.metrics.canvasPadding)
      .frame(maxWidth: 840, alignment: .leading)
      .frame(maxWidth: .infinity, alignment: .center)
    }
    .task {
      await model.loadSettingsPage()
    }
    .alert(
      "删除托管密钥？",
      isPresented: Binding(
        get: { credentialToDelete != nil },
        set: { if !$0 { credentialToDelete = nil } }
      )
    ) {
      Button("删除", role: .destructive) {
        guard let target = credentialToDelete else { return }
        credentialToDelete = nil
        busyCredentialRef = target.credentialRef
        Task {
          _ = await model.deleteManagedApiCredential(target.credentialRef)
          busyCredentialRef = nil
        }
      }
      Button("取消", role: .cancel) { credentialToDelete = nil }
    } message: {
      if let target = credentialToDelete {
        Text("删除「\(target.label)」后，依赖该密钥的模型配置将无法连接，需重新导入。")
      }
    }
    .accessibilityIdentifier("forge.settings.credentials")
  }

  private func credentialRow(_ credential: ManagedApiCredentialDetail) -> some View {
    let isBusy = busyCredentialRef == credential.credentialRef
    return HStack(alignment: .top, spacing: 10) {
      ForgeStatusDot(
        status: (credential.hasSecret && credential.authorized) ? .delivered : .waitingDecision,
        size: 7
      )
      .padding(.top, 5)
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 7) {
          Text(credential.label)
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          ForgeStatusPill(
            status: credential.authorized ? .delivered : .waitingDecision,
            detail: credential.authorized ? "已授权使用" : "未授权"
          )
        }
        Text(credential.endpoint)
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
          .lineLimit(1)
          .truncationMode(.middle)
        Text(credential.hasSecret ? "钥匙串密文已存储" : "钥匙串中未找到密文，请重新轮换导入")
          .font(.system(size: 10.5))
          .foregroundStyle(theme.ink.secondary.color)
      }
      Spacer(minLength: 8)
      HStack(spacing: 6) {
        Button(credential.authorized ? "撤销授权" : "授权使用") {
          busyCredentialRef = credential.credentialRef
          Task {
            _ = await model.setManagedApiCredentialAuthorization(
              credential.credentialRef,
              authorized: !credential.authorized
            )
            busyCredentialRef = nil
          }
        }
        .buttonStyle(.forgeSecondary)
        .disabled(isBusy)

        Button("剪贴板轮换") {
          busyCredentialRef = credential.credentialRef
          Task {
            _ = await model.rotateManagedApiCredential(credential.credentialRef)
            busyCredentialRef = nil
          }
        }
        .buttonStyle(.forgeGhost)
        .disabled(isBusy)

        Button("删除") {
          credentialToDelete = credential
        }
        .buttonStyle(.forgeGhost)
        .foregroundStyle(theme.semantic.failed.color)
        .disabled(isBusy)
      }
    }
    .padding(11)
    .background(
      theme.surfaces.cardElevated.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
  }
}

/// Dedicated Authorizations & Security Governance view inside Settings.
/// Consolidates workspace access policy, live plugin capability grants,
/// workflow auto-login policy planning, and `forge security scan`.
struct ForgeSettingsAuthorizationsView: View {
  @ObservedObject var model: NativeWorkspace
  @Environment(\.forgeTheme) private var theme
  @State private var expandedPluginId: String?
  @State private var pendingRevocation: PluginAuthorizationItem?
  @State private var savingPolicyWorkflowId: String?

  private struct WorkflowPolicySlot: Identifiable {
    let workflowId: String
    let title: String
    let scopeSummary: String
    let isRegistered: Bool
    var id: String { workflowId }
  }

  private var workflowPolicySlots: [WorkflowPolicySlot] {
    var slots: [WorkflowPolicySlot] = []
    var seen = Set<String>()
    for wf in model.workflowCatalog {
      seen.insert(wf.workflowId)
      let deps = wf.capabilityDependencies.isEmpty
        ? wf.scopeLabel
        : "\(wf.scopeLabel) · \(wf.capabilityDependencies.joined(separator: ", "))"
      slots.append(
        WorkflowPolicySlot(
          workflowId: wf.workflowId,
          title: wf.displayTitle,
          scopeSummary: deps,
          isRegistered: true
        )
      )
    }
    let presets: [(String, String, String)] = [
      ("content-publish", "内容发布类 Workflow（如小红书 / 社交平台）", "浏览器登录态 + 仅限指定发布动作"),
      ("daily-inbox-brief", "信息巡检类 Workflow（邮件 / 日历 / TestFlight）", "只读拉取 + 汇总推送至 Inbox"),
      ("repo-review-verify", "工程验证类 Workflow（测试 / 清理 / PR 检查）", "受限于已授权仓库与 Worktree 边界"),
    ]
    for (id, title, scope) in presets where !seen.contains(id) {
      slots.append(WorkflowPolicySlot(workflowId: id, title: title, scopeSummary: scope, isRegistered: false))
    }
    return slots
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: theme.metrics.sectionGap) {
        // Section 1: Live Workspace Access Boundary
        ForgeSurfaceCard {
          VStack(alignment: .leading, spacing: 10) {
            HStack {
              VStack(alignment: .leading, spacing: 3) {
                Text("当前项目访问边界")
                  .font(.system(size: 13.5, weight: .semibold))
                  .foregroundStyle(theme.ink.primary.color)
                Text(
                  model.project?.label
                    ?? "尚未选择本地项目。选择项目后可在此调整常规写入权限模式。"
                )
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
              }
              Spacer()
              if model.repoId != nil {
                ForgeSegmentedControl(
                  options: ["request", "full_access"],
                  selection: Binding(
                    get: { model.repositoryAccessMode },
                    set: { mode in
                      Task { _ = await model.setRepositoryAccessMode(mode) }
                    }
                  ),
                  title: { $0 == "full_access" ? "完全访问" : "请求权限" }
                )
                .disabled(model.repositoryAccessLoading || model.busy)
              }
            }
            Text("安全硬边界始终生效：即使开启「完全访问」，远程写操作、破坏性删除、工作区外目录与密钥访问仍需独立授权确认。")
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
              .fixedSize(horizontal: false, vertical: true)
          }
        }

        // Section 2: Live Plugin Capability Authorizations
        ForgeSurfaceCard {
          VStack(alignment: .leading, spacing: 10) {
            HStack {
              VStack(alignment: .leading, spacing: 3) {
                Text("插件能力授权")
                  .font(.system(size: 13.5, weight: .semibold))
                  .foregroundStyle(theme.ink.primary.color)
                Text("集中审查各插件已获得的有效授权范围、风险上限与过期时间，支持一键撤销。")
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.secondary.color)
              }
              Spacer()
              Button {
                Task { await model.loadPluginManagement() }
              } label: {
                if model.pluginManagementLoading {
                  ProgressView().controlSize(.small)
                } else {
                  Label("刷新", systemImage: "arrow.clockwise")
                }
              }
              .buttonStyle(.forgeSecondary)
              .disabled(model.pluginManagementLoading)
            }

            if model.pluginManagement.isEmpty {
              Text(model.pluginManagementLoading ? "正在读取插件授权…" : "暂无可审查的官方插件授权记录。")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
            } else {
              VStack(alignment: .leading, spacing: 8) {
                ForEach(model.pluginManagement) { plugin in
                  VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 10) {
                      ForgeStatusDot(
                        status: plugin.authorizationCount > 0 ? .running : .idleRequirement,
                        size: 7
                      )
                      VStack(alignment: .leading, spacing: 2) {
                        Text(plugin.name)
                          .font(.system(size: 12.5, weight: .semibold))
                          .foregroundStyle(theme.ink.primary.color)
                        Text("有效授权：\(plugin.authorizationCount) 项 · \(plugin.installedVersion ?? "未安装")")
                          .font(.system(size: 11))
                          .foregroundStyle(theme.ink.secondary.color)
                      }
                      Spacer()
                      Button(expandedPluginId == plugin.pluginId ? "收起授权" : "查看授权") {
                        if expandedPluginId == plugin.pluginId {
                          expandedPluginId = nil
                        } else {
                          expandedPluginId = plugin.pluginId
                          Task { await model.loadPluginAuthorizations(for: plugin.pluginId) }
                        }
                      }
                      .buttonStyle(.forgeSecondary)
                      .disabled(model.pluginAuthorizationLoading)
                    }

                    if expandedPluginId == plugin.pluginId {
                      if model.pluginAuthorizationLoading {
                        ProgressView("正在读取授权明细…").controlSize(.small)
                      } else if let snapshot = model.pluginAuthorizationSnapshot,
                        snapshot.pluginId == plugin.pluginId
                      {
                        if snapshot.items.isEmpty {
                          Text("该插件当前没有有效授权。")
                            .font(.system(size: 11))
                            .foregroundStyle(theme.ink.tertiary.color)
                        } else {
                          ForEach(snapshot.items) { grant in
                            HStack(alignment: .top, spacing: 10) {
                              VStack(alignment: .leading, spacing: 2) {
                                Text("\(grant.capabilityId) · \(grant.targetId)")
                                  .font(.system(size: 11.5, weight: .medium))
                                  .foregroundStyle(theme.ink.primary.color)
                                Text("作用域：\(grant.scopes.joined(separator: " / ")) · 到期 \(String(grant.expiresAt.prefix(10)))")
                                  .font(.system(size: 10.5))
                                  .foregroundStyle(theme.ink.secondary.color)
                              }
                              Spacer()
                              Button("撤销") {
                                pendingRevocation = grant
                              }
                              .buttonStyle(.forgeGhost)
                              .foregroundStyle(theme.semantic.failed.color)
                            }
                            .padding(9)
                            .background(
                              theme.surfaces.canvasOpaque.color,
                              in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
                            )
                          }
                        }
                      }
                    }
                  }
                  .padding(10)
                  .background(
                    theme.surfaces.cardElevated.color,
                    in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
                  )
                }
              }
            }
          }
        }

        // Section 3: Persisted Workflow Auto-Login & Autonomous Execution Policy Matrix
        ForgeSurfaceCard {
          VStack(alignment: .leading, spacing: 10) {
            HStack {
              VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                  Text("Workflow 自动登录与自主执行策略")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(theme.ink.primary.color)
                  ForgeStatusPill(
                    status: .delivered,
                    detail: "已配置 \(model.workflowPolicies.count) 项"
                  )
                }
                Text("按单个 Workflow 持久化控制是否允许自动登录（如小红书发布）以及外部写入前是否人工确认，避免全局放权。")
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.secondary.color)
                  .fixedSize(horizontal: false, vertical: true)
              }
              Spacer()
              Button {
                Task { await model.loadWorkflowGovernance() }
              } label: {
                if model.workflowGovernanceLoading {
                  ProgressView().controlSize(.small)
                } else {
                  Label("刷新", systemImage: "arrow.clockwise")
                }
              }
              .buttonStyle(.forgeSecondary)
              .disabled(model.workflowGovernanceLoading)
            }

            if let error = model.workflowGovernanceError, !error.isEmpty {
              Text(error)
                .font(.system(size: 11))
                .foregroundStyle(theme.semantic.decision.color)
            }

            VStack(alignment: .leading, spacing: 8) {
              ForEach(workflowPolicySlots) { slot in
                workflowPolicyRow(slot)
              }
            }
          }
        }

        // Section 4: Live Local Security Config Scan (`forge security scan`)
        ForgeLocalSecurityScanSection(model: model)
      }
      .padding(theme.metrics.canvasPadding)
      .frame(maxWidth: 840, alignment: .leading)
      .frame(maxWidth: .infinity, alignment: .center)
    }
    .task {
      await model.loadPluginManagement()
      await model.loadWorkflowGovernance()
    }
    .confirmationDialog(
      "撤销此项插件授权？",
      isPresented: Binding(
        get: { pendingRevocation != nil },
        set: { if !$0 { pendingRevocation = nil } }
      ),
      titleVisibility: .visible
    ) {
      if let grant = pendingRevocation {
        Button("撤销授权", role: .destructive) {
          pendingRevocation = nil
          Task { await model.revokePluginAuthorization(grant) }
        }
      }
      Button("取消", role: .cancel) { pendingRevocation = nil }
    } message: {
      if let grant = pendingRevocation {
        Text("\(grant.capabilityId) · \(grant.targetId)\n撤销后相关操作需重新授权。")
      }
    }
    .accessibilityIdentifier("forge.settings.authorizations")
  }

  private func workflowPolicyRow(_ slot: WorkflowPolicySlot) -> some View {
    let policy = model.workflowPolicy(for: slot.workflowId)
    let isBusy = savingPolicyWorkflowId == slot.workflowId || model.workflowGovernanceLoading
    return VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .top, spacing: 8) {
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 7) {
            Text(slot.title)
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            Text(slot.isRegistered ? "已注册" : "预设蓝图")
              .font(.system(size: 9.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(theme.surfaces.cardElevated.color, in: Capsule())
          }
          Text("\(slot.workflowId) · \(slot.scopeSummary)")
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer(minLength: 8)
      }

      HStack(spacing: 8) {
        policyTogglePill(
          label: "允许自动登录",
          symbol: policy.allowAutoLogin ? "checkmark.circle.fill" : "circle",
          active: policy.allowAutoLogin,
          disabled: isBusy
        ) {
          savingPolicyWorkflowId = slot.workflowId
          Task {
            await model.saveWorkflowPolicy(
              workflowId: slot.workflowId,
              allowAutoLogin: !policy.allowAutoLogin,
              requireApprovalBeforeExternalWrite: policy.requireApprovalBeforeExternalWrite,
              notes: policy.notes
            )
            savingPolicyWorkflowId = nil
          }
        }

        policyTogglePill(
          label: "外部写入前人工确认",
          symbol: policy.requireApprovalBeforeExternalWrite ? "checkmark.shield.fill" : "shield",
          active: policy.requireApprovalBeforeExternalWrite,
          disabled: isBusy
        ) {
          savingPolicyWorkflowId = slot.workflowId
          Task {
            await model.saveWorkflowPolicy(
              workflowId: slot.workflowId,
              allowAutoLogin: policy.allowAutoLogin,
              requireApprovalBeforeExternalWrite: !policy.requireApprovalBeforeExternalWrite,
              notes: policy.notes
            )
            savingPolicyWorkflowId = nil
          }
        }
        Spacer(minLength: 0)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(11)
    .background(
      theme.surfaces.canvasOpaque.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
  }

  private func policyTogglePill(
    label: String,
    symbol: String,
    active: Bool,
    disabled: Bool,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 5) {
        Image(systemName: symbol)
          .font(.system(size: 11))
        Text(label)
          .font(.system(size: 11, weight: .medium))
      }
      .foregroundStyle(active ? theme.semantic.accent.color : theme.ink.secondary.color)
      .padding(.horizontal, 9)
      .padding(.vertical, 5)
      .background(
        active ? theme.semantic.accentSoft.color : theme.surfaces.cardElevated.color,
        in: Capsule()
      )
    }
    .buttonStyle(.plain)
    .disabled(disabled)
  }
}

/// Dedicated Forge Computer (macOS Desktop Operator) & System Permissions Guidance view.
/// Performs real macOS Accessibility & Screen Recording checks and provides direct
/// deep-links into System Settings Privacy panes.
struct ForgeSettingsComputerView: View {
  @ObservedObject var model: NativeWorkspace
  @Environment(\.forgeTheme) private var theme
  @State private var accessibilityGranted = AXIsProcessTrusted()
  @State private var screenCaptureGranted = CGPreflightScreenCaptureAccess()
  @State private var copiedCommand: String?

  private var desktopOperatorPlugin: PluginManagementItem? {
    model.pluginManagement.first(where: { $0.pluginId == "desktop_operator" })
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: theme.metrics.sectionGap) {
        // Section 1: Desktop Operator Provider Status
        ForgeSurfaceCard {
          HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
              HStack(spacing: 8) {
                Text("Forge Desktop Operator")
                  .font(.system(size: 13.5, weight: .semibold))
                  .foregroundStyle(theme.ink.primary.color)
                if let plugin = desktopOperatorPlugin {
                  ForgeStatusPill(
                    status: plugin.installedVersion != nil ? .delivered : .waitingDecision,
                    detail: plugin.installedVersion.map { "已安装 \($0)" } ?? "未安装"
                  )
                } else {
                  ForgeStatusPill(status: .idleRequirement, detail: "独立 Provider")
                }
              }
              Text("为 Agent 提供 macOS 桌面观察、UI 元素识别、键鼠操作、截图与原生浏览器协同能力；与核心 Runtime 独立发版。")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 10)
            HStack(spacing: 8) {
              if let plugin = desktopOperatorPlugin, plugin.compatible {
                let upToDate = plugin.installedVersion == plugin.version
                Button(upToDate ? "已是最新" : (plugin.installedVersion == nil ? "安装 Provider" : "更新 Provider")) {
                  Task { await model.installOfficialPlugin(plugin) }
                }
                .buttonStyle(.forgePrimary)
                .disabled(upToDate || model.pluginManagementLoading)
              }
              Button("重新检测") {
                refreshPermissions()
                Task { await model.loadPluginManagement() }
              }
              .buttonStyle(.forgeSecondary)
            }
          }
        }

        // Section 2: macOS System Privacy Permissions Guidance (Live + Deep-Link!)
        ForgeSurfaceCard {
          VStack(alignment: .leading, spacing: 10) {
            HStack {
              VStack(alignment: .leading, spacing: 3) {
                Text("macOS 系统权限引导")
                  .font(.system(size: 13.5, weight: .semibold))
                  .foregroundStyle(theme.ink.primary.color)
                Text("开启下方系统隐私权限后，Forge 才能读取界面树、截屏核对或执行桌面自动化操作。")
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.secondary.color)
              }
              Spacer()
              Button("刷新检测") { refreshPermissions() }
                .buttonStyle(.forgeGhost)
            }

            permissionRow(
              title: "辅助功能（Accessibility）",
              detail: "用于读取应用 UI 控件树、点击按钮与输入文本。",
              granted: accessibilityGranted,
              settingsURL: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
            )
            permissionRow(
              title: "屏幕录制（Screen Recording）",
              detail: "用于截取桌面/窗口画面进行视觉核对与定位。",
              granted: screenCaptureGranted,
              settingsURL: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
            )
            permissionRow(
              title: "自动化（Automation / AppleEvents）",
              detail: "用于协同控制 Chrome、Finder、Terminal 等本机应用。",
              granted: nil,
              settingsURL: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation"
            )
            permissionRow(
              title: "完全磁盘访问（按需）",
              detail: "仅当需要访问受保护系统目录或特定应用数据时按需开启。",
              granted: nil,
              settingsURL: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
            )
          }
        }

        // Section 3: 7 Computer Capabilities Matrix + Diagnostic CLI
        ForgeSurfaceCard {
          VStack(alignment: .leading, spacing: 10) {
            Text("Computer 能力清单与诊断")
              .font(.system(size: 13.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            LazyVGrid(
              columns: [GridItem(.adaptive(minimum: 220, maximum: 380), spacing: 10, alignment: .leading)],
              alignment: .leading,
              spacing: 8
            ) {
              capabilityTile("Browser Automation", "Chrome / Vivaldi 页面导航、读取、填写与人工接管")
              capabilityTile("Desktop Observe & Capture", "窗口状态观测与高清截屏采样")
              capabilityTile("Element Observe & Action", "基于辅助功能树的语义控件定位与点击")
              capabilityTile("Input & Console Unlock", "受控键盘/鼠标输入与锁屏恢复检查")
            }

            HStack(spacing: 8) {
              copyCommandChip("forge computer doctor")
              copyCommandChip("forge computer update")
              Spacer()
            }
            .padding(.top, 2)
          }
        }
      }
      .padding(theme.metrics.canvasPadding)
      .frame(maxWidth: 840, alignment: .leading)
      .frame(maxWidth: .infinity, alignment: .center)
    }
    .onAppear { refreshPermissions() }
    .task { await model.loadPluginManagement() }
    .accessibilityIdentifier("forge.settings.computer")
  }

  private func refreshPermissions() {
    accessibilityGranted = AXIsProcessTrusted()
    screenCaptureGranted = CGPreflightScreenCaptureAccess()
  }

  private func openSystemSettings(_ urlString: String) {
    guard let url = URL(string: urlString) else { return }
    NSWorkspace.shared.open(url)
  }

  private func permissionRow(
    title: String,
    detail: String,
    granted: Bool?,
    settingsURL: String
  ) -> some View {
    HStack(alignment: .center, spacing: 10) {
      if let granted {
        ForgeStatusDot(status: granted ? .delivered : .waitingDecision, size: 7)
      } else {
        ForgeStatusDot(status: .idleRequirement, size: 7)
      }
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 7) {
          Text(title)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          if let granted {
            ForgeStatusPill(
              status: granted ? .delivered : .waitingDecision,
              detail: granted ? "已开启" : "待开启"
            )
          } else {
            Text("按需配置")
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(theme.ink.tertiary.color)
          }
        }
        Text(detail)
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.secondary.color)
      }
      Spacer(minLength: 8)
      Button("打开系统设置") {
        openSystemSettings(settingsURL)
      }
      .buttonStyle(.forgeSecondary)
    }
    .padding(10)
    .background(
      theme.surfaces.cardElevated.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
  }

  private func capabilityTile(_ title: String, _ detail: String) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(title)
        .font(.system(size: 11.5, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
      Text(detail)
        .font(.system(size: 10.5))
        .foregroundStyle(theme.ink.secondary.color)
        .fixedSize(horizontal: false, vertical: true)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(10)
    .background(
      theme.surfaces.canvasOpaque.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
  }

  private func copyCommandChip(_ cmd: String) -> some View {
    Button {
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(cmd, forType: .string)
      copiedCommand = cmd
    } label: {
      HStack(spacing: 6) {
        Text(cmd)
          .font(.system(size: 10.5, design: .monospaced))
        Image(systemName: copiedCommand == cmd ? "checkmark" : "doc.on.doc")
          .font(.system(size: 9.5))
      }
      .foregroundStyle(theme.ink.secondary.color)
      .padding(.horizontal, 9)
      .padding(.vertical, 5)
      .background(
        theme.surfaces.cardElevated.color,
        in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
      )
    }
    .buttonStyle(.plain)
  }
}

/// Dedicated Connection, External Controllers & Runtime Maintenance view inside Settings.
struct ForgeSettingsRuntimeView: View {
  @ObservedObject var model: NativeWorkspace
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: theme.metrics.sectionGap) {
        ForgeSurfaceCard {
          RuntimeSettingsSection(model: model)
        }
        ForgeSurfaceCard {
          RuntimeCleanupSettingsSection(model: model)
        }
      }
      .padding(theme.metrics.canvasPadding)
      .frame(maxWidth: 840, alignment: .leading)
      .frame(maxWidth: .infinity, alignment: .center)
    }
    .task {
      await model.loadRuntimePage()
    }
    .accessibilityIdentifier("forge.settings.runtime")
  }
}
