import SwiftUI
import UniformTypeIdentifiers
import AppKit

struct AgentKnowledgeInspector: View {
    @ObservedObject var model: NativeWorkspace
    var inline: Bool = false
    var isActive: Bool = true
    let dismiss: () -> Void
    @State private var query = ""
    @State private var result: KnowledgeAuditDetail?
    @State private var loading = false
    @State private var error: String?
    @State private var loadToken = UUID()
    @State private var expandedMemoryIds: Set<String> = []
    @State private var resultOrigin: (repoId: String, checkoutId: String?, threadId: String)?
    @State private var loadedScopeKey: String?

    var body: some View {
        Group {
            if isActive {
                activeContent
            } else {
                Color.clear
            }
        }
        .task(id:isActive ? knowledgeScopeKey : nil) {
            guard isActive, loadedScopeKey != knowledgeScopeKey else { return }
            await reload()
        }
    }

    private var activeContent: some View {
        VStack(alignment:.leading,spacing:0) {
            HStack(alignment:.top,spacing:10) {
                VStack(alignment:.leading,spacing:3) {
                    if !inline {
                        Text("项目记忆").font(.system(size:13,weight:.semibold))
                    }
                    Text("选中的记忆可加入草稿，不会自动发送。")
                        .font(.system(size:11)).foregroundStyle(ForgePalette.secondary)
                }
                Spacer(minLength:0)
                if !inline {
                    Button { dismiss() } label: {
                        ForgeGlyph(.close).forgeChromeSurface(cornerRadius:8)
                    }
                    .buttonStyle(.plain)
                    .help("关闭项目记忆")
                    .accessibilityLabel("关闭项目记忆")
                    .accessibilityIdentifier("agent.knowledge-inspector.close")
                }
            }
            .padding(.horizontal,14).padding(.vertical,8)

            HStack(spacing:7) {
                Image(systemName:"magnifyingglass")
                    .font(.system(size:9.5)).foregroundStyle(.tertiary)
                TextField("搜索经验、概念、技术决策",text:$query)
                    .textFieldStyle(.plain)
                    .font(.system(size:11))
                    .onSubmit { Task { await reload() } }
                    .accessibilityIdentifier("agent.knowledge-inspector.search")
                if !query.isEmpty {
                    Button {
                        query=""
                        Task { await reload() }
                    } label: {
                        Image(systemName:"xmark.circle.fill").font(.system(size:9))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("清除记忆搜索")
                }
            }
            .forgeInspectorSearchSurface()
            .padding(.horizontal,14).padding(.vertical,7)

            HStack {
                Text(query.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty ? "当前项目记忆" : "搜索结果")
                    .font(.system(size:9.5,weight:.semibold))
                    .foregroundStyle(ForgePalette.secondary)
                Spacer()
                if let result,!loading {
                    Text("\(result.items.count)")
                        .font(.system(size:9.5,weight:.medium))
                        .foregroundStyle(.tertiary)
                }
            }
            .padding(.horizontal,14).padding(.bottom,5)

            if loading && result == nil {
                ProgressView("正在读取记忆…").controlSize(.small)
                    .frame(maxWidth:.infinity,maxHeight:.infinity)
            } else if let error {
                VStack(alignment:.leading,spacing:7) {
                    Label("记忆暂不可用",systemImage:"exclamationmark.circle")
                        .font(.system(size:11,weight:.medium))
                    Text(error).font(.system(size:10.5)).foregroundStyle(ForgePalette.secondary)
                    Button("重试") { Task { await reload() } }
                        .buttonStyle(.plain).font(.system(size:10.5,weight:.medium))
                }
                .padding(14).frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.topLeading)
            } else if memories.isEmpty {
                ForgeInspectorEmptyState(
                    title:query.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
                        ? "暂无项目记忆" : "没有匹配的记忆",
                    symbol:"books.vertical")
                    .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.topLeading)
            } else {
                ScrollView {
                    LazyVStack(alignment:.leading,spacing:0) {
                        ForEach(memories) { memory in
                            knowledgeRow(memory)
                        }
                    }
                }
                .scrollIndicators(.automatic)
            }

            if result?.truncated == true || (loading && result != nil) {
                HStack(spacing:6) {
                    if result?.truncated == true {
                        Text("仅显示部分结果")
                    }
                    Spacer(minLength:0)
                    if loading { ProgressView().controlSize(.mini) }
                }
                .font(.system(size:10.5)).foregroundStyle(ForgePalette.secondary)
                .padding(.horizontal,14).frame(height:28)
            }
        }
        .frame(width:inline ? nil : 410,height:inline ? nil : 455)
    }

    private var knowledgeScopeKey: String {
        "\(model.repoId ?? "")|\(model.checkoutId ?? "")|\(model.selectedThreadId ?? "")|\(model.projectContextGeneration)"
    }

    private var memories:[KnowledgeMemoryDetail] {
        result?.items.map(\.memory) ?? []
    }

    private func knowledgeRow(_ memory:KnowledgeMemoryDetail) -> some View {
        let expanded = expandedMemoryIds.contains(memory.id)
        let alreadyInDraft = model.draft.contains(memory.canonicalText)
        return VStack(alignment:.leading,spacing:6) {
            HStack(spacing:6) {
                Text(scopeLabel(memory.scope.kind))
                    .font(.system(size:9,weight:.semibold))
                    .foregroundStyle(ForgePalette.secondary)
                if let concept=memory.concepts.first,!concept.isEmpty {
                    Text(concept).font(.system(size:9.5,weight:.medium))
                }
                Spacer()
                Button(alreadyInDraft ? "已在草稿" : "加入草稿") {
                    guard !alreadyInDraft,
                          let origin=resultOrigin,
                          origin.repoId == model.repoId,
                          origin.checkoutId == model.checkoutId,
                          origin.threadId == model.selectedThreadId else { return }
                    model.useKnowledgeInCurrentConversation(memory,expectedThreadId:origin.threadId)
                }
                .buttonStyle(.plain)
                .font(.system(size:10,weight:.semibold))
                .foregroundStyle(alreadyInDraft ? ForgePalette.secondary.opacity(0.55) : ForgePalette.secondary)
                .disabled(alreadyInDraft || model.busy || resultOrigin?.repoId != model.repoId
                          || resultOrigin?.checkoutId != model.checkoutId
                          || resultOrigin?.threadId != model.selectedThreadId)
                .accessibilityIdentifier("agent.knowledge-inspector.use.\(memory.id)")
            }
            Text(memory.canonicalText)
                .font(.system(size:11)).lineSpacing(3)
                .foregroundStyle(ForgePalette.ink)
                .lineLimit(expanded ? nil : 3)
                .fixedSize(horizontal:false,vertical:expanded)
                .textSelection(.enabled)
            if memory.canonicalText.count > 110 {
                Button(expanded ? "收起全文" : "展开全文") {
                    if !expandedMemoryIds.insert(memory.id).inserted {
                        expandedMemoryIds.remove(memory.id)
                    }
                }
                .buttonStyle(.plain)
                .font(.system(size:10.5,weight:.medium))
                .foregroundStyle(ForgePalette.secondary)
                .accessibilityIdentifier("agent.knowledge-inspector.expand.\(memory.id)")
            }
        }
        .padding(.horizontal,14).padding(.vertical,10)
    }

    private func scopeLabel(_ kind:String) -> String {
        switch kind { case "project": return "项目"; case "workspace": return "工作空间"; default: return kind }
    }

    @MainActor
    private func reload() async {
        let token=UUID()
        loadToken=token
        result=nil
        resultOrigin=nil
        let scopeKey=knowledgeScopeKey
        loadedScopeKey=nil
        expandedMemoryIds=[]
        error=nil
        guard let repoId=model.repoId,
              let threadId=model.selectedThreadId else { loading=false; return }
        let checkoutId=model.checkoutId
        let contextGeneration=model.projectContextGeneration
        let searchQuery=query.trimmingCharacters(in:.whitespacesAndNewlines)
        loading=true
        defer { if loadToken == token { loading=false } }
        do {
            let fresh=try await model.readKnowledge(
                repoId:repoId,checkoutId:checkoutId,query:searchQuery
            )
            guard loadToken == token, model.repoId == repoId, model.checkoutId == checkoutId,
                  model.projectContextGeneration == contextGeneration,
                  model.selectedThreadId == threadId,
                  query.trimmingCharacters(in:.whitespacesAndNewlines) == searchQuery,
                  !Task.isCancelled else { return }
            result=fresh
            resultOrigin=(repoId,checkoutId,threadId)
            loadedScopeKey=scopeKey
        } catch {
            guard loadToken == token, model.repoId == repoId, model.checkoutId == checkoutId,
                  model.projectContextGeneration == contextGeneration,
                  model.selectedThreadId == threadId,
                  query.trimmingCharacters(in:.whitespacesAndNewlines) == searchQuery,
                  !Task.isCancelled else { return }
            self.error=error.localizedDescription
        }
    }
}
