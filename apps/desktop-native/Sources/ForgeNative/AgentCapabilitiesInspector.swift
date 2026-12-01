import SwiftUI
import UniformTypeIdentifiers
import AppKit

struct AgentCapabilitiesInspector: View {
    @ObservedObject var model: NativeWorkspace
    var isActive: Bool = true
    let onManagePlugins: () -> Void

    private var installedPlugins: [PluginManagementItem] {
        model.pluginManagement.filter { $0.installedVersion != nil }
    }

    private var readyProjectPlugins: [ProjectPluginDetail] {
        model.plugins.filter { $0.enabled && $0.ready }
    }

    private var currentToolCount: Int {
        model.plugins.reduce(0) { $0 + $1.actionCount }
    }

    private var installedAuthorizationCount: Int {
        installedPlugins.reduce(0) { $0 + $1.authorizationCount }
    }

    private var hasActiveInstalledPlugin: Bool {
        installedPlugins.contains { $0.enabled == true }
    }

    private func installedPluginStatusColor(_ item: PluginManagementItem) -> Color {
        if item.enabled == true { return Color.green }
        if item.enabled == false { return Color.orange }
        return ForgePalette.secondary
    }

    var body: some View {
        Group {
            if isActive {
                activeContent
            } else {
                Color.clear
            }
        }
        .task(id:isActive) {
            guard isActive else { return }
            if (model.pluginManagement.isEmpty && !model.pluginManagementLoading)
                || (model.toolSurface == nil && !model.toolSurfaceLoading) {
                await model.loadAgentCapabilities()
            }
        }
    }

