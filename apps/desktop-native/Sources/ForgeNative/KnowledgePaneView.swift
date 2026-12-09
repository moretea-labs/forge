import SwiftUI
import AppKit

struct KnowledgePane: View {
    @ObservedObject var model: NativeWorkspace
    @State private var selectedMemoryId: String?
    @State private var authoringTarget: KnowledgeAuthoringTarget?
    @State private var feedbackMemoryId: String?

    var body: some View {
        VStack(alignment:.leading,spacing:0) {
            VStack(alignment:.leading,spacing:11) {
                HStack(spacing:8) {
                    HStack(spacing:7) {
                        Image(systemName:"magnifyingglass")
                            .font(.system(size:10))
                            .foregroundStyle(.tertiary)
                        TextField("搜索经验、概念、技术决策…",text:$model.knowledgeQuery)
                            .textFieldStyle(.plain)
                            .font(.system(size:11.5))
                            .onSubmit { runSearch() }
                            .accessibilityIdentifier("knowledge.query")
                        if !model.knowledgeQuery.isEmpty {
                            Button {
                                model.knowledgeQuery=""
                                runSearch()
                            } label: {
                                Image(systemName:"xmark.circle.fill")
                                    .font(.system(size:9.5))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("清除记忆搜索")
                        }
                    }
                    .padding(.horizontal,10)
                    .frame(height:34)
                    .background(ForgePalette.softFill,
                                in:RoundedRectangle(cornerRadius:9,style:.continuous))

                    if let result=model.knowledgeResult {
                        Text("\(result.items.count) 条结果")
                            .font(.system(size:10.5,weight:.medium))
                            .foregroundStyle(ForgePalette.secondary)
                    }

                    Button { runSearch() } label: {
                        if model.knowledgeLoading {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName:"arrow.right")
                                .font(.system(size:10,weight:.semibold))
                        }
                    }
                    .buttonStyle(.plain)
                    .frame(width:30,height:30)
                    .help("检索")
                    .disabled(model.knowledgeLoading || model.repoId == nil)
                    .accessibilityLabel("检索记忆")
                    .accessibilityIdentifier("knowledge.search")

                    Button {
                        guard let repoId = model.repoId, let checkoutId = model.checkoutId else { return }
                        authoringTarget = KnowledgeAuthoringTarget(
                            repoId: repoId, checkoutId: checkoutId,
                            projectLabel: model.project?.label ?? repoId
                        )
                    } label: {
                        Label("新增记忆", systemImage: "plus")
                    }
                    .buttonStyle(.forgeSecondary)
                    .disabled(model.repoId == nil || model.checkoutId == nil)
                    .accessibilityIdentifier("knowledge.add")
                }
            }
            .padding(.horizontal,22).padding(.top,20).padding(.bottom,14)

            Divider()

            if model.repoId == nil {
                knowledgeEmpty("先选择已注册的 Forge 项目，以限定知识检索范围。")
            } else if model.knowledgeLoading && model.knowledgeResult == nil {
                ProgressView("正在读取记忆…")
                    .controlSize(.small)
                    .frame(maxWidth:.infinity,maxHeight:.infinity)
            } else if let result=model.knowledgeResult,result.items.isEmpty {
                knowledgeEmpty("没有匹配的记忆。换一个更具体的概念或技术决策再试。")
            } else if model.knowledgeResult == nil {
                knowledgeEmpty("输入问题或概念开始检索。")
            } else {
                GeometryReader { geometry in
                    let listWidth=min(max(280,geometry.size.width * 0.34),360)
                    HStack(spacing:0) {
                        knowledgeList
                            .frame(width:listWidth)
                        Divider()
                        knowledgeDetail
                            .frame(maxWidth:.infinity,maxHeight:.infinity)
                    }
                }
            }

            Divider()
            knowledgeStatusBar
        }
        .background(ForgePalette.canvas)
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
            LazyVStack(alignment:.leading,spacing:0) {
                ForEach(knowledgeItems,id:\.memory.id) { item in
                    let memory=item.memory
                    let selected=selectedMemory?.id == memory.id
                    Button {
                        selectedMemoryId=memory.id
                    } label: {
                        VStack(alignment:.leading,spacing:6) {
                            HStack(spacing:6) {
                                Text(scopeLabel(memory.scope.kind))
                                    .font(.system(size:9,weight:.semibold))
                                    .foregroundStyle(ForgePalette.secondary)
                                if let concept=memory.concepts.first,!concept.isEmpty {
                                    Text(concept)
                                        .font(.system(size:9.5,weight:.medium))
                                        .lineLimit(1)
                                }
                                Spacer()
                                if (item.recentUsage?.staleCount ?? 0) > 0 {
                                    Text("过时")
                                        .font(.system(size:9,weight:.medium))
                                        .foregroundStyle(.tertiary)
                                }
                                if selected {
                                    Image(systemName:"chevron.right")
                                        .font(.system(size:8.5,weight:.semibold))
                                        .foregroundStyle(.tertiary)
                                }
                            }
                            Text(memory.canonicalText)
                                .font(.system(size:11.5))
                                .foregroundStyle(ForgePalette.ink)
                                .lineLimit(3)
                                .multilineTextAlignment(.leading)
                            if let source=memory.provenance?.sourceKind,!source.isEmpty {
                                Text(source)
                                    .font(.system(size:9))
                                    .foregroundStyle(.tertiary)
                            }
                        }
                        .padding(.horizontal,14).padding(.vertical,11)
                        .frame(maxWidth:.infinity,alignment:.leading)
                        .contentShape(Rectangle())
                        .background(selected ? ForgePalette.selection.opacity(0.75) : .clear)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("knowledge.result.\(memory.id)")
                }
            }
        }
        .scrollIndicators(.automatic)
    }

