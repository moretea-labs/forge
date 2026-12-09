import SwiftUI
import AppKit

struct ZenProjectDirectorySheet: View {
    // Parent workbench owns close and preserved navigation.
    let onClose: () -> Void
    @ObservedObject var model: NativeWorkspace
    let onOpenTasks: (String,String?) -> Void
    let onOpenRequirement: (String,String?,String) async -> String?
    @State private var query = ""
    @State private var editingProjectId: String?
    @State private var creating = false
    @State private var draftName = ""
    @State private var newProjectRepositoryId: String?
    @State private var detailProjectId: String?
    @State private var restoreRepositoryId: String?
    @State private var restoreRequirementId: String?
    @State private var saving = false
    @State private var hoveredProjectId: String?

    init(
        model:NativeWorkspace,
        onClose:@escaping () -> Void = {},
        initialDetailProjectId:String? = nil,
        restoreRepositoryId:String? = nil,
        restoreRequirementId:String? = nil,
        onOpenTasks:@escaping (String,String?) -> Void,
        onOpenRequirement:@escaping (String,String?,String) async -> String?
    ) {
        self.model=model
        self.onClose=onClose
        self.onOpenTasks=onOpenTasks
        self.onOpenRequirement=onOpenRequirement
        _detailProjectId=State(initialValue:initialDetailProjectId)
        _restoreRepositoryId=State(initialValue:restoreRepositoryId)
        _restoreRequirementId=State(initialValue:restoreRequirementId)
    }

    private var availableRepositories: [ForgeProject] {
        NativeWorkspace.availableProjectPlacementRepositories(
            repositories:model.projects,semanticProjects:model.semanticProjects
        )
    }

    private var visibleProjects: [ForgeSemanticProject] {
        let term = query.trimmingCharacters(in:.whitespacesAndNewlines)
        return model.semanticProjects
            .filter { term.isEmpty || $0.displayName.localizedStandardContains(term)
                || $0.projectId.localizedStandardContains(term) }
            .sorted {
                if ($0.status == "archived") != ($1.status == "archived") {
                    return $0.status != "archived"
                }
                return $0.displayName.localizedStandardCompare($1.displayName) == .orderedAscending
            }
    }

    private var editingProject: ForgeSemanticProject? {
        model.semanticProjects.first { $0.projectId == editingProjectId }
    }

    var body: some View {
        GeometryReader { geometry in
            if geometry.size.width >= 920 {
                HStack(spacing:0) {
                    projectDirectory
                        .frame(width:min(400,max(340,geometry.size.width * 0.34)))
                        .frame(maxHeight:.infinity)
                        .background(ForgePalette.softFill)
                        .overlay(alignment:.trailing) {
                            Rectangle().fill(ForgePalette.hairline).frame(width:0.75)
                        }
                        .accessibilityIdentifier("zen.projects.navigator")
                    projectDetailOrEmpty(showsBackButton:false)
                        .frame(maxWidth:.infinity,maxHeight:.infinity)
                        .accessibilityIdentifier("zen.projects.preview")
                }
                .accessibilityIdentifier("zen.projects.split")
            } else {
                if detailProjectId != nil {
                    projectDetailOrEmpty(showsBackButton:true)
                } else {
                    projectDirectory
                }
            }
        }
        .frame(maxWidth:.infinity,maxHeight:.infinity)
        .task {
            await model.refreshSemanticProjects()
            if detailProjectId == nil, let selectedProjectId=model.selectedProjectId {
                detailProjectId=selectedProjectId
            }
        }
        .accessibilityIdentifier("zen.projects.directory")
    }

