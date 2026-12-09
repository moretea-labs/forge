import SwiftUI
import AppKit

struct PluginSettingsSection: View {
    @ObservedObject var model: NativeWorkspace
    @Environment(\.forgeTheme) private var theme
    @State private var pendingInstallation: PluginManagementItem?
    @State private var expandedAuthorizationPluginId: String?
    @State private var pendingAuthorizationRevocation: PluginAuthorizationItem?

    var body: some View {
        VStack(alignment:.leading,spacing:10) {
            HStack {
                VStack(alignment:.leading,spacing:3) {
                    Text("官方插件")
                        .font(.system(size:13,weight:.semibold))
                        .foregroundStyle(theme.ink.primary.color)
                    Text("安装或更新不会自动授予操作权限。")
                        .font(.system(size:10.5))
                        .foregroundStyle(theme.ink.tertiary.color)
                }
                Spacer()
                Button { Task { await model.loadPluginManagement() } } label: {
                    if model.pluginManagementLoading {
                        ProgressView()
                            .controlSize(.small)
                            .frame(width:28,height:28)
                            .forgeChromeSurface(cornerRadius:7)
                    } else {
                        Image(systemName:"arrow.clockwise")
                            .font(.system(size:11,weight:.medium))
                            .foregroundStyle(theme.ink.secondary.color)
                            .frame(width:28,height:28)
                            .forgeChromeSurface(cornerRadius:7)
                    }
                }
                .buttonStyle(.plain)
                .disabled(model.pluginManagementLoading)
                .accessibilityLabel("刷新官方插件")
                .accessibilityIdentifier("settings.plugins.refresh")
            }

            if let error = model.pluginManagementError {
                HStack(alignment:.top,spacing:8) {
                    Image(systemName:"exclamationmark.circle")
                    Text(error.contains("controller.plugins") || error.contains("CORE_CAPABILITY")
                         ? "当前无法管理插件；工作区中的插件列表仍可查看。"
                         : "插件状态暂时无法确认。")
                        .font(.system(size:11))
                        .fixedSize(horizontal:false,vertical:true)
                        .textSelection(.enabled)
                        .help(error)
                    Spacer(minLength:6)
                    Button("重试") { Task { await model.loadPluginManagement() } }
                        .buttonStyle(.plain)
                        .disabled(model.pluginManagementLoading)
                        .accessibilityIdentifier("settings.plugins.retry")
                }
                .foregroundStyle(theme.semantic.decision.color)
                .accessibilityIdentifier("settings.plugins.error")
            }
            if model.pluginManagement.isEmpty {
                if model.pluginManagementLoading {
                    ForgeSurfaceCard(padding: 16) {
                        HStack(spacing:8) {
                            ProgressView().controlSize(.small)
                            Text("正在读取可安装插件…")
                                .font(.system(size:11.5))
                                .foregroundStyle(theme.ink.secondary.color)
                        }
                    }
                } else if model.pluginManagementError == nil {
                    ForgeSurfaceCard(padding: 16) {
                        Text("暂无可安装的官方插件。")
                            .font(.system(size:11.5))
                            .foregroundStyle(theme.ink.secondary.color)
                            .frame(maxWidth:.infinity,alignment:.leading)
                    }
                }
            } else {
                ForgeSurfaceCard(padding: 0) {
                    VStack(alignment:.leading,spacing:0) {
                        ForEach(Array(model.pluginManagement.enumerated()),id:\.element.id) { index,item in
                            VStack(alignment:.leading,spacing:8) {
                                HStack(alignment:.top,spacing:11) {
                                    Circle()
                                        .fill(item.installedVersion == nil ? theme.ink.tertiary.color : (item.enabled == false ? theme.semantic.decision.color : theme.semantic.delivered.color))
                                        .frame(width:7,height:7).padding(.top,6)
                                    VStack(alignment:.leading,spacing:4) {
                                        HStack(spacing:7) {
                                            Text(item.name)
                                                .font(.system(size:12,weight:.semibold))
                                                .foregroundStyle(theme.ink.primary.color)
                                            Text(item.version)
                                                .font(.system(size:9.5,design:.monospaced))
                                                .foregroundStyle(theme.ink.tertiary.color)
                                                .padding(.horizontal,6)
                                                .padding(.vertical,1.5)
                                                .background(theme.surfaces.controlSecondary.color,in:Capsule())
                                        }
                                        Text(item.description)
                                            .font(.system(size:11))
                                            .foregroundStyle(theme.ink.secondary.color)
                                            .lineLimit(2)
                                        HStack(spacing:10) {
                                            Text(item.installedVersion.map { "已安装 \($0)" } ?? "未安装")
                                            if item.enabled == false && item.installedVersion != nil { Text("已禁用") }
                                            Button {
                                                if expandedAuthorizationPluginId == item.pluginId {
                                                    expandedAuthorizationPluginId = nil
                                                } else {
                                                    expandedAuthorizationPluginId = item.pluginId
                                                    Task { await model.loadPluginAuthorizations(for:item.pluginId) }
                                                }
                                            } label: {
                                                HStack(spacing:3) {
                                                    Text("授权 \(item.authorizationCount)")
                                                    Image(systemName:expandedAuthorizationPluginId == item.pluginId ? "chevron.up" : "chevron.down")
                                                        .font(.system(size:8,weight:.medium))
                                                }
                                            }
                                            .buttonStyle(.plain)
                                            .foregroundStyle(theme.semantic.accent.color)
                                            .disabled(model.pluginAuthorizationLoading)
                                            .accessibilityIdentifier("settings.plugins.\(item.pluginId).authorizations")
                                        }
                                        .font(.system(size:10)).foregroundStyle(theme.ink.tertiary.color)
                                        if !item.compatible {
                                            Text(item.compatibilityReason ?? "当前平台不兼容")
                                                .font(.system(size:10.5)).foregroundStyle(theme.semantic.decision.color)
                                                .fixedSize(horizontal:false,vertical:true)
                                        }
                                    }
                                    Spacer(minLength:8)
                                    Button(item.installedVersion == item.version ? "已安装" : (item.installedVersion == nil ? "安装" : "更新")) {
                                        pendingInstallation = item
                                    }
                                    .buttonStyle(.forgeSecondary)
                                    .controlSize(.small)
                                    .disabled(model.pluginManagementLoading || !item.compatible || item.installedVersion == item.version)
                                    .accessibilityIdentifier("settings.plugins.\(item.pluginId).install")
                                }
                                if expandedAuthorizationPluginId == item.pluginId {
                                    pluginAuthorizationDetails(for:item)
                                        .padding(.leading,18)
                                }
                            }
                            .padding(.horizontal,16)
                            .padding(.vertical,12)
                            if index < model.pluginManagement.count - 1 {
                                Rectangle()
                                    .fill(theme.strokes.hairline.color)
                                    .frame(height:0.5)
                                    .padding(.leading,34)
                            }
                        }
                    }
                }
            }
        }
        .padding(.vertical,4)
        .confirmationDialog(
            pendingAuthorizationRevocation == nil ? "确认安装官方插件" : "撤销此项授权？",
            isPresented:Binding(
                get:{ pendingInstallation != nil || pendingAuthorizationRevocation != nil },
                set:{ if !$0 { pendingInstallation = nil; pendingAuthorizationRevocation = nil } }
            ),titleVisibility:.visible
        ) {
            if let item = pendingAuthorizationRevocation {
                Button("撤销授权",role:.destructive) {
                    pendingAuthorizationRevocation = nil
                    Task { await model.revokePluginAuthorization(item) }
                }
            } else if let item = pendingInstallation {
                Button(item.installedVersion == nil ? "确认安装" : "确认更新") {
                    pendingInstallation = nil
                    Task { await model.installOfficialPlugin(item) }
                }
            }
            Button("取消",role:.cancel) { pendingInstallation = nil; pendingAuthorizationRevocation = nil }
        } message: {
            if let item = pendingAuthorizationRevocation {
                Text("\(item.capabilityId) · \(item.targetId)\n撤销后，相关操作需要重新授权。")
            } else if let item = pendingInstallation {
                Text("\(item.name) · \(item.version)\n安装或更新不会自动授予操作权限。")
            }
        }
    }

