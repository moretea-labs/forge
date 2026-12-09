import SwiftUI
import AppKit

struct SchedulePane: View {
    @ObservedObject var model: NativeWorkspace
    @State private var expandedIds: Set<String> = []
    @State private var pendingAction: (item: ProjectScheduleDetail, action: ProjectScheduleAction)?

    var body: some View {
        GeometryReader { geometry in
        ScrollView {
            let emptyStateHeight=max(220,geometry.size.height - 52)
            VStack(alignment:.leading,spacing:18) {
                if let error = model.error, model.repoId != nil {
                    HStack(alignment:.firstTextBaseline,spacing:9) {
                        Image(systemName:"exclamationmark.circle")
                        Text(error).font(.system(size:11.5)).textSelection(.enabled)
                        Spacer(minLength:8)
                        Button("重试") { Task { await model.loadSchedulePage() } }
                            .buttonStyle(.plain)
                            .disabled(model.schedulesLoading)
                            .accessibilityIdentifier("schedule.retry")
                    }
                    .foregroundStyle(.orange)
                    .padding(.vertical,8)
                    .accessibilityIdentifier("schedule.error")
                }
                if model.repoId == nil {
                    emptyState("先选择项目","选择项目以查看计划任务。",minHeight:emptyStateHeight)
                } else if model.schedulesLoading && model.schedules.isEmpty {
                    ProgressView("正在读取计划任务…").controlSize(.small)
                } else if model.schedules.isEmpty && model.error == nil {
                    emptyState("暂无计划任务","当前项目尚未配置定时或条件触发任务。",minHeight:emptyStateHeight)
                } else if !model.schedules.isEmpty {
                    VStack(alignment:.leading,spacing:10) {
                        ForEach(Array(model.schedules.enumerated()),id:\.element.id) { _,item in
                            ForgeSurfaceCard(padding: 14) {
                                scheduleRow(item)
                            }
                        }
                    }
                }
            }
            .padding(26)
            .frame(maxWidth:960,alignment:.leading)
            .frame(maxWidth:.infinity,alignment:.center)
        }
        }
        .confirmationDialog("立即运行任务？",isPresented:Binding(
            get:{ pendingAction != nil },
            set:{ if !$0 { pendingAction = nil } }
        ),titleVisibility:.visible) {
            if let pending = pendingAction {
                Button("立即运行") {
                    let selected = pending
                    pendingAction = nil
                    Task { await model.controlSchedule(selected.item,action:selected.action) }
                }
            }
            Button("取消",role:.cancel) { pendingAction = nil }
        } message: {
            if let pending = pendingAction {
                Text("\(pending.item.name) · \(pending.item.trigger)\n将立即运行此任务。")
            }
        }
    }

