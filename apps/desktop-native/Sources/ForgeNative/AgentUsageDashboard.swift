import SwiftUI

/// Actual provider receipts from the canonical persisted conversation store.
/// No token estimation, price catalog, shadow database or separate scheduler.
struct AgentUsageDashboard: View {
    @ObservedObject var model: NativeWorkspace
    @Binding var days: Int
    @Binding var selectedProjectId: String
    @Binding var selectedProviderId: String
    @Binding var selectedEntryID: String?
    var showRangeFilter: Bool = true
    @Environment(\.forgeTheme) private var theme

    struct Entry: Identifiable {
        let id: String
        let threadId: String
        let messageId: String
        let threadTitle: String
        let date: Date
        let projectGroupId: String
        let project: String
        let model: String
        let provider: String
        let usage: AgentTokenUsage
    }

    struct UnreportedEntry: Identifiable {
        let id: String
        let threadId: String
        let messageId: String
        let threadTitle: String
        let date: Date
        let model: String
        let provider: String
        let incomplete: Bool
    }

    struct UsageSnapshot {
        let providerIds: [String]
        let entries: [Entry]
        let unreportedEntries: [UnreportedEntry]
        let inputTotal: Int
        let outputTotal: Int
        let total: Int
        let partiallyReported: Int
    }

    struct DayTotal: Identifiable {
        let date: Date
        let count: Int
        var id: Date { date }
    }

    static let unassignedProjectFilter = "__unassigned__"

    struct ProjectOption: Identifiable {
        let id: String
        let label: String
    }

    static func normalizedProjectId(_ value: String?) -> String? {
        let normalized = value?.trimmingCharacters(in: .whitespacesAndNewlines)
        return normalized?.isEmpty == false ? normalized : nil
    }

    static func projectOptions(
        from projects: [ForgeSemanticProject], threads: [ChatThread]
    ) -> [ProjectOption] {
        var labels = Dictionary(
            projects.map { ($0.projectId, $0.displayName) },
            uniquingKeysWith: { _, latest in latest }
        )
        for projectId in threads.compactMap({ normalizedProjectId($0.projectId) }) where labels[projectId] == nil {
            labels[projectId] = projectId
        }
        return labels.map { ProjectOption(id: $0.key, label: $0.value) }
            .sorted { $0.label.localizedStandardCompare($1.label) == .orderedAscending }
    }

    static func matchesProjectFilter(_ thread: ChatThread, selectedProjectId: String) -> Bool {
        guard !selectedProjectId.isEmpty else { return true }
        guard let projectId = normalizedProjectId(thread.projectId) else {
            return selectedProjectId == unassignedProjectFilter
        }
        return selectedProjectId == projectId
    }

    static func isUsageEligibleAssistantMessage(_ message: ChatMessage, since cutoff: Date) -> Bool {
        message.role == "assistant" && message.createdAt >= cutoff
    }

    static func usageCoverageCaption(unreportedMessages: Int, partiallyReportedMessages: Int) -> String {
        "无用量记录 \(unreportedMessages) 条 · 用量不完整 \(partiallyReportedMessages) 条"
    }

    static func availableProviderIds(from threads: [ChatThread]) -> [String] {
        Set(threads.flatMap { thread in
            thread.messages.filter { $0.role == "assistant" }.map {
                $0.providerUsed ?? thread.provider ?? "未知"
            }
        }).sorted()
    }

