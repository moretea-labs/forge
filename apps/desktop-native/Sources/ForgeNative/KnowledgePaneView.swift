import SwiftUI
import AppKit

struct KnowledgePane: View {
    @ObservedObject var model: NativeWorkspace
    @Environment(\.forgeTheme) private var theme
    @State private var selectedMemoryId: String?
    @State private var authoringTarget: KnowledgeAuthoringTarget?
    @State private var feedbackMemoryId: String?
    @State private var copiedMemoryId: String?
    @State private var hoveredMemoryId: String?

    var body: some View {
        VStack(alignment:.leading,spacing:0) {
            VStack(alignment:.leading,spacing:11) {
                HStack(spacing:8) {
                    HStack(spacing:7) {
                        Image(systemName:"magnifyingglass")
                            .font(.system(size:10.5))
                            .foregroundStyle(theme.ink.tertiary.color)
                        TextField("搜索经验、概念、技术决策…",text:$model.knowledgeQuery)
                            .textFieldStyle(.plain)
                            .font(.system(size:12))
                            .foregroundStyle(theme.ink.primary.color)
                            .onSubmit { runSearch() }
                            .accessibilityIdentifier("knowledge.query")
                        if !model.knowledgeQuery.isEmpty {
                            Button {
                                model.knowledgeQuery=""
                                runSearch()
                            } label: {
                                Image(systemName:"xmark.circle.fill")
                                    .font(.system(size:10))
                                    .foregroundStyle(theme.ink.tertiary.color)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("清除记忆搜索")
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

                    if let result=model.knowledgeResult {
                        Text("\(result.items.count) 条结果")
                            .font(.system(size:10.5,weight:.medium).monospacedDigit())
                            .foregroundStyle(theme.ink.tertiary.color)
                    }

                    Button { runSearch() } label: {
                        if model.knowledgeLoading {
                            ProgressView()
                                .controlSize(.small)
                                .frame(width:30,height:30)
                                .forgeChromeSurface(cornerRadius:7)
                        } else {
                            Image(systemName:"arrow.right")
                                .font(.system(size:10.5,weight:.semibold))
                                .foregroundStyle(theme.ink.secondary.color)
                                .frame(width:30,height:30)
                                .forgeChromeSurface(cornerRadius:7)
                        }
                    }
                    .buttonStyle(.plain)
                    .help("检索")
                    .disabled(model.knowledgeLoading || model.repoId == nil)
                    .accessibilityLabel("检索记忆")
                    .accessibilityIdentifier("knowledge.search")

                    Button {
                        openAuthoring()
                    } label: {
                        Label("新增记忆", systemImage: "plus")
                    }
                    .buttonStyle(.forgeSecondary)
                    .disabled(model.repoId == nil || model.checkoutId == nil)
                    .accessibilityIdentifier("knowledge.add")
                }
            }
            .padding(.horizontal,22).padding(.top,16).padding(.bottom,14)

            Rectangle()
                .fill(theme.strokes.hairline.color)
                .frame(height:0.5)

            if model.repoId == nil {
                knowledgeEmpty(
                    symbol: "folder.badge.questionmark",
                    title: "尚未选择项目",
                    message: "先在左侧选择已注册的 Forge 项目，以限定知识检索范围。"
                )
            } else if model.knowledgeLoading && model.knowledgeResult == nil {
                VStack(spacing:10) {
                    ProgressView().controlSize(.small)
                    Text("正在读取记忆…")
                        .font(.system(size:11.5))
                        .foregroundStyle(theme.ink.secondary.color)
                }
                .frame(maxWidth:.infinity,maxHeight:.infinity)
            } else if let result=model.knowledgeResult,result.items.isEmpty {
                knowledgeEmpty(
                    symbol: model.knowledgeQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? "books.vertical"
                        : "magnifyingglass",
                    title: model.knowledgeQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? "当前项目还没有记录记忆"
                        : "没有匹配的记忆",
                    message: model.knowledgeQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? "可将关键架构决策、排错结论或协作约束沉淀为记忆，后续任务会自动召回。"
                        : "换一个更具体的概念或技术决策再试，或清空关键词查看全部记忆。",
                    showAddAction: model.checkoutId != nil
                )
            } else if model.knowledgeResult == nil {
                knowledgeEmpty(
                    symbol: "books.vertical",
                    title: "开始检索知识记忆",
                    message: "输入问题、概念或架构决策关键词，快速召回项目历史经验。"
                )
            } else {
                GeometryReader { geometry in
                    let listWidth=min(max(280,geometry.size.width * 0.35),370)
                    HStack(spacing:0) {
                        knowledgeList
                            .frame(width:listWidth)
                        Rectangle()
                            .fill(theme.strokes.hairline.color)
                            .frame(width:0.5)
                        knowledgeDetail
                            .frame(maxWidth:.infinity,maxHeight:.infinity)
                    }
                }
            }

            Rectangle()
                .fill(theme.strokes.hairline.color)
                .frame(height:0.5)
            knowledgeStatusBar
        }
        .background(theme.surfaces.canvasRecessed.color)
        .sheet(item: $authoringTarget) { target in
            KnowledgeAuthoringSheet(target: target) {
                guard model.repoId == target.repoId, model.checkoutId == target.checkoutId else { return }
                model.knowledgeQuery = ""
                runSearch()
            }
        }
        .onChange(of:model.knowledgeResult?.items.map(\.memory.id) ?? []) { ids in
            if let selectedMemoryId,!ids.contains(selectedMemoryId) {
                self.selectedMemoryId=nil
            }
        }
    }

    private func openAuthoring() {
        guard let repoId = model.repoId, let checkoutId = model.checkoutId else { return }
        authoringTarget = KnowledgeAuthoringTarget(
            repoId: repoId, checkoutId: checkoutId,
            projectLabel: model.project?.label ?? repoId
        )
    }

    private var knowledgeItems:[KnowledgeItemDetail] {
        model.knowledgeResult?.items ?? []
    }

    private var memories:[KnowledgeMemoryDetail] {
        knowledgeItems.map(\.memory)
    }

    private var selectedItem:KnowledgeItemDetail? {
        if let selectedMemoryId,
           let exact=knowledgeItems.first(where:{$0.memory.id == selectedMemoryId}) {
            return exact
        }
        return knowledgeItems.first
    }

    private var selectedMemory:KnowledgeMemoryDetail? {
        selectedItem?.memory
    }

    private var selectedMemoryIsStale:Bool {
        (selectedItem?.recentUsage?.staleCount ?? 0) > 0
    }

    private var knowledgeList: some View {
        ScrollView {
            LazyVStack(alignment:.leading,spacing:6) {
                ForEach(knowledgeItems,id:\.memory.id) { item in
                    let memory=item.memory
                    let selected=selectedMemory?.id == memory.id
                    let hovered=hoveredMemoryId == memory.id
                    Button {
                        selectedMemoryId=memory.id
                    } label: {
                        VStack(alignment:.leading,spacing:6) {
                            HStack(spacing:6) {
                                Text(scopeLabel(memory.scope.kind))
                                    .font(.system(size:9.5,weight:.semibold))
                                    .foregroundStyle(selected ? theme.semantic.accent.color : theme.ink.secondary.color)
                                    .padding(.horizontal,6)
                                    .padding(.vertical,2)
                                    .background(
                                        selected ? theme.semantic.accentSoft.color : theme.surfaces.controlSecondary.color,
                                        in:Capsule()
                                    )
                                if let concept=memory.concepts.first,!concept.isEmpty {
                                    Text(concept)
                                        .font(.system(size:9.5,weight:.medium))
                                        .foregroundStyle(theme.ink.secondary.color)
                                        .lineLimit(1)
                                }
                                Spacer()
                                if (item.recentUsage?.staleCount ?? 0) > 0 {
                                    Text("过时")
                                        .font(.system(size:9,weight:.medium))
                                        .foregroundStyle(theme.semantic.decision.color)
                                }
                                if selected {
                                    Image(systemName:"chevron.right")
                                        .font(.system(size:8.5,weight:.semibold))
                                        .foregroundStyle(theme.semantic.accent.color)
                                }
                            }
                            Text(memory.canonicalText)
                                .font(.system(size:11.5,weight:selected ? .medium : .regular))
                                .foregroundStyle(theme.ink.primary.color)
                                .lineLimit(3)
                                .lineSpacing(2)
                                .multilineTextAlignment(.leading)
                            if let source=memory.provenance?.sourceKind,!source.isEmpty {
                                Text(source)
                                    .font(.system(size:9.5))
                                    .foregroundStyle(theme.ink.tertiary.color)
                            }
                        }
                        .padding(.horizontal,12).padding(.vertical,10)
                        .frame(maxWidth:.infinity,alignment:.leading)
                        .background(
                            selected
                                ? theme.surfaces.card.color
                                : (hovered ? theme.surfaces.sidebarHover.color : .clear),
                            in:RoundedRectangle(cornerRadius:theme.radii.control,style:.continuous)
                        )
                        .overlay {
                            if selected {
                                RoundedRectangle(cornerRadius:theme.radii.control,style:.continuous)
                                    .strokeBorder(theme.semantic.accent.color.opacity(0.24),lineWidth:0.85)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .onHover { isHovering in
                        hoveredMemoryId = isHovering ? memory.id : (hoveredMemoryId == memory.id ? nil : hoveredMemoryId)
                    }
                    .accessibilityIdentifier("knowledge.result.\(memory.id)")
                }
            }
            .padding(10)
        }
        .scrollIndicators(.automatic)
    }

    @ViewBuilder
    private var knowledgeDetail: some View {
        if let memory=selectedMemory {
            ScrollView {
                ForgeSurfaceCard(padding: 20) {
                    VStack(alignment:.leading,spacing:16) {
                        VStack(alignment:.leading,spacing:8) {
                            HStack(spacing:7) {
                                Text(scopeLabel(memory.scope.kind))
                                    .font(.system(size:10,weight:.semibold))
                                    .foregroundStyle(theme.semantic.accent.color)
                                    .padding(.horizontal,8)
                                    .padding(.vertical,2.5)
                                    .background(theme.semantic.accentSoft.color,in:Capsule())
                                if let source=memory.provenance?.sourceKind,!source.isEmpty {
                                    Text(source)
                                        .font(.system(size:10))
                                        .foregroundStyle(theme.ink.tertiary.color)
                                }
                                Spacer()
                                Text("r\(memory.revision)")
                                    .font(.system(size:10,design:.monospaced))
                                    .foregroundStyle(theme.ink.tertiary.color)
                            }
                            Text(memory.canonicalText)
                                .font(.system(size:14,weight:.medium))
                                .foregroundStyle(theme.ink.primary.color)
                                .lineSpacing(5)
                                .textSelection(.enabled)
                        }

                        HStack(spacing:8) {
                            Button {
                                model.useKnowledgeInCurrentConversation(memory)
                            } label: {
                                Label("加入当前草稿",systemImage:"text.badge.plus")
                            }
                            .buttonStyle(.forgePrimary)
                            .disabled(model.busy || model.thread == nil)
                            .help("加入当前会话草稿，可编辑后再发送；不会自动发送")
                            .accessibilityIdentifier("knowledge.use.\(memory.id)")

                            Button {
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(memory.canonicalText,forType:.string)
                                copiedMemoryId = memory.id
                                Task {
                                    try? await Task.sleep(for: .seconds(1.5))
                                    if copiedMemoryId == memory.id { copiedMemoryId = nil }
                                }
                            } label: {
                                Label(
                                    copiedMemoryId == memory.id ? "已复制" : "复制",
                                    systemImage: copiedMemoryId == memory.id ? "checkmark" : "doc.on.doc"
                                )
                            }
                            .buttonStyle(.forgeSecondary)
                            .accessibilityIdentifier("knowledge.copy.\(memory.id)")

                            if let item=selectedItem {
                                Button {
                                    feedbackMemoryId=memory.id
                                    Task {
                                        _ = await model.markKnowledgeStale(item)
                                        feedbackMemoryId=nil
                                    }
                                } label: {
                                    if feedbackMemoryId == memory.id {
                                        ProgressView().controlSize(.small)
                                    } else {
                                        Label(
                                            selectedMemoryIsStale ? "已标记过时" : "标记过时",
                                            systemImage:selectedMemoryIsStale
                                                ? "clock.badge.checkmark" : "clock.arrow.circlepath"
                                        )
                                    }
                                }
                                .buttonStyle(.forgeText)
                                .disabled(selectedMemoryIsStale || feedbackMemoryId != nil)
                                .help("记录为过时反馈，降低后续自动召回优先级；保留历史记录")
                                .accessibilityIdentifier("knowledge.stale.\(memory.id)")
                            }
                        }

                        if !memory.concepts.isEmpty {
                            knowledgeDetailSection("相关概念") {
                                ScrollView(.horizontal) {
                                    HStack(spacing:6) {
                                        ForEach(memory.concepts,id:\.self) { concept in
                                            Button(concept) {
                                                model.knowledgeQuery=concept
                                                selectedMemoryId=nil
                                                runSearch()
                                            }
                                            .buttonStyle(.plain)
                                            .font(.system(size:10.5,weight:.medium))
                                            .foregroundStyle(theme.ink.secondary.color)
                                            .padding(.horizontal,9).frame(height:24)
                                            .background(theme.surfaces.controlSecondary.color,in:Capsule())
                                            .overlay {
                                                Capsule().strokeBorder(theme.strokes.hairline.color,lineWidth:0.6)
                                            }
                                            .help("检索 \(concept)")
                                        }
                                    }
                                }
                                .scrollIndicators(.hidden)
                            }
                        }

                        if !memory.facets.isEmpty {
                            knowledgeDetailSection("适用侧面") {
                                Text(memory.facets.joined(separator:" · "))
                                    .font(.system(size:11.5))
                                    .foregroundStyle(theme.ink.secondary.color)
                                    .textSelection(.enabled)
                            }
                        }

                        DisclosureGroup("来源与元数据") {
                            VStack(alignment:.leading,spacing:7) {
                                knowledgeMetadata("Scope","\(memory.scope.kind) / \(memory.scope.id)")
                                if let source=memory.provenance?.sourceKind,!source.isEmpty {
                                    knowledgeMetadata("Source",source)
                                }
                                if let recorded=memory.provenance?.recordedAt,!recorded.isEmpty {
                                    knowledgeMetadata("Recorded",recorded)
                                }
                                knowledgeMetadata("Confidence",String(format:"%.2f",memory.confidence))
                                knowledgeMetadata("Revision","r\(memory.revision)")
                                knowledgeMetadata("Memory ID",memory.id)
                            }
                            .padding(.top,9)
                        }
                        .font(.system(size:10.5,weight:.medium))
                        .foregroundStyle(theme.ink.secondary.color)
                        .padding(.top,2)
                    }
                }
                .frame(maxWidth:660,alignment:.leading)
                .frame(maxWidth:.infinity,alignment:.leading)
                .padding(.horizontal,22).padding(.vertical,18)
            }
            .scrollIndicators(.automatic)
        } else {
            knowledgeEmpty(
                symbol: "sidebar.left",
                title: "选择记忆查看详情",
                message: "点击左侧任意一条记忆即可查看完整内容、概念标签与元数据。"
            )
        }
    }

    private var knowledgeStatusBar: some View {
        HStack(spacing:7) {
            if let result=model.knowledgeResult {
                Text("检索 \(result.inspected) 条 · 返回 \(result.items.count) 条")
                if result.truncated {
                    Text("· 结果已截断，建议缩小关键词")
                }
                if !result.gaps.isEmpty {
                    Text("· 部分范围不可达")
                        .foregroundStyle(theme.semantic.decision.color)
                        .help(result.gaps.joined(separator:"、"))
                }
            } else {
                Text("Forge Cognitive · 记忆")
            }
            Spacer()
            Text(model.project?.label ?? "未选择项目")
        }
        .font(.system(size:10))
        .foregroundStyle(theme.ink.tertiary.color)
        .padding(.horizontal,18)
        .frame(height:32)
    }

    private func knowledgeDetailSection<Content:View>(
        _ title:String,
        @ViewBuilder content:() -> Content
    ) -> some View {
        VStack(alignment:.leading,spacing:8) {
            Text(title)
                .font(.system(size:10.5,weight:.semibold))
                .foregroundStyle(theme.ink.secondary.color)
            content()
        }
        .padding(.top,12)
        .overlay(alignment:.top) {
            Rectangle().fill(theme.strokes.hairline.color).frame(height:0.6)
        }
    }

    private func knowledgeMetadata(_ key:String,_ value:String) -> some View {
        HStack(alignment:.top,spacing:10) {
            Text(key)
                .frame(width:76,alignment:.leading)
                .foregroundStyle(theme.ink.tertiary.color)
            Text(value)
                .foregroundStyle(theme.ink.secondary.color)
                .textSelection(.enabled)
                .frame(maxWidth:.infinity,alignment:.leading)
        }
        .font(.system(size:10,design:.monospaced))
    }

    private func knowledgeEmpty(
        symbol: String,
        title: String,
        message: String,
        showAddAction: Bool = false
    ) -> some View {
        VStack(spacing:12) {
            ForgeSurfaceCard(padding: 24) {
                VStack(spacing:10) {
                    Image(systemName: symbol)
                        .font(.system(size:22,weight:.light))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .frame(width:44,height:44)
                        .background(theme.surfaces.controlSecondary.color,in:Circle())
                    Text(title)
                        .font(.system(size:13.5,weight:.semibold))
                        .foregroundStyle(theme.ink.primary.color)
                    Text(message)
                        .font(.system(size:11.5))
                        .foregroundStyle(theme.ink.secondary.color)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth:360)
                    if showAddAction {
                        Button {
                            openAuthoring()
                        } label: {
                            Label("新增记忆", systemImage: "plus")
                        }
                        .buttonStyle(.forgeSecondary)
                        .padding(.top,4)
                    }
                }
                .frame(maxWidth:400)
            }
        }
        .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.center)
        .padding(24)
    }

    private func scopeLabel(_ kind:String) -> String {
        switch kind {
        case "project": return "项目"
        case "workspace": return "工作空间"
        case "requirement": return "Requirement"
        case "plan": return "Plan"
        default: return kind
        }
    }

    private func runSearch() {
        selectedMemoryId=nil
        Task { await model.searchKnowledge() }
    }
}

struct KnowledgeAuthoringTarget: Identifiable {
    let id = UUID()
    let repoId: String
    let checkoutId: String
    let projectLabel: String
}

struct KnowledgeAuthoringSheet: View {
    let target: KnowledgeAuthoringTarget
    let onSaved: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var scope = "project"
    @State private var summary = ""
    @State private var concept = "user.guidance"
    @State private var saving = false
    @State private var failure: String?

    private var valid: Bool {
        let text = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let tag = concept.trimmingCharacters(in: .whitespacesAndNewlines)
        return !text.isEmpty && text.unicodeScalars.count <= 2000
            && tag.range(of: "^[a-z][a-z0-9._-]{0,127}$", options: .regularExpression) != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("新增记忆")
                .font(.title2.weight(.semibold))
            Text(target.projectLabel)
                .foregroundStyle(.secondary)
            ForgeSegmentedControl(
                options: ["project", "workspace"],
                selection: $scope,
                title: { $0 == "project" ? "当前项目" : "工作空间 · 跨项目" }
            )
            .accessibilityIdentifier("knowledge.add.scope")

            VStack(alignment: .leading, spacing: 6) {
                Text("主题标记")
                    .font(.subheadline.weight(.medium))
                TextField("例如 engineering.root-cause", text: $concept)
                    .forgeInputSurface(cornerRadius: 8)
                    .accessibilityIdentifier("knowledge.add.concept")
                Text("使用小写英文、数字、点或连字符。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("记忆内容")
                    .font(.subheadline.weight(.medium))
                TextEditor(text: $summary)
                    .font(.body)
                    .frame(minHeight: 150)
                    .padding(6)
                    .background(ForgePalette.softFill,in:RoundedRectangle(cornerRadius:8,style:.continuous))
                    .accessibilityIdentifier("knowledge.add.summary")
                Text("记忆用于相关任务的主动召回，不会覆盖当前指令或授权。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            if let failure {
                Text(failure)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("knowledge.add.failure")
            }

            HStack {
                Spacer()
                Button(failure == nil ? "取消" : "关闭并核对") {
                    dismiss()
                    if failure != nil { onSaved() }
                }
                .buttonStyle(.forgeSecondary)
                .keyboardShortcut(.cancelAction)
                .disabled(saving)
                Button {
                    save()
                } label: {
                    if saving { ProgressView().controlSize(.small) }
                    else { Text("保存") }
                }
                .buttonStyle(.forgePrimary)
                .keyboardShortcut(.defaultAction)
                .disabled(!valid || saving || failure != nil)
                .accessibilityIdentifier("knowledge.add.save")
            }
        }
        .padding(24)
        .frame(width: 530)
        .interactiveDismissDisabled(saving)
    }

    private func save() {
        guard valid, !saving, failure == nil else { return }
        saving = true
        let arguments: [String: Any] = [
            "repoId": target.repoId, "checkoutId": target.checkoutId,
            "requestId": "native-user-knowledge-\(target.id.uuidString)",
            "scope": scope, "summary": summary.trimmingCharacters(in: .whitespacesAndNewlines),
            "concept": concept.trimmingCharacters(in: .whitespacesAndNewlines)
        ]
        Task {
            defer { saving = false }
            do {
                let response = try await ForgeBridge.request("record_user_knowledge", arguments)
                guard let ids = response["storedMemoryIds"] as? [String], !ids.isEmpty else {
                    throw ForgeBridgeError.invalidResponse
                }
                dismiss()
                onSaved()
            } catch {
                failure = "保存未确认：\(error.localizedDescription)。关闭后先刷新记忆列表核对，避免重复写入。"
            }
        }
    }
}