    private func scheduleRow(_ item:ProjectScheduleDetail) -> some View {
        VStack(alignment:.leading,spacing:10) {
            HStack(alignment:.top,spacing:10) {
                Button {
                    if !expandedIds.insert(item.id).inserted { expandedIds.remove(item.id) }
                } label: {
                    HStack(alignment:.top,spacing:10) {
                        Circle().fill(item.enabled ? Color.green : Color.secondary)
                            .frame(width:7,height:7).padding(.top,6)
                        VStack(alignment:.leading,spacing:5) {
                            HStack(spacing:7) {
                                Text(item.name).font(.system(size:13,weight:.semibold))
                                    .lineLimit(2)
                                if !item.enabled {
                                    Text("已暂停").font(.system(size:10)).foregroundStyle(.secondary)
                                }
                            }
                            Text(item.trigger).font(.system(size:11.5))
                                .foregroundStyle(ForgePalette.secondary)
                                .lineLimit(2)
                            if let next = item.nextEligibleAt {
                                Text("下次 · \(next)").font(.system(size:10))
                                    .foregroundStyle(.tertiary).lineLimit(1)
                            }
                        }
                        Spacer(minLength:6)
                        Image(systemName:expandedIds.contains(item.id) ? "chevron.up" : "chevron.down")
                            .font(.system(size:10,weight:.medium)).foregroundStyle(.secondary)
                            .padding(.top,5)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(item.name)，\(item.enabled ? "已启用" : "已暂停")，\(expandedIds.contains(item.id) ? "收起详情" : "展开详情")")
                .accessibilityIdentifier("schedule.\(item.scheduleId).details")
                Menu {
                    Button(item.enabled ? "暂停" : "恢复") {
                        Task { await model.controlSchedule(item,action:item.enabled ? .pause : .resume) }
                    }
                    Button("立即运行") {
                        pendingAction = (item,.trigger)
                    }
                    .disabled(!item.enabled)
                } label: {
                    Image(systemName:"ellipsis").frame(width:26,height:26)
                }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                .disabled(model.schedulesLoading)
                .accessibilityIdentifier("schedule.\(item.scheduleId).actions")
            }
            if expandedIds.contains(item.id) {
                VStack(alignment:.leading,spacing:9) {
                    if let reason = item.pausedReason,!reason.isEmpty {
                        Label(reason,systemImage:"pause.circle")
                            .font(.system(size:11))
                            .foregroundStyle(.orange)
                    }
                    HStack(spacing:18) {
                        if let last = item.lastTriggeredAt {
                            meta("上次运行",last)
                        } else {
                            meta("上次运行","尚无")
                        }
                        if let next = item.nextEligibleAt {
                            meta("下次运行",next)
                        }
                    }
                    DisclosureGroup("技术信息") {
                        VStack(alignment:.leading,spacing:6) {
                            meta("任务 ID",item.scheduleId)
                            meta("执行动作",item.operation)
                            if let updated = item.updatedAt { meta("更新",updated) }
                        }
                        .padding(.top,7)
                    }
                    .font(.system(size:10.5,weight:.medium))
                    .foregroundStyle(ForgePalette.secondary)
                }
                .padding(.leading,17)
                .accessibilityIdentifier("schedule.\(item.scheduleId).expanded")
            }
        }
    }

    private func meta(_ label:String,_ value:String) -> some View {
        Text("\(label) · \(value)")
            .font(.system(size:10.5,design:.monospaced))
            .foregroundStyle(.secondary)
            .textSelection(.enabled)
            .fixedSize(horizontal:false,vertical:true)
    }

    private func emptyState(_ title:String,_ detail:String,minHeight:CGFloat) -> some View {
        VStack(spacing:8) {
            Image(systemName:"calendar.badge.clock")
                .font(.system(size:22,weight:.light))
                .foregroundStyle(.tertiary)
                .accessibilityHidden(true)
            Text(title).font(.system(size:13,weight:.medium))
            Text(detail)
                .font(.system(size:11.5))
                .foregroundStyle(ForgePalette.secondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth:.infinity,minHeight:minHeight,alignment:.center)
    }
}

struct PluginsPane: View {
    @ObservedObject var model: NativeWorkspace
    @Environment(\.forgeTheme) private var theme
    @State private var searchOpen = false
    @State private var query = ""
    @State private var expandedIds: Set<String> = []
    @FocusState private var searchFocused: Bool

    private var visiblePlugins: [ProjectPluginDetail] {
        let term = query.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !term.isEmpty else { return model.plugins }
        return model.plugins.filter { item in
            item.displayName.localizedCaseInsensitiveContains(term)
                || item.pluginId.localizedCaseInsensitiveContains(term)
                || (item.provider?.localizedCaseInsensitiveContains(term) == true)
                || item.capabilities.contains(where:{ $0.localizedCaseInsensitiveContains(term) })
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment:.leading,spacing:18) {
                PluginSettingsSection(model:model)
                Rectangle()
                    .fill(theme.strokes.hairline.color)
                    .frame(height:0.5)
                HStack {
                    VStack(alignment:.leading,spacing:3) {
                        Text("服务与能力分组")
                            .font(.system(size:13,weight:.semibold))
                            .foregroundStyle(theme.ink.primary.color)
                        Text("默认由模型按任务自动发现与路由，无需手动勾选插件；异常项可直接重新诊断。")
                            .font(.system(size:10.5))
                            .foregroundStyle(theme.ink.tertiary.color)
                    }
                    Spacer()
                    Button {
                        Task { await model.loadPluginsPage() }
                    } label: {
                        Image(systemName:"arrow.clockwise")
                            .font(.system(size:11,weight:.medium))
                            .foregroundStyle(theme.ink.secondary.color)
                            .frame(width:28,height:28)
                            .forgeChromeSurface(cornerRadius:7)
                    }
                    .buttonStyle(.plain)
                    .disabled(model.pluginsLoading)
                    .accessibilityLabel("刷新服务诊断")
                    .accessibilityIdentifier("plugins.refresh")
                    Button {
                        searchOpen.toggle()
                        if !searchOpen { query = "" }
                        else { searchFocused = true }
                    } label: {
                        Image(systemName:searchOpen ? "xmark" : "magnifyingglass")
                            .font(.system(size:11,weight:.medium))
                            .foregroundStyle(searchOpen ? theme.semantic.accent.color : theme.ink.secondary.color)
                            .frame(width:28,height:28)
                            .forgeChromeSurface(selected: searchOpen, cornerRadius:7)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(searchOpen ? "关闭插件搜索" : "搜索插件")
                    .accessibilityIdentifier("plugins.search.toggle")
                }

                if searchOpen {
                    HStack(spacing:7) {
                        Image(systemName:"magnifyingglass")
                            .font(.system(size:10.5))
                            .foregroundStyle(theme.ink.tertiary.color)
                        TextField("搜索名称、服务或能力",text:$query)
                            .textFieldStyle(.plain)
                            .focused($searchFocused)
                            .font(.system(size:12))
                            .foregroundStyle(theme.ink.primary.color)
                            .accessibilityIdentifier("plugins.search.field")
                        if !query.isEmpty {
                            Button { query = "" } label: {
                                Image(systemName:"xmark.circle.fill")
                                    .font(.system(size:10))
                                    .foregroundStyle(theme.ink.tertiary.color)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("清除插件搜索")
                        }
                    }
                    .padding(.horizontal,11)
                    .frame(height:32)
                    .background(
                        theme.surfaces.input.color,
                        in:RoundedRectangle(cornerRadius:theme.radii.control,style:.continuous)
                    )
                    .overlay {
                        RoundedRectangle(cornerRadius:theme.radii.control,style:.continuous)
                            .strokeBorder(theme.strokes.hairline.color,lineWidth:0.8)
                    }
                }
                if let error = model.error, model.repoId != nil {
                    HStack(alignment:.firstTextBaseline,spacing:9) {
                        Image(systemName:"exclamationmark.circle")
                        Text(error).font(.system(size:11.5)).textSelection(.enabled)
                        Spacer(minLength:8)
                        Button("重试") { Task { await model.loadPluginsPage() } }
                            .buttonStyle(.plain)
                            .disabled(model.pluginsLoading)
                            .accessibilityIdentifier("plugins.retry")
                    }
                    .foregroundStyle(.orange)
                    .padding(.vertical,8)
                    .accessibilityIdentifier("plugins.error")
                }
                if model.repoId == nil {
                    emptyState("先选择项目","选择项目后查看可用插件。")
                } else if model.pluginsLoading && model.plugins.isEmpty {
                    ProgressView("正在读取插件…").controlSize(.small)
                } else if model.plugins.isEmpty && model.error == nil {
                    emptyState("暂无插件","当前项目没有可用插件。")
                } else if !model.plugins.isEmpty {
                    if visiblePlugins.isEmpty {
                        emptyState("无匹配插件","试试其他名称或能力关键词。")
                    } else {
                        let groups = PluginServiceDirectory.grouped(visiblePlugins)
                        VStack(alignment:.leading,spacing:16) {
                            Text("共 \(visiblePlugins.count) 项服务 · \(visiblePlugins.filter { $0.enabled && $0.ready }.count) 项已就绪")
                                .font(.system(size:10.5)).foregroundStyle(.tertiary)
                            ForEach(groups) { group in
                                VStack(alignment:.leading,spacing:6) {
                                    HStack(spacing:7) {
                                        Image(systemName:group.category.symbolName)
                                            .font(.system(size:11.5,weight:.medium))
                                            .foregroundStyle(ForgePalette.secondary)
                                        Text(group.category.title)
                                            .font(.system(size:12,weight:.semibold))
                                        Text("\(group.readyCount)/\(group.items.count) 就绪")
                                            .font(.system(size:10,design:.monospaced))
                                            .foregroundStyle(.tertiary)
                                        Spacer(minLength:6)
                                    }
                                    .accessibilityIdentifier(group.category.accessibilityIdentifier)
                                    ForEach(group.items) { item in
                                        ForgeSurfaceCard(padding: 14) {
                                            pluginRow(item)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .padding(26)
            .frame(maxWidth:960,alignment:.leading)
            .frame(maxWidth:.infinity,alignment:.center)
        }
    }

    private func pluginRow(_ item:ProjectPluginDetail) -> some View {
        let status = PluginServiceDirectory.actionableStatus(for: item)
        return VStack(alignment:.leading,spacing:10) {
            HStack(alignment:.top,spacing:10) {
                Button {
                    if !expandedIds.insert(item.id).inserted { expandedIds.remove(item.id) }
                } label: {
                    HStack(alignment:.top,spacing:10) {
                        Circle().fill(!item.enabled ? Color.secondary : (item.ready ? Color.green : Color.orange))
                            .frame(width:7,height:7).padding(.top,6)
                        VStack(alignment:.leading,spacing:5) {
                            HStack(spacing:7) {
                                Text(item.displayName).font(.system(size:13,weight:.semibold))
                                    .lineLimit(2)
                                Text(status.badge)
                                    .font(.system(size:10.5,weight:.medium))
                                    .foregroundStyle(status.taskStatus.color(in: theme))
                                    .padding(.horizontal,7)
                                    .padding(.vertical,2)
                                    .background(
                                        status.taskStatus.color(in: theme).opacity(0.12),
                                        in: Capsule()
                                    )
                            }
                            Text(status.summary)
                                .font(.system(size:11.5)).foregroundStyle(ForgePalette.secondary)
                        }
                        Spacer(minLength:6)
                        Image(systemName:expandedIds.contains(item.id) ? "chevron.up" : "chevron.down")
                            .font(.system(size:10,weight:.medium)).foregroundStyle(.secondary)
                            .padding(.top,5)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(item.displayName)，\(status.badge)，\(expandedIds.contains(item.id) ? "收起详情" : "展开详情")")
                .accessibilityIdentifier("plugins.\(item.pluginId).details")

                if let repairTitle = status.repairActionTitle {
                    Button(repairTitle) {
                        Task { await model.loadPluginsPage() }
                    }
                    .buttonStyle(.forgeSecondary)
                    .disabled(model.pluginsLoading)
                    .accessibilityIdentifier("plugins.\(item.pluginId).repair")
                }
            }
            if expandedIds.contains(item.id) {
                VStack(alignment:.leading,spacing:11) {
                    if !item.capabilities.isEmpty {
                        Text("可用能力").font(.system(size:10.5,weight:.semibold))
                        LazyVGrid(columns:[GridItem(.adaptive(minimum:180,maximum:300),spacing:12,alignment:.leading)],
                                  alignment:.leading,spacing:7) {
                            ForEach(Array(item.capabilities.enumerated()),id:\.offset) { _, capability in
                                HStack(alignment:.top,spacing:7) {
                                    Image(systemName:"checkmark")
                                        .font(.system(size:8.5,weight:.semibold))
                                        .foregroundStyle(ForgePalette.secondary)
                                        .padding(.top,3)
                                    Text(capability).font(.system(size:11.5))
                                        .foregroundStyle(ForgePalette.ink)
                                        .frame(maxWidth:.infinity,alignment:.leading)
                                        .fixedSize(horizontal:false,vertical:true)
                                }
                            }
                        }
                        if item.capabilities.count < item.actionCount {
                            Text("显示 \(item.capabilities.count) / \(item.actionCount) 项能力。")
                                .font(.system(size:10)).foregroundStyle(.tertiary)
                        }
                    } else {
                        Text("暂无能力说明。")
                            .font(.system(size:11)).foregroundStyle(ForgePalette.secondary)
                    }

                    DisclosureGroup("技术信息") {
                        LazyVGrid(columns:[GridItem(.adaptive(minimum:180,maximum:300),spacing:12,alignment:.leading)],
                                  alignment:.leading,spacing:8) {
                            meta("插件 ID",item.pluginId)
                            if let version = item.pluginVersion { meta("版本",version) }
                            if let provider = item.provider { meta("Provider",provider) }
                            meta("生命周期",item.lifecycle == "enabled" ? "已启用" : item.lifecycle)
                            meta("健康",item.health == "ready" ? "就绪" : item.health)
                            meta("启用状态",item.enabled ? "已启用" : "已禁用")
                            meta("操作数","\(item.actionCount)")
                        }
                        .padding(.top,7)
                    }
                    .font(.system(size:10.5,weight:.medium))
                    .foregroundStyle(ForgePalette.secondary)
                }
                .padding(.leading,17)
                .accessibilityIdentifier("plugins.\(item.pluginId).expanded")
            }
        }
    }

    private func meta(_ label:String,_ value:String) -> some View {
        Text("\(label) · \(value)")
            .font(.system(size:10.5,design:.monospaced))
            .foregroundStyle(.secondary)
            .textSelection(.enabled)
            .fixedSize(horizontal:false,vertical:true)
    }

    private func emptyState(_ title:String,_ detail:String) -> some View {
        ForgeSurfaceCard(padding: 20) {
            VStack(spacing:8) {
                Image(systemName:"puzzlepiece.extension")
                    .font(.system(size:20,weight:.light))
                    .foregroundStyle(theme.ink.tertiary.color)
                Text(title)
                    .font(.system(size:13,weight:.semibold))
                    .foregroundStyle(theme.ink.primary.color)
                Text(detail)
                    .font(.system(size:11.5))
                    .foregroundStyle(theme.ink.secondary.color)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth:.infinity)
            .padding(.vertical,8)
        }
    }
}