    @ViewBuilder
    private var knowledgeDetail: some View {
        if let memory=selectedMemory {
            ScrollView {
                VStack(alignment:.leading,spacing:16) {
                    VStack(alignment:.leading,spacing:6) {
                        HStack(spacing:7) {
                            Text(scopeLabel(memory.scope.kind))
                                .font(.system(size:9.5,weight:.semibold))
                                .foregroundStyle(ForgePalette.secondary)
                            if let source=memory.provenance?.sourceKind,!source.isEmpty {
                                Text(source)
                                    .font(.system(size:9.5))
                                    .foregroundStyle(.tertiary)
                            }
                        }
                        Text(memory.canonicalText)
                            .font(.system(size:14,weight:.medium))
                            .lineSpacing(5)
                            .textSelection(.enabled)
                    }

                    HStack(spacing:9) {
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
                        } label: {
                            Label("复制",systemImage:"doc.on.doc")
                        }
                        .buttonStyle(.forgeText)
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
                                        .font(.system(size:10,weight:.medium))
                                        .padding(.horizontal,8).frame(height:24)
                                        .background(ForgePalette.softFill,in:Capsule())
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
                                .font(.system(size:11))
                                .foregroundStyle(ForgePalette.secondary)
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
                    .foregroundStyle(ForgePalette.secondary)
                    .padding(.top,2)
                }
                .frame(maxWidth:620,alignment:.leading)
                .frame(maxWidth:.infinity,alignment:.leading)
                .padding(.horizontal,24).padding(.vertical,22)
            }
            .scrollIndicators(.automatic)
        } else {
            knowledgeEmpty("选择左侧记忆查看详情。")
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
                        .foregroundStyle(.orange)
                        .help(result.gaps.joined(separator:"、"))
                }
            } else {
                Text("Forge Cognitive · 记忆")
            }
            Spacer()
            Text(model.project?.label ?? "未选择项目")
        }
        .font(.system(size:9.5))
        .foregroundStyle(.tertiary)
        .padding(.horizontal,18)
        .frame(height:33)
    }

    private func knowledgeDetailSection<Content:View>(
        _ title:String,
        @ViewBuilder content:() -> Content
    ) -> some View {
        VStack(alignment:.leading,spacing:8) {
            Text(title)
                .font(.system(size:10.5,weight:.semibold))
                .foregroundStyle(ForgePalette.secondary)
            content()
        }
        .padding(.top,12)
        .overlay(alignment:.top) {
            Rectangle().fill(Color.primary.opacity(0.10)).frame(height:1)
        }
    }

    private func knowledgeMetadata(_ key:String,_ value:String) -> some View {
        HStack(alignment:.top,spacing:10) {
            Text(key)
                .frame(width:72,alignment:.leading)
                .foregroundStyle(.tertiary)
            Text(value)
                .textSelection(.enabled)
                .frame(maxWidth:.infinity,alignment:.leading)
        }
        .font(.system(size:9.5,design:.monospaced))
    }

    private func knowledgeEmpty(_ message:String) -> some View {
        Text(message)
            .font(.system(size:11.5))
            .foregroundStyle(ForgePalette.secondary)
            .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.topLeading)
            .padding(22)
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
