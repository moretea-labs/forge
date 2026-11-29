import SwiftUI
import UniformTypeIdentifiers
import AppKit

struct PlanningAuthoringContext: Identifiable {
    enum Kind { case requirement, plan }
    let id = UUID()
    let kind: Kind
    let requirementId: String?
    let parentPlanId: String?
}

struct AutopilotApprovalContext: Identifiable {
    let repoId: String
    let checkoutId: String
    let requirement: RequirementRecordDetail
    let status: AutopilotStatusDetail?
    var id: String { "\(repoId)|\(checkoutId)|\(requirement.requirementId)|\(requirement.revision)" }
}

struct AgentPlanningInspector: View {
    @ObservedObject var model: NativeWorkspace
    var inline: Bool = false
    var isActive: Bool = true
    let dismiss: () -> Void
    @State private var records: [ForgeRecord] = []
    @State private var loading = false
    @State private var error: String?
    @State private var query = ""
    @State private var loadToken = UUID()
    @State private var loadedScopeKey: String?

    var body: some View {
        Group {
            if isActive {
                activeContent
            } else {
                Color.clear
            }
        }
        .task(id:isActive ? planningScopeKey : nil) {
            guard isActive, loadedScopeKey != planningScopeKey else { return }
            await reload()
        }
    }