    private var activeContent: some View {
        ScrollView {
            VStack(alignment:.leading,spacing:12) {
                HStack(spacing:8) {
                    Text("当前可用")
                        .font(.system(size:10.5,weight:.semibold))
                        .foregroundStyle(ForgePalette.secondary)
                    Spacer(minLength:8)
                    Button {
                        onManagePlugins()
                    } label: {
                        HStack(spacing:4) {
                            Text("插件与授权")
                            Image(systemName:"chevron.right")
                                .font(.system(size:8.5,weight:.semibold))
                        }
                        .font(.system(size:9.75,weight:.medium))
                        .foregroundStyle(ForgePalette.secondary)
                    }
                    .buttonStyle(.plain)
                    .help("打开完整插件与授权管理")
                    .accessibilityIdentifier("agent.capabilities.manage-plugins")
                }

                capabilityRow(
                    icon:"puzzlepiece.extension",
                    title:"Plugins",
                    detail:pluginSummary,
                    identifier:AgentCapabilitiesContract.pluginIdentifier,
                    status:pluginStatus,
                    active:hasActiveInstalledPlugin || !readyProjectPlugins.isEmpty
                )

                if model.pluginManagementLoading && model.pluginManagement.isEmpty {
                    HStack(spacing:8) {
                        ProgressView().controlSize(.small)
                        Text("正在读取插件…")
                            .font(.system(size:10.5))
                            .foregroundStyle(ForgePalette.secondary)
                    }
                    .padding(.top,2)
                } else if let error = model.pluginManagementError {
                    HStack(spacing:7) {
                        Image(systemName:"exclamationmark.circle")
                            .font(.system(size:9.5,weight:.medium))
                        Text("读取失败")
                            .font(.system(size:10))
                            .lineLimit(1)
                        Spacer(minLength:6)
                        Button("重试") {
                            Task { await model.loadPluginManagement() }
                        }
                        .buttonStyle(.plain)
                        .font(.system(size:9.5,weight:.medium))
                    }
                    .foregroundStyle(Color.orange.opacity(0.88))
                    .help(error)
                } else if !installedPlugins.isEmpty {
                    VStack(alignment:.leading,spacing:5) {
                        ForEach(Array(installedPlugins.prefix(3))) { item in
                            HStack(spacing:7) {
                                Circle()
                                    .fill(installedPluginStatusColor(item))
                                    .frame(width:5,height:5)
                                Text(item.name)
                                    .font(.system(size:10.25,weight:.medium))
                                    .foregroundStyle(ForgePalette.ink.opacity(0.9))
                                    .lineLimit(1)
                                Spacer(minLength:6)
                                if item.enabled == false {
                                    Text("停用")
                                        .font(.system(size:9))
                                        .foregroundStyle(Color.orange.opacity(0.9))
                                } else if item.enabled == nil {
                                    Text("未知")
                                        .font(.system(size:9))
                                        .foregroundStyle(ForgePalette.secondary)
                                } else if item.authorizationCount > 0 {
                                    Text("\(item.authorizationCount) 授权")
                                        .font(.system(size:9))
                                        .foregroundStyle(ForgePalette.secondary)
                                }
                            }
                            .padding(.vertical,2)
                            .help("\(item.name) · \(item.installedVersion ?? item.version)")
                        }
                        if installedPlugins.count > 3 {
                            Text("另有 \(installedPlugins.count - 3) 个已安装插件")
                                .font(.system(size:9.25))
                                .foregroundStyle(.tertiary)
                                .padding(.leading,12)
                        }
                    }
                    .padding(.leading,30)
                }

                ForEach(AgentCapabilityExtension.visibleCases) { extensionPoint in
                    capabilityRow(
                        icon:extensionPoint.symbol,
                        title:extensionPoint.title,
                        detail:extensionDetail(extensionPoint),
                        identifier:extensionPoint.accessibilityIdentifier,
                        status:extensionStatus(extensionPoint),
                        active:extensionActive(extensionPoint),
                        muted:!extensionActive(extensionPoint),
                        actionTitle:extensionActionTitle(extensionPoint),
                        action:{ extensionAction(extensionPoint) }
                    )
                    if extensionPoint == .skills,
                       let skills = model.agentExtensions?.skills, !skills.isEmpty
                    {
                        VStack(alignment:.leading,spacing:5) {
                            Text("只作用于当前会话 · 最多启用 4 个 · 发送时读取，不自动执行")
                                .font(.system(size:9.25))
                                .foregroundStyle(.tertiary)
                            ForEach(Array(skills.prefix(12))) { skill in
                                HStack(alignment:.top,spacing:7) {
                                    VStack(alignment:.leading,spacing:1) {
                                        Text(skill.name)
                                            .font(.system(size:10.25,weight:.medium))
                                            .foregroundStyle(ForgePalette.ink.opacity(0.9))
                                            .lineLimit(1)
                                        Text(skill.description ?? skill.source)
                                            .font(.system(size:9.1))
                                            .foregroundStyle(.tertiary)
                                            .lineLimit(2)
                                    }
                                    Spacer(minLength:6)
                                    let selected = model.selectedSkillIds.contains(skill.id)
                                    Button(selected ? "移除" : "启用") {
                                        model.toggleSelectedSkill(skill.id)
                                    }
                                    .buttonStyle(.plain)
                                    .font(.system(size:9.5,weight:.medium))
                                    .foregroundStyle(selected ? ForgePalette.ink : ForgePalette.secondary)
                                    .disabled(model.busy || model.zenRefinementActive)
                                    .accessibilityIdentifier("forge.agent.extension.skills.\(skill.id).toggle")
                                }
                                .padding(.vertical,2)
                            }
                            if skills.count > 12 {
                                Text("另有 \(skills.count - 12) 个 Skill；后续可通过搜索筛选。")
                                    .font(.system(size:9.1))
                                    .foregroundStyle(.tertiary)
                            }
                        }
                        .padding(.leading,30)
                    }
                    if extensionPoint == .agents,
                       let inventory = model.agentExtensions
                    {
                        VStack(alignment:.leading,spacing:7) {
                            Text("Agent Profiles · 仅发现；真正执行将走 Forge Agent Run owner")
                                .font(.system(size:9.25))
                                .foregroundStyle(.tertiary)
                            if inventory.agentProfiles.isEmpty {
                                Text("已检查项目与个人 .claude/agents，当前未发现有效 Profile。")
                                    .font(.system(size:9.1))
                                    .foregroundStyle(.tertiary)
                            } else {
                                ForEach(Array(inventory.agentProfiles.prefix(12))) { profile in
                                    HStack(alignment:.top,spacing:8) {
                                        VStack(alignment:.leading,spacing:1) {
                                            HStack(spacing:6) {
                                                Text(profile.name)
                                                    .font(.system(size:10.25,weight:.medium))
                                                    .foregroundStyle(ForgePalette.ink.opacity(0.9))
                                                    .lineLimit(1)
                                                if let modelName = profile.model, !modelName.isEmpty {
                                                    Text(modelName)
                                                        .font(.system(size:8.8,weight:.medium))
                                                        .foregroundStyle(.tertiary)
                                                }
                                            }
                                            Text(profile.description)
                                                .font(.system(size:9.1))
                                                .foregroundStyle(.tertiary)
                                                .lineLimit(2)
                                            Text(profile.source)
                                                .font(.system(size:8.6))
                                                .foregroundStyle(.quaternary)
                                                .lineLimit(1)
                                        }
                                        Spacer(minLength:6)
                                        Button(model.agentProfileConsultingId == profile.id ? "咨询中" : "咨询草稿") {
                                            Task { await model.consultAgentProfile(profile) }
                                        }
                                        .buttonStyle(.plain)
                                        .font(.system(size:9.25,weight:.medium))
                                        .foregroundStyle(ForgePalette.secondary)
                                        .disabled(
                                            model.busy || model.zenRefinementActive
                                              || model.draft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
                                              || !model.selectedProviderReady
                                        )
                                        .help("独立无工具 Agent 上下文；报告只回填草稿，不自动发送")
                                        .accessibilityIdentifier("forge.agent.extension.profiles.\(profile.id).consult")
                                    }
                                    .padding(.vertical,2)
                                }
                            }
                            Text("Executors")
                                .font(.system(size:9.25,weight:.semibold))
                                .foregroundStyle(.secondary)
                                .padding(.top,2)
                            ForEach(inventory.agents) { executor in
                                HStack(spacing:7) {
                                    Circle()
                                        .fill(executor.ready ? ForgePalette.secondary : ForgePalette.ink.opacity(0.18))
                                        .frame(width:5,height:5)
                                    Text(executor.name)
                                        .font(.system(size:9.5,weight:.medium))
                                        .foregroundStyle(ForgePalette.ink.opacity(0.82))
                                    if let version = executor.version, !version.isEmpty {
                                        Text(version)
                                            .font(.system(size:8.6))
                                            .foregroundStyle(.quaternary)
                                    }
                                    Spacer(minLength:6)
                                    Text(executor.ready ? "Ready" : executor.authenticationReadiness)
                                        .font(.system(size:8.8,weight:.medium))
                                        .foregroundStyle(executor.ready ? ForgePalette.secondary : Color.secondary.opacity(0.7))
                                }
                            }
                        }
                        .padding(.leading,30)
                    }
                    if extensionPoint == .commands,
                       let commands = model.agentExtensions?.commands, !commands.isEmpty
                    {
                        VStack(alignment:.leading,spacing:5) {
                            Text("显式 one-shot · 只填入当前草稿 · 发送时展开；frontmatter 不授予工具权限")
                                .font(.system(size:9.25))
                                .foregroundStyle(.tertiary)
                            ForEach(Array(commands.prefix(12))) { command in
                                HStack(alignment:.top,spacing:7) {
                                    VStack(alignment:.leading,spacing:1) {
                                        Text(command.name)
                                            .font(.system(size:10.25,weight:.medium))
                                            .foregroundStyle(ForgePalette.ink.opacity(0.9))
                                            .lineLimit(1)
                                        Text(command.description ?? command.source)
                                            .font(.system(size:9.1))
                                            .foregroundStyle(.tertiary)
                                            .lineLimit(2)
                                        if let hint = command.argumentHint, !hint.isEmpty {
                                            Text(hint)
                                                .font(.system(size:8.8))
                                                .foregroundStyle(.quaternary)
                                                .lineLimit(1)
                                        }
                                    }
                                    Spacer(minLength:6)
                                    Button("填入") {
                                        model.prepareCommand(command)
                                    }
                                    .buttonStyle(.plain)
                                    .font(.system(size:9.5,weight:.medium))
                                    .foregroundStyle(ForgePalette.secondary)
                                    .disabled(model.busy || model.zenRefinementActive)
                                    .accessibilityIdentifier("forge.agent.extension.commands.\(command.id).prepare")
                                }
                                .padding(.vertical,2)
                            }
                            if commands.count > 12 {
                                Text("另有 \(commands.count - 12) 个 Command。")
                                    .font(.system(size:9.1))
                                    .foregroundStyle(.tertiary)
                            }
                        }
                        .padding(.leading,30)
                    }
                }
            }
            .padding(14)
            .frame(maxWidth:.infinity,alignment:.leading)
        }
        .accessibilityIdentifier(AgentCapabilitiesContract.panelIdentifier)
    }

