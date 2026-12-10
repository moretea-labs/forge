import SwiftUI
import AppKit
import UniformTypeIdentifiers

/// On-demand inspector tabs, never a permanently visible right activity rail.
enum AgentWorkSurface: String, CaseIterable, Identifiable, Equatable {
    case changes, files, planning, knowledge, capabilities
    var id: String { rawValue }
    var title: String {
        switch self {
        case .changes: return "改动"
        case .files: return "附件"
        case .planning: return "规划"
        case .knowledge: return "记忆"
        case .capabilities: return "能力"
        }
    }
    var symbol: String {
        switch self {
        case .changes: return "doc.text.magnifyingglass"
        case .files: return "paperclip"
        case .planning: return "list.bullet.indent"
        case .knowledge: return "books.vertical"
        case .capabilities: return "sparkles.rectangle.stack"
        }
    }
    static func availableTabs(hasCheckout: Bool, hasProject: Bool, hasRepository: Bool) -> [Self] {
        allCases.filter {
            switch $0 {
            case .changes: return hasCheckout
            case .files: return true
            case .planning: return hasProject
            case .knowledge: return hasRepository
            case .capabilities: return true
            }
        }
    }

    static func preferredTab(selected: Self, available: [Self]) -> Self {
        available.contains(selected) ? selected : .files
    }

    static func isActive(_ surface: Self, selected: Self, inspectorVisible: Bool) -> Bool {
        inspectorVisible && selected == surface
    }
}

/// The conversation header owns one persistent Inspector toggle for both open and close.
enum AgentConversationHeaderContract {
    static let inspectorIdentifier = "agent.inspector.toggle"
    static let changesIdentifier = "agent.changes"
    static let filesIdentifier = "agent.files"
    static let requiredActionIdentifiers = [inspectorIdentifier]
}

enum AgentCapabilitiesContract {
    static let panelIdentifier = "agent.capabilities.panel"
    static let pluginIdentifier = "agent.capability.plugins"
}

/// Stable UI identities for Agent extension points. These are presentation slots only;
/// availability must still come from a real backend before a slot can become active.
enum AgentCapabilityExtension: String, CaseIterable, Identifiable {
    case skills, mcp, agents, commands, hooks

    /// Only capabilities backed by a real discovery/status surface are shown in the client.
    static let visibleCases: [Self] = [.skills, .mcp, .agents, .commands, .hooks]

    var id: String { rawValue }
    var accessibilityIdentifier: String { "agent.capability.\(rawValue)" }

    var title: String {
        switch self {
        case .skills: return "Skills"
        case .mcp: return "MCP / 外部工具"
        case .agents: return "Agents"
        case .commands: return "Commands"
        case .hooks: return "Hooks"
        }
    }

    var symbol: String {
        switch self {
        case .skills: return "sparkles.rectangle.stack"
        case .mcp: return "point.3.connected.trianglepath.dotted"
        case .agents: return "person.2.badge.gearshape"
        case .commands: return "terminal"
        case .hooks: return "arrow.triangle.branch"
        }
    }

    var summary: String {
        switch self {
        case .skills: return "项目级 / 个人级发现、启用与显式调用。"
        case .mcp: return "统一展示工具来源、依赖与权限。"
        case .agents: return "自定义 Agent / Mode 与会话级切换。"
        case .commands: return "显式命令与快捷调用，不增加常驻工具栏。"
        case .hooks: return "Agent 生命周期事件与自动化钩子状态。"
        }
    }
}

/// The normal Inspector is a trailing overlay; only an explicit maximize replaces chat.
enum AgentWorkSurfaceLayout {
    static let conversationMinimumWidth: CGFloat = 420
    static let workSurfaceMinimumWidth: CGFloat = 340
    static let workSurfaceMaximumWidth: CGFloat = 420

    enum Presentation: Equatable {
        case conversationOnly
        case overlay
        case replacement
    }

    static func presentation(isVisible: Bool, isMaximized: Bool) -> Presentation {
        guard isVisible else { return .conversationOnly }
        return isMaximized ? .replacement : .overlay
    }

    static func overlayWidth(availableWidth: CGFloat) -> CGFloat {
        min(workSurfaceMaximumWidth, max(workSurfaceMinimumWidth, availableWidth * 0.38))
    }

    static func resolvedInspectorWidth(preferredWidth: Double, availableWidth: CGFloat) -> CGFloat {
        let maxAllowed = max(
            workSurfaceMinimumWidth,
            min(560, availableWidth - conversationMinimumWidth - 8)
        )
        if preferredWidth > 0 {
            return min(maxAllowed, max(workSurfaceMinimumWidth, CGFloat(preferredWidth)))
        }
        return overlayWidth(availableWidth: availableWidth)
    }
}

struct AgentScrollMetrics: Equatable {
    let offset: CGFloat
    let contentHeight: CGFloat
    let viewportHeight: CGFloat

    static func quantizedOffset(_ offset: CGFloat) -> CGFloat {
        (max(0, offset) / 4).rounded(.down) * 4
    }

    var distanceToBottom: CGFloat { max(0, contentHeight - offset - viewportHeight) }
    var isNearBottom: Bool { viewportHeight > 0 && distanceToBottom <= 72 }
}

struct AgentScrollMetricsUpdate: Equatable {
    let initialIsNearBottom: Bool?
    let movedAway: Bool
    let movedToBottom: Bool
    let contentGrew: Bool
    let isNearBottom: Bool
}

/// Stores every geometry sample without publishing a SwiftUI state change.
/// The view only mutates observed state when follow-latest behavior changes.
final class AgentScrollMetricsTracker {
    private(set) var previous: AgentScrollMetrics?

    func update(_ metrics: AgentScrollMetrics) -> AgentScrollMetricsUpdate {
        let previous = self.previous
        self.previous = metrics

        guard let previous else {
            return AgentScrollMetricsUpdate(
                initialIsNearBottom: metrics.isNearBottom,
                movedAway: false,
                movedToBottom: false,
                contentGrew: false,
                isNearBottom: metrics.isNearBottom
            )
        }

        return AgentScrollMetricsUpdate(
            initialIsNearBottom: nil,
            movedAway: metrics.offset < previous.offset - 2,
            movedToBottom: metrics.offset > previous.offset + 2 && metrics.isNearBottom,
            contentGrew: metrics.contentHeight > previous.contentHeight + 1,
            isNearBottom: metrics.isNearBottom
        )
    }
}

struct AgentScrollMetricsPreferenceKey: PreferenceKey {
    static var defaultValue = AgentScrollMetrics(offset:0, contentHeight:0, viewportHeight:0)

    static func reduce(value: inout AgentScrollMetrics, nextValue: () -> AgentScrollMetrics) {
        value = nextValue()
    }
}

struct AgentPane: View {
    @ObservedObject var model: NativeWorkspace
    @ObservedObject private var streamState: AgentStreamState