    static func makeUsageSnapshot(
        from threads: [ChatThread],
        projectLabels: [String: String],
        repositoryLabels: [String: String] = [:],
        since cutoff: Date,
        projectFilter: String = "",
        providerId: String = ""
    ) -> UsageSnapshot {
        var entries: [Entry] = []
        var unreportedEntries: [UnreportedEntry] = []
        var inputTotal = 0
        var outputTotal = 0
        var total = 0
        var partiallyReported = 0
        var providerIds = Set<String>()
        for thread in threads {
            let projectMatches = Self.matchesProjectFilter(thread, selectedProjectId: projectFilter)
            let semanticProjectId = Self.normalizedProjectId(thread.projectId)
            let projectGroupId: String
            let projectName: String
            if let semanticProjectId {
                projectGroupId = "project:\(semanticProjectId)"
                projectName = projectLabels[semanticProjectId] ?? semanticProjectId
            } else if let repoId = thread.repoId, !repoId.isEmpty {
                projectGroupId = "repository:\(repoId)"
                projectName = "未绑定项目 · \(repositoryLabels[repoId] ?? repoId)"
            } else {
                projectGroupId = "unassigned"
                projectName = "未关联项目"
            }
            for message in thread.messages where message.role == "assistant" {
                let provider = message.providerUsed ?? thread.provider ?? "未知"
                providerIds.insert(provider)
                guard projectMatches,
                      message.createdAt >= cutoff,
                      providerId.isEmpty || provider == providerId
                else { continue }
                guard let usage = message.usage else {
                    unreportedEntries.append(UnreportedEntry(
                        id: "\(thread.id):\(message.id)",
                        threadId: thread.id,
                        messageId: message.id,
                        threadTitle: thread.title,
                        date: message.createdAt,
                        model: message.modelUsed ?? thread.model ?? "未标记模型",
                        provider: provider,
                        incomplete: message.incomplete == true
                    ))
                    continue
                }
                inputTotal += usage.inputTokens
                outputTotal += usage.outputTokens
                total += usage.totalTokens
                if !usage.complete { partiallyReported += 1 }
                entries.append(Entry(
                    id: "\(thread.id):\(message.id)",
                    threadId: thread.id, messageId: message.id, threadTitle: thread.title,
                    date: message.createdAt, projectGroupId: projectGroupId, project: projectName,
                    model: message.modelUsed ?? thread.model ?? "未标记模型",
                    provider: provider,
                    usage: usage
                ))
            }
        }
        entries.sort { $0.date > $1.date }
        unreportedEntries.sort { $0.date > $1.date }
        return UsageSnapshot(
            providerIds: providerIds.sorted(),
            entries: entries, unreportedEntries: unreportedEntries,
            inputTotal: inputTotal, outputTotal: outputTotal,
            total: total, partiallyReported: partiallyReported
        )
    }

    private struct ModelKey: Hashable {
        let provider: String
        let model: String
    }

    struct UsageBreakdown {
        let timeline: [DayTotal]
        let byModel: [(String, Int)]
        let byProject: [(String, Int)]
    }

    static func makeUsageBreakdown(
        from entries: [Entry],
        days: Int,
        today: Date,
        calendar: Calendar = .current,
        providerNames: [String: String] = [:]
    ) -> UsageBreakdown {
        var dailyTotals: [Date: Int] = [:]
        var modelTotals: [ModelKey: Int] = [:]
        var projectTotals: [String: (label: String, total: Int)] = [:]

        for entry in entries {
            let tokens = entry.usage.totalTokens
            let day = calendar.startOfDay(for: entry.date)
            dailyTotals[day, default: 0] += tokens
            let modelKey = ModelKey(provider: entry.provider, model: entry.model)
            modelTotals[modelKey, default: 0] += tokens
            var project = projectTotals[entry.projectGroupId] ?? (label: entry.project, total: 0)
            project.total += tokens
            projectTotals[entry.projectGroupId] = project
        }

        let timeline = (0..<max(0, days)).reversed().compactMap { offset in
            calendar.date(byAdding: .day, value: -offset, to: today)
        }.map { DayTotal(date: $0, count: dailyTotals[$0] ?? 0) }

        var modelRows: [(String, Int)] = []
        modelRows.reserveCapacity(modelTotals.count)
        for (key, total) in modelTotals {
            let providerName = providerNames[key.provider] ?? key.provider
            let label = providerName + " · " + key.model
            modelRows.append((label, total))
        }
        modelRows.sort {
            if $0.1 != $1.1 { return $0.1 > $1.1 }
            return $0.0 < $1.0
        }
        let byModel = modelRows

        var projectRows: [(String, Int, String)] = []
        projectRows.reserveCapacity(projectTotals.count)
        for (projectID, value) in projectTotals {
            projectRows.append((value.label, value.total, projectID))
        }
        projectRows.sort {
            if $0.1 != $1.1 { return $0.1 > $1.1 }
            return $0.2 < $1.2
        }
        let byProject = projectRows.map { ($0.0, $0.1) }
        return UsageBreakdown(timeline: timeline, byModel: byModel, byProject: byProject)
    }