    private var mcpRefreshTitle: String? {
        guard !model.toolSurfaceLoading else { return nil }
        if model.toolSurfaceError != nil { return "重试" }
        return model.toolSurface?.staleConnector == true ? "刷新" : nil
    }

    private func extensionDetail(_ extensionPoint: AgentCapabilityExtension) -> String {
        switch extensionPoint {
        case .skills:
            if let inventory = model.agentExtensions {
                let total = inventory.skills.count
                return total == 0
                    ? "已检查个人与项目 Skill 目录，当前未发现 SKILL.md。"
                    : "\(total) 个真实 Skill · 项目 \(inventory.projectSkillCount) · 个人 \(inventory.personalSkillCount)"
            }
            if model.agentExtensionsLoading { return "正在读取个人与项目 SKILL.md…" }
            if model.agentExtensionsError != nil { return "Skill 状态暂未确认。" }
            return "等待读取真实 Skill 目录。"
        case .mcp:
            if let surface = model.toolSurface {
                let summary = "\(surface.toolSurface) \(surface.version) · \(surface.exposedToolCount) 个工具 · \(surface.capabilityCount) 项能力"
                if model.toolSurfaceLoading { return "\(summary) · 刷新中" }
                if model.toolSurfaceError != nil { return "\(summary) · 最近确认" }
                return summary
            }
            if model.toolSurfaceLoading { return "正在读取 Controller 工具面…" }
            if model.toolSurfaceError != nil { return "Controller 工具面状态暂未确认。" }
            return "等待读取 Controller 工具面。"
        case .agents:
            if let inventory = model.agentExtensions {
                let profiles = "\(inventory.agentProfiles.count) 个 Agent Profile · 项目 \(inventory.projectAgentProfileCount) · 个人 \(inventory.personalAgentProfileCount)"
                if inventory.agentStatus == "unknown" {
                    return "\(profiles) · Executor readiness 未确认"
                }
                let foundExecutors = inventory.agents.filter { $0.found }.count
                return "\(profiles) · Executors \(foundExecutors)/\(inventory.agents.count) 已发现 · \(inventory.readyAgentCount) Ready"
            }
            if model.agentExtensionsLoading { return "正在读取 Agent Profiles 与 Executor readiness…" }
            if model.agentExtensionsError != nil { return "Agent Profile / Executor 状态暂未确认。" }
            return "等待读取 Agent Profiles 与 Executor readiness。"
        case .commands:
            if let inventory = model.agentExtensions {
                guard !inventory.commands.isEmpty else {
                    return "已检查项目与个人 .claude/commands，当前未发现命令。"
                }
                let names = inventory.commands.prefix(5).map(\.name).joined(separator: " · ")
                let suffix = inventory.commands.count > 5 ? " · …" : ""
                return "\(inventory.commands.count) 个真实命令 · 项目 \(inventory.projectCommandCount) · 个人 \(inventory.personalCommandCount) · \(names)\(suffix)"
            }
            if model.agentExtensionsLoading { return "正在读取 .claude/commands…" }
            if model.agentExtensionsError != nil { return "Command 状态暂未确认。" }
            return "等待读取真实 Command 目录。"
        case .hooks:
            if let inventory = model.agentExtensions {
                return "\(inventory.hooks.count) 条 route · \(inventory.hookEventCount) 类事件 · \(inventory.configuredHookRouteCount) 条在当前仓库脚本齐全"
            }
            if model.agentExtensionsLoading { return "正在读取 Forge Hook route contract…" }
            if model.agentExtensionsError != nil { return "Hook 状态暂未确认。" }
            return "等待读取 Forge Hook route contract。"
        }
    }