    @ViewBuilder
    private func pluginAuthorizationDetails(for plugin:PluginManagementItem) -> some View {
        VStack(alignment:.leading,spacing:8) {
            if model.pluginAuthorizationLoading {
                ProgressView("正在读取授权…").controlSize(.small)
            }
            if let error = model.pluginAuthorizationError {
                HStack(alignment:.firstTextBaseline,spacing:8) {
                    Text(model.pluginAuthorizationSnapshot?.pluginId == plugin.pluginId
                         ? "无法更新授权，仍显示上次读取结果。"
                         : "无法读取授权，请重试。")
                        .font(.system(size:10.5)).foregroundStyle(.orange).help(error)
                    Button("重试") { Task { await model.loadPluginAuthorizations(for:plugin.pluginId) } }
                        .buttonStyle(.plain)
                        .disabled(model.pluginAuthorizationLoading)
                }
            }
            if let snapshot = model.pluginAuthorizationSnapshot, snapshot.pluginId == plugin.pluginId {
                if snapshot.items.isEmpty {
                    Text("暂无当前账户的有效授权。")
                        .font(.system(size:10.5)).foregroundStyle(ForgePalette.secondary)
                } else {
                    if snapshot.truncated {
                        Text("显示前 \(snapshot.items.count) 项，共 \(snapshot.totalCount) 项。")
                            .font(.system(size:9.5)).foregroundStyle(.tertiary)
                    }
                    ForEach(snapshot.items) { item in pluginAuthorizationRow(item) }
                }
            }
        }
    }

    private func pluginAuthorizationRow(_ item:PluginAuthorizationItem) -> some View {
        HStack(alignment:.top,spacing:10) {
            VStack(alignment:.leading,spacing:3) {
                Text(item.capabilityId).font(.system(size:10.5,weight:.medium))
                    .lineLimit(2).textSelection(.enabled)
                Text("\(item.targetKind) · \(item.targetId)")
                    .font(.system(size:10)).foregroundStyle(ForgePalette.secondary)
                    .lineLimit(2).textSelection(.enabled)
                Text(item.scopes.joined(separator:" · "))
                    .font(.system(size:9.5)).foregroundStyle(ForgePalette.secondary)
                    .lineLimit(2).textSelection(.enabled)
                Text("到期 \(String(item.expiresAt.prefix(10))) · \(authorizationRiskLabel(item.riskCeiling))")
                    .font(.system(size:9.5)).foregroundStyle(.tertiary)
            }
            Spacer(minLength:8)
            Button("撤销") { pendingAuthorizationRevocation = item }
                .buttonStyle(.plain)
                .foregroundStyle(.red)
                .disabled(model.pluginAuthorizationLoading)
                .accessibilityIdentifier("settings.plugins.authorization.\(item.grantId).revoke")
        }
        .padding(.vertical,6)
        
    }

    private func authorizationRiskLabel(_ value:String) -> String {
        switch value {
        case "readonly": return "只读"
        case "workspace_write": return "工作区写入"
        case "remote_write": return "远程写入"
        default: return value
        }
    }
}

struct RuntimeSettingsSection: View {
    @ObservedObject var model: NativeWorkspace
    @State private var setupController = "chatgpt"
    @State private var copiedMcpCommand: String?
  @State private var showControllerReconfigure = false

    var body: some View {
        VStack(alignment:.leading,spacing:16) {
            Text("连接").font(.system(size:13,weight:.semibold))

            connectionCard

            Divider()

            externalClientGuide

            Divider()

            DisclosureGroup {
                VStack(alignment:.leading,spacing:12) {
                    runtimeCard
                    if let diagnostics = model.runtimeDiagnostics {
                        Divider()
                        runtimeDiagnostics(diagnostics)
                    }
                }
                .padding(.top,10)
            } label: {
                HStack(spacing:8) {
                    Circle().fill(runtimeColor).frame(width:7,height:7)
                    Text("运行状态与诊断")
                        .font(.system(size:11.5,weight:.semibold))
                    Spacer()
                    Text(model.runtimeLabel)
                        .font(.system(size:10.5))
                        .foregroundStyle(ForgePalette.secondary)
                }
            }
        }
    }

