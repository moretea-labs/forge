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
                        actionTitle:mcpRefreshTitle,
                        action:{ Task { await model.loadToolSurface() } }
                    )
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
        guard extensionPoint == .mcp else { return extensionPoint.summary }
        if let surface = model.toolSurface {
            let summary = "\(surface.toolSurface) \(surface.version) · \(surface.exposedToolCount) 个工具 · \(surface.capabilityCount) 项能力"
            if model.toolSurfaceLoading { return "\(summary) · 刷新中" }
            if model.toolSurfaceError != nil { return "\(summary) · 最近确认" }
            return summary
        }
        if model.toolSurfaceLoading { return "正在读取 Controller 工具面…" }
        if model.toolSurfaceError != nil { return "Controller 工具面状态暂未确认。" }
        return "等待读取 Controller 工具面。"
    }

    private func extensionStatus(_ extensionPoint: AgentCapabilityExtension) -> String {
        guard extensionPoint == .mcp else { return "待接入" }
        if model.toolSurfaceLoading { return model.toolSurface == nil ? "读取中" : "刷新中" }
        if model.toolSurfaceError != nil { return model.toolSurface == nil ? "未知" : "需确认" }
        if let surface = model.toolSurface { return surface.staleConnector ? "需刷新" : "可用" }
        return "待读取"
    }

    private func extensionActive(_ extensionPoint: AgentCapabilityExtension) -> Bool {
        guard extensionPoint == .mcp,
              !model.toolSurfaceLoading,
              model.toolSurfaceError == nil,
              let surface = model.toolSurface
        else { return false }
        return !surface.staleConnector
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