    private var activeContent: some View {
        VStack(alignment:.leading,spacing:0) {
            HStack(alignment:.top,spacing:10) {
                VStack(alignment:.leading,spacing:3) {
                    if !inline {
                        Text("规划上下文").font(.system(size:13,weight:.semibold))
                    }
                    Text("关联仅影响当前会话，不会修改需求或计划。")
                        .font(.system(size:11)).foregroundStyle(ForgePalette.secondary)
                }
                Spacer(minLength:0)
                if !inline {
                    Button { dismiss() } label: {
                        ForgeGlyph(.close).forgeChromeSurface(cornerRadius:8)
                    }
                    .buttonStyle(.plain)
                    .help("关闭规划上下文")
                    .accessibilityLabel("关闭规划上下文")
                    .accessibilityIdentifier("agent.planning-inspector.close")
                }
            }
            .padding(.horizontal,14).padding(.vertical,8)
            HStack(alignment:.top,spacing:9) {
                Image(systemName:currentBoundRecord == nil ? "paperclip" : "paperclip.circle.fill")
                    .font(.system(size:10,weight:.medium))
                    .foregroundStyle(ForgePalette.secondary)
                    .frame(width:18,height:18)
                VStack(alignment:.leading,spacing:3) {
                    Text("当前会话")
                        .font(.system(size:9.5,weight:.medium))
                        .foregroundStyle(.tertiary)
                    if let record=currentBoundRecord {
                        Text(record.title)
                            .font(.system(size:11.5,weight:.semibold))
                            .lineLimit(2)
                        Text(currentContextLabel ?? record.recordId)
                            .font(.system(size:9.5,design:.monospaced))
                            .foregroundStyle(ForgePalette.secondary)
                            .lineLimit(1).truncationMode(.middle)
                    } else if let contextLabel=currentContextLabel {
                        Text(contextLabel)
                            .font(.system(size:10.5,weight:.medium,design:.monospaced))
                            .lineLimit(1).truncationMode(.middle)
                    } else {
                        Text("未关联需求或计划")
                            .font(.system(size:10.5,weight:.medium))
                            .foregroundStyle(ForgePalette.secondary)
                    }
                }
                Spacer(minLength:6)
                if currentContextLabel != nil {
                    Button("移除") {
                        model.clearCurrentThreadPlanningContext()
                    }
                    .buttonStyle(.plain)
                    .font(.system(size:10.5,weight:.medium))
                    .disabled(model.busy)
                    .accessibilityIdentifier("agent.planning-inspector.clear")
                }
            }
            .padding(.horizontal,14).padding(.vertical,11)
            .accessibilityIdentifier("agent.planning-inspector.current")

            Color.clear.frame(height:6)

            HStack(spacing:7) {
                Image(systemName:"magnifyingglass")
                    .font(.system(size:9.5)).foregroundStyle(.tertiary)
                TextField("筛选需求和计划",text:$query)
                    .textFieldStyle(.plain)
                    .font(.system(size:11))
                if !query.isEmpty {
                    Button { query = "" } label: {
                        Image(systemName:"xmark.circle.fill").font(.system(size:9))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("清除规划筛选")
                }
            }
            .forgeInspectorSearchSurface()
            .padding(.horizontal,14).padding(.vertical,7)

            HStack {
                Text(query.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty ? "可关联规划" : "筛选结果")
                    .font(.system(size:9.5,weight:.semibold))
                    .foregroundStyle(ForgePalette.secondary)
                Spacer()
                if !loading {
                    Text("\(availableRecords.count)")
                        .font(.system(size:9.5,weight:.medium))
                        .foregroundStyle(.tertiary)
                }
            }
            .padding(.horizontal,14).padding(.bottom,5)

            if loading && records.isEmpty {
                ProgressView("正在读取规划…").controlSize(.small)
                    .frame(maxWidth:.infinity,maxHeight:.infinity)
            } else if let error {
                VStack(alignment:.leading,spacing:7) {
                    Label("规划暂不可用",systemImage:"exclamationmark.circle")
                        .font(.system(size:11,weight:.medium))
                    Text(error).font(.system(size:10.5)).foregroundStyle(ForgePalette.secondary)
                    Button("重试") { Task { await reload() } }
                        .buttonStyle(.plain).font(.system(size:10.5,weight:.medium))
                }
                .padding(14).frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.topLeading)
            } else if availableRecords.isEmpty {
                ForgeInspectorEmptyState(
                    title:query.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
                        ? "没有其他可关联的规划" : "没有匹配的规划",
                    symbol:"list.bullet.rectangle")
                    .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.topLeading)
            } else {
                ScrollView {
                    LazyVStack(alignment:.leading,spacing:0) {
                        ForEach(availableRecords) { record in
                            planningRow(record)
                        }
                    }
                }
                .scrollIndicators(.automatic)
            }

            if loading && !records.isEmpty {
                ProgressView().controlSize(.mini)
                    .frame(maxWidth:.infinity,alignment:.trailing)
                    .padding(10)
            }
        }
        .frame(width:inline ? nil : 390,height:inline ? nil : 455)
    }

    private var planningScopeKey:String {
        "\(model.thread?.projectId ?? "")|\(model.thread?.repoId ?? "")"
    }

    private var currentContextLabel: String? {
        if let planId=model.thread?.planId,!planId.isEmpty { return "计划 · \(String(planId.prefix(18)))" }
        if let requirementId=model.thread?.requirementId,!requirementId.isEmpty {
            return "需求 · \(String(requirementId.prefix(18)))"
        }
        return nil
    }

    private var currentBoundRecord: ForgeRecord? {
        if let planId=model.thread?.planId,!planId.isEmpty {
            return records.first { $0.kind == .plan && $0.recordId == planId }
        }
        if let requirementId=model.thread?.requirementId,!requirementId.isEmpty {
            return records.first { $0.kind == .requirement && $0.recordId == requirementId }
        }
        return nil
    }

    private var availableRecords: [ForgeRecord] {
        prioritizedRecords.filter { record in
            if record.kind == .plan { return record.recordId != model.thread?.planId }
            return !(model.thread?.planId == nil && record.recordId == model.thread?.requirementId)
        }
    }

    private var prioritizedRecords: [ForgeRecord] {
        let needle=query.trimmingCharacters(in:.whitespacesAndNewlines)
        let filtered = records.filter { record in
            needle.isEmpty
                || record.title.localizedCaseInsensitiveContains(needle)
                || record.recordId.localizedCaseInsensitiveContains(needle)
        }
        return filtered.enumerated().sorted { lhs,rhs in
            let lp=priority(lhs.element),rp=priority(rhs.element)
            return lp == rp ? lhs.offset < rhs.offset : lp < rp
        }.map(\.element)
    }

    private func priority(_ record:ForgeRecord) -> Int {
        if record.kind == .plan,record.recordId == model.thread?.planId { return 0 }
        if record.kind == .requirement,record.recordId == model.thread?.requirementId { return 1 }
        if let requirementId=model.thread?.requirementId,record.requirementId == requirementId { return 2 }
        if record.kind == .requirement,record.state == "open" { return 3 }
        if record.kind == .requirement { return 4 }
        return 5 + min(record.depth,4)
    }

    private func planningRow(_ record:ForgeRecord) -> some View {
        let bound = record.kind == .plan
            ? model.thread?.planId == record.recordId
            : (model.thread?.planId == nil && model.thread?.requirementId == record.recordId)
        return Button {
            if record.kind == .plan {
                model.bindCurrentThreadPlanningContext(
                    requirementId:record.requirementId,planId:record.recordId,
                    projectId:model.thread?.projectId,repoId:model.thread?.repoId
                )
            } else {
                model.bindCurrentThreadPlanningContext(
                    requirementId:record.recordId,planId:nil,
                    projectId:model.thread?.projectId,repoId:model.thread?.repoId
                )
            }
        } label: {
            HStack(alignment:.top,spacing:9) {
                Image(systemName:record.kind == .requirement ? "doc.text" : "list.bullet.rectangle")
                    .font(.system(size:10))
                    .foregroundStyle(bound ? ForgePalette.ink : ForgePalette.secondary)
                    .frame(width:18,height:18)
                VStack(alignment:.leading,spacing:3) {
                    Text(record.title)
                        .font(.system(size:11.5,weight:bound ? .semibold : .medium))
                        .foregroundStyle(ForgePalette.ink)
                        .lineLimit(2)
                    HStack(spacing:6) {
                        Text(record.kind == .requirement ? "需求" : "计划")
                        if record.kind == .requirement { Text(record.state) }
                    }
                    .font(.system(size:9.5)).foregroundStyle(.tertiary)
                }
                Spacer(minLength:5)
                if bound {
                    Image(systemName:"checkmark")
                        .font(.system(size:9.5,weight:.semibold))
                        .foregroundStyle(ForgePalette.secondary)
                } else {
                    Text("关联")
                        .font(.system(size:9.5,weight:.semibold))
                        .foregroundStyle(ForgePalette.secondary)
                }
            }
            .padding(.horizontal,14).padding(.vertical,9)
            .contentShape(Rectangle())
            .background(bound ? ForgePalette.selection.opacity(0.65) : .clear)
        }
        .buttonStyle(.plain)
        .disabled(model.busy || loadedScopeKey != planningScopeKey)
        .accessibilityLabel(record.title + "，" + (bound ? "已关联当前会话" : "关联到当前会话"))
        .accessibilityIdentifier("agent.planning-inspector.bind.\(record.recordId)")
    }

    @MainActor
    private func reload() async {
        let token=UUID()
        loadToken=token
        let scopeKey=planningScopeKey
        let projectId=model.thread?.projectId
        let repoId=model.thread?.repoId
        records=[]
        loadedScopeKey=nil
        error=nil
        guard let projectId else {
            loading=false
            return
        }
        loading=true
        defer { if loadToken == token { loading=false } }
        do {
            let fresh=try await model.readPlanningRecords(projectId:projectId,repoId:repoId)
            guard loadToken == token, planningScopeKey == scopeKey, !Task.isCancelled else { return }
            records=fresh
            loadedScopeKey=scopeKey
        } catch {
            guard loadToken == token, planningScopeKey == scopeKey, !Task.isCancelled else { return }
            self.error=error.localizedDescription
        }
    }
}