    private func runtimeDiagnostics(_ diagnostics: RuntimeDiagnosticsDetail) -> some View {
        VStack(alignment:.leading,spacing:12) {
            HStack(alignment:.top) {
                VStack(alignment:.leading,spacing:3) {
                    Text("上次诊断").font(.system(size:12,weight:.semibold))
                    if let checkedAt = diagnostics.checkedAt, !checkedAt.isEmpty {
                        Text(checkedAt)
                            .font(.system(size:9.5,design:.monospaced))
                            .foregroundStyle(.tertiary)
                            .textSelection(.enabled)
                    }
                }
                Spacer()
                Text("\(diagnostics.passed) 通过 · \(diagnostics.failed) 失败")
                    .font(.system(size:10.5,weight:.medium))
                    .foregroundStyle(diagnostics.ok ? Color.green : Color.orange)
            }
            ForEach(diagnostics.probes) { probe in
                HStack(spacing:9) {
                    Image(systemName:probe.ok ? "checkmark.circle.fill" : "exclamationmark.circle.fill")
                        .foregroundStyle(probe.ok ? Color.green : Color.orange)
                    Text(probe.label).font(.system(size:11.5))
                    Spacer()
                }
            }
        }
        .padding(.vertical,6)
    }

    private var externalClientGuide: some View {
        DisclosureGroup("在其他客户端使用 Forge") {
            VStack(alignment:.leading,spacing:12) {
                VStack(alignment:.leading,spacing:5) {
                    Text("ChatGPT").font(.system(size:11.5,weight:.semibold))
                    Text("在 ChatGPT 的连接设置中添加 Forge，使用现有 Secure MCP Tunnel 或 HTTPS /mcp 地址。")
                    Text("添加后用下面的提示进行只读连通性验证。")
                    copyableMcpCommand("Use Forge. Call rh_status and report whether the Runtime is ready. Do not modify anything yet.")
                }
                if model.checkoutIsAvailable, let checkoutPath = model.checkoutRoot?.path {
                    let repoArgument = shellQuotedMcpPath(checkoutPath)
                    Divider()
                    VStack(alignment:.leading,spacing:5) {
                        Text("Claude Code").font(.system(size:11.5,weight:.semibold))
                        Text("写入 Claude Code 用户级 MCP 配置；执行后用 claude mcp get forge 验证。")
                        copyableMcpCommand("forge mcp setup claude --repo \(repoArgument) --scope user --profile controller")
                    }
                    Divider()
                    VStack(alignment:.leading,spacing:5) {
                        Text("其他支持 stdio 的 MCP 客户端").font(.system(size:11.5,weight:.semibold))
                        Text("将命令设置为 MCP 服务启动命令；它只会开放当前选中的工作区。")
                        copyableMcpCommand("forge mcp serve --repo \(repoArgument) --transport stdio --profile controller")
                    }
                } else {
                    Text("请先选择项目和工作区，再查看对应的本地连接命令。")
                        .font(.system(size:11))
                        .foregroundStyle(ForgePalette.secondary)
                }
            }
            .font(.system(size:11))
            .foregroundStyle(ForgePalette.secondary)
            .padding(.top,10)
        }
        .font(.system(size:12))
        .accessibilityIdentifier("connection.external-guide")
    }

    private func copyableMcpCommand(_ command:String) -> some View {
        HStack(spacing:10) {
            Text(command)
                .font(.system(size:10.5,design:.monospaced))
                .textSelection(.enabled)
            Spacer(minLength:8)
            Button(copiedMcpCommand == command ? "已复制" : "复制") {
                NSPasteboard.general.clearContents()
                if NSPasteboard.general.setString(command,forType:.string) {
                    copiedMcpCommand = command
                } else {
                    model.error = "复制失败，请手动选择命令。"
                }
            }
            .buttonStyle(.forgeText)
        }
    }

    private var runtimeCard: some View {
        VStack(alignment:.leading,spacing:13) {
            HStack(spacing:9) {
                Circle().fill(runtimeColor).frame(width:8,height:8)
                Text(model.runtimeLabel)
                    .font(.system(size:14,weight:.semibold))
                Spacer()
                Button("刷新") { Task { await model.loadRuntimePage() } }
                    .buttonStyle(.plain).disabled(model.runtimeLoading)
                    .accessibilityIdentifier("runtime.refresh")
                Button("诊断") { Task { await model.diagnoseRuntime() } }
                    .buttonStyle(.forgeText).disabled(model.runtimeLoading)
                    .accessibilityIdentifier("runtime.diagnose")
            }
            Text(model.runtimeDescription)
                .font(.system(size:12)).foregroundStyle(ForgePalette.secondary)
            if let status = model.runtimeStatus {
                HStack(spacing:14) {
                    if let release = status.releaseId { runtimeMeta("Release",String(release.prefix(18))) }
                    if let pid = status.pid { runtimeMeta("PID","\(pid)") }
                    runtimeMeta("Reasons","\(status.reasonCount)")
                }
            }
        }
        .padding(.vertical,8)
    }

