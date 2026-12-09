import SwiftUI

extension ZenWorkspacePane {
    var boardView: some View {
        VStack(alignment:.leading,spacing:0) {
            if model.selectedProjectId == nil {
                ZenEmptyState(title:"选择项目",subtitle:"从左侧选择要推进的项目。",symbol:"folder")
                Spacer()
            } else {
                HStack(spacing:12) {
                    if boardMode == "forge" {
                        Text("\(requirements.count) 个需求")
                        Text("\(ZenBoardBucket.completedCount(requirements)) 已完成")
                        if let issue=model.planningAutopilotStatusError {
                            Text(issue).foregroundStyle(.orange).lineLimit(1)
                        }
                        let unresolvedCount=model.unresolvedAutopilotRequirementIds.count
                        if unresolvedCount > 0 {
                            Text("操作结果未确认 · \(unresolvedCount) 项")
                                .foregroundStyle(.orange).lineLimit(1)
                        }
                    }
                    if !model.relevantUserRequests.isEmpty {
                        Button("\(model.relevantUserRequests.count) 项待决策") { onOpenInbox() }
                            .buttonStyle(.plain)
                            .foregroundStyle(.orange)
                            .accessibilityIdentifier("zen.board.inbox")
                    }
                    Spacer()
                }
                .font(.system(size:10.5)).foregroundStyle(.secondary)
                .padding(.horizontal,20).padding(.bottom,10)
                HStack(spacing:10) {
                    if boardMode == "forge" {
                        HStack(spacing:7) {
                            Button {
                                searchFocused=true
                            } label: {
                                Image(systemName:"magnifyingglass")
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                            .keyboardShortcut("f",modifiers:.command)
                            .help("搜索需求（⌘F）")
                            .accessibilityLabel("搜索需求")
                            TextField("搜索名称、ID、负责人、状态或优先级",text:$requirementQuery)
                                .textFieldStyle(.plain)
                                .focused($searchFocused)
                                .accessibilityIdentifier("zen.board.search")
                            if !requirementQuery.isEmpty {
                                Button {
                                    requirementQuery = ""
                                    searchFocused = true
                                } label: {
                                    Image(systemName:"xmark.circle.fill")
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                                .help("清除搜索")
                            }
                        }
                        .font(.system(size:11.5))
                        .padding(.horizontal,9).frame(height:28)
                        .background(ForgePalette.inputFill,
                                    in:RoundedRectangle(cornerRadius:9,style:.continuous))
                        .forgeFloatingGlass(cornerRadius:9)
                        .frame(maxWidth:300)
                    }
                    Spacer()
                    if boardMode == "forge" {
                        HStack(spacing:2) {
                            ForEach(BoardPresentation.allCases,id:\.self) { presentation in
                                let selected = boardPresentation == presentation
                                Button {
                                    boardPresentation = presentation
                                } label: {
                                    Text(presentation.title)
                                        .font(.system(size:10.5,weight:selected ? .medium : .regular))
                                        .foregroundStyle(selected ? ForgePalette.ink : ForgePalette.secondary)
                                        .padding(.horizontal,7)
                                        .frame(height:26)
                                        .contentShape(RoundedRectangle(cornerRadius:7,style:.continuous))
                                        .forgeChromeSurface(selected:selected,cornerRadius:7)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .accessibilityElement(children:.contain)
                        .accessibilityIdentifier("zen.board.presentation")

                        Menu {
                            ForEach(RequirementSortOrder.allCases,id:\.self) { order in
                                Button {
                                    requirementSortOrder=order
                                } label: {
                                    if requirementSortOrder == order {
                                        Label(order.title,systemImage:"checkmark")
                                    } else {
                                        Text(order.title)
                                    }
                                }
                            }
                        } label: {
                            Image(systemName:"arrow.up.arrow.down")
                                .font(.system(size:10.5,weight:.medium))
                                .frame(width:26,height:26)
                                .contentShape(RoundedRectangle(cornerRadius:7,style:.continuous))
                                .forgeChromeSurface(cornerRadius:7)
                        }
                        .menuStyle(.borderlessButton).menuIndicator(.hidden)
                        .help("排序：\(requirementSortOrder.title)")
                        .accessibilityLabel("排序：\(requirementSortOrder.title)")
                        .accessibilityIdentifier("zen.board.sort")

                        if boardPresentation == .board {
                            Button {
                                hideEmptyColumns.toggle()
                            } label: {
                                Label(hideEmptyColumns ? "显示空列" : "隐藏空列",
                                      systemImage:hideEmptyColumns ? "rectangle.split.3x1" : "rectangle.split.3x1.fill")
                                    .labelStyle(.iconOnly)
                                    .frame(width:ForgeClientDesign.Icon.hit,height:ForgeClientDesign.Icon.hit)
                            }
                            .buttonStyle(.plain)
                            .help(hideEmptyColumns ? "显示所有状态列" : "隐藏空状态列")
                            .accessibilityIdentifier("zen.board.toggleEmptyColumns")
                        }
                    }
                    Menu {
                        Button("需求视图") { boardMode = "forge" }
                        Button("GitHub Project · 进度") {
                            boardMode = "github"
                            Task { await model.loadZenGitHubBoard() }
                        }
                        .disabled(model.projectRepositoryId == nil)
                    } label: {
                        Label(boardMode == "forge" ? "需求视图" : "GitHub Project",systemImage:"chevron.down")
                    }
                    .menuStyle(.borderlessButton).menuIndicator(.hidden)
                    .frame(width:130)
                }
                .padding(.horizontal,20).padding(.bottom,8)
                if boardMode == "github",let problem=model.zenGitHubBoardError {
                    Text("GitHub Project 不可用；当前展示 Requirement。\(problem)")
                        .font(.system(size:10)).foregroundStyle(.secondary)
                        .lineLimit(2).padding(.horizontal,24).padding(.bottom,11)
                } else if boardMode == "github" && model.zenGitHubBoardConfigured == false {
                    Text("未配置 GitHub Project；下方显示需求视图。")
                        .font(.system(size:10)).foregroundStyle(.secondary)
                        .padding(.horizontal,24).padding(.bottom,11)
                }
                if boardMode == "github",
                   model.zenGitHubBoardConfigured == nil,
                   model.zenGitHubBoardLoading {
                    VStack(spacing:9) {
                        ProgressView()
                            .controlSize(.small)
                        Text("正在读取 GitHub Project…")
                            .font(.system(size:11))
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth:.infinity,maxHeight:.infinity)
                    .accessibilityIdentifier("zen.github.board.loading")
                } else if model.zenGitHubBoardConfigured == true && boardMode == "github" {
                    ZenGitHubBoardView(items:model.zenGitHubBoardItems,
                                       truncated:model.zenGitHubBoardTruncated)
                } else if boardMode == "forge" && boardPresentation == .list {
                    ScrollView {
                        LazyVStack(spacing:4) {
                            ForEach(visibleRequirements) { item in
                                requirementListRow(item)
                            }
                        }
                        .padding(.horizontal,24)
                        .padding(.bottom,24)
                    }
                    .scrollIndicators(.hidden)
                } else {
                GeometryReader { frame in
                    ScrollView(.horizontal) {
                        HStack(alignment:.top,spacing:ForgeBoardAppearance.columnSpacing) {
                            ForEach(visibleStages,id:\.rawValue) { stage in
                                let items = visibleRequirements.filter { bucket($0) == stage }
                                VStack(alignment:.leading,spacing:0) {
                                    HStack(spacing:9) {
                                        Circle().fill(ForgeBoardAppearance.marker(boardTone(stage)))
                                            .frame(width:7,height:7)
                                        Text(stage.title).font(.system(size:12.5,weight:.semibold))
                                        Spacer(minLength:5)
                                        Text("\(items.count)")
                                            .font(.system(size:10.5,weight:.medium))
                                            .foregroundStyle(.secondary)
                                            .monospacedDigit()
                                    }
                                    .padding(.bottom,13)
                                    ScrollView {
                                        LazyVStack(spacing:8) {
                                            ForEach(items) { item in
                                                Button {
                                                    focusedRequirementId = item.recordId
                                                    navigate(.canvas)
                                                    Task { await model.openRecord(item.id) }
                                                } label: {
                                                    VStack(alignment:.leading,spacing:9) {
                                                        Text(item.title)
                                                            .font(.system(size:12,weight:.medium))
                                                            .foregroundStyle(.primary)
                                                            .multilineTextAlignment(.leading)
                                                            .frame(maxWidth:.infinity,alignment:.leading)
                                                            .lineLimit(3)
                                                        requirementExecutionStatusView(for:item)
                                                        if let status=model.planningAutopilotStatuses[item.recordId],
                                                           let summary=status.lastSummary,!summary.isEmpty {
                                                            Text(summary)
                                                                .font(.system(size:10))
                                                                .foregroundStyle(.secondary)
                                                                .multilineTextAlignment(.leading)
                                                                .lineLimit(2)
                                                        }
                                                        HStack(spacing:7) {
                                                            Text(item.recordId)
                                                                .font(.system(size:9,design:.monospaced))
                                                                .lineLimit(1).truncationMode(.middle)
                                                                .frame(maxWidth:105,alignment:.leading)
                                                                .help(item.recordId)
                                                            Spacer(minLength:0)
                                                            if item.priority != nil || item.assignee?.isEmpty == false {
                                                             HStack(spacing:7) {
                                                                 if let priority=ZenWorkspacePane.priorityLabel(item.priority) {
                                                                     Text(priority)
                                                                         .foregroundStyle(priority == "紧急" ? Color.orange : Color.secondary)
                                                                 }
                                                                 if let assignee=item.assignee,!assignee.isEmpty {
                                                                     Text(assignee)
                                                                         .foregroundStyle(.secondary)
                                                                         .lineLimit(1)
                                                                         .help(assignee)
                                                                 }
                                                             }
                                                             .font(.system(size:9.5))
                                                         }
                                                        }
                                                        .foregroundStyle(.secondary)
                                                    }
                                                    .padding(ForgeBoardAppearance.cardInset)
                                                    .frame(maxWidth:.infinity,alignment:.leading)
                                                    .background(ForgeBoardAppearance.cardSurface,
                                                                in:RoundedRectangle(cornerRadius:10,style:.continuous))
                                                    .contentShape(RoundedRectangle(cornerRadius:10,style:.continuous))
                                                }
                                                .buttonStyle(ZenPressStyle())
                                                .accessibilityIdentifier("zen.requirement.\(item.recordId)")
                                            }
                                        }
                                    }
                                    .scrollIndicators(.hidden)
                                }
                                .padding(ForgeBoardAppearance.columnInset)
                                .frame(width:ForgeBoardAppearance.columnWidth(available:frame.size.width,
                                                                             columnCount:visibleStages.count),
                                       alignment:.topLeading)
                                .frame(maxHeight:.infinity)
                            }
                        }
                        .padding(.horizontal,ForgeBoardAppearance.boardInset).padding(.bottom,ForgeBoardAppearance.boardInset)
                    }
                    .scrollIndicators(.hidden)
                }
                if requirements.isEmpty && model.checkoutContextLoading {
                    ProgressView("正在读取当前项目…")
                        .controlSize(.small)
                        .font(.system(size:11))
                        .frame(maxWidth:.infinity,maxHeight:.infinity)
                } else if requirements.isEmpty {
                    ZenEmptyState(title:"暂无 Requirement",
                                  subtitle:"使用“描述目标”开始，或直接创建一项需求。",
                                  symbol:"checklist")
                } else if visibleRequirements.isEmpty {
                    VStack(spacing:10) {
                        Text("没有匹配的需求")
                            .font(.system(size:12,weight:.medium))
                        Button("清除搜索") {
                            requirementQuery=""
                            searchFocused=true
                        }
                        .buttonStyle(.forgeText)
                    }
                    .frame(maxWidth:.infinity,maxHeight:.infinity)
                }
                }
            }
        }
    }

    var canvasContent: some View {
        Group {
            if let root = requirements.first(where:{$0.recordId == focusedRequirementId}) {
                GeometryReader { viewport in
                    let selected = selectedCanvasRecord(root: root)
                    let isExecutionBusy = model.autopilotLoading || model.autopilotControlPending
                    let hasRepo = model.projectRepositoryId != nil
                    let handleSelect: (ForgeRecord) -> Void = { item in
                        Task { await model.openRecord(item.id) }
                    }
                    let handleNode: (ForgeRecord, ZenNodeAction) -> Void = { item, action in
                        handleNodeAction(item, action)
                    }
                    let treeView = ZenTreeCanvas(
                        root: root,
                        records: model.records,
                        selectedId: model.selectedRecord,
                        executionStatuses: model.planningAutopilotStatuses,
                        hasRepository: hasRepo,
                        executionBusy: isExecutionBusy,
                        refinementActive: model.zenRefinementActive,
                        unresolvedOutcomeRequirementIds: executionOutcomeUnknownRequirementIds,
                        onSelect: handleSelect,
                        onAction: handleNode
                    )
                    let canvas = treeView.accessibilityIdentifier("zen.requirement.canvas")

                    switch Self.canvasInspectorPresentation(
                        hasSelection:selected != nil,
                        viewportWidth:viewport.size.width
                    ) {
                    case .none:
                        canvas
                            .frame(maxWidth:.infinity,maxHeight:.infinity)

                    case .overlay:
                        ZStack(alignment:.trailing) {
                            canvas
                                .frame(maxWidth:.infinity,maxHeight:.infinity)
                            if let selected {
                                detailInspector(selected,compact:true)
                                    .frame(
                                        width:Self.compactCanvasInspectorWidth(
                                            viewportWidth:viewport.size.width
                                        )
                                    )
                                    .frame(maxHeight:.infinity)
                                    .forgeFloatingGlass(cornerRadius:14)
                                    .padding(8)
                                    .accessibilityIdentifier("zen.inspector.compactOverlay")
                                    .transition(.move(edge:.trailing).combined(with:.opacity))
                                    .zIndex(2)
                            }
                        }
                        .frame(maxWidth:.infinity,maxHeight:.infinity)

                    case .docked:
                        HStack(spacing:0) {
                            canvas
                                .frame(maxWidth:.infinity,maxHeight:.infinity)
                            if let selected {
                                detailInspector(selected)
                                    .frame(width:304)
                            }
                        }
                    }
                }
            } else {
                ZenEmptyState(title:"选择 Requirement",subtitle:"从工作看板选择一个需求查看计划树。",symbol:"point.3.connected.trianglepath.dotted")
            }
        }
    }

    func detailInspector(_ item:ForgeRecord,compact:Bool = false) -> some View {
        ScrollView {
            VStack(alignment:.leading,spacing:15) {
                HStack {
                    Text(item.kind == .requirement ? "Requirement" : "Plan")
                        .font(.system(size:10,weight:.semibold)).foregroundStyle(.secondary)
                    Spacer()
                    if detailLoaded(for:item) {
                         Button(item.kind == .requirement ? "编辑任务" : "编辑") {
                             beginEdit(item)
                         }
                         .buttonStyle(.plain)
                         .font(.system(size:10))
                     }
                    if let state=Self.inspectorLifecycleLabel(for:item) {
                        Text(state).font(.system(size:10)).foregroundStyle(.secondary)
                    }
                    Button {
                        withAnimation(reduceMotion ? nil : .easeOut(duration:0.18)) {
                            model.clearRecordSelection()
                        }
                    } label: {
                        ForgeGlyph(compact ? .back : .close,role:.chrome)
                    }
                    .buttonStyle(.plain)
                    .help(compact ? "返回画布" : "关闭详情")
                    .accessibilityLabel(compact ? "返回画布" : "关闭详情")
                    .accessibilityIdentifier("zen.inspector.close")
                }
                Text(item.title).font(.system(size:16,weight:.semibold))
                Text(item.recordId).font(.system(size:10,design:.monospaced))
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                Divider()
                switch model.recordDetail {
                case .requirement(let detail) where item.kind == .requirement && detail.requirementId == item.recordId:
                     HStack(alignment:.top,spacing:18) {
                         VStack(alignment:.leading,spacing:3) {
                             Text("状态").font(.system(size:10)).foregroundStyle(.secondary)
                             Text(Self.taskStatusLabel(detail.taskStatus) ?? "未设置")
                                 .font(.system(size:11,weight:.medium))
                         }
                         VStack(alignment:.leading,spacing:3) {
                             Text("优先级").font(.system(size:10)).foregroundStyle(.secondary)
                             Text(Self.priorityLabel(detail.priority) ?? "未设置")
                                 .font(.system(size:11,weight:.medium))
                         }
                         if let assignee=detail.assignee,!assignee.isEmpty {
                             VStack(alignment:.leading,spacing:3) {
                                 Text("负责人").font(.system(size:10)).foregroundStyle(.secondary)
                                 Text(assignee).font(.system(size:11,weight:.medium)).lineLimit(1)
                             }
                         }
                     }
                     Divider()

                    Text("目标").font(.system(size:12,weight:.semibold))
                    Text(detail.outcomeStatement).font(.system(size:12))
                        .textSelection(.enabled)
                    if !detail.acceptanceCriteria.isEmpty {
                        Divider()
                        Text("验收标准").font(.system(size:12,weight:.semibold))
                        ForEach(detail.acceptanceCriteria,id:\.self) { criterion in
                            Label(criterion,systemImage:"circle")
                                .font(.system(size:11))
                        }
                    }
                    if !detail.dependencyRequirementIds.isEmpty {
                        Divider()
                        Text("依赖任务").font(.system(size:12,weight:.semibold))
                        ForEach(detail.dependencyRequirementIds,id:\.self) { id in
                            let dependency=detail.dependencyRequirements.first(where:{$0.requirementId == id})
                            HStack {
                                VStack(alignment:.leading,spacing:2) {
                                    Text(dependency?.title ?? id).font(.system(size:11))
                                    Text(id).font(.system(size:9,design:.monospaced)).foregroundStyle(.secondary)
                                }
                                Spacer()
                                if dependency?.missing == true {
                                    Text("未找到").font(.system(size:10)).foregroundStyle(.orange)
                                } else if detail.blockingDependencyIds.contains(id) {
                                    Text("阻塞中").font(.system(size:10)).foregroundStyle(.orange)
                                } else if let status=dependency?.status {
                                    Text(Self.taskStatusLabel(status) ?? status).font(.system(size:10)).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                    Divider()
                    VStack(alignment:.leading,spacing:9) {
                        Text("依赖此任务").font(.system(size:12,weight:.semibold))
                        if let dependents = detail.dependentRequirements {
                            if dependents.isEmpty {
                                Text(detail.dependentRequirementsTruncated == true
                                     ? "依赖扫描不完整，暂时无法确认下游任务"
                                     : "暂无下游任务")
                                    .font(.system(size:11)).foregroundStyle(.secondary)
                            } else {
                                ForEach(dependents) { dependent in
                                    let projectName=dependent.projectId.flatMap { projectId in
                                        model.semanticProjects.first(where:{$0.projectId == projectId})?.displayName
                                    }
                                    let repositoryName=dependent.repoId.flatMap { repoId in
                                        model.projects.first(where:{$0.repoId == repoId})?.label
                                    }
                                    VStack(alignment:.leading,spacing:3) {
                                        HStack(alignment:.firstTextBaseline,spacing:8) {
                                            Text(dependent.title).font(.system(size:11,weight:.medium))
                                                .frame(maxWidth:.infinity,alignment:.leading)
                                            Text(dependent.blocksDependent.map { $0 ? "仍被此任务阻塞" : "已解除阻塞" } ?? "阻塞状态未知")
                                                .font(.system(size:10))
                                                .foregroundStyle(dependent.blocksDependent == true ? .orange : .secondary)
                                        }
                                        HStack(spacing:5) {
                                            Text(dependent.requirementId)
                                                .font(.system(size:9,design:.monospaced))
                                            if let projectName {
                                                Text("· \(projectName)").font(.system(size:9))
                                            }
                                            if let repositoryName {
                                                Text("· \(repositoryName)").font(.system(size:9))
                                            }
                                            Spacer(minLength:4)
                                            if let status=dependent.status {
                                                Text(Self.taskStatusLabel(status) ?? status)
                                                    .font(.system(size:10)).foregroundStyle(.secondary)
                                            }
                                        }
                                        .foregroundStyle(.secondary)
                                    }
                                    .accessibilityIdentifier("zen.record.dependent.\(dependent.requirementId)")
                                }
                                if detail.dependentRequirementsTruncated == true {
                                    Text(detail.dependentRequirementCount.map { "仅显示前 20 项，共 \($0) 项" }
                                         ?? "依赖任务扫描达到上限，当前结果可能不完整")
                                        .font(.system(size:10)).foregroundStyle(.secondary)
                                }
                            }
                        } else {
                            Text("依赖信息暂不可用")
                                .font(.system(size:11)).foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityIdentifier("zen.record.dependents")
                    if !detail.progressSummary.isEmpty {
                        Divider()
                        Text("当前进展").font(.system(size:12,weight:.semibold))
                        Text(detail.progressSummary).font(.system(size:11))
                            .textSelection(.enabled)
                    }
                    if !detail.acceptedEvidenceRefs.isEmpty {
                        Divider()
                        Text("验收证据").font(.system(size:12,weight:.semibold))
                        ForEach(detail.acceptedEvidenceRefs,id:\.self) { reference in
                            Text(reference).font(.system(size:10,design:.monospaced))
                                .textSelection(.enabled)
                        }
                    }
                    if !detail.remainingWork.isEmpty {
                        Divider()
                        Text("尚待完成").font(.system(size:12,weight:.semibold))
                        ForEach(detail.remainingWork,id:\.self) { work in
                            Text("· \(work)").font(.system(size:11))
                        }
                    }
                case .plan(let detail) where item.kind == .plan && detail.planId == item.recordId:
                    Text("目标").font(.system(size:12,weight:.semibold))
                    Text(detail.goal).font(.system(size:12)).textSelection(.enabled)
                    Divider()
                    Text("计划事项").font(.system(size:12,weight:.semibold))
                    ForEach(detail.items) { step in
                        Text(step.objective).font(.system(size:11))
                            .frame(maxWidth:.infinity,alignment:.leading)
                    }
                default:
                    ProgressView("正在读取当前节点…")
                        .font(.system(size:11))
                        .controlSize(.small)
                }

                if detailLoaded(for:item) && item.kind == .requirement
                    && model.projectRepositoryId != nil {
                    zenExecutionSection(item)
                }
            }
            .padding(18)
            .frame(maxWidth:.infinity,alignment:.leading)
        }
        .accessibilityIdentifier("zen.record.inspector")
    }

    func selectedCanvasRecord(root: ForgeRecord) -> ForgeRecord? {
        guard let selectedId = model.selectedRecord else { return nil }
        return model.records.first { record in
            record.id == selectedId && (record.id == root.id || record.requirementId == root.recordId)
        }
    }
}