    private func extensionStatus(_ extensionPoint: AgentCapabilityExtension) -> String {
        switch extensionPoint {
        case .skills:
            if model.agentExtensionsLoading { return model.agentExtensions == nil ? "读取中" : "刷新中" }
            if model.agentExtensionsError != nil { return model.agentExtensions == nil ? "未知" : "需确认" }
            if let inventory = model.agentExtensions { return "\(inventory.skills.count) 个" }
            return "待读取"
        case .mcp:
            if model.toolSurfaceLoading { return model.toolSurface == nil ? "读取中" : "刷新中" }
            if model.toolSurfaceError != nil { return model.toolSurface == nil ? "未知" : "需确认" }
            if let surface = model.toolSurface { return surface.staleConnector ? "需刷新" : "可用" }
            return "待读取"
        case .agents:
            if model.agentExtensionsLoading { return model.agentExtensions == nil ? "读取中" : "刷新中" }
            if model.agentExtensionsError != nil { return model.agentExtensions == nil ? "未知" : "需确认" }
            guard let inventory = model.agentExtensions else { return "待读取" }
            return "\(inventory.agentProfiles.count) Profile · \(inventory.readyAgentCount) Executor"
        case .commands:
            if model.agentExtensionsLoading { return model.agentExtensions == nil ? "读取中" : "刷新中" }
            if model.agentExtensionsError != nil { return model.agentExtensions == nil ? "未知" : "需确认" }
            if let inventory = model.agentExtensions { return "\(inventory.commands.count) 个" }
            return "待读取"
        case .hooks:
            if model.agentExtensionsLoading { return model.agentExtensions == nil ? "读取中" : "刷新中" }
            if model.agentExtensionsError != nil { return model.agentExtensions == nil ? "未知" : "需确认" }
            guard let inventory = model.agentExtensions else { return "待读取" }
            return "\(inventory.configuredHookRouteCount)/\(inventory.hooks.count) 覆盖"
        }
    }