    private var connectionCard: some View {
        VStack(alignment:.leading,spacing:13) {
            HStack(spacing:9) {
                Circle().fill(connectionColor).frame(width:8,height:8)
                Text(model.connection).font(.system(size:14,weight:.semibold))
                Spacer()
                Button("刷新连接") { Task { await model.loadRuntimePage() } }
                    .buttonStyle(.plain).disabled(model.connectionLoading)
                    .accessibilityIdentifier("connection.refresh")
                if model.connectionStatus?.repairAvailable == true {
                    Button(model.connectionStatus?.repairLabel ?? "重新连接") {
                        Task { await model.repairControllerConnection() }
                    }
                    .buttonStyle(.forgeText).disabled(model.connectionLoading)
                    .accessibilityIdentifier("connection.repair")
                }
            }
            if let status = model.connectionStatus {
                connectionRow("本机服务",status.controller)
                connectionRow("远程连接",status.tunnel)
                if status.ready {
                    Text("连接配置已就绪。请在对应客户端发送一条消息确认可用。")
                        .font(.system(size:11))
                        .foregroundStyle(ForgePalette.secondary)
                }
                if let guidance = ConnectionSetupGuidance.resolve( status:status) {
                    Divider()
                    VStack(alignment:.leading,spacing:6) {
                        HStack(spacing:8) {
                            Text(guidance.title)
                                .font(.system(size:11.5,weight:.semibold))
                            Spacer()
              Button(showControllerReconfigure ? "收起重新配置" : "更换连接方式") {
                showControllerReconfigure.toggle()
              }
              .buttonStyle(.plain)
              .foregroundStyle(ForgePalette.secondary)
              .disabled(model.connectionLoading)
              .accessibilityIdentifier("connection.setup.reconfigure")
                            Button("重新检测") { Task { await model.loadRuntimePage() } }
                                .buttonStyle(.plain)
                                .disabled(model.connectionLoading)
                        }
                        Text(guidance.summary).font(.system(size:11.5)).foregroundStyle(ForgePalette.secondary)
                        if let risk = guidance.risk {
                            let riskLabel: String? = switch risk {
                            case "readonly": "只读操作"
                            case "workspace_write": "将修改本机文件或配置"
                            case "remote_write": "将修改远程服务中的数据"
                            case "destructive": "可能删除或覆盖数据"
                            default: nil
                            }
                            if let riskLabel {
                                Text(riskLabel).font(.system(size:10.5)).foregroundStyle(.tertiary)
                            }
                        }
                    }
                    .padding(.top,2)
                    .accessibilityIdentifier("connection.setup.next")
                }
                if !status.configured || (showControllerReconfigure && !status.ready) {
                    Divider()
                    VStack(alignment:.leading,spacing:8) {
                        Text(status.configured ? "重新配置连接" :"首次连接").font(.system(size:11.5,weight:.semibold))
                        HStack(spacing:10) {
                            Menu {
                                Button("ChatGPT") { setupController = "chatgpt" }
                                Button("外部 Codex（MCP）") { setupController = "codex" }
                                Button("Claude Code") { setupController = "claude" }
                                Button("MCP 客户端") { setupController = "mcp" }
                            } label: {
                                let title = setupController == "codex" ? "外部 Codex（MCP）"
                                    : (setupController == "claude" ? "Claude Code"
                                       : (setupController == "mcp" ? "MCP 客户端" : "ChatGPT"))
                                ForgeMenuTriggerLabel(title:title,systemImage:"macwindow")
                            }
                            .menuStyle(.borderlessButton)
                            .menuIndicator(.hidden)
                            .frame(width:220,alignment:.leading)
                            .accessibilityIdentifier("connection.setup.controller")
                            Spacer()
                            Button(model.connectionLoading ? "配置中…" : "保存连接配置") {
                                Task { await model.configureInitialControllerConnection(setupController)
                  if model.error == nil { showControllerReconfigure = false } }
                            }
                            .buttonStyle(.forgePrimary)
                            .disabled(model.connectionLoading)
                            .accessibilityIdentifier("connection.setup.apply")
                        }
                        Text(setupController == "chatgpt" || setupController == "mcp"
                             ? "通过 Forge 远程连接。"
                             : (setupController == "codex"
                                ? "外部 Codex 通过 MCP 调用 Forge 工具，不改变 Forge Client 的执行模式。"
                                : "直接连接本机服务。"))
                            .font(.system(size:11)).foregroundStyle(ForgePalette.secondary)
                        Text("保存后，在对应客户端发送一条消息确认可用。")
                            .font(.system(size:10.5)).foregroundStyle(.tertiary)
                    }
                    .padding(.top,2)
                }
            } else {
                Text(model.connectionLoading ? "正在读取连接状态。" : "暂时无法读取连接状态。请刷新后重试。")
                    .font(.system(size:12)).foregroundStyle(ForgePalette.secondary)
            }
        }
        .padding(.vertical,8)
    }

    private var runtimeColor: Color {
        guard let status = model.runtimeStatus else { return .secondary }
        if status.ready && !status.stale { return .green }
        return status.running ? .orange : .red
    }

    private var connectionColor: Color {
        guard let status = model.connectionStatus else { return .secondary }
        return status.ready ? .green : status.configured ? .orange : .red
    }

    private func runtimeMeta(_ label:String,_ value:String) -> some View {
        VStack(alignment:.leading,spacing:2) {
            Text(label).font(.system(size:9.5,weight:.medium)).foregroundStyle(.tertiary)
            Text(value).font(.system(size:10.5,design:.monospaced)).textSelection(.enabled)
        }
    }

    private func connectionRow(_ label:String,_ item:ConnectionComponentDetail) -> some View {
        HStack(alignment:.top,spacing:10) {
            Image(systemName:item.ready ? "checkmark.circle.fill" : "exclamationmark.circle.fill")
                .foregroundStyle(item.ready ? Color.green : Color.orange)
            VStack(alignment:.leading,spacing:3) {
                Text("\(label) · \(item.title)").font(.system(size:11.5,weight:.medium))
                Text(item.detail).font(.system(size:11)).foregroundStyle(ForgePalette.secondary)
            }
        }
    }
}

struct ProviderProfileDraft: Identifiable, Equatable {
    let id:String
    var label:String
    var endpoint:String
    var model:String
    var apiProtocol:String
    var credentialRef:String?

    var providerId:String { "api:\(id)" }

    init(_ detail:ApiProviderProfileDetail) {
        id=detail.id
        label=detail.label
        endpoint=detail.endpoint
        model=detail.model
        apiProtocol=detail.apiProtocol
        credentialRef=detail.credentialRef
    }

    init(id:String,label:String,endpoint:String,model:String,apiProtocol:String,credentialRef:String?=nil) {
        self.id=id
        self.label=label
        self.endpoint=endpoint
        self.model=model
        self.apiProtocol=apiProtocol
        self.credentialRef=credentialRef
    }

    func detail(existing:ApiProviderProfileDetail?) -> ApiProviderProfileDetail {
        ApiProviderProfileDetail(
            id:id,providerId:providerId,label:label,endpoint:endpoint,model:model,
            apiProtocol:apiProtocol,credentialRef:credentialRef,
            hasKey:existing?.hasKey ?? false,
            endpointReady:existing?.endpointReady ?? false
        )
    }
}