    @Environment(\.forgeTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let onChooseProject: () -> Void
    let onAddLocalProject: () -> Void
    @Binding var selectedWorkSurfaceRaw: String
    @Binding var workSurfaceVisible: Bool
    @Binding var workSurfaceMaximized: Bool

    init(
        model: NativeWorkspace,
        onChooseProject: @escaping () -> Void = {},
        onAddLocalProject: @escaping () -> Void = {},
        selectedWorkSurfaceRaw: Binding<String>,
        workSurfaceVisible: Binding<Bool>,
        workSurfaceMaximized: Binding<Bool>
    ) {
        self.model = model
        self._streamState = ObservedObject(wrappedValue: model.streamState)
        self.onChooseProject = onChooseProject
        self.onAddLocalProject = onAddLocalProject
        self._selectedWorkSurfaceRaw = selectedWorkSurfaceRaw
        self._workSurfaceVisible = workSurfaceVisible
        self._workSurfaceMaximized = workSurfaceMaximized
    }
    @State var showActivityDetails = false
    @State var expandedMessageActivities: Set<String> = []
    @State var expandedUserInstructions: Set<String> = []
    @State var pendingAgentCommand: String?
    @State var showProviderThinking = false
    @State var isComposerDropTarget = false
    @State var conversationScrollTracker = AgentScrollMetricsTracker()
    @State var conversationViewportHeight: CGFloat = 0
    @State var followsLatestConversation = true
    @StateObject private var voiceDictation = AgentVoiceDictation()
    @State var voiceBaseDraft = ""
    @State var restoreComposerFocusAfterWorkSurface = false
    @State var fileSearchQuery = ""
    @State var fileSelectedResourceID: String?
    @AppStorage("forge.agent.inspectorWidth") private var preferredInspectorWidth: Double = 0
    @State private var inspectorDragStartWidth: CGFloat? = nil
    @FocusState private var composerFocused: Bool

    var selectedWorkSurface: AgentWorkSurface {
        AgentWorkSurface(rawValue:selectedWorkSurfaceRaw) ?? .changes
    }

    var composerCommandSuggestions: [AgentCommandExtensionItem] {
        NativeWorkspace.commandSuggestions(
            draft:model.draft,
            commands:model.currentAgentCommands
        )
    }

    var body: some View {
        GeometryReader { geometry in
            agentContent(availableWidth:geometry.size.width)
        }
        .toolbarBackground(.hidden, for:.windowToolbar)
        .onChange(of:availableWorkSurfaces) { available in
            if workSurfaceVisible && !available.contains(selectedWorkSurface) {
                openWorkSurface(AgentWorkSurface.preferredTab(selected:selectedWorkSurface,available:available))
            }
        }
        .task {
            if model.extensionHost.entries.isEmpty {
                await model.refreshExtensionCatalog()
            }
        }
        .task(id: workSurfaceVisible && selectedWorkSurface == .changes
              ? model.checkoutId : nil) {
            // Right pane stays hidden until Changes/Files is opened.
            guard workSurfaceVisible,
                  selectedWorkSurface == .changes,
                  model.checkoutId != nil else { return }
            await model.refreshAgentChanges(staged:model.agentChanges?.staged ?? false)
        }
    }

    /// One compact header aligned with the left workspace switcher.
    /// Keep the trailing toggle inside the main pane, not the system-centered toolbar.

    var availableWorkSurfaces: [AgentWorkSurface] {
        AgentWorkSurface.availableTabs(
            hasCheckout:model.checkoutId != nil,
            hasProject:model.thread?.projectId != nil,
            hasRepository:model.repoId != nil
        )
    }

    /// The same control remains in place while open, so users never have to hunt for close.
    var inspectorToggleButton: some View {
        Button {
            if workSurfaceVisible {
                closeWorkSurface()
            } else {
                openWorkSurface(AgentWorkSurface.preferredTab(
                    selected:selectedWorkSurface, available:availableWorkSurfaces))
            }
        } label: {
            ForgeGlyph(.inspector,active:workSurfaceVisible)
                .forgeChromeSurface(selected:workSurfaceVisible,cornerRadius:8)
        }
        .buttonStyle(.plain)
        .help(workSurfaceVisible ? "关闭 Inspector" : "打开 Inspector")
        .accessibilityLabel(workSurfaceVisible ? "关闭 Inspector" : "打开 Inspector")
        .accessibilityValue(workSurfaceVisible ? selectedWorkSurface.title : "已关闭")
        .accessibilityIdentifier(AgentConversationHeaderContract.inspectorIdentifier)
    }

    private func inspectorBadgeCount(for surface: AgentWorkSurface) -> Int {
        switch surface {
        case .changes:
            return model.agentChanges?.reviewScopeFileCount ?? 0
        case .files:
            return model.pendingContextPaths.count + model.pendingImageURLs.count
        default:
            return 0
        }
    }

    var inspectorHeader: some View {
        VStack(spacing:0) {
            HStack(spacing:4) {
                ForEach(AgentWorkSurface.allCases) { surface in
                    let selected = selectedWorkSurface == surface
                    let badge = inspectorBadgeCount(for: surface)
                    Button { openWorkSurface(surface) } label: {
                        HStack(spacing:4) {
                            Text(surface.title)
                                .font(.system(size:11.5,weight:selected ? .semibold : .regular))
                                .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
                                .lineLimit(1)
                            if badge > 0 {
                                Text("\(badge)")
                                    .font(.system(size:9.5,weight:.semibold).monospacedDigit())
                                    .foregroundStyle(selected ? theme.semantic.accent.color : theme.ink.secondary.color)
                                    .padding(.horizontal,4.5)
                                    .padding(.vertical,1)
                                    .background(
                                        selected ? theme.semantic.accentSoft.color : theme.surfaces.cardElevated.color,
                                        in:Capsule()
                                    )
                            }
                        }
                        .padding(.horizontal,8)
                        .frame(height:26)
                        .background(
                            selected ? theme.surfaces.sidebarSelection.color : .clear,
                            in:RoundedRectangle(cornerRadius:7,style:.continuous)
                        )
                        .contentShape(RoundedRectangle(cornerRadius:7,style:.continuous))
                        .forgeHoverFill(cornerRadius:7)
                    }
                    .buttonStyle(.plain)
                    .disabled(!availableWorkSurfaces.contains(surface))
                    .accessibilityAddTraits(selected ? [.isSelected] : [])
                    .accessibilityIdentifier("agent.\(surface.rawValue)")
                }
                Spacer(minLength:2)
                Button {
                    withAnimation(reduceMotion ? nil : .easeOut(duration:0.18)) {
                        workSurfaceMaximized.toggle()
                    }
                } label: {
                    ForgeGlyph(workSurfaceMaximized ? .restore : .expand)
                        .forgeChromeSurface(cornerRadius:8)
                }
                .buttonStyle(.plain)
                .help(workSurfaceMaximized ? "恢复分栏面板" : "最大化工作面板")
                .accessibilityLabel(workSurfaceMaximized ? "恢复分栏面板" : "最大化工作面板")
                .accessibilityIdentifier("agent.work-surface.maximize")
            }
            .padding(.horizontal,12)
            .frame(height:ForgeClientDesign.Shell.conversationHeaderHeight)
            Rectangle()
                .fill(theme.strokes.hairline.color)
                .frame(height:0.5)
        }
        .accessibilityElement(children:.contain)
        .accessibilityIdentifier("agent.inspector.tabs")
    }

    func agentContent(availableWidth:CGFloat) -> some View {
        let workSurfacePresentation = AgentWorkSurfaceLayout.presentation(
            isVisible:workSurfaceVisible,
            isMaximized:workSurfaceMaximized)
        let inspectorWidth = workSurfacePresentation == .overlay
            ? AgentWorkSurfaceLayout.resolvedInspectorWidth(
                preferredWidth: preferredInspectorWidth,
                availableWidth: availableWidth
            )
            : 0
        let conversationWidth = workSurfacePresentation == .overlay
            ? max(AgentWorkSurfaceLayout.conversationMinimumWidth, availableWidth - inspectorWidth - 8)
            : availableWidth
        let compactComposer = ForgeClientDesign.Shell.composerUsesTwoControlRows(
            conversationWidth:conversationWidth)
        return HStack(spacing:8) {
            ZStack {
                // Middle content canvas card (peer-level with left sidebar and right inspector).
                VStack(spacing:0) {
                    conversationHeader
                    ScrollViewReader { reader in
                ScrollView {
                    LazyVStack(alignment:.leading,spacing:14) {
                        if model.thread?.messages.isEmpty != false {
                            let onboarding = model.agentOnboardingState
                            VStack(spacing:14) {
                                VStack(spacing:5) {
                                    Text("今天想完成什么？")
                                        .font(.system(size:18,weight:.semibold)).tracking(-0.25)
                                    Text(agentEmptyStateDescription)
                                        .font(.system(size:12))
                                        .foregroundStyle(ForgePalette.secondary)
                                        .multilineTextAlignment(.center)
                                        .lineSpacing(3)
                                        .frame(maxWidth:420)
                                }
                                DetaillessBotDelegationCard(model: model)
                                if onboarding.isLoading {
                                    HStack(spacing:8) {
                                        ProgressView().controlSize(.small)
                                        Text(onboarding.loadingLabel ?? "正在检查配置状态…")
                                            .font(.system(size:12))
                                            .foregroundStyle(ForgePalette.secondary)
                                    }
                                    .padding(.horizontal,14)
                                    .padding(.vertical,10)
                                    .background(ForgePalette.surface,in:RoundedRectangle(cornerRadius:10,style:.continuous))
                                    .accessibilityIdentifier("agent.onboarding.loading")
                                } else if !onboarding.isReady {
                                    VStack(alignment:.leading,spacing:10) {
                                        HStack {
                                            Text("开始前准备")
                                                .font(.system(size:11.5,weight:.semibold))
                                            Spacer()
                                            Text("\(onboarding.completedStepCount)/\(onboarding.totalStepCount) 已就绪")
                                                .font(.system(size:10.5))
                                                .foregroundStyle(ForgePalette.secondary)
                                                .monospacedDigit()
                                        }
                                        HStack(spacing:10) {
                                            Image(systemName:onboarding.providerReady ? "checkmark.circle.fill" : "circle")
                                                .foregroundStyle(onboarding.providerReady ? Color.green : Color.orange)
                                            VStack(alignment:.leading,spacing:2) {
                                                Text("1. 配置模型服务")
                                                    .font(.system(size:12,weight:.medium))
                                                Text(onboarding.providerReady ? "当前模型服务已就绪" : "添加 API Provider 或登录 JoyCode 后即可开始对话")
                                                    .font(.system(size:10.5))
                                                    .foregroundStyle(ForgePalette.secondary)
                                            }
                                            Spacer(minLength:8)
                                            if !onboarding.providerReady {
                                                Button("设置模型") {
                                                    model.onboardingReturnToAgent = true
                                                    NotificationCenter.default.post(
                                                        name: .forgeOpenSettingsTab,
                                                        object: ForgeSettingsHubTab.routingAndModels
                                                    )
                                                }
                                                .buttonStyle(.forgePrimary)
                                                .controlSize(.small)
                                                .accessibilityIdentifier("agent.onboarding.provider")
                                            }
                                        }
                                        if onboarding.requiresProject {
                                            Divider()
                                            HStack(spacing:10) {
                                                Image(systemName:onboarding.projectReady ? "checkmark.circle.fill" : "circle")
                                                    .foregroundStyle(onboarding.projectReady ? Color.green : Color.orange)
                                                VStack(alignment:.leading,spacing:2) {
                                                    Text("2. 绑定本地代码工作区")
                                                        .font(.system(size:12,weight:.medium))
                                                    Text(onboarding.projectReady
                                                         ? "已绑定可用工作区"
                                                         : (onboarding.hasRegisteredProjects
                                                            ? "选择已有项目工作区，或添加新的本地 Git 目录"
                                                            : "添加本地 Git 仓库后即可执行代码与验证操作"))
                                                        .font(.system(size:10.5))
                                                        .foregroundStyle(ForgePalette.secondary)
                                                }
                                                Spacer(minLength:8)
                                                if !onboarding.projectReady {
                                                    if onboarding.hasRegisteredProjects {
                                                        Button(onboarding.hasBoundRepo ? "选择工作区" : "选择项目",action:onChooseProject)
                                                            .buttonStyle(.forgePrimary)
                                                            .controlSize(.small)
                                                            .accessibilityIdentifier("agent.onboarding.project")
                                                        Button("添加本地…",action:onAddLocalProject)
                                                            .buttonStyle(.forgeText)
                                                            .controlSize(.small)
                                                            .accessibilityIdentifier("agent.onboarding.add-project")
                                                    } else {
                                                        Button("添加本地项目…",action:onAddLocalProject)
                                                            .buttonStyle(.forgePrimary)
                                                            .controlSize(.small)
                                                            .accessibilityIdentifier("agent.onboarding.project")
                                                    }
                                                }
                                            }
                                        }
                                        if let regError = onboarding.registrationError, !regError.isEmpty {
                                            Divider()
                                            HStack(alignment:.top,spacing:8) {
                                                Image(systemName:"exclamationmark.triangle.fill")
                                                    .foregroundStyle(.orange)
                                                Text(regError)
                                                    .font(.system(size:11))
                                                    .foregroundStyle(.orange)
                                                    .fixedSize(horizontal:false,vertical:true)
                                                Spacer(minLength:6)
                                                Button("重试",action:onAddLocalProject)
                                                    .buttonStyle(.plain)
                                                    .font(.system(size:11,weight:.medium))
                                            }
                                            .accessibilityIdentifier("agent.onboarding.error")
                                        }
                                    }
                                    .padding(14)
                                    .frame(maxWidth:480,alignment:.leading)
                                    .background(ForgePalette.surface,in:RoundedRectangle(cornerRadius:12,style:.continuous))
                                    .overlay {
                                        RoundedRectangle(cornerRadius:12,style:.continuous)
                                            .strokeBorder(ForgePalette.hairline,lineWidth:1)
                                    }
                                    .accessibilityIdentifier("agent.onboarding.card")
                                } else if model.isProjectOnlyConversation {
                                    HStack(spacing:8) {
                                        starterPromptButton("梳理项目需求",systemImage:"list.bullet.clipboard",
                                                            prompt:"读取当前项目的 Requirement 与 Plan，整理目标、约束和待确认事项。",
                                                            requiresCheckout:false)
                                        starterPromptButton("制定下一步",systemImage:"arrow.turn.down.right",
                                                            prompt:"基于当前项目的 Requirement 与 Plan，提出一个最小可验收的下一步；只分析，不执行代码操作。",
                                                            requiresCheckout:false)
                                    }
                                } else {
                                    HStack(spacing:8) {
                                        starterPromptButton("审查当前改动",systemImage:"doc.text.magnifyingglass",
                                                            prompt:"检查当前 checkout 的未提交改动，指出风险并完成必要修复与验证。")
                                        starterPromptButton("定位问题",systemImage:"scope",
                                                            prompt:"读取当前项目真实状态，定位最高价值的问题并直接修复，完成必要验证。")
                                        starterPromptButton("实现需求",systemImage:"hammer",
                                                            prompt:"读取当前 Requirement / Plan 与代码现状，选择最高价值的下一项实现并完成验证。")
                                    }
                                }
                            }
                            .frame(maxWidth:.infinity)
                            .padding(.top,20)
                        }
                        ForEach(model.thread?.messages ?? []) { message in
                            if message.role == "user" {
                                // Long Requirement instructions stay intact but
                                // no longer consume the whole conversation viewport.
                                let isLongInstruction = message.text.count > 480
                                    || message.text.filter { $0 == "\n" }.count > 10
                                let hasRichContext = !(message.contextPaths?.isEmpty ?? true)
                                    || !(message.attachmentPaths?.isEmpty ?? true)
                                    || !(message.attachmentNames?.isEmpty ?? true)
                                let isCompactUserMessage = !isLongInstruction
                                    && !hasRichContext
                                    && !message.text.contains("\n")
                                    && message.text.count <= 32
                                let instructionExpanded = expandedUserInstructions.contains(message.id)
                                HStack(alignment:.top) {
                                    Spacer(minLength:0)
                                    VStack(alignment:.leading,spacing:7) {
                                        if isLongInstruction {
                                            HStack(spacing:7) {
                                                Label("已发送指令",systemImage:"text.alignleft")
                                                    .font(.system(size:11,weight:.semibold))
                                                    .foregroundStyle(ForgePalette.secondary)
                                                Text("\(message.text.count) 字")
                                                    .font(.system(size:10))
                                                    .foregroundStyle(.tertiary)
                                                    .monospacedDigit()
                                                Spacer(minLength:6)
                                                Button(instructionExpanded ? "收起" : "展开全文") {
                                                    if instructionExpanded {
                                                        expandedUserInstructions.remove(message.id)
                                                    } else {
                                                        expandedUserInstructions.insert(message.id)
                                                    }
                                                }
                                                .font(.system(size:11,weight:.medium))
                                                .buttonStyle(.plain)
                                                .foregroundStyle(ForgePalette.secondary)
                                                .accessibilityLabel(instructionExpanded ? "收起原始指令" : "展开原始指令")
                                                .accessibilityIdentifier("agent.message.\(message.id).expand")
                                            }
                                        }
                                        Text(message.text)
                                            .font(.system(size:12.75))
                                            .lineSpacing(3)
                                            .lineLimit(isLongInstruction && !instructionExpanded ? 4 : nil)
                                            .textSelection(.enabled)
                                        if let contextPaths = message.contextPaths, !contextPaths.isEmpty {
                                            HStack(alignment:.center,spacing:8) {
                                                ForEach(Array(contextPaths.enumerated()),id:\.offset) { index,relativePath in
                                                    let name = URL(fileURLWithPath:relativePath).lastPathComponent
                                                    let fileURL = resolveLocalContextFileURL(
                                                        rootPath:model.checkoutRoot?.path,
                                                        relativePath:relativePath
                                                    )
                                                    Button {
                                                        if let fileURL { NSWorkspace.shared.open(fileURL) }
                                                    } label: {
                                                        Label(name,systemImage:"doc.text")
                                                            .font(.system(size:10.5,weight:.medium))
                                                            .foregroundStyle(fileURL == nil ? ForgePalette.secondary.opacity(0.5) : ForgePalette.secondary)
                                                            .lineLimit(1)
                                                            .truncationMode(.middle)
                                                    }
                                                    .buttonStyle(.plain)
                                                    .help(fileURL == nil ? "原文件已移动或当前 checkout 不可用" : relativePath)
                                                    .accessibilityLabel("打开上下文文件：\(name)")
                                                    .accessibilityHint(fileURL == nil ? "当前 checkout 中找不到该文件" : "使用 macOS 默认应用打开")
                                                    .accessibilityIdentifier("agent.message.\(message.id).context-file.\(index)")
                                                    .disabled(fileURL == nil)
                                                }
                                            }
                                        }
                                        if let imagePaths = message.attachmentPaths, !imagePaths.isEmpty {
                                            HStack(alignment:.center,spacing:8) {
                                                ForEach(Array(imagePaths.enumerated()),id:\.offset) { index,path in
                                                    let name = URL(fileURLWithPath:path).lastPathComponent
                                                    Button {
                                                        NSWorkspace.shared.open(URL(fileURLWithPath:path))
                                                    } label: {
                                                        AgentLocalImagePreview(
                                                            path:path,
                                                            accessibilityLabel:"图片附件：\(name)",
                                                            width:82,
                                                            height:82,
                                                            maxWidth:82,
                                                            maxHeight:82
                                                        )
                                                    }
                                                    .buttonStyle(.plain)
                                                    .help("打开图片：\(name)")
                                                    .accessibilityLabel("打开图片附件：\(name)")
                                                    .accessibilityHint("使用 macOS 默认应用打开原图")
                                                    .accessibilityIdentifier("agent.message.\(message.id).attachment.\(index)")
                                                    .disabled(!FileManager.default.fileExists(atPath:path))
                                                }
                                            }
                                        }
                                        if let attachments = message.attachmentNames, !attachments.isEmpty {
                                            Label(attachments.joined(separator:" · "),systemImage:"photo")
                                                .font(.system(size:10.5,weight:.medium))
                                                .foregroundStyle(ForgePalette.secondary)
                                                .lineLimit(1)
                                        }
                                    }
                                    .frame(maxWidth:isCompactUserMessage
                                           ? nil
                                           : (isLongInstruction ? 740 : 880),
                                           alignment:.leading)
                                    .fixedSize(horizontal:isCompactUserMessage,vertical:false)
                                    .padding(.horizontal,14).padding(.vertical,9)
                                    .background(ForgePalette.userBubble,
                                                in:RoundedRectangle(cornerRadius:14,style:.continuous))
                                    .contextMenu {
                                        Button { copyAgentText(message.text) } label: {
                                            Label("复制",systemImage:"doc.on.doc")
                                        }
                                        Button { model.reeditMessage(message) } label: {
                                            Label("重新编辑",systemImage:"arrow.uturn.backward")
                                        }
                                        .disabled(model.busy)
                                    }
                                }
                                .frame(maxWidth:ForgeClientDesign.Shell.readingColumn * 0.82,alignment:.trailing)
                                .frame(maxWidth:.infinity,alignment:.trailing)
                                .id(message.id)
                            } else {
                                HStack(alignment:.top,spacing:0) {
                                    VStack(alignment:.leading,spacing:8) {
                                        AgentAssistantMessageBody(
                                            text:message.text,
                                            accessibilityIdentifierPrefix: AgentAssistantMessageBody.accessibilityPrefix(for: message.id),
                                            onExecuteCommand: { command in
                                                guard !model.busy,!model.zenRefinementActive else { return }
                                                guard model.repoId != nil, model.checkoutId != nil else {
                                                    model.error = "执行命令前请先绑定项目与 checkout。"
                                                    return
                                                }
                                                guard model.draft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty else {
                                                    model.error = "输入框已有未发送内容。请先发送或保存，再执行这段命令，避免覆盖草稿。"
                                                    return
                                                }
                                                pendingAgentCommand = command
                                            },
                                            componentResolver: { model.extensionHost.resolveActiveComponent(id: $0) },
                                            onReplySelection: { reply in
                                                guard !model.busy,!model.zenRefinementActive else { return }
                                                model.draft += model.draft.isEmpty ? reply : "\n\n" + reply
                                                composerFocused = true
                                            }
                                        )
                                        HStack(spacing:8) {
                                            if message.activityEvents?.isEmpty == false {
                                                let activitySummary = NativeWorkspace.activitySummary(
                                                    events:message.activityEvents ?? [],
                                                    reportedCount:message.toolActivityCount
                                                )
                                                Button {
                                                    if expandedMessageActivities.contains(message.id) {
                                                        expandedMessageActivities.remove(message.id)
                                                    } else {
                                                        expandedMessageActivities.insert(message.id)
                                                    }
                                                } label: {
                                                    HStack(spacing:5) {
                                                        Label(activitySummary.compactLabel,
                                                              systemImage:"list.bullet.rectangle")
                                                        Image(systemName:expandedMessageActivities.contains(message.id)
                                                              ? "chevron.up" : "chevron.down")
                                                            .font(.system(size:8,weight:.semibold))
                                                    }
                                                }
                                                .buttonStyle(.plain)
                                                .help(expandedMessageActivities.contains(message.id)
                                                      ? "收起工具调用"
                                                      : activitySummary.accessibilityLabel)
                                                .accessibilityLabel(expandedMessageActivities.contains(message.id) ? "收起工具调用" : "查看工具调用")
                                                .accessibilityValue(activitySummary.accessibilityLabel)
                                            } else if let count = message.toolActivityCount, count > 0 {
                                                Label("工具 \(count)",systemImage:"hammer")
                                                    .accessibilityLabel("\(count) 次工具调用")
                                            }
                                            if let usage = message.usage {
                                                Label(
                                                    "\(usage.totalTokens.formatted()) tokens" + (usage.complete ? "" : " · 部分回合"),
                                                    systemImage:"chart.bar"
                                                )
                                                .help("输入 \(usage.inputTokens.formatted()) · 输出 \(usage.outputTokens.formatted())")
                                            }
                                            if let providerTiming = message.providerTiming {
                                                Label(providerTiming.compactLabel, systemImage:"timer")
                                                    .help(providerTiming.accessibilityLabel)
                                                    .accessibilityLabel(providerTiming.accessibilityLabel)
                                                    .accessibilityIdentifier("agent.message.provider-timing.\(message.id)")
                                            }
                                            Spacer(minLength:0)
                                            Button {
                                                copyAgentText(message.text)
                                                let id = message.id
                                                copiedMessageId = id
                                                Task {
                                                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                                                    if copiedMessageId == id {
                                                        copiedMessageId = nil
                                                    }
                                                }
                                            } label: {
                                                if copiedMessageId == message.id {
                                                    HStack(spacing:4) {
                                                        Image(systemName:"checkmark")
                                                            .font(.system(size:9.5,weight:.semibold))
                                                        Text("已复制")
                                                            .font(.system(size:10,weight:.medium))
                                                    }
                                                    .foregroundStyle(theme.semantic.delivered.color)
                                                    .padding(.horizontal,6)
                                                    .frame(height:24)
                                                    .background(
                                                        theme.semantic.delivered.color.opacity(0.12),
                                                        in:RoundedRectangle(cornerRadius:7,style:.continuous)
                                                    )
                                                } else {
                                                    ForgeGlyph(.copy)
                                                        .forgeChromeSurface(cornerRadius:7)
                                                }
                                            }
                                            .buttonStyle(.plain)
                                            .help("复制完整回复")
                                            .accessibilityLabel(copiedMessageId == message.id ? "已复制完整回复" : "复制完整回复")
                                        }
                                        .font(.system(size:10,weight:.medium))
                                        .foregroundStyle(ForgePalette.secondary.opacity(0.78))
                                        if message.incomplete == true,
                                           message.id == model.thread?.messages.last?.id {
                                            let requiresReview = NativeWorkspace.incompleteTurnRequiresReview(message)
                                            HStack(alignment:.center,spacing:9) {
                                                Image(systemName:requiresReview
                                                    ? "exclamationmark.arrow.triangle.2.circlepath" : "checkmark.circle")
                                                    .font(.system(size:15))
                                                    .foregroundStyle(ForgePalette.secondary)
                                                    .accessibilityHidden(true)
                                                VStack(alignment:.leading,spacing:3) {
                                                    Text(requiresReview ? "上次执行未完成" : "可以继续执行")
                                                        .font(.system(size:11,weight:.semibold))
                                                        .foregroundStyle(ForgePalette.ink)
                                                    Text(requiresReview
                                                        ? "工具操作结果尚未完全核实。先查看改动并发送核对指令。"
                                                        : "工具回执完整，没有待核对的操作。")
                                                        .font(.system(size:10))
                                                        .foregroundStyle(ForgePalette.secondary)
                                                }
                                                Spacer(minLength:6)
                                                Button("查看改动") {
                                                    openWorkSurface(.changes)
                                                }
                                                .buttonStyle(.plain)
                                                .font(.system(size:10.5,weight:.medium))
                                                .disabled(model.checkoutId == nil)
                                                Button {
                                                    guard !voiceDictation.blocksSend else { return }
                                                    model.draft = NativeWorkspace.incompleteTurnContinuationPrompt
                                                    if !requiresReview { Task { await model.send() } }
                                                } label: {
                                                    Label(
                                                        requiresReview ? "填入核对指令" : "继续执行",
                                                        systemImage:requiresReview
                                                            ? "doc.text.magnifyingglass" : "play.fill"
                                                    )
                                                        .font(.system(size:10.5,weight:.medium))
                                                }
                                                .buttonStyle(.forgeText)
                                                // Review only fills the composer; it is safe to prepare
                                                // while the Provider is offline. One-click execution still
                                                // requires a ready Provider and an empty composer.
                                                .disabled(model.busy || model.zenRefinementActive || voiceDictation.blocksSend
                                                    || !model.draft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
                                                    || (!requiresReview && model.agentSendBlockReason != nil))
                                                .accessibilityIdentifier("agent.continue-incomplete")
                                            }
                                            .padding(10)
                                            .background(ForgePalette.softFill,
                                                        in:RoundedRectangle(cornerRadius:10,style:.continuous))
                                            .accessibilityIdentifier("agent.incomplete-recovery")
                                        }
                                        if expandedMessageActivities.contains(message.id),
                                           let events = message.activityEvents, !events.isEmpty {
                                            let retainedToolCount = events.filter { $0.phase == "tool" }.count
                                            VStack(alignment:.leading,spacing:7) {
                                                ForEach(events) { event in
                                                    activityTrailRow(event)
                                                }
                                            }
                                            .padding(.leading,4).padding(.vertical,4)
                                            if let total = message.toolActivityCount, total > retainedToolCount {
                                                Text("仅显示最近 \(retainedToolCount) 条调用记录 · 本轮共 \(total) 次")
                                                    .font(.system(size:9.5))
                                                    .foregroundStyle(.tertiary)
                                                    .accessibilityIdentifier("agent.activity.retention-note")
                                            }
                                        }
                                    }
                                    Spacer(minLength:0)
                                }
                                .frame(maxWidth:.infinity,alignment:.leading)
                                .id(message.id)
                            }
                        }
                        if model.busy || model.zenRefinementActive {
                            VStack(alignment:.leading,spacing:10) {
                                HStack(spacing:10) {
                                    ZStack {
                                        Circle().fill(ForgePalette.accent.opacity(0.10))
                                            .frame(width:28,height:28)
                                        ProgressView().controlSize(.mini)
                                    }
                                    VStack(alignment:.leading,spacing:2) {
                                        Text(agentActivityTitle)
                                            .font(.system(size:11.5,weight:.semibold))
                                            .foregroundStyle(ForgePalette.ink)
                                        Text(streamState.liveActivity?.lastActivity
                                             ?? (model.zenRefinementActive ? "正在只读核对 Requirement / Plan…" : "正在处理请求…"))
                                            .font(.system(size:10.5))
                                            .foregroundStyle(ForgePalette.secondary)
                                            .lineLimit(1)
                                    }
                                    Spacer(minLength:8)
                                    if let liveActivity = streamState.liveActivity, liveActivity.toolActivityCount > 0 {
                                        let activitySummary = NativeWorkspace.activitySummary(
                                            events:liveActivity.events ?? [],
                                            reportedCount:liveActivity.toolActivityCount
                                        )
                                        Text(activitySummary.compactLabel)
                                            .font(.system(size:9.5,weight:.medium))
                                            .foregroundStyle(.tertiary)
                                            .help(activitySummary.accessibilityLabel)
                                            .accessibilityLabel(activitySummary.accessibilityLabel)
                                            .accessibilityIdentifier("agent.activity.live-summary")
                                    }
                                    if let count = streamState.liveActivity?.events?.count, count > 4 {
                                        Button(showActivityDetails ? "收起" : "全部过程") {
                                            withAnimation(reduceMotion ? nil : .easeOut(duration:0.16)) {
                                                showActivityDetails.toggle()
                                            }
                                        }
                                        .buttonStyle(.plain)
                                        .font(.system(size:10.5,weight:.medium))
                                        .accessibilityLabel(showActivityDetails ? "收起全部执行过程" : "查看全部执行过程")
                                        .accessibilityIdentifier("agent.activity.details.toggle")
                                    }
                                }

                                if !streamState.streamedReasoning.isEmpty {
                                    VStack(alignment:.leading,spacing:5) {
                                        Button {
                                            showProviderThinking.toggle()
                                        } label: {
                                            HStack(spacing:6) {
                                                Image(systemName:"brain.head.profile")
                                                Text("思考过程")
                                                Image(systemName:showProviderThinking ? "chevron.up" : "chevron.down")
                                                    .font(.system(size:9))
                                            }
                                        }
                                        .buttonStyle(.plain)
                                        .font(.system(size:10.5,weight:.medium))
                                        .foregroundStyle(ForgePalette.secondary)
                                        Text(streamState.streamedReasoning)
                                            .font(.system(size:11))
                                            .foregroundStyle(ForgePalette.secondary)
                                            .lineSpacing(4)
                                            .lineLimit(showProviderThinking ? nil : 3)
                                            .textSelection(.enabled)
                                    }
                                    .accessibilityIdentifier("agent.streaming-reasoning")
                                }
                                if !streamState.streamedAnswer.isEmpty {
                                    AgentAssistantMessageBody(
                                        text:streamState.streamedAnswer,
                                        accessibilityIdentifierPrefix:"agent.streaming-response",
                                        componentResolver: { model.extensionHost.resolveActiveComponent(id: $0) }
                                    )
                                        .accessibilityIdentifier("agent.streaming-response")
                                }

                                let allActivityEvents = streamState.liveActivity?.events ?? []
                                let retainedToolCount = allActivityEvents.filter { $0.phase == "tool" }.count
                                let activityEvents = showActivityDetails
                                    ? allActivityEvents
                                    : Array(allActivityEvents.suffix(4))
                                if !activityEvents.isEmpty {
                                    VStack(alignment:.leading,spacing:7) {
                                        ForEach(activityEvents) { event in
                                            activityTrailRow(event)
                                        }
                                    }
                                    if let total = streamState.liveActivity?.toolActivityCount, total > retainedToolCount {
                                        Text("仅显示最近 \(retainedToolCount) 条调用记录 · 共 \(total) 次")
                                            .font(.system(size:9.5))
                                            .foregroundStyle(.tertiary)
                                            .accessibilityIdentifier("agent.activity.live-retention-note")
                                    }
                                }
                            }
                            .padding(.vertical,9).padding(.horizontal,12)
                            .id("pending")
                        }
                    }
                    .forgeConversationColumn()
                    .padding(.top,4).padding(.bottom,14)
                    .background {
                        GeometryReader { content in
                            Color.clear.preference(
                                key:AgentScrollMetricsPreferenceKey.self,
                                value:AgentScrollMetrics(
                                    offset:AgentScrollMetrics.quantizedOffset(-content.frame(in:.named("agent.conversation")).minY),
                                    contentHeight:content.size.height,
                                    viewportHeight:conversationViewportHeight
                                )
                            )
                        }
                    }
                }
                .coordinateSpace(name:"agent.conversation")
                .onPreferenceChange(AgentScrollMetricsPreferenceKey.self) { metrics in
                    let update = conversationScrollTracker.update(metrics)
                    if let initial = update.initialIsNearBottom {
                        if followsLatestConversation != initial {
                            followsLatestConversation = initial
                        }
                        return
                    }
                    if update.movedAway {
                        if followsLatestConversation {
                            followsLatestConversation = false
                        }
                        return
                    }
                    if update.movedToBottom && !followsLatestConversation {
                        followsLatestConversation = true
                    }
                    if update.contentGrew {
                        guard followsLatestConversation else { return }
                        Task { @MainActor in
                            await Task.yield()
                            guard followsLatestConversation else { return }
                            // Streaming output may grow many times per second. Keep the
                            // viewport pinned without restarting an animation for every chunk.
                            reader.scrollTo("pending",anchor:.bottom)
                        }
                        return
                    }
                    if update.isNearBottom && !followsLatestConversation {
                        followsLatestConversation = true
                    }
                }
                .scrollIndicators(.automatic)
                .scrollContentBackground(.hidden)
                .background {
                    GeometryReader { viewport in
                        Color.clear
                            .onAppear { conversationViewportHeight = viewport.size.height }
                            .onChange(of:viewport.size.height) { height in
                                conversationViewportHeight = height
                            }
                    }
                }
                .overlay(alignment:.bottomTrailing) {
                    let isRunning = model.busy || model.zenRefinementActive
                    let hasMessages = !(model.thread?.messages.isEmpty ?? true)
                    if !followsLatestConversation && (isRunning || hasMessages) {
                        Button {
                            followsLatestConversation = true
                            withAnimation(reduceMotion ? nil : .easeOut(duration:0.18)) {
                                if isRunning {
                                    reader.scrollTo("pending",anchor:.bottom)
                                } else if let last = model.thread?.messages.last {
                                    reader.scrollTo(last.id,anchor:.bottom)
                                }
                            }
                        } label: {
                            Label(isRunning ? "最新进度" : "回到底部",systemImage:"arrow.down.to.line")
                                .font(.system(size:10.5,weight:.medium))
                                .foregroundStyle(theme.ink.primary.color)
                                .padding(.horizontal,10)
                                .frame(height:28)
                                .background(theme.surfaces.canvasOpaque.color,in:Capsule())
                                .overlay {
                                    Capsule().strokeBorder(theme.strokes.cardBorder.color,lineWidth:0.75)
                                }
                                .shadow(color:Color.black.opacity(0.08),radius:8,x:0,y:2)
                        }
                        .buttonStyle(.plain)
                        .padding(.trailing,16).padding(.bottom,12)
                        .accessibilityIdentifier("agent.scroll-to-progress")
                    }
                }
                .task(id:model.conversationScrollRequest) {
                    guard let request = model.conversationScrollRequest else { return }
                    await Task.yield()
                    guard !Task.isCancelled,
                          model.conversationScrollRequest == request,
                          model.selectedThreadId == request.threadId else { return }
                    withAnimation(reduceMotion ? nil : .easeOut(duration:0.18)) {
                        if let messageId = request.messageId {
                            followsLatestConversation = false
                            reader.scrollTo(messageId,anchor:.center)
                        } else if let last = model.thread?.messages.last {
                            followsLatestConversation = true
                            reader.scrollTo(last.id,anchor:.bottom)
                        }
                    }
                    model.consumeConversationScrollRequest(request)
                }
                .onChange(of:model.thread?.messages.count) { _ in
                    if followsLatestConversation, let last = model.thread?.messages.last {
                        reader.scrollTo(last.id,anchor:.bottom)
                    }
                }
                .onChange(of:model.busy) { busy in
                    guard busy else { return }
                    followsLatestConversation = true
                    Task { @MainActor in
                        await Task.yield()
                        reader.scrollTo("pending",anchor:.bottom)
                    }
                }
            }
            VStack(alignment:.leading,spacing:0) {
                ZStack(alignment:.topLeading) {
                    if model.draft.isEmpty {
                        Text("输入消息或描述目标…")
                            .font(.system(size:12.75))
                            .foregroundStyle(ForgePalette.secondary.opacity(0.52))
                            .padding(.leading,17).padding(.top,8)
                            .allowsHitTesting(false)
                    }
                    TextEditor(text:$model.draft)
                        .focused($composerFocused)
                        .font(.system(size:12.75))
                        .foregroundStyle(ForgePalette.ink)
                        .tint(ForgePalette.ink)
                        .scrollContentBackground(.hidden)
                        .frame(height:ForgeClientDesign.Shell.composerTextHeight)
                        .padding(.horizontal,12).padding(.top,8)
                        .disabled(voiceDictation.isRecording || voiceDictation.isStarting || model.zenRefinementActive)
                        .accessibilityLabel("Agent 消息")
                        .accessibilityHint("输入任务描述，按 Command Return 发送")
                        .accessibilityIdentifier("agent.composer")
                        .onChange(of:model.draft) { draft in
                            guard NativeWorkspace.commandSuggestionQuery(draft) != nil,
                                  model.repoId != nil,
                                  !model.agentExtensionsLoading,
                                  !model.agentExtensionInventoryMatchesCurrentContext
                            else { return }
                            Task { await model.loadAgentExtensions() }
                        }
                }
                if !composerCommandSuggestions.isEmpty {
                    ScrollView(.horizontal) {
                        HStack(spacing:6) {
                            ForEach(composerCommandSuggestions) { command in
                                Button {
                                    model.prepareCommand(command)
                                    composerFocused = true
                                } label: {
                                    HStack(spacing:5) {
                                        Image(systemName:"terminal")
                                            .font(.system(size:9.5,weight:.medium))
                                            .foregroundStyle(ForgePalette.secondary.opacity(0.65))
                                        Text(command.name)
                                            .font(.system(size:10.25,weight:.medium))
                                            .foregroundStyle(ForgePalette.ink.opacity(0.88))
                                            .lineLimit(1)
                                        if let hint = command.argumentHint, !hint.isEmpty {
                                            Text(hint)
                                                .font(.system(size:9))
                                                .foregroundStyle(.tertiary)
                                                .lineLimit(1)
                                        }
                                    }
                                    .padding(.horizontal,8)
                                    .frame(height:24)
                                    .contentShape(Capsule())
                                    .background(
                                        ForgePalette.ink.opacity(0.035),
                                        in:Capsule()
                                    )
                                }
                                .buttonStyle(.plain)
                                .disabled(model.busy || model.zenRefinementActive)
                                .help(command.description ?? command.source)
                                .accessibilityLabel("补全 Command \(command.name)")
                                .accessibilityHint("只填入当前输入框，不会自动发送")
                                .accessibilityIdentifier("agent.command-suggestion.\(command.id)")
                            }
                        }
                        .padding(.horizontal,13)
                        .padding(.bottom,6)
                    }
                    .scrollIndicators(.hidden)
                    .accessibilityIdentifier("agent.command-suggestions")
                }
                if !model.pendingContextPaths.isEmpty || !model.pendingImageURLs.isEmpty {
                    ScrollView(.horizontal) {
                        HStack(spacing:7) {
                            ForEach(model.pendingContextPaths,id:\.self) { path in
                                contextChip(path,systemImage:"doc.text") {
                                    model.removePendingContextPath(path)
                                }
                            }
                            ForEach(model.pendingImageURLs,id:\.path) { url in
                                contextChip(url.lastPathComponent,systemImage:"photo") {
                                    model.removePendingImage(url)
                                }
                            }
                        }
                        .padding(.horizontal,13).padding(.bottom,7)
                    }
                    .scrollIndicators(.hidden)
                }
                if compactComposer {
                    composerConfigurationStrip
                        .padding(.horizontal,ForgeClientDesign.Shell.composerControlInset)
                        .padding(.bottom,2)
                }
                HStack(spacing:5) {
                    Menu {
                        Button {
                            chooseAgentFiles(model)
                        } label: {
                            Label("添加文件上下文",systemImage:"doc.text")
                        }
                        .disabled(model.checkoutRoot == nil)
                        Divider()
                        Button {
                            chooseAgentImages(model)
                        } label: {
                            Label("添加图片",systemImage:"photo")
                        }
                        .disabled(!model.selectedProviderSupportsImages)
                    } label: {
                        // Native Menu requires an image-backed label on macOS.
                        Image(systemName:"paperclip").forgeChromeIcon()
                    }
                    .menuStyle(.borderlessButton).menuIndicator(.hidden)
                    .tint(ForgePalette.secondary)
                    .fixedSize()
                    .disabled(model.busy || model.zenRefinementActive
                        || (model.checkoutRoot == nil && !model.selectedProviderSupportsImages))
                    .help("添加当前工作区文件或图片")
                    .accessibilityLabel("添加上下文")
                    .accessibilityHint("添加当前工作区文件或当前模型服务支持的图片")
                    .accessibilityIdentifier("agent.attach")

                    if !compactComposer {
                        composerConfigurationStrip
                    }

                    Spacer(minLength:6)

                    if voiceDictation.isRecording || voiceDictation.isStarting {
                        Text(voiceDictation.isStarting ? "正在请求麦克风…" : "正在听写…")
                            .font(.system(size:10.5,weight:.medium))
                            .foregroundStyle(ForgePalette.secondary)
                            .accessibilityLabel(voiceDictation.isStarting ? "正在请求麦克风" : "正在听写")
                            .accessibilityHint("完成或取消语音输入后才能发送消息")
                            .accessibilityIdentifier("agent.voice.recording")
                    } else if let issue = voiceDictation.error {
                        Text(issue)
                            .font(.system(size:10.5))
                            .foregroundStyle(.orange)
                            .lineLimit(1)
                            .help(issue)
                    }
                    if voiceDictation.isRecording {
                        Button {
                            voiceDictation.stop()
                            composerFocused = true
                        } label: {
                            Label("完成",systemImage:"checkmark")
                                .font(.system(size:10.5,weight:.medium))
                                .foregroundStyle(ForgePalette.accent)
                                .frame(height:30)
                        }
                        .buttonStyle(.plain)
                        .disabled(model.busy)
                        .help("完成语音输入并保留已识别文字")
                        .accessibilityLabel("完成语音输入")
                        .accessibilityHint("停止听写并保留已识别的文字")
                        .accessibilityIdentifier("agent.voice.finish")

                        Button { cancelVoiceDictation() } label: {
                            Label("取消",systemImage:"xmark")
                                .font(.system(size:10.5,weight:.medium))
                                .foregroundStyle(ForgePalette.secondary)
                                .frame(height:30)
                        }
                        .buttonStyle(.plain)
                        .disabled(model.busy)
                        .help("取消语音输入并恢复开始前的草稿")
                        .accessibilityLabel("取消语音输入")
                        .accessibilityHint("丢弃本次识别文字并恢复原草稿")
                        .accessibilityIdentifier("agent.voice.cancel")
                    } else if voiceDictation.isStarting {
                        Button { cancelVoiceDictation() } label: {
                            Label("取消",systemImage:"xmark")
                                .font(.system(size:10.5,weight:.medium))
                                .foregroundStyle(ForgePalette.secondary)
                                .frame(height:30)
                        }
                        .buttonStyle(.plain)
                        .disabled(model.busy)
                        .help("取消语音输入并恢复开始前的草稿")
                        .accessibilityLabel("取消语音输入")
                        .accessibilityHint("取消权限请求，不会启动麦克风")
                        .accessibilityIdentifier("agent.voice.cancel")
                    } else {
                        Button {
                            voiceBaseDraft = model.draft
                            Task { await voiceDictation.start() }
                        } label: {
                            ForgeGlyph(.microphone)
                                .forgeChromeSurface(cornerRadius:8)
                        }
                        .buttonStyle(.plain)
                        .disabled(model.busy || model.zenRefinementActive)
                        .help("语音输入（只填入草稿，不自动发送）")
                        .accessibilityLabel("开始语音输入")
                        .accessibilityIdentifier("agent.voice.toggle")
                    }

                    if model.busy || model.zenRefinementActive {
                        Button { Task { await model.cancel() } } label: {
                            ForgeGlyph(.stop, active:true)
                                .forgeChromeSurface(cornerRadius:8)
                        }
                        .buttonStyle(.plain)
                        .keyboardShortcut(.escape,modifiers:[])
                        .help(model.zenRefinementActive ? "停止自动精化（Esc）" : "停止 Agent（Esc）")
                        .accessibilityLabel(model.zenRefinementActive ? "停止自动精化" : "停止 Agent")
                        .accessibilityHint(model.zenRefinementActive
                            ? "停止自动精化，并保留已收到的消息和工具回执"
                            : "停止当前正在进行的 Agent 请求"
                        )
                        .accessibilityIdentifier("agent.cancel")
                    } else {
                        let sendDisabled = model.draft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
                            || model.agentSendBlockReason != nil
                            || voiceDictation.blocksSend
                        Button {
                            guard !voiceDictation.blocksSend else { return }
                            Task { await model.send() }
                        } label: {
                            ForgeGlyph(
                                .send,
                                role:.inline,
                                tint:sendDisabled
                                    ? ForgePalette.secondary.opacity(0.50)
                                    : Color(nsColor:.windowBackgroundColor)
                            )
                                .frame(width:15,height:15)
                                .frame(width:ForgeClientDesign.Icon.hit,height:ForgeClientDesign.Icon.hit)
                                .background(sendDisabled
                                            ? ForgePalette.softFill
                                            : ForgePalette.ink,
                                            in:Circle())
                        }
                        .buttonStyle(.plain)
                        .disabled(sendDisabled)
                        .keyboardShortcut(.return,modifiers:.command)
                        .help(voiceDictation.blocksSend ? "请先完成或取消语音输入" : model.agentSendBlockReason ?? "发送消息（⌘↵）")
                        .accessibilityLabel("发送消息")
                        .accessibilityValue(sendDisabled
                            ? (voiceDictation.blocksSend ? "听写中，完成或取消后可发送" : "不可发送")
                            : "可发送")
                        .accessibilityHint(voiceDictation.blocksSend
                            ? "请先完成或取消语音输入，再发送消息"
                            : "按 Command Return 发送")
                        .accessibilityIdentifier("agent.send")
                    }
                }
                .padding(.horizontal,ForgeClientDesign.Shell.composerControlInset)
                .padding(.bottom,8)
                if !model.busy,!model.zenRefinementActive,let reason = model.agentSendBlockReason {
                    HStack(alignment:.firstTextBaseline,spacing:5) {
                        Circle().fill(Color.orange.opacity(0.7)).frame(width:5,height:5)
                            .accessibilityHidden(true)
                        Text(reason)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .help(reason)
                        Spacer(minLength:6)
                        if !model.selectedProviderReady {
                            Button("打开设置") {
                                NotificationCenter.default.post(
                                    name: .forgeOpenSettingsTab,
                                    object: ForgeSettingsHubTab.routingAndModels
                                )
                            }
                            .buttonStyle(.plain)
                            .fontWeight(.semibold)
                            .foregroundStyle(ForgePalette.ink.opacity(0.90))
                            .accessibilityIdentifier("agent.configure-provider")
                        }
                    }
                    .font(.system(size:10))
                    .foregroundStyle(.tertiary)
                    .padding(.horizontal,18).padding(.bottom,10)
                    .frame(maxWidth:.infinity,alignment:.leading)
                    .accessibilityIdentifier("agent.send-block-reason")
                }
            }
            .background(ForgePalette.composer,
                        in:RoundedRectangle(cornerRadius:19,style:.continuous))
            .forgeFloatingGlass(cornerRadius:19)
            .overlay {
                RoundedRectangle(cornerRadius:19,style:.continuous)
                    .strokeBorder(isComposerDropTarget ? ForgePalette.accent.opacity(0.42)
                                  : composerFocused ? ForgePalette.primaryHairlineFocused : Color.clear,
                                  lineWidth:isComposerDropTarget || composerFocused ? 0.75 : 0)
            }
            .animation(reduceMotion ? nil : .easeOut(duration:0.12),value:composerFocused)
            .dropDestination(for:URL.self) { urls, _ in
                guard !model.busy,!model.zenRefinementActive,!urls.isEmpty else { return false }
                model.addDroppedAttachments(urls)
                return true
            } isTargeted: { targeted in
                isComposerDropTarget = targeted && !model.busy && !model.zenRefinementActive
            }
                    .forgeConversationColumn()
                    .padding(.bottom,10)
                }
                // Keep chat mounted beneath maximized replacement so scroll & composer state survive.
                .opacity(workSurfacePresentation == .replacement ? 0 : 1)
                .allowsHitTesting(workSurfacePresentation != .replacement)
                .accessibilityHidden(workSurfacePresentation == .replacement)

                if workSurfacePresentation == .replacement {
                    workSurfaceContent()
                        .transition(reduceMotion ? .identity : .opacity)
                }
            }
            .frame(minWidth:AgentWorkSurfaceLayout.conversationMinimumWidth)
            .frame(maxWidth:.infinity,maxHeight:.infinity)
            .forgeWorkspaceCanvas(cornerRadius:theme.radii.shell)

            // Peer-level right inspector card (Leafspan-style side-by-side canvas).
            if workSurfacePresentation == .overlay {
                ForgePaneResizeHandle(
                    onDragChanged: { delta in
                        if inspectorDragStartWidth == nil {
                            inspectorDragStartWidth = inspectorWidth
                        }
                        let base = inspectorDragStartWidth ?? inspectorWidth
                        let clamped = AgentWorkSurfaceLayout.resolvedInspectorWidth(
                            preferredWidth: Double(base - delta),
                            availableWidth: availableWidth
                        )
                        preferredInspectorWidth = Double(clamped)
                    },
                    onDragEnded: { inspectorDragStartWidth = nil },
                    onReset: { preferredInspectorWidth = 0 }
                )
                .padding(.horizontal, -8)

                workSurfaceContent()
                    .frame(width:inspectorWidth)
                    .frame(maxHeight:.infinity)
                    .forgeWorkspaceCanvas(cornerRadius:theme.radii.shell)
                    .transition(reduceMotion ? .identity : .move(edge:.trailing).combined(with:.opacity))
            }
        }
        .frame(maxWidth:.infinity,maxHeight:.infinity)
        .animation(reduceMotion ? nil : .easeOut(duration:0.16),
                   value:workSurfacePresentation)
        .onChange(of:workSurfacePresentation) { presentation in
            if presentation == .replacement {
                restoreComposerFocusAfterWorkSurface = composerFocused
                composerFocused = false
            } else if restoreComposerFocusAfterWorkSurface {
                restoreComposerFocusAfterWorkSurface = false
                if !model.busy && !model.zenRefinementActive && !voiceDictation.blocksSend {
                    composerFocused = true
                }
            }
        }
        .confirmationDialog(
            "将命令交给 Forge Agent？",
            isPresented:Binding(
                get:{ pendingAgentCommand != nil },
                set:{ if !$0 { pendingAgentCommand = nil } }
            ),
            titleVisibility:.visible
        ) {
            Button("发送执行请求") {
                guard let command = pendingAgentCommand, !model.busy,
                      !voiceDictation.blocksSend,
                      model.repoId != nil, model.checkoutId != nil else { return }
                pendingAgentCommand = nil
                model.draft = AgentMessageBlock.commandExecutionPrompt(command)
                Task { await model.send() }
            }
            .disabled(model.busy || voiceDictation.blocksSend)
            Button("取消",role:.cancel) { pendingAgentCommand = nil }
        } message: {
            Text("这会把命令发送给当前 Agent，可能修改项目文件。请先确认命令内容。")
        }
        .onAppear {
            if !model.busy && !model.zenRefinementActive
                && workSurfacePresentation != .replacement {
                composerFocused = true
            }
        }
        .onChange(of:model.selectedThreadId) { _ in
            // The draft binding already targets the newly selected thread here.
            // Clear only transient recorder state; the old thread keeps its partial transcript.
            voiceDictation.cancel()
            if workSurfaceVisible && selectedWorkSurface == .changes {
                Task { await model.refreshAgentChanges() }
            }
            if !workSurfaceVisible && !model.busy && !model.zenRefinementActive {
                composerFocused = true
            }
        }
        .onChange(of:voiceDictation.transcript) { transcript in
            guard !transcript.isEmpty else { return }
            model.draft = AgentVoiceDictation.mergedDraft(voiceBaseDraft,transcript:transcript)
        }
        .onChange(of:model.busy) { busy in
            if busy { voiceDictation.stop() }
        }
        .onDisappear { voiceDictation.stop() }
    }

    func cancelVoiceDictation() {
        voiceDictation.cancel()
        model.draft = voiceBaseDraft
        composerFocused = true
    }

    var agentActivityTitle: String {
        if model.zenRefinementActive { return "自动精化 · 第 \(model.zenRefinementRound)/\(ZenChangeProposal.refinementMaximumRounds) 轮" }
        return NativeWorkspace.agentActivityTitle(
            phase:streamState.liveActivity?.phase,
            lastActivity:streamState.liveActivity?.lastActivity,
            hasStreamedAnswer:!streamState.streamedAnswer.isEmpty,
            hasStreamedReasoning:!streamState.streamedReasoning.isEmpty
        )
    }

    var agentEmptyStateDescription: String {
        if model.isProjectOnlyConversation {
            if let reason = model.agentSendBlockReason { return reason }
            return "当前项目可用于需求与计划对话；关联本地工作区后即可执行代码操作。"
        }
        if model.thread?.repoId != nil && model.thread?.checkoutId == nil {
            return "当前会话关联了项目，但没有可用工作区；请选择工作区后即可执行代码操作。"
        }
        if model.thread?.repoId == nil {
            return model.projects.isEmpty
                ? "添加本地项目后即可处理代码；也可以不选项目直接对话。"
                : "选择项目和工作区后即可处理代码；也可以不选项目直接对话。"
        }
        if !model.checkoutIsAvailable { return "当前工作区尚未就绪，请重新选择项目或工作区。" }
        if !model.selectedProviderReady { return "已选择项目。设置可用模型后即可开始任务。" }
        return "描述你想完成的工作，或选择下方的常用操作。"
    }

    func openWorkSurface(_ surface: AgentWorkSurface) {
        guard availableWorkSurfaces.contains(surface) else { return }
        let newlyOpened = !workSurfaceVisible || selectedWorkSurface != surface
        selectedWorkSurfaceRaw = surface.rawValue
        workSurfaceVisible = true
        // Do not reset file selection when the already-selected tab is clicked.
        if newlyOpened && surface == .changes {
            Task { await model.refreshAgentChanges() }
        }
        if newlyOpened && surface == .capabilities {
            Task { await model.loadAgentCapabilities() }
        }
    }

    func closeWorkSurface() {
        workSurfaceVisible = false
        workSurfaceMaximized = false
    }

    func workSurfaceContent() -> some View {
        let isActive: (AgentWorkSurface) -> Bool = { surface in
            AgentWorkSurface.isActive(
                surface,selected:selectedWorkSurface,inspectorVisible:workSurfaceVisible)
        }
        return VStack(spacing:0) {
            inspectorHeader
            ZStack {
                AgentChangesPane(model:model,isActive:isActive(.changes))
                    .opacity(isActive(.changes) ? 1 : 0)
                    .allowsHitTesting(isActive(.changes))
                    .accessibilityHidden(!isActive(.changes))

                AgentAssetsDashboard(
                    model:model,
                    selectedRepoId:.constant(""),
                    showLocalResources:.constant(true),
                    showRemoteImages:.constant(true),
                    searchQuery:$fileSearchQuery,
                    selectedResourceID:$fileSelectedResourceID,
                    threadScoped:true,
                    isActive:isActive(.files)
                )
                .opacity(isActive(.files) ? 1 : 0)
                .allowsHitTesting(isActive(.files))
                .accessibilityHidden(!isActive(.files))

                AgentPlanningInspector(model:model,inline:true,isActive:isActive(.planning)) {
                    closeWorkSurface()
                }
                .opacity(isActive(.planning) ? 1 : 0)
                .allowsHitTesting(isActive(.planning))
                .accessibilityHidden(!isActive(.planning))

                AgentKnowledgeInspector(model:model,inline:true,isActive:isActive(.knowledge)) {
                    closeWorkSurface()
                }
                .opacity(isActive(.knowledge) ? 1 : 0)
                .allowsHitTesting(isActive(.knowledge))
                .accessibilityHidden(!isActive(.knowledge))

                AgentCapabilitiesInspector(model:model,isActive:isActive(.capabilities)) {
                    closeWorkSurface()
                    NotificationCenter.default.post(
                        name: .forgeNavigateDestination,
                        object: DetaillessDestination.plugins
                    )
                }
                .opacity(isActive(.capabilities) ? 1 : 0)
                .allowsHitTesting(isActive(.capabilities))
                .accessibilityHidden(!isActive(.capabilities))
            }
            .frame(maxWidth:.infinity,maxHeight:.infinity)
        }
        .frame(maxWidth:.infinity,maxHeight:.infinity)
        .background(ForgePalette.canvas)
    }

    func starterPromptButton(
        _ title: String,
        systemImage: String,
        prompt: String,
        requiresCheckout: Bool = true
    ) -> some View {
        Button {
            guard !voiceDictation.blocksSend else { return }
            model.draft = prompt
            composerFocused = true
        } label: {
            HStack(spacing:6) {
                Image(systemName:systemImage).font(.system(size:11,weight:.medium))
                Text(title)
            }
            .font(.system(size:11.5,weight:.medium))
            .foregroundStyle(ForgePalette.secondary)
            .padding(.horizontal,12)
            .frame(height:30)
            .contentShape(Rectangle())
            .forgeHoverFill(cornerRadius:9)
        }
        .buttonStyle(.plain)
        .disabled(model.busy || voiceDictation.blocksSend || (requiresCheckout && model.checkoutId == nil))
        .help(voiceDictation.blocksSend
            ? "请先完成或取消语音输入"
            : requiresCheckout && model.checkoutId == nil ? "请先选择包含可用工作区的项目" : title)
    }

    @State var expandedActivityEventIDs: Set<String> = []
    @State var copiedActivityEventID: String?
    @State var copiedMessageId: String?




}

@MainActor
private func chooseAgentFiles(_ model: NativeWorkspace) {
    guard let checkoutRoot = model.checkoutRoot else { return }
    let panel = NSOpenPanel()
    panel.directoryURL = checkoutRoot
    panel.canChooseDirectories = false
    panel.canChooseFiles = true
    panel.allowsMultipleSelection = true
    panel.prompt = "添加"
    panel.message = "选择当前 checkout 内的文件作为 Agent 上下文"
    if panel.runModal() == .OK {
        model.addPendingContextFiles(panel.urls)
    }
}

@MainActor
private func chooseAgentImages(_ model: NativeWorkspace) {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = false
    panel.canChooseFiles = true
    panel.allowsMultipleSelection = true
    panel.allowedContentTypes = [.image]
    panel.prompt = "添加"
    if panel.runModal() == .OK {
        model.addPendingImages(panel.urls)
    }
}

func copyAgentText(_ text: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text,forType:.string)
}