    static func distributionRows(
        _ values: [(String, Int)],
        limit: Int = 6,
        remainderLabel: String
    ) -> [(String, Int)] {
        guard limit > 0, values.count > limit else { return values }
        let visibleCount = limit - 1
        let visible = Array(values.prefix(visibleCount))
        let remainderTotal = values.dropFirst(visibleCount).reduce(0) { $0 + $1.1 }
        return visible + [(remainderLabel, remainderTotal)]
    }

    private func providerLabel(_ provider: String) -> String {
        if provider.hasPrefix("api:"),
           let label = model.localApiSettings?.profile(providerId: provider)?.label,
           !label.isEmpty {
            return label
        }
        switch provider {
        case "codex": return "Codex"
        case "api": return "API"
        default:
            guard provider.hasPrefix("api:") else { return provider }
            let profileId = String(provider.dropFirst(4))
            return profileId == "legacy-api" ? "兼容 API" : profileId
        }
    }

    var body: some View {
        let threads = model.threads
        let today = Calendar.current.startOfDay(for: Date())
        let cutoff = Calendar.current.date(byAdding: .day, value: -(days - 1), to: today) ?? today
        let projectLabels = Dictionary(
            model.semanticProjects.map { ($0.projectId, $0.displayName) },
            uniquingKeysWith: { _, latest in latest }
        )
        let repositoryLabels = Dictionary(
            model.projects.map { ($0.repoId, $0.label) },
            uniquingKeysWith: { _, latest in latest }
        )
        let projectOptions = Self.projectOptions(from: model.semanticProjects, threads: threads)
        let usageSnapshot = Self.makeUsageSnapshot(
            from: threads, projectLabels: projectLabels, repositoryLabels: repositoryLabels,
            since: cutoff, projectFilter: selectedProjectId, providerId: selectedProviderId
        )
        let usageEntries = usageSnapshot.entries
        let unreportedEntries = usageSnapshot.unreportedEntries
        let unreportedMessages = unreportedEntries.count
        let inputTotal = usageSnapshot.inputTotal
        let outputTotal = usageSnapshot.outputTotal
        let total = usageSnapshot.total
        let partiallyReported = usageSnapshot.partiallyReported
        let providerNames = Dictionary(
            usageSnapshot.providerIds.map { ($0, providerLabel($0)) },
            uniquingKeysWith: { _, latest in latest }
        )
        let breakdown = Self.makeUsageBreakdown(
            from: usageEntries, days: days, today: today, providerNames: providerNames
        )
        let timeline = breakdown.timeline
        let byModel = breakdown.byModel
        let byProject = breakdown.byProject
        ScrollViewReader { proxy in
            ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(spacing: 8) {
                    Text("统计筛选")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(theme.ink.tertiary.color)
                    Spacer()
                    Menu {
                        Button {
                            selectedProviderId = ""
                        } label: {
                            if selectedProviderId.isEmpty {
                                Label("全部服务", systemImage: "checkmark")
                            } else {
                                Text("全部服务")
                            }
                        }
                        ForEach(usageSnapshot.providerIds, id: \.self) { provider in
                            Button {
                                selectedProviderId = provider
                            } label: {
                                if selectedProviderId == provider {
                                    Label(providerLabel(provider), systemImage: "checkmark")
                                } else {
                                    Text(providerLabel(provider))
                                }
                            }
                        }
                    } label: {
                        ForgeMenuTriggerLabel(
                            title: selectedProviderId.isEmpty ? "全部服务" : providerLabel(selectedProviderId),
                            systemImage: "server.rack"
                        )
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .frame(maxWidth: 160)
                    .accessibilityIdentifier("agent.usage.provider-filter")

                    Menu {
                        Button {
                            selectedProjectId = ""
                        } label: {
                            if selectedProjectId.isEmpty {
                                Label("全部项目", systemImage: "checkmark")
                            } else {
                                Text("全部项目")
                            }
                        }
                        Button {
                            selectedProjectId = Self.unassignedProjectFilter
                        } label: {
                            if selectedProjectId == Self.unassignedProjectFilter {
                                Label("未绑定项目", systemImage: "checkmark")
                            } else {
                                Text("未绑定项目")
                            }
                        }
                        ForEach(projectOptions) { project in
                            Button {
                                selectedProjectId = project.id
                            } label: {
                                if selectedProjectId == project.id {
                                    Label(project.label, systemImage: "checkmark")
                                } else {
                                    Text(project.label)
                                }
                            }
                        }
                    } label: {
                        let selectedProjectTitle =
                            selectedProjectId.isEmpty ? "全部项目" :
                            (selectedProjectId == Self.unassignedProjectFilter ? "未绑定项目" :
                             (projectOptions.first(where: { $0.id == selectedProjectId })?.label ?? "项目"))
                        ForgeMenuTriggerLabel(title: selectedProjectTitle, systemImage: "folder")
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .frame(maxWidth: 200)
                    .accessibilityIdentifier("agent.usage.project-filter")

                    if showRangeFilter {
                        ForgeSegmentedControl(
                            options: [7, 30, 90],
                            selection: $days,
                            title: { "\($0) 天" }
                        )
                        .accessibilityIdentifier("agent.usage.range-filter")
                    }
                }

                LazyVGrid(
                    columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: 4),
                    spacing: 12
                ) {
                    metric("agent.usage.total", "已记录 Token", total.formatted(), dotColor: theme.semantic.accent.color)
                    metric("agent.usage.input", "输入 Token", inputTotal.formatted(), dotColor: theme.semantic.running.color)
                    metric("agent.usage.output", "输出 Token", outputTotal.formatted(), dotColor: theme.semantic.delivered.color)
                    metric(
                        "agent.usage.recorded", "已记录消息", usageEntries.count.formatted(),
                        caption: Self.usageCoverageCaption(
                            unreportedMessages: unreportedMessages,
                            partiallyReportedMessages: partiallyReported
                        ),
                        dotColor: theme.ink.tertiary.color
                    )
                }

                ForgeSurfaceCard(padding: 18) {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Text("每日用量")
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(theme.ink.primary.color)
                            Spacer()
                            Text("最近 \(days) 天")
                                .font(.system(size: 11))
                                .foregroundStyle(theme.ink.tertiary.color)
                        }
                        let maximum = max(1, timeline.map(\.count).max() ?? 0)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(alignment: .bottom, spacing: 5) {
                                ForEach(timeline) { day in
                                    VStack(spacing: 5) {
                                        RoundedRectangle(cornerRadius: 3, style: .continuous)
                                            .fill(
                                                day.count == 0
                                                    ? theme.surfaces.controlSecondary.color
                                                    : theme.semantic.accent.color.opacity(0.78)
                                            )
                                            .frame(width: 16, height: max(5, 104 * CGFloat(day.count) / CGFloat(maximum)))
                                            .frame(height: 104, alignment: .bottom)
                                        Text(Calendar.current.component(.day, from: day.date) == 1
                                             ? day.date.formatted(.dateTime.month(.abbreviated))
                                             : day.date.formatted(.dateTime.day()))
                                            .font(.system(size: 9.5, design: .rounded))
                                            .foregroundStyle(theme.ink.tertiary.color)
                                            .frame(width: 20)
                                    }
                                    .accessibilityElement(children: .ignore)
                                    .accessibilityLabel("\(day.date.formatted(date: .complete, time: .omitted))，\(day.count.formatted()) Token")
                                    .help("\(day.date.formatted(date: .abbreviated, time: .omitted)) · \(day.count.formatted()) tokens")
                                }
                            }
                            .padding(.vertical, 3)
                        }
                        if total == 0 {
                            Text(selectedProviderId.isEmpty ? "暂无用量数据" : "当前服务没有已记录 Token")
                                .font(.system(size: 11.5))
                                .foregroundStyle(theme.ink.secondary.color)
                        }
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("agent.usage.daily-chart")

                HStack(alignment: .top, spacing: 14) {
                    distribution(
                        "agent.usage.model-distribution", title: "模型用量",
                        values: byModel, remainderLabel: "其他模型"
                    )
                    distribution(
                        "agent.usage.project-distribution", title: "项目用量",
                        values: byProject, remainderLabel: "其他项目"
                    )
                }

                ForgeSurfaceCard(padding: 18) {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        HStack {
                            Text("最近用量")
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(theme.ink.primary.color)
                            Spacer()
                            Text("\(usageEntries.count) 条")
                                .font(.system(size: 10.5).monospacedDigit())
                                .foregroundStyle(theme.ink.tertiary.color)
                        }
                        .padding(.bottom, 10)

                        if usageEntries.isEmpty {
                            Text("暂无用量记录")
                                .font(.system(size: 12))
                                .foregroundStyle(theme.ink.secondary.color)
                                .padding(.vertical, 6)
                        } else {
                            ForEach(Array(usageEntries.enumerated()), id: \.element.id) { index, item in
                                HStack(spacing: 10) {
                                    Text(item.date.formatted(.dateTime.month().day().hour().minute()))
                                        .foregroundStyle(theme.ink.secondary.color)
                                        .frame(width: 105, alignment: .leading)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(item.model)
                                            .foregroundStyle(theme.ink.primary.color)
                                            .lineLimit(1)
                                        Text(providerLabel(item.provider))
                                            .font(.system(size: 10))
                                            .foregroundStyle(theme.ink.tertiary.color)
                                            .lineLimit(1)
                                    }
                                    .frame(minWidth: 0, alignment: .leading)
                                    .accessibilityElement(children: .combine)
                                    Spacer()
                                    Text(item.project)
                                        .lineLimit(1)
                                        .foregroundStyle(theme.ink.secondary.color)
                                    Text(item.usage.totalTokens.formatted())
                                        .font(.system(size: 11.5, weight: .medium).monospacedDigit())
                                        .foregroundStyle(theme.ink.primary.color)
                                        .frame(width: 90, alignment: .trailing)
                                    if !item.usage.complete {
                                        Image(systemName: "exclamationmark.circle")
                                            .foregroundStyle(theme.semantic.decision.color)
                                            .help("用量仅覆盖 \(item.usage.reportedRounds)/\(item.usage.totalRounds) 次模型请求")
                                            .accessibilityLabel("用量数据不完整")
                                    }
                                    Button {
                                        selectedEntryID = item.id
                                        model.selectThread(item.threadId, messageId: item.messageId)
                                    } label: {
                                        Label("来源会话", systemImage: "arrow.up.right")
                                            .font(.system(size: 10.5, weight: .medium))
                                            .foregroundStyle(theme.semantic.accent.color)
                                    }
                                    .buttonStyle(.plain)
                                    .help(item.threadTitle)
                                    .accessibilityLabel("打开来源会话：\(item.threadTitle)")
                                    .accessibilityHint("跳转到产生这笔用量的回复")
                                    .accessibilityIdentifier("agent.usage.entry.\(item.id).source-thread")
                                }
                                .font(.system(size: 11.5))
                                .padding(.vertical, 9)
                                .accessibilityElement(children: .contain)
                                .accessibilityIdentifier("agent.usage.entry.\(item.id)")
                                .id(item.id)
                                if index < usageEntries.count - 1 {
                                    Rectangle()
                                        .fill(theme.strokes.hairline.color)
                                        .frame(height: 0.5)
                                }
                            }
                        }
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("agent.usage.recent-records")

                if !unreportedEntries.isEmpty {
                    ForgeSurfaceCard(padding: 18) {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            HStack {
                                Text("缺少用量回执")
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(theme.ink.primary.color)
                                Spacer()
                                Text("\(unreportedEntries.count) 条")
                                    .font(.system(size: 10.5).monospacedDigit())
                                    .foregroundStyle(theme.ink.tertiary.color)
                            }
                            Text("这些回复没有可用的 Token 回执，因此未计入上方统计。")
                                .font(.system(size: 11))
                                .foregroundStyle(theme.ink.secondary.color)
                                .padding(.top, 3)
                                .padding(.bottom, 10)

                            ForEach(Array(unreportedEntries.enumerated()), id: \.element.id) { index, item in
                                HStack(spacing: 10) {
                                    Text(item.date.formatted(.dateTime.month().day().hour().minute()))
                                        .foregroundStyle(theme.ink.secondary.color)
                                        .frame(width: 105, alignment: .leading)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(item.model)
                                            .foregroundStyle(theme.ink.primary.color)
                                            .lineLimit(1)
                                        Text(providerLabel(item.provider))
                                            .font(.system(size: 10))
                                            .foregroundStyle(theme.ink.tertiary.color)
                                            .lineLimit(1)
                                    }
                                    .frame(minWidth: 0, alignment: .leading)
                                    Spacer(minLength: 8)
                                    if item.incomplete {
                                        Text("中断")
                                            .font(.system(size: 10, weight: .medium))
                                            .foregroundStyle(theme.semantic.decision.color)
                                    }
                                    Text(item.threadTitle)
                                        .lineLimit(1)
                                        .foregroundStyle(theme.ink.secondary.color)
                                        .frame(maxWidth: 160, alignment: .leading)
                                    Button {
                                        selectedEntryID = item.id
                                        model.selectThread(item.threadId, messageId: item.messageId)
                                    } label: {
                                        Label("定位回复", systemImage: "arrow.up.right")
                                            .font(.system(size: 10.5, weight: .medium))
                                            .foregroundStyle(theme.semantic.accent.color)
                                    }
                                    .buttonStyle(.plain)
                                    .help(item.threadTitle)
                                    .accessibilityLabel("定位缺少用量回执的回复：\(item.threadTitle)")
                                    .accessibilityHint("跳转到未收到 Token 用量回执的回复")
                                    .accessibilityIdentifier("agent.usage.unreported.entry.\(item.id).source-thread")
                                }
                                .font(.system(size: 11.5))
                                .padding(.vertical, 9)
                                .accessibilityElement(children: .contain)
                                .accessibilityIdentifier("agent.usage.unreported.entry.\(item.id)")
                                .id(item.id)
                                if index < unreportedEntries.count - 1 {
                                    Rectangle()
                                        .fill(theme.strokes.hairline.color)
                                        .frame(height: 0.5)
                                }
                            }
                        }
                    }
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("agent.usage.unreported-records")
                }
            }
            .padding(22)
            .frame(maxWidth: 980, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
            }
            .background(theme.surfaces.canvasRecessed.color)
            .onAppear {
                guard let target = selectedEntryID else { return }
                proxy.scrollTo(target, anchor: .center)
                selectedEntryID = nil
            }
            .accessibilityIdentifier("agent.usage.dashboard")
        }
    }

    private func metric(
        _ identifier: String,
        _ label: String,
        _ value: String,
        caption: String? = nil,
        dotColor: Color
    ) -> some View {
        ForgeSurfaceCard(padding: 14) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 6, height: 6)
                    Text(label)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(theme.ink.secondary.color)
                }
                Text(value)
                    .font(.system(size: 22, weight: .semibold, design: .rounded))
                    .foregroundStyle(theme.ink.primary.color)
                    .monospacedDigit()
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                if let caption {
                    Text(caption)
                        .font(.system(size: 10))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(identifier)
    }

    private func distribution(
        _ identifier: String,
        title: String,
        values: [(String, Int)],
        remainderLabel: String
    ) -> some View {
        let displayedValues = Self.distributionRows(values, remainderLabel: remainderLabel)
        let maximum = max(1, displayedValues.map(\.1).max() ?? 0)
        return ForgeSurfaceCard(padding: 18) {
            VStack(alignment: .leading, spacing: 12) {
                Text(title)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(theme.ink.primary.color)
                if values.isEmpty {
                    Text("暂无数据")
                        .font(.system(size: 12))
                        .foregroundStyle(theme.ink.secondary.color)
                }
                ForEach(Array(displayedValues.enumerated()), id: \.offset) { _, value in
                    VStack(alignment: .leading, spacing: 5) {
                        HStack {
                            Text(value.0)
                                .foregroundStyle(theme.ink.primary.color)
                                .lineLimit(1)
                            Spacer()
                            Text(value.1.formatted())
                                .foregroundStyle(theme.ink.secondary.color)
                                .monospacedDigit()
                        }
                        .font(.system(size: 11.5))
                        GeometryReader { geometry in
                            Capsule().fill(theme.surfaces.controlSecondary.color)
                                .overlay(alignment: .leading) {
                                    Capsule().fill(theme.semantic.accent.color.opacity(0.74))
                                        .frame(width: geometry.size.width * CGFloat(value.1) /
                                               CGFloat(maximum))
                                }
                        }
                        .frame(height: 5.5)
                        .accessibilityHidden(true)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .topLeading)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(identifier)
    }
}