struct SettingsPane: View {
    @ObservedObject var model: NativeWorkspace
    @State private var defaultProvider = "api"
    @State private var profiles:[ProviderProfileDraft] = []
    @State private var selectedProfileId = ""
    @State private var saving = false
    @State private var credentialToDelete: String?
    @State private var testingProfileId: String?
    @State private var connectionFeedback: (profileId:String,passed:Bool,message:String)?
  @State private var hasUnsavedDraftChanges = false
  @State private var lastSyncedSignature: String?
  @State private var isSyncingDraft = false

    var body: some View {
        ScrollView {
            VStack(alignment:.leading,spacing:ForgeClientDesign.Spacing.section + 6) {
                Text("设置").font(ForgeClientDesign.Typography.sheetTitle)
        if model.onboardingReturnToAgent || !model.selectedProviderReady {
          HStack(spacing: 10) {
            Image(systemName: model.selectedProviderReady ? "checkmark.circle.fill" : "sparkles")
              .foregroundStyle(model.selectedProviderReady ? Color.green : ForgePalette.accent)
            VStack(alignment: .leading, spacing: 2) {
              Text(model.selectedProviderReady ? "模型服务已就绪" : "引导设置 · 第 1 步：配置模型服务")
                .font(.system(size: 12, weight: .semibold))
              Text(
                model.selectedProviderReady
                  ? "已保存可用配置，可返回会话继续后续步骤。"
                  : "选择或添加模型服务、导入 API Key 并点击「保存更改」，异步刷新不会清空你的草稿。"
              )
              .font(.system(size: 10.5))
              .foregroundStyle(ForgePalette.secondary)
            }
            Spacer(minLength: 8)
            Button(model.selectedProviderReady ? "返回会话继续" : "返回会话") {
              model.onboardingReturnToAgent = false
              model.show(.agent)
            }
            .buttonStyle(.forgePrimary)
            .controlSize(.small)
            .accessibilityIdentifier("settings.onboarding.return")
          }
          .padding(12)
          .background(
            ForgePalette.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous)
          )
          .overlay {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
              .strokeBorder(
                model.selectedProviderReady ? Color.green.opacity(0.35) : ForgePalette.hairline,
                lineWidth: 1)
          }
          .accessibilityIdentifier("settings.onboarding.banner")
        }
                DetaillessModelRoutingSection(model: model)
                VStack(alignment:.leading,spacing:12) {
                    HStack(spacing:9) {
                        Circle().fill(model.selectedProviderReady ? Color.green : Color.orange)
                            .frame(width:8,height:8)
                        Text("当前会话 · \(selectedProviderLabel)")
                            .font(.system(size:14,weight:.semibold))
                        Spacer()
                        Text(model.selectedProviderReady ? "配置完整" : "待完善")
                            .font(ForgeClientDesign.Typography.supporting)
                            .foregroundStyle(model.selectedProviderReady ? ForgePalette.secondary : Color.orange)
                    }
                    LazyVGrid(columns:[GridItem(.adaptive(minimum:145,maximum:260),spacing:14,alignment:.leading)],
                              alignment:.leading,spacing:10) {
                        settingMeta("会话模型",model.selectedApiModel.isEmpty ? "未配置" : model.selectedApiModel)
                        settingMeta("执行引擎","Forge Native Agent")
                        settingMeta("本地工具","直接调用")
                        settingMeta("图片输入",model.selectedProviderSupportsImages ? "可用" : "暂不可用")
                    }
                    Text("Forge Client 只使用 Forge Native Agent；本地工具由 Direct Dispatcher 直接调用。MCP Server 仅用于外部 MCP 客户端接入。")
                        .font(.system(size:10.5)).foregroundStyle(.tertiary)
                }
                .padding(.vertical,10)

                VStack(alignment:.leading,spacing:14) {
                    HStack {
                        VStack(alignment:.leading,spacing:4) {
                            Text("模型协议").font(.system(size:15,weight:.semibold))
                            Text("按协议配置 Endpoint、Model 与凭据；Forge Native Agent 不依赖具体模型厂商。")
                                .font(.system(size:10.5)).foregroundStyle(ForgePalette.secondary)
                        }
                        Spacer()
                        Menu {
                            Button("OpenAI Chat Completions 协议") {
                                addProfile(label:"OpenAI Compatible",endpoint:"https://api.example.com/v1",model:"",apiProtocol:"openai")
                            }
                            Button("Responses 协议") {
                                addProfile(label:"Responses API",endpoint:"https://api.example.com/v1",model:"",apiProtocol:"responses")
                            }
                            Button("Anthropic Messages 协议") {
                                addProfile(label:"Anthropic Compatible",endpoint:"https://api.example.com/v1",model:"",apiProtocol:"anthropic")
                            }
                        } label: {
                            Label("添加协议配置",systemImage:"plus")
                                .font(.system(size:12,weight:.medium))
                                .foregroundStyle(Color(nsColor:.controlAccentColor))
                        }
                        .menuStyle(.borderlessButton).menuIndicator(.hidden)
                        .fixedSize()
                        .accessibilityIdentifier("settings.profile.add")
                    }

                    HStack(spacing:12) {
                        Text("新会话默认").font(.system(size:10.5,weight:.medium))
                            .foregroundStyle(ForgePalette.secondary).frame(width:82,alignment:.leading)
                        Menu {
                            ForEach(profiles) { profile in
                                Button {
                                    defaultProvider = profile.providerId
                                } label: {
                                    if defaultProvider == profile.providerId {
                                        Label(profile.label,systemImage:"checkmark")
                                    } else {
                                        Text(profile.label)
                                    }
                                }
                            }
                        } label: {
                            ForgeMenuTriggerLabel(title:defaultProviderLabel,systemImage:"cpu")
                        }
                        .menuStyle(.borderlessButton)
                        .menuIndicator(.hidden)
                        .frame(maxWidth:300,alignment:.leading)
                        .accessibilityIdentifier("settings.default-provider")
                    }

                    if profiles.isEmpty {
                        ForgeInspectorEmptyState(title:"暂无自定义 API 服务",symbol:"server.rack")
                    } else {
                        VStack(alignment:.leading,spacing:16) {
                            // One content column rather than a second fixed sidebar.
                            if profiles.count > 1 {
                            ScrollView(.horizontal) {
                                HStack(spacing:6) {
                                    ForEach(profiles) { profile in
                                        let selected=selectedProfileId == profile.id
                                        Button {
                                            selectedProfileId=profile.id
                                        } label: {
                                            HStack(spacing:6) {
                                                Text(profile.label)
                                                    .font(.system(size:11.5,weight:selected ? .semibold : .medium))
                                                    .lineLimit(1)
                                                if defaultProvider == profile.providerId {
                                                    Image(systemName:"checkmark")
                                                        .font(.system(size:9,weight:.semibold))
                                                } else if profileReady(profile) {
                                                    Circle().fill(Color.green).frame(width:5,height:5)
                                                }
                                            }
                                            .foregroundStyle(selected ? ForgePalette.ink : ForgePalette.secondary)
                                            .padding(.horizontal,9).frame(height:30)
                                            .contentShape(Rectangle())
                                            .forgeChromeSurface(selected:selected,cornerRadius:8)
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityAddTraits(selected ? [.isSelected] : [])
                                        .accessibilityIdentifier("settings.profile.\(profile.id)")
                                    }
                                }
                                .padding(.vertical,3)
                            }
                            .scrollIndicators(.hidden)
                            .accessibilityIdentifier("settings.profile.selector")
                            }

                            if let index=selectedProfileIndex {
                                HStack {
                                    VStack(alignment:.leading,spacing:4) {
                                        Text(profiles[index].label)
                                            .font(.system(size:15,weight:.semibold))
                                        Text(profileReadiness(profiles[index]))
                                            .font(.system(size:11))
                                            .foregroundStyle(profileReadinessColor(profiles[index]))
                                    }
                                    Spacer()
                                    Menu {
                                        Button("设为新会话默认") {
                                            defaultProvider=profiles[index].providerId
                                        }
                                        Button("删除配置",role:.destructive) {
                                            deleteProfile(index)
                                        }
                                        .accessibilityIdentifier("settings.profile.delete")
                                    } label: {
                                        Image(systemName:"ellipsis")
                                            .frame(width:ForgeClientDesign.Icon.hit,height:ForgeClientDesign.Icon.hit)
                                    }
                                    .menuStyle(.borderlessButton).menuIndicator(.hidden)
                                }
                                providerEditor(index:index)
                            }
                        }
                    }


                    HStack(spacing:10) {
                        Spacer()
                        Button(saving ? "保存中…" : "保存更改") {
                            saveApiSettings()
                        }
                        .buttonStyle(.forgePrimary)
                        .disabled(saveDisabled)
                        .accessibilityIdentifier("settings.save")
                    }
                    .frame(maxWidth:514,alignment:.trailing)

                    Text("API Key 安全保存在 macOS 钥匙串中。")
                        .font(.system(size:11)).foregroundStyle(.tertiary)
                }
                .padding(.vertical,10)

                RuntimeSettingsSection(model:model)
                RuntimeCleanupSettingsSection(model:model)
            }
            .padding(.horizontal,24).padding(.vertical,24)
            .frame(maxWidth:760,alignment:.leading)
            .frame(maxWidth:.infinity,alignment:.center)
        }
        .task(id:settingsSignature) {
      if SettingsDraftSyncPolicy.shouldApplyServerSync(
        hasUnsavedDraft: hasUnsavedDraftChanges,
        force: false,
        lastSyncedSignature: lastSyncedSignature,
        incomingSignature: settingsSignature
      ) {
            syncSettingsDraft()
            connectionFeedback=nil
      }
        }
        .onChange(of:profiles) { _ in connectionFeedback=nil
      if !isSyncingDraft { hasUnsavedDraftChanges = true }
    }
    .onChange(of: defaultProvider) { _ in
      if !isSyncingDraft { hasUnsavedDraftChanges = true }
    }
        .alert("删除 API Key？", isPresented: Binding(
            get: { credentialToDelete != nil },
            set: { if !$0 { credentialToDelete=nil } }
        )) {
            Button("删除", role:.destructive) {
                guard let credentialToDelete else { return }
                deleteCredential(credentialToDelete)
                self.credentialToDelete=nil
            }
            .accessibilityIdentifier("settings.credential.delete.confirm")
            Button("取消", role:.cancel) { credentialToDelete=nil }
        } message: {
            Text("删除后，使用此 API Key 的模型服务将无法连接，直到重新配置密钥。")
        }
    }