    private func extensionActive(_ extensionPoint: AgentCapabilityExtension) -> Bool {
        switch extensionPoint {
        case .skills:
            return model.agentExtensionsError == nil && (model.agentExtensions?.skills.isEmpty == false)
        case .mcp:
            guard !model.toolSurfaceLoading,
                  model.toolSurfaceError == nil,
                  let surface = model.toolSurface
            else { return false }
            return !surface.staleConnector
        case .agents:
            guard model.agentExtensionsError == nil, let inventory = model.agentExtensions else { return false }
            return !inventory.agentProfiles.isEmpty || inventory.readyAgentCount > 0
        case .commands:
            return model.agentExtensionsError == nil && (model.agentExtensions?.commands.isEmpty == false)
        case .hooks:
            return model.agentExtensionsError == nil
                && (model.agentExtensions?.configuredHookRouteCount ?? 0) > 0
        }
    }

    private func extensionActionTitle(_ extensionPoint: AgentCapabilityExtension) -> String? {
        switch extensionPoint {
        case .mcp:
            return mcpRefreshTitle
        case .skills, .agents, .commands, .hooks:
            guard !model.agentExtensionsLoading else { return nil }
            return model.agentExtensionsError == nil ? nil : "重试"
        }
    }

    private func extensionAction(_ extensionPoint: AgentCapabilityExtension) {
        switch extensionPoint {
        case .mcp:
            Task { await model.loadToolSurface() }
        case .skills, .agents, .commands, .hooks:
            Task { await model.loadAgentExtensions() }
        }
    }

    private var pluginStatus: String {
        if model.pluginManagementLoading && model.pluginManagement.isEmpty { return "读取中" }
        if model.pluginManagementError != nil && model.pluginManagement.isEmpty { return "未知" }
        return installedPlugins.isEmpty ? "未安装" : "\(installedPlugins.count) 个"
    }

    private var pluginSummary: String {
        if model.pluginManagementError != nil && model.pluginManagement.isEmpty {
            return "安装、健康与授权状态暂未确认。"
        }
        if !model.plugins.isEmpty {
            return "\(readyProjectPlugins.count)/\(model.plugins.count) 项目插件就绪 · \(currentToolCount) 个工具"
        }
        if !installedPlugins.isEmpty {
            if installedAuthorizationCount > 0 {
                return "已安装 \(installedPlugins.count) 个 · \(installedAuthorizationCount) 项授权"
            }
            return "已安装 \(installedPlugins.count) 个 · 绑定项目后显示可调用工具"
        }
        return "当前没有已安装插件；可在插件与授权中添加。"
    }

    private func capabilityRow(
        icon: String,
        title: String,
        detail: String,
        identifier: String,
        status: String? = nil,
        active: Bool = false,
        muted: Bool = false,
        actionTitle: String? = nil,
        action: (() -> Void)? = nil
    ) -> some View {
        HStack(alignment:.top,spacing:10) {
            Image(systemName:icon)
                .font(.system(size:12,weight:.medium))
                .foregroundStyle(active ? ForgePalette.ink : ForgePalette.secondary)
                .frame(width:20)
                .padding(.top,1)
            VStack(alignment:.leading,spacing:2) {
                Text(title)
                    .font(.system(size:11.5,weight:.medium))
                    .foregroundStyle(muted ? ForgePalette.secondary : ForgePalette.ink)
                Text(detail)
                    .font(.system(size:9.75))
                    .foregroundStyle(.tertiary)
                    .fixedSize(horizontal:false,vertical:true)
            }
            Spacer(minLength:8)
            if let status {
                Text(status)
                    .font(.system(size:9.5,weight:.medium))
                    .foregroundStyle(active ? Color.green : ForgePalette.secondary)
                    .lineLimit(1)
            }
            if let actionTitle, let action {
                Button(actionTitle, action:action)
                    .buttonStyle(.plain)
                    .font(.system(size:9.5,weight:.medium))
                    .foregroundStyle(ForgePalette.secondary)
                    .help(actionTitle == "重试" ? "重新读取 Controller 工具面" : "刷新 Controller 工具面状态")
                    .accessibilityIdentifier("\(identifier).refresh")
            }
        }
        .padding(.vertical,6)
        .accessibilityElement(children:.combine)
        .accessibilityIdentifier(identifier)
    }
}