    @ViewBuilder
    private func projectDetailOrEmpty(showsBackButton:Bool) -> some View {
        if let detailProjectId {
            ZenProjectDetailPane(
                model:model,projectId:detailProjectId,
                restoreRepositoryId:restoreRepositoryId,
                restoreRequirementId:restoreRequirementId,
                onOpenTasks:onOpenTasks,onOpenRequirement:onOpenRequirement,
                showsBackButton:showsBackButton
            ) {
                self.detailProjectId=nil
                self.restoreRepositoryId=nil
                self.restoreRequirementId=nil
            }
            .id(detailProjectId)
        } else {
            VStack(spacing:10) {
                Image(systemName:"sidebar.left")
                    .font(.system(size:24,weight:.light))
                    .foregroundStyle(.tertiary)
                Text("选择项目查看任务与详情")
                    .font(.system(size:13))
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth:.infinity,maxHeight:.infinity)
            .accessibilityIdentifier("zen.projects.preview.empty")
        }
    }

    private var projectDirectory: some View {
        VStack(alignment:.leading,spacing:12) {
            HStack(spacing:10) {
                Text("项目")
                    .font(.system(size:18,weight:.semibold))
                Spacer(minLength:8)
                Button {
                    Task { await model.refreshSemanticProjects() }
                } label: {
                    Image(systemName:"arrow.clockwise")
                        .frame(width:ForgeClientDesign.Icon.hit,height:ForgeClientDesign.Icon.hit)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(model.semanticProjectsLoading || saving)
                .help("刷新项目")
                .accessibilityLabel("刷新项目")
                .accessibilityIdentifier("zen.projects.refresh")
                Button("完成") { onClose() }
                    .buttonStyle(.plain)
                    .keyboardShortcut(.cancelAction)
            }

            HStack(spacing:10) {
                HStack(spacing:7) {
                    Image(systemName:"magnifyingglass")
                        .font(.system(size:11))
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                    TextField("搜索项目",text:$query)
                        .textFieldStyle(.plain)
                        .font(.system(size:12))
                        .accessibilityLabel("搜索项目")
                        .accessibilityIdentifier("zen.projects.search")
                    if !query.isEmpty {
                        Button { query="" } label: {
                            Image(systemName:"xmark.circle.fill")
                                .foregroundStyle(.tertiary)
                        }
                        .buttonStyle(.plain)
                        .help("清除搜索")
                        .accessibilityLabel("清除项目搜索")
                    }
                }
                .padding(.horizontal,10).frame(height:32)
                .background(Color.primary.opacity(0.035),
                            in:RoundedRectangle(cornerRadius:8,style:.continuous))
                Button {
                    editingProjectId = nil
                    creating = true
                    draftName = ""
                    newProjectRepositoryId = nil
                    model.error = nil
                } label: {
                    Label("新建项目",systemImage:"plus")
                        .font(.system(size:11.5,weight:.medium))
                }
                .buttonStyle(.plain)
                .disabled(saving || model.busy)
                .accessibilityIdentifier("zen.projects.create")
            }

            if creating || editingProjectId != nil {
                VStack(alignment:.leading,spacing:ForgeClientDesign.Spacing.row) {
                    Text(creating ? "新建项目" : "重命名项目")
                        .font(ForgeClientDesign.Typography.sectionTitle)
                    ForgeClientFormField(label: "项目名称") {
                        TextField("项目名称",text:$draftName)
                            .forgeInputSurface(cornerRadius:8)
                            .accessibilityLabel("项目名称")
                            .accessibilityIdentifier("zen.projects.name")
                            .onSubmit { save() }
                    }
                    if creating {
                        Menu {
                            Button {
                                newProjectRepositoryId = nil
                            } label: {
                                if newProjectRepositoryId == nil {
                                    Label("仅项目",systemImage:"checkmark")
                                } else {
                                    Text("仅项目")
                                }
                            }
                            ForEach(availableRepositories) { repository in
                                Button {
                                    newProjectRepositoryId = repository.repoId
                                } label: {
                                    if newProjectRepositoryId == repository.repoId {
                                        Label(repository.label,systemImage:"checkmark")
                                    } else {
                                        Text(repository.label)
                                    }
                                }
                            }
                        } label: {
                            let repositoryTitle = newProjectRepositoryId.flatMap { repositoryId in
                                availableRepositories.first(where:{ $0.repoId == repositoryId })?.label
                            } ?? "仅项目"
                            ForgeMenuTriggerLabel(title:repositoryTitle,systemImage:"folder")
                        }
                        .menuStyle(.borderlessButton)
                        .menuIndicator(.hidden)
                        .disabled(model.projectsLoading || model.semanticProjectsLoading
                                  || model.projectsError != nil || model.semanticProjectsError != nil)
                        .accessibilityIdentifier("zen.projects.repository")
                        if model.projectsLoading || model.semanticProjectsLoading {
                            ProgressView("正在读取可关联仓库…").controlSize(.small)
                        } else if let repositoryError=model.projectsError {
                            Text("仓库列表暂不可用：\(repositoryError)")
                                .font(.system(size:11)).foregroundStyle(.secondary)
                        }
                    }
                    HStack {
                        Spacer()
                        Button("取消") {
                            creating = false
                            editingProjectId = nil
                            newProjectRepositoryId = nil
                        }
                        .buttonStyle(.forgeSecondary)
                        Button(saving ? "保存中…" : "保存") { save() }
                            .buttonStyle(.forgePrimary)
                            .disabled(saving || draftName.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
                                      || (creating && newProjectRepositoryId != nil
                                          && (model.projectsLoading || model.semanticProjectsLoading
                                              || model.projectsError != nil || model.semanticProjectsError != nil)))
                            .accessibilityIdentifier("zen.projects.save")
                    }
                }
                .padding(.vertical,8)
            }

            if model.semanticProjectsLoading {
                ProgressView().controlSize(.small)
            }
            if let problem = model.error {
                Text(problem).font(.system(size:12)).foregroundStyle(.orange)
                    .textSelection(.enabled)
            }
            if let problem = model.semanticProjectsError {
                Text("项目列表刷新失败：\(problem)")
                    .font(.system(size:12)).foregroundStyle(.orange)
                    .textSelection(.enabled)
            }

            List {
                ForEach(visibleProjects) { project in
                    let isSelected=model.selectedProjectId == project.projectId
                    let selectedPlacement=isSelected
                        ? model.projectRepositoryId.flatMap { repositoryId in
                            model.projects.first(where:{$0.repoId == repositoryId})?.label
                        }
                        : nil
                    let selectedPlacementShort=selectedPlacement.flatMap { label in
                        label.split(separator:"/").last.map(String.init)
                    } ?? selectedPlacement
                    HStack(spacing:10) {
                        Image(systemName:project.status == "archived" ? "archivebox" :
                              isSelected ? "checkmark.circle.fill" : "folder")
                            .foregroundStyle(isSelected ? Color.accentColor : Color.secondary)
                            .frame(width:19)
                            .accessibilityHidden(true)
                        VStack(alignment:.leading,spacing:3) {
                            Button(project.displayName) {
                                Task { await model.selectSemanticProject(project.projectId) }
                                onClose()
                            }
                            .buttonStyle(.plain)
                            .font(.system(size:13,weight:.medium))
                            .disabled(model.busy || saving || project.status == "archived")
                            .accessibilityIdentifier("zen.projects.open.\(project.projectId)")
                            .accessibilityLabel(isSelected ? "\(project.displayName)，当前项目" : project.displayName)
                            .accessibilityValue(isSelected ? selectedPlacement ?? "项目级" : "")
                            if isSelected {
                                Text("当前 · \(selectedPlacementShort ?? "项目级")")
                                    .font(.system(size:11))
                                    .foregroundStyle(Color.accentColor)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                    .help(selectedPlacement ?? "项目级")
                            }
                            HStack(spacing:8) {
                                if project.status == "archived" {
                                    Text("已归档")
                                }
                                if let count = project.requirementCount {
                                    Text("\(count) 个任务")
                                }
                                Text(project.repositoryIds.isEmpty ? "无关联仓库" :
                                     "\(project.repositoryIds.count) 个仓库")
                            }
                            .font(.system(size:11)).foregroundStyle(.secondary)
                            .lineLimit(1)
                        }
                        .frame(maxWidth:.infinity,alignment:.leading)
                        .layoutPriority(1)
                        Button {
                            detailProjectId=project.projectId
                            restoreRepositoryId=nil
                            restoreRequirementId=nil
                        } label: {
                            Image(systemName:"chevron.right")
                                .font(.system(size:10,weight:.semibold))
                                .foregroundStyle(detailProjectId == project.projectId ? Color.primary : Color.secondary)
                                .frame(width:ForgeClientDesign.Icon.hit,height:ForgeClientDesign.Icon.hit)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .help("查看项目详情")
                        .accessibilityLabel("查看 \(project.displayName) 的详情")
                        .accessibilityIdentifier("zen.projects.preview.open.\(project.projectId)")
                        Menu {
                            Button {
                                detailProjectId=project.projectId
                                restoreRepositoryId=nil
                                restoreRequirementId=nil
                            } label: { Label("查看详情",systemImage:"info.circle") }
                            Divider()
                            Button {
                                editingProjectId = project.projectId
                                creating = false
                                draftName = project.displayName
                                model.error = nil
                            } label: { Label("重命名",systemImage:"pencil") }
                            if !project.repositoryIds.isEmpty {
                                Menu {
                                    Button {
                                        Task { await model.selectSemanticProject(project.projectId,projectScope:true) }
                                        onClose()
                                    } label: {
                                        Label("项目级",systemImage:isSelected && model.projectRepositoryId == nil
                                              ? "checkmark.circle.fill" : "folder")
                                    }
                                    .disabled(project.status != "active")
                                    Divider()
                                    ForEach(project.repositoryIds,id:\.self) { repositoryId in
                                        Button {
                                            Task {
                                                await model.selectSemanticProject(
                                                    project.projectId,repositoryId:repositoryId)
                                            }
                                            onClose()
                                        } label: {
                                            let label=model.projects.first(where:{$0.repoId == repositoryId})?.label
                                                ?? repositoryId
                                            Label(label,systemImage:model.projectRepositoryId == repositoryId
                                                  ? "checkmark.circle.fill" : "folder")
                                        }
                                        .disabled(project.status != "active")
                                    }
                                } label: {
                                    Label("任务范围",systemImage:"arrow.left.arrow.right")
                                }
                            }
                            Button {
                                changeStatus(project,to:project.status == "archived" ? "active" : "archived")
                            } label: {
                                Label(project.status == "archived" ? "恢复项目" : "归档项目",
                                      systemImage:project.status == "archived" ? "arrow.uturn.backward" : "archivebox")
                            }
                        } label: {
                            Image(systemName:"ellipsis")
                                .frame(width:ForgeClientDesign.Icon.hit,height:ForgeClientDesign.Icon.hit)
                                .contentShape(Rectangle())
                        }
                        .menuStyle(.borderlessButton).menuIndicator(.hidden)
                        .fixedSize()
                        .disabled(saving || model.busy)
                        .accessibilityLabel("\(project.displayName) 的操作")
                    }
                    .padding(.horizontal,8).padding(.vertical,9)
                    .background(hoveredProjectId == project.projectId
                                ? Color.primary.opacity(0.045) : Color.clear,
                                in:RoundedRectangle(cornerRadius:9,style:.continuous))
                    .onHover { hovering in
                        hoveredProjectId = hovering ? project.projectId : nil
                    }
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    .accessibilityIdentifier("zen.projects.row.\(project.projectId)")
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .overlay {
                if visibleProjects.isEmpty && !model.semanticProjectsLoading {
                    VStack(spacing:10) {
                        Image(systemName:"folder")
                            .font(.system(size:24)).foregroundStyle(.secondary)
                        Text(query.isEmpty ? "暂无项目" : "没有匹配的项目")
                            .font(.system(size:13)).foregroundStyle(.secondary)
                    }
                }
            }
            Text(model.semanticProjects.count >= 100 ? "当前显示前 100 个项目" :
                 "共 \(model.semanticProjects.count) 个项目")
                .font(.system(size:10.5))
                .foregroundStyle(.secondary)
                .frame(maxWidth:.infinity,alignment:.trailing)
        }
        .padding(22)
    }

    private func save() {
        guard !saving else { return }
        let name = draftName.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        let project = editingProject
        guard creating || project != nil else { return }
        saving = true
        Task {
            let ok: Bool
            if creating {
                ok = await model.createSemanticProject(
                    displayName:name,repositoryId:newProjectRepositoryId)
            } else if let project {
                ok = await model.reviseSemanticProject(
                    projectId:project.projectId,expectedRevision:project.revision,displayName:name)
            } else {
                ok = false
            }
            saving = false
            if ok {
                creating = false
                editingProjectId = nil
                draftName = ""
                newProjectRepositoryId = nil
            }
        }
    }

    private func changeStatus(_ project:ForgeSemanticProject,to status:String) {
        guard !saving else { return }
        saving = true
        Task {
            _ = await model.reviseSemanticProject(
                projectId:project.projectId,expectedRevision:project.revision,status:status)
            saving = false
        }
    }
}

enum ZenProjectRevisionPresentation {
    static let scopeDescription="记录项目创建、仓库关联与更新，不包含字段级变更内容。"

    static func actionLabel(_ action:String) -> String {
        switch action {
        case "project_semantic_create": return "创建项目"
        case "project_semantic_onboard": return "关联仓库"
        case "project_semantic_write": return "更新项目"
        default: return "其他操作"
        }
    }
}

struct ZenProjectDetailPane: View {
    @ObservedObject var model: NativeWorkspace
    let projectId: String
    let restoreRepositoryId: String?
    let restoreRequirementId: String?
    let onOpenTasks: (String,String?) -> Void
    let onOpenRequirement: (String,String?,String) async -> String?
    let showsBackButton: Bool
    let onBack: () -> Void
    @State private var detail: ForgeSemanticProjectDetail?
    @State private var loading = false
    @State private var loadingMore = false
    @State private var openingRequirementId: String?
    @State private var error: String?
    @State private var openError: String?
    @State private var hoveredTaskId: String?
    @State private var showsRevisionHistory = false

    var body: some View {
        ScrollViewReader { proxy in
        VStack(alignment:.leading,spacing:12) {
            HStack {
                if showsBackButton {
                    Button(action:onBack) {
                        ForgeGlyph(.back)
                            .forgeChromeSurface(cornerRadius:8)
                    }
                    .accessibilityLabel("返回项目")
                    .buttonStyle(.plain)
                    .disabled(openingRequirementId != nil)
                }
                Spacer()
                Button {
                    Task {
                        openError=nil
                        await load(reset:true)
                        await restoreRequirementPosition(using:proxy)
                    }
                } label: {
                    ForgeGlyph(.refresh)
                        .forgeChromeSurface(cornerRadius:8)
                }
                .buttonStyle(.plain)
                .help("刷新项目")
                .accessibilityLabel("刷新项目")
                    .disabled(loading || loadingMore || openingRequirementId != nil)
            }
            if loading { ProgressView().controlSize(.small) }
            if let openError {
                Text(openError)
                    .font(.system(size:11))
                    .foregroundStyle(.orange)
                    .fixedSize(horizontal:false,vertical:true)
                    .accessibilityIdentifier("zen.projects.detail.open-error")
            }
            if let detail {
                ScrollView {
                    VStack(alignment:.leading,spacing:12) {
                        HStack {
                            Text(detail.project.displayName).font(.system(size:18,weight:.semibold))
                            Spacer()
                            Text("v\(detail.project.revision)").font(.system(size:11,design:.monospaced)).foregroundStyle(.secondary)
                        }
                        Text(projectId).font(.system(size:10,design:.monospaced)).foregroundStyle(.secondary)
                        HStack {
                            Text(placementSummary(detail.project)).font(.system(size:11)).foregroundStyle(.secondary)
                            Spacer()
                            if detail.project.status == "active" {
                                if detail.project.repositoryIds.isEmpty {
                                    Button("打开任务列表") { onOpenTasks(projectId,nil) }
                                        .buttonStyle(.plain).disabled(model.busy)
                                        .accessibilityIdentifier("zen.projects.detail.open-tasks")
                                } else {
                                    Menu {
                                        Button {
                                            onOpenTasks(projectId,nil)
                                        } label: {
                                            Label("项目级任务",systemImage:"folder")
                                        }
                                        Divider()
                                        ForEach(detail.project.repositoryIds,id:\.self) { repositoryId in
                                            let repository=model.projects.first(where:{$0.repoId == repositoryId})
                                            Button {
                                                onOpenTasks(projectId,repositoryId)
                                            } label: {
                                                Label(repository?.label ?? repositoryId,systemImage:"folder")
                                            }
                                            .disabled(repository == nil)
                                        }
                                    } label: {
                                        Label("打开任务列表",systemImage:"arrow.right")
                                    }
                                    .menuStyle(.borderlessButton).menuIndicator(.hidden)
                                    .fixedSize()
                                    .disabled(model.busy)
                                    .accessibilityIdentifier("zen.projects.detail.open-tasks")
                                }
                            }
                        }
                        // Status stays visible; the tasks are the primary content.
                        ViewThatFits(in:.horizontal) {
                            HStack(spacing:18) {
                                projectMetric("待开始",detail.taskStatusCounts["planned"] ?? 0)
                                projectMetric("进行中",detail.taskStatusCounts["active"] ?? 0)
                                projectMetric("待处理",detail.taskStatusCounts["waiting_for_user"] ?? 0)
                                projectMetric("已完成",detail.taskStatusCounts["done"] ?? 0)
                            }
                            VStack(alignment:.leading,spacing:8) {
                                HStack(spacing:18) {
                                    projectMetric("待开始",detail.taskStatusCounts["planned"] ?? 0)
                                    projectMetric("进行中",detail.taskStatusCounts["active"] ?? 0)
                                }
                                HStack(spacing:18) {
                                    projectMetric("待处理",detail.taskStatusCounts["waiting_for_user"] ?? 0)
                                    projectMetric("已完成",detail.taskStatusCounts["done"] ?? 0)
                                }
                            }
                        }
                        .padding(.vertical,8)
                        .accessibilityIdentifier("zen.projects.detail.status-summary")
                        if detail.blockedTaskCount > 0 {
                            Text("\(detail.blockedTaskCount) 项阻塞")
                                .font(.system(size:10))
                                .foregroundStyle(.orange)
                        }
                        HStack {
                            Text("任务").font(.system(size:12,weight:.semibold))
                            Spacer()
                            Text("\(detail.requirements.count) / \(detail.requirementCount)").font(.system(size:10,design:.monospaced)).foregroundStyle(.secondary)
                        }
                        ForEach(detail.taskTreeRows) { row in
                            let task = row.task
                            Button {
                                guard openingRequirementId == nil else { return }
                                openError=nil
                                openingRequirementId=task.requirementId
                                Task {
                                    let failure=await onOpenRequirement(projectId,task.repoId,task.requirementId)
                                    openingRequirementId=nil
                                    openError=failure
                                }
                            } label: {
                                VStack(alignment:.leading,spacing:4) {
                                HStack {
                                    if row.depth > 0 {
                                        Image(systemName:"arrow.turn.down.right")
                                            .font(.system(size:9)).foregroundStyle(.tertiary)
                                            .accessibilityHidden(true)
                                    }
                                    Text(task.title).font(.system(size:12.5,weight:.medium)).lineLimit(2)
                                    Spacer(minLength:8)
                                    Text(ZenWorkspacePane.taskStatusLabel(task.status) ?? task.status)
                                        .font(.system(size:10.5))
                                        .foregroundStyle(.secondary)
                                        .fixedSize()
                                }
                                HStack(spacing:7) {
                                    Text(task.requirementId)
                                        .font(.system(size:9,design:.monospaced))
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                    if let repoId=task.repoId {
                                        let repositoryLabel=model.projects.first(where:{$0.repoId == repoId})?.label ?? repoId
                                        Text(repositoryLabel.split(separator:"/").last.map(String.init) ?? repositoryLabel)
                                    }
                                    if let priority=task.priority { Text(taskPriorityLabel(priority)) }
                                    if let assignee=task.assignee,!assignee.isEmpty { Text(assignee) }
                                }
                                .font(.system(size:9))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                if row.parentUnavailable, let parent = task.parentRequirementId {
                                    Text("上级任务：\(parent)")
                                        .font(.system(size:9)).foregroundStyle(.secondary).lineLimit(1)
                                }
                                if !task.progressSummary.isEmpty {
                                    Text(task.progressSummary).font(.system(size:10)).foregroundStyle(.secondary).lineLimit(2)
                                }
                                if task.dependencyCount > 0 || task.linkedPlanCount > 0 {
                                    HStack(spacing:7) {
                                        if task.dependencyCount > 0 { Text("依赖 \(task.dependencyCount)") }
                                        if task.linkedPlanCount > 0 { Text("计划 \(task.linkedPlanCount)") }
                                    }
                                    .font(.system(size:9))
                                    .foregroundStyle(.tertiary)
                                }
                            }
                            .padding(.trailing,14)
                            }
                            .buttonStyle(.plain)
                            .disabled(detail.project.status != "active" || openingRequirementId != nil)
                            .padding(.horizontal,10)
                            .padding(.leading, CGFloat(min(row.depth, 5)) * 12)
                            .padding(.vertical,11)
                            .background(hoveredTaskId == task.requirementId
                                        ? Color.primary.opacity(0.045) : Color.clear,
                                        in:RoundedRectangle(cornerRadius:9,style:.continuous))
                            .onHover { hovered in
                                hoveredTaskId = hovered ? task.requirementId : nil
                            }
                            .overlay(alignment:.trailing) {
                                if openingRequirementId == task.requirementId {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Image(systemName:"chevron.right").font(.system(size:9,weight:.semibold)).foregroundStyle(.tertiary)
                                }
                            }
                            .id(projectTaskScrollId(task.requirementId,repositoryId:task.repoId))
                            .accessibilityIdentifier("zen.projects.detail.task.\(task.requirementId)")
                            .accessibilityLabel("打开任务 \(task.title)，\(taskScopeLabel(task))")
                            .accessibilityValue("层级 \(row.depth + 1)" + (row.parentUnavailable ? "，上级未加载或异常" : ""))
                        }
                        if loadingMore { ProgressView("正在读取更多任务…").controlSize(.small) }
                        if detail.hasMore {
                            Button("加载更多任务") { Task { await load(reset:false) } }
                                .buttonStyle(.forgeSecondary)
                                .disabled(loading || loadingMore)
                                .accessibilityIdentifier("zen.projects.detail.load-more")
                        }
                        if let error { Text(error).font(.system(size:10)).foregroundStyle(.orange) }
                        DisclosureGroup(isExpanded:$showsRevisionHistory) {
                            if detail.revisionHistory.isEmpty {
                                Text("暂无操作记录")
                                    .font(.system(size:10))
                                    .foregroundStyle(.tertiary)
                                    .accessibilityIdentifier("zen.projects.detail.history.empty")
                            } else {
                                VStack(alignment:.leading,spacing:10) {
                                    ForEach(detail.revisionHistory) { record in
                                        HStack(spacing:8) {
                                            Text("v\(record.revision)").font(.system(size:10,design:.monospaced))
                                            Text(actionLabel(record.action)).font(.system(size:10))
                                            Spacer()
                                            Text(record.recordedAt).font(.system(size:9,design:.monospaced)).foregroundStyle(.tertiary)
                                        }
                                        .accessibilityElement(children:.combine)
                                        .accessibilityLabel("版本 \(record.revision)，\(actionLabel(record.action))，\(record.recordedAt)")
                                    }
                                }
                                .padding(.top,8)
                            }
                        } label: {
                            Text("操作记录")
                                .font(.system(size:11,weight:.medium))
                                .foregroundStyle(.secondary)
                        }
                        .accessibilityIdentifier("zen.projects.detail.history")
                    }
                    .frame(maxWidth:.infinity,alignment:.leading)
                }
            } else if let error {
                Text(error).font(.system(size:11)).foregroundStyle(.orange).textSelection(.enabled)
                Button("重试") { Task { await load(reset:true) } }
                    .buttonStyle(.forgeSecondary)
                    .disabled(loading)
            }
        }
        .padding(22)
        .frame(maxWidth:960,minHeight:470)
        .frame(maxWidth:.infinity,alignment:.center)
        .task {
            await load(reset:true)
            await restoreRequirementPosition(using:proxy)
        }
        .accessibilityIdentifier("zen.projects.detail")
        }
    }

    private func projectMetric(_ title:String,_ count:Int) -> some View {
        HStack(alignment:.firstTextBaseline,spacing:5) {
            Text(String(count))
                .font(.system(size:14,weight:.semibold))
                .monospacedDigit()
            Text(title)
                .font(.system(size:10))
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children:.combine)
    }

    private func restoreRequirementPosition(using proxy:ScrollViewProxy) async {
        guard let restoreRequirementId else { return }
        openError=nil
        while !Task.isCancelled,error == nil,
              detail?.requirements.contains(where:{
                  $0.requirementId == restoreRequirementId && $0.repoId == restoreRepositoryId
              }) != true,
              detail?.hasMore == true {
            await load(reset:false)
        }
        guard !Task.isCancelled else { return }
        if let error {
            if detail != nil { openError="原任务位置恢复失败：\(error)" }
            return
        }
        guard detail?.requirements.contains(where:{
            $0.requirementId == restoreRequirementId && $0.repoId == restoreRepositoryId
        }) == true else {
            openError="原任务或所属仓库已不在当前项目的任务列表中，项目详情已恢复。"
            return
        }
        await Task.yield()
        proxy.scrollTo(projectTaskScrollId(restoreRequirementId,repositoryId:restoreRepositoryId),anchor:.center)
    }

    private func projectTaskScrollId(_ requirementId:String,repositoryId:String?) -> String {
        "\(repositoryId ?? "project")|\(requirementId)"
    }

    private func load(reset:Bool) async {
        guard !loading && !loadingMore else { return }
        let offset=reset ? 0 : (detail?.nextRequirementOffset ?? 0)
        if reset { loading=true } else { loadingMore=true }
        error=nil
        defer { loading=false; loadingMore=false }
        do {
            let page=try await model.readSemanticProjectDetail(projectId:projectId,offset:offset)
            guard !Task.isCancelled else { return }
            if reset || detail == nil { detail=page }
            else if let current=detail { detail=current.appending(page) }
        } catch {
            guard !Task.isCancelled else { return }
            self.error=error.localizedDescription
        }
    }

    private func placementSummary(_ project:ForgeSemanticProject) -> String {
        let names=project.repositoryIds.map { id in model.projects.first(where:{$0.repoId == id})?.label ?? id }
        return names.isEmpty ? "仅项目级" : "关联仓库 · " + names.joined(separator:"、")
    }

    private func taskScopeLabel(_ task:ForgeProjectRequirementSummary) -> String {
        guard let repoId=task.repoId else { return "项目级任务" }
        let label=model.projects.first(where:{$0.repoId == repoId})?.label ?? repoId
        return "仓库 \(label)"
    }

    private func taskPriorityLabel(_ priority:String) -> String {
        switch priority {
        case "urgent": return "紧急"
        case "high": return "高"
        case "normal": return "普通"
        case "low": return "低"
        default: return priority
        }
    }

    private func actionLabel(_ action:String) -> String {
        switch action {
        case "project_semantic_create": return "创建项目"
        case "project_semantic_onboard": return "关联仓库"
        case "project_semantic_write": return "更新项目"
        default: return "其他操作"
        }
    }
}