    @ViewBuilder
    private func providerEditor(index:Int) -> some View {
        VStack(alignment:.leading,spacing:11) {
            settingsField("名称") {
                TextField("服务名称",text:$profiles[index].label)
                    .textFieldStyle(.plain)
                    .accessibilityIdentifier("settings.profile.name")
            }
            settingsField("服务地址") {
                TextField("https://api.example.com",text:$profiles[index].endpoint)
                    .textFieldStyle(.plain).font(.system(size:11.5,design:.monospaced))
                    .accessibilityIdentifier("settings.endpoint")
            }
            settingsField("模型 ID") {
                TextField("模型 ID",text:$profiles[index].model)
                    .textFieldStyle(.plain).font(.system(size:11.5,design:.monospaced))
                    .accessibilityIdentifier("settings.model")
            }
            HStack(spacing:12) {
                Text("API 协议").font(.system(size:10.5,weight:.medium))
                    .foregroundStyle(ForgePalette.secondary).frame(width:82,alignment:.leading)
                Menu {
                    Button("OpenAI Chat") { profiles[index].apiProtocol = "openai" }
                    Button("OpenAI Responses") { profiles[index].apiProtocol = "responses" }
                    Button("Anthropic") { profiles[index].apiProtocol = "anthropic" }
                } label: {
                    ForgeMenuTriggerLabel(
                        title:apiProtocolLabel(profiles[index].apiProtocol),
                        systemImage:"point.3.connected.trianglepath.dotted"
                    )
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .frame(maxWidth:300,alignment:.leading)
                .accessibilityIdentifier("settings.api-protocol")
            }

            let endpoint=profiles[index].endpoint.trimmingCharacters(in:.whitespacesAndNewlines)
            if endpoint.lowercased().hasPrefix("http://localhost")
                        || endpoint.lowercased().hasPrefix("http://127.0.0.1") {
                Text("本机服务不需要 API Key。")
                    .font(.system(size:10.5)).foregroundStyle(ForgePalette.secondary)
            } else {
                settingsField("API Key") {
                    Menu {
                        Button {
                            profiles[index].credentialRef = nil
                        } label: {
                            if profiles[index].credentialRef == nil {
                                Label("未选择",systemImage:"checkmark")
                            } else {
                                Text("未选择")
                            }
                        }
                        ForEach(model.managedApiCredentials.filter { $0.endpoint == endpoint }) { credential in
                            Button {
                                profiles[index].credentialRef = credential.credentialRef
                            } label: {
                                let label="\(credential.label) · \(credential.authorized ? "已授权" : "未授权")"
                                if profiles[index].credentialRef == credential.credentialRef {
                                    Label(label,systemImage:"checkmark")
                                } else {
                                    Text(label)
                                }
                            }
                        }
                    } label: {
                        ForgeMenuTriggerLabel(
                            title:credentialMenuLabel(profiles[index].credentialRef),
                            systemImage:"key"
                        )
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .accessibilityIdentifier("settings.credential")
                }
                HStack(spacing:10) {
                    Button("从剪贴板粘贴并授权") { importCredential(index:index) }
                        .buttonStyle(.forgeText)
                        .accessibilityIdentifier("settings.credential.import")
                        .disabled(saving || model.settingsLoading || endpoint.isEmpty)
                    if let credential=selectedCredential(index:index) {
                        Button("从剪贴板更新 API Key") { rotateCredential(credential.credentialRef) }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("settings.credential.rotate")
                        Button(credential.authorized ? "撤销授权" : "授权使用") {
                            setCredentialAuthorization(credential.credentialRef,!credential.authorized)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("settings.credential.authorization")
                        Button("删除 API Key",role:.destructive) {
                            credentialToDelete=credential.credentialRef
                        }
                        .buttonStyle(.plain).foregroundStyle(.red)
                        .accessibilityIdentifier("settings.credential.delete")
                    }
                }
                if let credential=selectedCredential(index:index) {
                    Text("\(credential.hasSecret ? "密钥已保存" : "密钥未找到") · \(credential.authorized ? "已授权使用" : "尚未授权")")
                        .font(.system(size:10.5)).foregroundStyle(ForgePalette.secondary)
                        .accessibilityIdentifier("settings.credential.status")
                }
            }
            HStack(spacing:9) {
                Button(testingProfileId == profiles[index].id ? "验证中…" : "测试连接") {
                    testConnection(profiles[index])
                }
                .buttonStyle(.forgeText)
                .disabled(testingProfileId != nil || saving || model.settingsLoading || !profileReady(profiles[index]))
                .accessibilityIdentifier("settings.profile.test-connection")
                if testingProfileId == profiles[index].id {
                    ProgressView().controlSize(.small)
                }
            }
            if let feedback=connectionFeedback, feedback.profileId == profiles[index].id {
                Text(feedback.message)
                    .font(.system(size:11))
                    .foregroundStyle(feedback.passed ? Color.green : Color.red)
                    .accessibilityIdentifier("settings.profile.connection-result")
            }
            Text("会向当前模型发送一条短消息，可能产生少量 API 费用。")
                .font(.system(size:10.5)).foregroundStyle(.tertiary)
        }
        .padding(.vertical,6)
    }

    private var selectedProfileIndex:Int? {
        profiles.firstIndex { $0.id == selectedProfileId }
    }

    private func apiProtocolLabel(_ value:String) -> String {
        switch value {
        case "responses": return "OpenAI Responses"
        case "anthropic": return "Anthropic"
        default: return "OpenAI Chat"
        }
    }

    private func credentialMenuLabel(_ credentialRef:String?) -> String {
        guard let credentialRef else { return "未选择" }
        return model.managedApiCredentials.first(where:{ $0.credentialRef == credentialRef })?.label ?? "API Key"
    }

    private var defaultProviderLabel:String {
        return profiles.first(where:{ $0.providerId == defaultProvider })?.label ?? "选择服务"
    }

    private var selectedProviderLabel:String {
        return model.selectedApiProfile?.label ?? "选择服务"
    }

    private var settingsSignature:String {
        guard let settings=model.localApiSettings else { return "none" }
        let rows=settings.profiles.map {
            [$0.id,$0.label,$0.endpoint,$0.model,$0.apiProtocol,$0.credentialRef ?? ""].joined(separator:"|")
        }.joined(separator:";")
        return [settings.defaultProvider,rows].joined(separator:"::")
    }

    private var saveDisabled:Bool {
        if saving || model.settingsLoading { return true }
        if profiles.contains(where: {
            $0.label.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
                || $0.endpoint.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
                || $0.model.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
        }) { return true }
        return false
    }

    private func syncSettingsDraft() {
        guard let settings=model.localApiSettings else { return }
    isSyncingDraft = true
    defer {
      isSyncingDraft = false
      lastSyncedSignature = settingsSignature
      hasUnsavedDraftChanges = false
    }
        profiles=settings.profiles.map(ProviderProfileDraft.init)
        defaultProvider = settings.defaultProvider == "api"
            ? (model.localApiSettings?.defaultApiProfile?.providerId ?? "api")
            : settings.defaultProvider
        if let id=settings.defaultProvider.split(separator:":",maxSplits:1).dropFirst().first,
           profiles.contains(where:{$0.id == String(id)}) {
            selectedProfileId=String(id)
        } else if !profiles.contains(where:{$0.id == selectedProfileId}) {
            selectedProfileId=profiles.first?.id ?? ""
        }
    }

    private func addProfile(label:String,endpoint:String,model:String,apiProtocol:String) {
        let id="profile-" + UUID().uuidString.prefix(8).lowercased()
        let profile=ProviderProfileDraft(
            id:String(id),label:label,endpoint:endpoint,model:model,apiProtocol:apiProtocol
        )
        profiles.append(profile)
        selectedProfileId=profile.id
        if defaultProvider == "api" { defaultProvider=profile.providerId }
    }

    private func deleteProfile(_ index:Int) {
        guard profiles.indices.contains(index) else { return }
        let providerId=profiles[index].providerId
        profiles.remove(at:index)
        if defaultProvider == providerId {
            defaultProvider = profiles.first?.providerId ?? "api"
        }
        selectedProfileId=profiles.first?.id ?? ""
    }

    private func existingProfile(_ id:String) -> ApiProviderProfileDetail? {
        model.localApiSettings?.profiles.first { $0.id == id }
    }

    private func profileReady(_ profile:ProviderProfileDraft) -> Bool {
        guard let saved=existingProfile(profile.id), saved.endpointReady else { return false }
        return saved.label == profile.label
            && saved.endpoint == profile.endpoint
            && saved.model == profile.model
            && saved.apiProtocol == profile.apiProtocol
            && saved.credentialRef == profile.credentialRef
    }

    private func profileReadiness(_ profile:ProviderProfileDraft) -> String {
        guard profileReady(profile) else { return "有未保存更改或配置不完整" }
        if let feedback=connectionFeedback, feedback.profileId == profile.id {
            return feedback.passed ? "已保存 · 本次连接正常" : "已保存 · 本次连接失败"
        }
        return "已保存 · 尚未验证"
    }

    private func profileReadinessColor(_ profile:ProviderProfileDraft) -> Color {
        guard profileReady(profile) else { return .orange }
        guard let feedback=connectionFeedback, feedback.profileId == profile.id else {
            return ForgePalette.secondary
        }
        return feedback.passed ? .green : .orange
    }

    private func testConnection(_ profile:ProviderProfileDraft) {
        guard testingProfileId == nil, !saving, !model.settingsLoading, profileReady(profile) else { return }
        testingProfileId=profile.id
        connectionFeedback=nil
        Task {
            let outcome: (passed:Bool,message:String)
            do {
                try await model.testSavedApiProfile(providerId:profile.providerId)
                outcome=(true,"模型已响应，连接正常。")
            } catch {
                let raw=error.localizedDescription
                let detail:String
                if raw.contains("HTTP_401") || raw.contains("HTTP_403") {
                    detail="认证失败，请检查 API Key 和授权。"
                } else if raw.contains("HTTP_404") {
                    detail="模型或接口不存在，请检查模型 ID 和服务地址。"
                } else if raw.contains("HTTP_429") {
                    detail="请求受限，请检查额度或稍后重试。"
                } else if raw.contains("REQUEST_FAILED") {
                    detail="无法连接到服务，请检查网络和 Endpoint。"
                } else if raw.contains("PROFILE_NOT_READY") {
                    detail="当前配置未就绪，请先保存并确认授权。"
                } else {
                    detail="连接失败：\(raw)"
                }
                outcome=(false,detail)
            }
            if profiles.contains(profile) {
                connectionFeedback=(profile.id,outcome.passed,outcome.message)
            }
            testingProfileId=nil
        }
    }

    private func saveApiSettings() {
        guard !saveDisabled else { return }
        saving=true
        let details=profiles.map { $0.detail(existing:existingProfile($0.id)) }
        Task {
      let saved = await model.saveLocalApiSettings(
                defaultProvider:defaultProvider,
                profiles:details
            )
      if saved {
        syncSettingsDraft()
      }
            saving=false
        }
    }

    private func selectedCredential(index:Int) -> ManagedApiCredentialDetail? {
        guard profiles.indices.contains(index), let ref=profiles[index].credentialRef else { return nil }
        return model.managedApiCredentials.first { $0.credentialRef == ref }
    }

    private func importCredential(index:Int) {
        guard !saving, profiles.indices.contains(index) else { return }
        let endpoint=profiles[index].endpoint
        saving=true
        Task {
            if let credentialRef=await model.createManagedApiCredential(endpoint:endpoint,label:profiles[index].label) {
                profiles[index].credentialRef=credentialRef
            }
            saving=false
        }
    }

    private func rotateCredential(_ credentialRef:String) {
        guard !saving else { return }
        saving=true
        Task { _ = await model.rotateManagedApiCredential(credentialRef); saving=false }
    }

    private func setCredentialAuthorization(_ credentialRef:String,_ authorized:Bool) {
        guard !saving else { return }
        saving=true
        Task { _ = await model.setManagedApiCredentialAuthorization(credentialRef,authorized:authorized); saving=false }
    }

    private func deleteCredential(_ credentialRef:String) {
        guard !saving else { return }
        saving=true
        Task {
            if await model.deleteManagedApiCredential(credentialRef) {
                for index in profiles.indices where profiles[index].credentialRef == credentialRef {
                    profiles[index].credentialRef=nil
                }
            }
            saving=false
        }
    }

    @ViewBuilder
    private func settingsField<Content:View>(_ label:String,@ViewBuilder content:() -> Content) -> some View {
        // Label-left form row; the field itself carries no box or card.
        HStack(alignment:.firstTextBaseline,spacing:12) {
            Text(label).font(.system(size:11.5))
                .foregroundStyle(ForgePalette.secondary)
                .frame(width:82,alignment:.leading)
            content()
                .padding(.vertical,5)
                .frame(maxWidth:420,alignment:.leading)
                .overlay(alignment:.bottom) {
                    Rectangle().fill(ForgePalette.hairline).frame(height:1)
                }
        }
        .frame(minHeight:30)
    }

    private func settingMeta(_ label:String,_ value:String) -> some View {
        VStack(alignment:.leading,spacing:3) {
            Text(label).font(.system(size:9.5,weight:.medium)).foregroundStyle(.tertiary)
            Text(value)
                .font(.system(size:11.5,weight:.medium))
                .lineLimit(1)
                .truncationMode(.middle)
                .help(value)
                .textSelection(.enabled)
        }
        .frame(maxWidth:.infinity,alignment:.leading)
    }
}
