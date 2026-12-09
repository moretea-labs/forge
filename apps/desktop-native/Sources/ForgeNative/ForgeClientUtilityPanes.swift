import SwiftUI
import AppKit
import UniformTypeIdentifiers

struct RecordsPane: View {
    @ObservedObject var model: NativeWorkspace
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) var reduceMotion
    @State var authoring: PlanningAuthoringContext?
    @State var autopilotApproval: AutopilotApprovalContext?
    @State var checkpointReview: AutopilotCheckpointReview?
    @State var draftTitle = ""
    @State var draftOutcome = ""
    @State var draftCriteria = ""
    @State var autopilotModel = ""
    @State var autopilotTokenBudget = "50000"
    @State var autopilotTurnBudget = "12"
    @State var autopilotToolBudget = "32"
    @State var autopilotCheckpoints = Set<String>()
    @State var saving = false
    @State var autopilotSaving = false

    @State var planningViewMode = "list"
    @State var hoveredPlanningRecordId: String?
    @State var planningSearch = ""
    @State var collapsedPlanningRecordIds = Set<String>()
    @State var planningZoom: CGFloat = 1
    @State var planningFitToView = false
    @State var planningFitScale: CGFloat = 1
    @State var planningShowUnlinked = false
    @State var planningScrollTarget: String?

    let planningNodeWidth: CGFloat = 228
    let planningNodeHeight: CGFloat = 92
    let planningColumnGap: CGFloat = 66
    let planningRowGap: CGFloat = 30
    let planningLaneHeaderHeight: CGFloat = 36

    var body: some View {
        GeometryReader { geometry in
            let compact = geometry.size.width < 900
            HStack(spacing:0) {
                if !compact || model.selectedRecord == nil {
                    planningNavigator
                        .frame(minWidth:compact ? 0 : 520,maxWidth:.infinity)
                        .padding(.leading,compact ? 8 : 12)
                }

            if let selected = model.records.first(where:{$0.id == model.selectedRecord}) {
                ScrollView {
                    VStack(alignment:.leading,spacing:17) {
                        HStack(alignment:.top,spacing:12) {
                            VStack(alignment:.leading,spacing:7) {
                                Text(selected.title).font(.system(size:18,weight:.medium))
                                Text(planningNodeRole(selected))
                                    .font(.system(size:10,weight:.semibold))
                                    .foregroundStyle(ForgePalette.secondary)
                                Text(selected.recordId).font(.system(size:9.5,design:.monospaced))
                                    .foregroundStyle(ForgePalette.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                            Spacer()
                            Button {
                                model.clearRecordSelection()
                            } label: {
                                if compact {
                                    Label("返回规划",systemImage:"chevron.left")
                                        .font(.system(size:11,weight:.medium))
                                } else {
                                    Image(systemName:"xmark")
                                        .font(.system(size:9,weight:.semibold))
                                        .frame(width:24,height:24)
                                }
                            }
                            .buttonStyle(.plain)
                            .help("关闭详情，返回规划")
                            .accessibilityIdentifier("planning.detail.back")
                        }

                        if let recordDetail = model.recordDetail {
                            semanticRecordDetail(recordDetail)
                        }
                    }
                    .frame(maxWidth:.infinity,alignment:.leading)
                    .padding(.horizontal,18).padding(.vertical,20)
                }
                .frame(minWidth:compact ? 0 : 280,
                       idealWidth:compact ? geometry.size.width : 330,
                       maxWidth:compact ? .infinity : 390)
                .overlay(alignment:.leading) {
                    if !compact {
                        Rectangle()
                            .fill(Color.primary.opacity(0.09))
                            .frame(width:1)
                    }
                }
                .padding(.trailing,compact ? 8 : 12)
                .transition(reduceMotion ? .identity : .move(edge:.trailing).combined(with:.opacity))
            }
            }
        }
        .background(ForgePalette.canvas)
        .sheet(item:$authoring) { context in
            planningAuthoringSheet(context)
        }
        .sheet(item:$autopilotApproval) { context in
            autopilotApprovalSheet(context)
        }
        .sheet(item:$checkpointReview) { review in
            AutopilotCheckpointReviewSheet(model:model,review:review) {
                checkpointReview=nil
            }
        }
        .task(id:planningOperationalRefreshKey) {
            guard scenePhase == .active,!model.planningRequirementIds.isEmpty else { return }
            await model.refreshPlanningAutopilotStatuses()
            while !Task.isCancelled {
                do { try await Task.sleep(for:.seconds(12)) }
                catch { return }
                guard !Task.isCancelled else { return }
                await model.refreshPlanningAutopilotStatuses()
            }
        }
    }

    var planningOperationalRefreshKey: String {
        "\(model.repoId ?? "none")|\(model.checkoutId ?? "none")|\(scenePhase == .active ? "active" : "inactive")|\(model.planningRequirementIds.joined(separator:"|"))"
    }

    var planningOverview: some View {
        let requirements=model.records.filter { $0.kind == .requirement }
        let plans=model.records.filter { $0.kind == .plan }
        let openCount=requirements.filter { $0.state == "open" }.count
        let completedCount=requirements.filter { $0.state == "completed" }.count
        return HStack(spacing:12) {
            Image(systemName:"folder")
                .foregroundStyle(ForgePalette.secondary)
            VStack(alignment:.leading,spacing:2) {
                Text("当前项目")
                    .font(.system(size:9))
                    .foregroundStyle(ForgePalette.secondary)
                Text(model.semanticProject?.displayName ?? model.project?.label ?? model.repoId ?? "未选择项目")
                    .font(.system(size:11,weight:.semibold))
                    .lineLimit(1)
            }
            Spacer(minLength:4)
            VStack(alignment:.trailing,spacing:3) {
                Text("需求 \(requirements.count)  ·  计划 \(plans.count)")
                    .font(.system(size:10,weight:.medium))
                Text("开放 \(openCount)  ·  已完成 \(completedCount)")
                    .font(.system(size:9))
                    .foregroundStyle(ForgePalette.secondary)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal,12).padding(.vertical,10)
        
        .accessibilityIdentifier("planning.project.overview")
    }

    var planningNavigator: some View {
        VStack(alignment:.leading,spacing:0) {
            HStack(alignment:.top,spacing:8) {
                Text("规划结构").font(.system(size:13,weight:.semibold))
                Spacer(minLength:4)
                Button { beginRequirement() } label: {
                    Image(systemName:"doc.badge.plus")
                        .frame(width:25,height:25)
                        .background(ForgePalette.softFill,in:RoundedRectangle(cornerRadius:8,style:.continuous))
                }
                .buttonStyle(.plain)
                .help("新建需求")
                .disabled(model.semanticProject?.status != "active")
                Button { beginPlan(requirementId:nil,parentPlanId:nil) } label: {
                    Image(systemName:"plus")
                        .frame(width:25,height:25)
                        .background(ForgePalette.softFill,in:RoundedRectangle(cornerRadius:8,style:.continuous))
                }
                .buttonStyle(.plain)
                .help("新建计划")
                .disabled(model.semanticProject?.status != "active")
            }
            .padding(.horizontal,13).padding(.top,13).padding(.bottom,9)

            planningOverview
                .padding(.horizontal,13).padding(.bottom,12)

            HStack(spacing:8) {
                ForgeSegmentedControl(
                    options: ["map", "list"],
                    selection: $planningViewMode,
                    title: { $0 == "map" ? "关系图" : "列表" }
                )
                .onChange(of:planningViewMode) { mode in
                    guard mode == "map",
                          let selectedId=model.selectedRecord,
                          let selected=model.records.first(where:{$0.id == selectedId}),
                          planningParent(of:selected) == nil,
                          (planningChildrenByParent[selected.id] ?? []).isEmpty else { return }
                    planningShowUnlinked = true
                    planningScrollTarget = selected.id
                }

                HStack(spacing:6) {
                    Image(systemName:"magnifyingglass")
                        .font(.system(size:9.5))
                        .foregroundStyle(ForgePalette.secondary)
                    TextField("搜索需求和计划",text:$planningSearch)
                        .textFieldStyle(.plain)
                        .font(.system(size:10.5))
                        .onSubmit {
                            if let first=planningSearchMatches.first {
                                locatePlanningRecord(first)
                            }
                        }
                        .accessibilityIdentifier("planning.search.field")
                    if !planningSearch.isEmpty {
                        Button {
                            planningSearch = ""
                        } label: {
                            Image(systemName:"xmark.circle.fill")
                                .font(.system(size:9.5))
                                .foregroundStyle(ForgePalette.secondary)
                        }
                        .buttonStyle(.plain)
                        .help("清除")
                    }
                }
                .padding(.horizontal,8)
                .frame(minWidth:110,idealWidth:155,maxWidth:190,minHeight:25)
                .background(ForgePalette.softFill,in:RoundedRectangle(cornerRadius:8,style:.continuous))

                if let focus=planningExecutionFocusRecord,
                   let status=planningExecutionStatus(focus) {
                    Button {
                        locatePlanningRecord(focus)
                    } label: {
                        HStack(spacing:4) {
                            Circle()
                                .fill(planningExecutionColor(status))
                                .frame(width:5.5,height:5.5)
                            Image(systemName:"scope")
                                .font(.system(size:10,weight:.semibold))
                        }
                    }
                    .buttonStyle(.plain)
                    .help("定位执行焦点 · \(planningExecutionLabel(focus,status)) · \(focus.recordId)")
                    .accessibilityLabel("定位执行焦点")
                    .accessibilityValue("\(planningExecutionLabel(focus,status)) · \(focus.recordId)")
                    .accessibilityIdentifier("planning.execution.focus")
                }

                if let refreshError=model.planningAutopilotStatusError {
                    Button {
                        Task { await model.refreshPlanningAutopilotStatuses() }
                    } label: {
                        Image(systemName:"exclamationmark.triangle.fill")
                            .font(.system(size:10))
                            .foregroundStyle(.orange)
                    }
                    .buttonStyle(.plain)
                    .help("执行态刷新失败，点击重试\n\(refreshError)")
                    .accessibilityLabel("执行态刷新失败，点击重试")
                    .accessibilityIdentifier("planning.execution.refresh-error")
                }

                if planningViewMode == "map" {
                    Button {
                        planningFitToView = true
                        planningScrollTarget = "planning.origin"
                    } label: {
                        Image(systemName:"arrow.left.and.right")
                    }
                    .buttonStyle(.plain)
                    .help("适配关系宽度并回到起点")
                    .accessibilityIdentifier("planning.zoom.fit")

                    Button {
                        let base=planningFitToView ? planningFitScale : planningZoom
                        planningZoom = max(0.55,base - 0.1)
                        planningFitToView = false
                    } label: {
                        Image(systemName:"minus.magnifyingglass")
                    }
                    .buttonStyle(.plain)
                    .help("缩小")
                    .accessibilityIdentifier("planning.zoom.out")

                    Text(planningFitToView ? "适配宽度" : "\(Int(planningZoom * 100))%")
                        .font(.system(size:9,design:.monospaced))
                        .foregroundStyle(ForgePalette.secondary)
                        .frame(minWidth:32)

                    Button {
                        let base=planningFitToView ? planningFitScale : planningZoom
                        planningZoom = min(1.6,base + 0.1)
                        planningFitToView = false
                    } label: {
                        Image(systemName:"plus.magnifyingglass")
                    }
                    .buttonStyle(.plain)
                    .help("放大")
                    .accessibilityIdentifier("planning.zoom.in")
                }

                Spacer(minLength:0)

                if planningViewMode == "map",!planningUnlinkedRecords.isEmpty {
                    Button {
                        planningShowUnlinked.toggle()
                        planningFitToView = false
                        planningScrollTarget = "planning.origin"
                    } label: {
                        HStack(spacing:4) {
                            Image(systemName:planningShowUnlinked ? "eye.slash" : "circle.dashed")
                                .font(.system(size:8.5,weight:.semibold))
                            Text(planningShowUnlinked ? "隐藏未关联" : "未关联 \(planningUnlinkedRecords.count)")
                        }
                        .font(.system(size:9,weight:.medium))
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(ForgePalette.secondary)
                    .help(planningShowUnlinked
                          ? "隐藏没有父子关系的 Requirement / Plan"
                          : "显示 \(planningUnlinkedRecords.count) 个没有父子关系的节点")
                    .accessibilityIdentifier("planning.unlinked.toggle")
                }

                if model.selectedRecord != nil {
                    Button("显示全部") { model.clearRecordSelection() }
                        .buttonStyle(.plain)
                        .font(.system(size:9.5,weight:.medium))
                        .foregroundStyle(ForgePalette.accent)
                }
            }
            .padding(.horizontal,13).padding(.bottom,7)

            if !planningSearch.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty {
                planningSearchResults
                    .padding(.horizontal,13)
                    .padding(.top,5)
            }

            planningSelectionContext
                .padding(.horizontal,13)
                .padding(.top,6)

            if planningViewMode == "map" {
                planningRelationLegend
                    .padding(.horizontal,13)
                    .padding(.top,4).padding(.bottom,7)
            }

            Divider().opacity(0.55)

            if model.records.isEmpty {
                VStack(alignment:.leading,spacing:8) {
                    Image(systemName:"sparkles.rectangle.stack")
                        .font(.system(size:18))
                        .foregroundStyle(ForgePalette.secondary)
                    Text("这个项目还没有规划树")
                        .font(.system(size:12,weight:.semibold))
                }
                .padding(15)
                .frame(maxWidth:.infinity,alignment:.leading)
                Spacer(minLength:0)
            } else if planningViewMode == "map" {
                if planningVisibleRecords.isEmpty {
                    VStack(alignment:.leading,spacing:10) {
                        Image(systemName:"point.3.connected.trianglepath.dotted")
                            .font(.system(size:20))
                            .foregroundStyle(ForgePalette.secondary)
                        Text("当前没有父子关系可画")
                            .font(.system(size:12,weight:.semibold))
                        if !planningUnlinkedRecords.isEmpty {
                            Button("显示 \(planningUnlinkedRecords.count) 个未关联节点") {
                                planningShowUnlinked = true
                            }
                            .buttonStyle(.plain)
                            .font(.system(size:10,weight:.semibold))
                            .foregroundStyle(ForgePalette.accent)
                        }
                    }
                    .padding(18)
                    .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.topLeading)
                } else {
                    planningCanvas
                }
            } else {
                planningList
            }
        }
    }

    var planningSearchMatches: [ForgeRecord] {
        let needle=planningSearch.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !needle.isEmpty else { return [] }
        return Array(model.records.filter {
            $0.title.localizedCaseInsensitiveContains(needle)
                || $0.recordId.localizedCaseInsensitiveContains(needle)
        }.prefix(5))
    }

    var planningSearchResults: some View {
        VStack(alignment:.leading,spacing:2) {
            if planningSearchMatches.isEmpty {
                Text("没有匹配节点")
                    .font(.system(size:9.5))
                    .foregroundStyle(ForgePalette.secondary)
                    .padding(.horizontal,8).padding(.vertical,6)
            } else {
                ForEach(planningSearchMatches) { item in
                    Button {
                        locatePlanningRecord(item)
                    } label: {
                        HStack(spacing:7) {
                            Image(systemName:item.kind == .requirement ? "scope" : "arrow.triangle.branch")
                                .font(.system(size:9.5,weight:.semibold))
                            Text(item.title)
                                .font(.system(size:10.5,weight:.medium))
                                .lineLimit(1)
                            Spacer(minLength:4)
                            Text(item.recordId)
                                .font(.system(size:8.5,design:.monospaced))
                                .foregroundStyle(ForgePalette.secondary)
                                .lineLimit(1)
                        }
                        .padding(.horizontal,8).frame(height:27)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("planning.search.result.\(item.recordId)")
                }
            }
        }
        .padding(3)
        .background(ForgePalette.raisedSurface,in:RoundedRectangle(cornerRadius:9,style:.continuous))
        .overlay(RoundedRectangle(cornerRadius:9,style:.continuous).strokeBorder(ForgePalette.hairline,lineWidth:0.75))
    }

    func planningNodeRole(_ item:ForgeRecord) -> String {
        if item.kind == .requirement { return "需求 · Requirement" }
        if item.parentPlanId != nil { return "子计划 · Plan" }
        if item.requirementId != nil { return "主计划 · Plan" }
        return "独立计划 · Plan"
    }

    var planningSelectedPath: [ForgeRecord] {
        guard let selectedId=model.selectedRecord,
              let selected=model.records.first(where:{ $0.id == selectedId }) else { return [] }
        var path:[ForgeRecord]=[selected]
        var cursor:ForgeRecord?=selected
        var visited:Set<String>=[selected.id]
        while let current=cursor,
              let parent=planningParent(of:current),
              visited.insert(parent.id).inserted {
            path.append(parent)
            cursor=parent
        }
        return path.reversed()
    }

    var planningSelectedPathIds: Set<String> {
        Set(planningSelectedPath.map(\.id))
    }

    @ViewBuilder
    var planningSelectionContext: some View {
        if let selectedId=model.selectedRecord,
           let selected=model.records.first(where:{ $0.id == selectedId }) {
            let children=planningChildrenByParent[selected.id] ?? []
            HStack(spacing:8) {
                Image(systemName:"point.3.connected.trianglepath.dotted")
                    .font(.system(size:10,weight:.semibold))
                    .foregroundStyle(ForgePalette.secondary)

                ScrollView(.horizontal,showsIndicators:false) {
                    HStack(spacing:5) {
                        ForEach(Array(planningSelectedPath.enumerated()),id:\.element.id) { index,node in
                            if index > 0 {
                                Image(systemName:"chevron.right")
                                    .font(.system(size:7,weight:.bold))
                                    .foregroundStyle(ForgePalette.secondary.opacity(0.65))
                            }
                            Button {
                                locatePlanningRecord(node)
                            } label: {
                                HStack(spacing:4) {
                                    Image(systemName:node.kind == .requirement ? "scope" : "arrow.triangle.branch")
                                        .font(.system(size:8.5,weight:.semibold))
                                    Text(node.title)
                                        .font(.system(size:9.5,weight:node.id == selected.id ? .semibold : .medium))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(node.id == selected.id ? ForgePalette.ink : ForgePalette.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                Spacer(minLength:4)

                HStack(spacing:5) {
                    Text(planningNodeRole(selected))
                    if !children.isEmpty {
                        Text("·")
                        Text("\(children.count) 个直接子节点")
                    }
                }
                .font(.system(size:9,weight:.medium))
                .foregroundStyle(ForgePalette.secondary)
                .lineLimit(1)
            }
            .padding(.horizontal,9).padding(.vertical,7)
            .background(ForgePalette.softFill,in:RoundedRectangle(cornerRadius:9,style:.continuous))
            .accessibilityIdentifier("planning.selection.path")
        }
    }

    var planningRelationLegend: some View {
        HStack(spacing:7) {
            Label("需求",systemImage:"scope")
            Image(systemName:"arrow.right")
                .font(.system(size:8,weight:.bold))
            Text("根计划")
            Image(systemName:"arrow.right")
                .font(.system(size:8,weight:.bold))
            Text("子计划")
            Spacer(minLength:4)
        }
        .font(.system(size:9.2,weight:.medium))
        .foregroundStyle(ForgePalette.secondary)
        .accessibilityIdentifier("planning.relationship.legend")
    }

    func locatePlanningRecord(_ item:ForgeRecord) {
        var cursor:ForgeRecord?=item
        var visited=Set<String>()
        while let current=cursor,visited.insert(current.id).inserted {
            if let parent=planningParent(of:current) {
                collapsedPlanningRecordIds.remove(parent.id)
                cursor=parent
            } else {
                cursor=nil
            }
        }
        if planningParent(of:item) == nil,
           (planningChildrenByParent[item.id] ?? []).isEmpty {
            planningShowUnlinked = true
        }
        planningSearch=""
        planningScrollTarget=item.id
        Task { await model.openRecord(item.id) }
    }

    var planningListVisibleRecords: [ForgeRecord] {
        // planningRecords is canonical preorder: hiding a collapsed parent's
        // descendants requires no second graph or relationship state.
        var result:[ForgeRecord]=[]
        var hiddenBelowDepth:Int?
        for item in model.records {
            if let depth=hiddenBelowDepth {
                if item.depth > depth { continue }
                hiddenBelowDepth=nil
            }
            result.append(item)
            if collapsedPlanningRecordIds.contains(item.id) {
                hiddenBelowDepth=item.depth
            }
        }
        return result
    }

    var planningList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment:.leading,spacing:5) {
                    ForEach(planningListVisibleRecords) { item in
                        planningListRow(item).id(item.id)
                    }
                }
                .padding(10)
            }
            .scrollIndicators(.visible)
            .onChange(of:planningScrollTarget) { target in
                guard planningViewMode == "list",let target else { return }
                DispatchQueue.main.async {
                    withAnimation(reduceMotion ? nil : .easeInOut(duration:0.18)) {
                        proxy.scrollTo(target,anchor:.center)
                    }
                    planningScrollTarget=nil
                }
            }
        }
    }

    func planningListRow(_ item:ForgeRecord) -> some View {
        let parent=planningParent(of:item)
        let children=planningChildrenByParent[item.id] ?? []
        let collapsed=collapsedPlanningRecordIds.contains(item.id)
        return HStack(spacing:4) {
            Button {
                Task { await model.openRecord(item.id) }
            } label: {
                HStack(alignment:.center,spacing:10) {
                    Image(systemName:item.kind == .requirement ? "scope" :
                          item.parentPlanId != nil ? "arrow.turn.down.right" : "arrow.triangle.branch")
                        .symbolRenderingMode(.hierarchical)
                        .font(.system(size:12,weight:.medium))
                        .foregroundStyle(item.kind == .requirement ? ForgePalette.ink : ForgePalette.secondary)
                        .frame(width:19,height:20)
                    VStack(alignment:.leading,spacing:4) {
                        HStack(spacing:7) {
                            Text(planningNodeRole(item))
                                .font(.system(size:9,weight:.semibold))
                                .foregroundStyle(ForgePalette.secondary)
                            if item.kind == .requirement,!item.state.isEmpty {
                                Text(item.state == "completed" ? "已完成" :
                                     item.state == "open" ? "开放" :
                                     item.state == "cancelled" ? "已取消" : item.state)
                                    .font(.system(size:9,weight:.medium))
                                    .foregroundStyle(ForgePalette.secondary)
                            }
                            if let status=planningExecutionStatus(item) {
                                Text(planningExecutionLabel(item,status))
                                    .font(.system(size:9,weight:.semibold))
                                    .foregroundStyle(planningExecutionColor(status))
                                    .help(planningExecutionHelp(item,status))
                            }
                            if let parent {
                                Text("属于 \(parent.title)")
                                    .font(.system(size:9))
                                    .foregroundStyle(ForgePalette.secondary)
                                    .lineLimit(1)
                            }
                        }
                        Text(item.title)
                            .font(.system(size:item.kind == .requirement ? 13 : 12.5,
                                          weight:item.kind == .requirement ? .semibold : .medium))
                            .foregroundStyle(ForgePalette.ink)
                            .lineLimit(2).multilineTextAlignment(.leading)
                        Text(item.recordId)
                            .font(.system(size:9,design:.monospaced))
                            .foregroundStyle(ForgePalette.secondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength:0)
                }
                .padding(.horizontal,8).padding(.vertical,9)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("semantic.record.\(item.kind.rawValue).\(item.recordId)")

            if !children.isEmpty {
                Button {
                    if collapsed {
                        collapsedPlanningRecordIds.remove(item.id)
                    } else {
                        collapsedPlanningRecordIds.insert(item.id)
                    }
                } label: {
                    HStack(spacing:4) {
                        Text("\(children.count)")
                            .font(.system(size:9,weight:.medium,design:.monospaced))
                        Image(systemName:collapsed ? "chevron.right" : "chevron.down")
                            .font(.system(size:9,weight:.semibold))
                    }
                    .foregroundStyle(ForgePalette.secondary)
                    .frame(minWidth:38,minHeight:34)
                    .background(ForgePalette.softFill,
                                in:RoundedRectangle(cornerRadius:8,style:.continuous))
                }
                .buttonStyle(.plain)
                .help(collapsed ? "展开 \(children.count) 个直接子节点" : "折叠 \(children.count) 个直接子节点")
                .accessibilityLabel(collapsed ? "展开子节点" : "折叠子节点")
                .accessibilityIdentifier("planning.list.children.\(item.recordId)")
                .padding(.trailing,8)
            }
        }
        .padding(.leading,CGFloat(min(item.depth,6) * 18))
        .frame(maxWidth:.infinity,alignment:.leading)
        .background(item.id == model.selectedRecord ? ForgePalette.selectionStrong :
                    item.kind == .requirement ? ForgePalette.raisedSurface : ForgePalette.softFill.opacity(0.45),
                    in:RoundedRectangle(cornerRadius:10,style:.continuous))
        .overlay(alignment:.leading) {
            if item.kind == .requirement {
                RoundedRectangle(cornerRadius:1.5)
                    .fill(ForgePalette.accent.opacity(0.46))
                    .frame(width:3)
                    .padding(.leading,2)
            }
        }
    }

















    func beginRequirement() {
        draftTitle = ""
        draftOutcome = ""
        draftCriteria = ""
        authoring = PlanningAuthoringContext(kind:.requirement,requirementId:nil,parentPlanId:nil)
    }

    func beginPlan(requirementId:String?,parentPlanId:String?) {
        draftTitle = ""
        draftOutcome = ""
        draftCriteria = ""
        authoring = PlanningAuthoringContext(kind:.plan,requirementId:requirementId,parentPlanId:parentPlanId)
    }

    @ViewBuilder
    func planningAuthoringSheet(_ context: PlanningAuthoringContext) -> some View {
        VStack(alignment:.leading,spacing:16) {
            HStack {
                Text(authoringTitle(context)).font(.system(size:18,weight:.semibold))
                Spacer()
                Button { authoring = nil } label: { Image(systemName:"xmark") }
                    .buttonStyle(.plain).disabled(saving)
            }

            if context.kind == .requirement {
                VStack(alignment:.leading,spacing:6) {
                    Text("标题").font(.system(size:11,weight:.medium))
                    TextField("例如：实现无人值守规划",text:$draftTitle)
                        .forgeInputSurface(cornerRadius:8)
                }
            }

            VStack(alignment:.leading,spacing:6) {
                Text("目标")
                    .font(.system(size:11,weight:.medium))
                TextEditor(text:$draftOutcome)
                    .accessibilityLabel("目标")
                    .accessibilityIdentifier("planning.authoring.goal")
                    .font(.system(size:12))
                    .frame(height:92)
                    .padding(6)
                    .background(ForgePalette.softFill,in:RoundedRectangle(cornerRadius:9,style:.continuous))
            }

            if context.kind == .requirement {
                VStack(alignment:.leading,spacing:6) {
                    Text("验收标准（每行一条，可选）").font(.system(size:11,weight:.medium))
                    TextEditor(text:$draftCriteria)
                        .font(.system(size:12))
                        .frame(height:82)
                        .padding(6)
                        .background(ForgePalette.softFill,in:RoundedRectangle(cornerRadius:9,style:.continuous))
                }
            }

            HStack {
                Text("只创建需求和计划，不会开始执行。")
                    .font(.system(size:10.5)).foregroundStyle(ForgePalette.secondary)
                Spacer()
                Button("取消") { authoring = nil }
                    .buttonStyle(.forgeSecondary)
                    .disabled(saving)
                Button(saving ? "创建中…" : "创建") { submitAuthoring(context) }
                    .buttonStyle(.forgePrimary)
                    .disabled(saving || draftOutcome.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty ||
                              (context.kind == .requirement && draftTitle.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty))
            }
        }
        .padding(20)
        .frame(width:460)
        .interactiveDismissDisabled(saving)
    }

    func authoringTitle(_ context: PlanningAuthoringContext) -> String {
        if context.kind == .requirement { return "新建需求" }
        if context.parentPlanId != nil { return "细化子计划" }
        if context.requirementId != nil { return "新建根计划" }
        return "新建计划"
    }

    func submitAuthoring(_ context: PlanningAuthoringContext) {
        guard !saving else { return }
        saving = true
        Task {
            let created: String?
            switch context.kind {
            case .requirement:
                created = await model.createRequirement(
                    title:draftTitle,
                    outcome:draftOutcome,
                    acceptanceCriteria:draftCriteria.components(separatedBy:.newlines)
                )
            case .plan:
                created = await model.createPlan(
                    objective:draftOutcome,
                    requirementId:context.requirementId,
                    parentPlanId:context.parentPlanId
                )
            }
            saving = false
            if created != nil { authoring = nil }
        }
    }

    @ViewBuilder
    func semanticRecordDetail(_ detail: SemanticRecordDetail) -> some View {
        Group {
            switch detail {
        case .requirement(let requirement):
            VStack(alignment:.leading,spacing:16) {
                HStack(spacing:9) {
                    Button {
                        model.bindCurrentThreadPlanningContext(
                            requirementId:requirement.requirementId,
                            planId:nil,
                            projectId:model.selectedProjectId,
                            repoId:model.projectRepositoryId
                        )
                        if model.error == nil { model.show(.agent) }
                    } label: {
                        Label("在当前会话中继续",systemImage:"arrow.turn.down.right")
                    }
                    .buttonStyle(.forgePrimary)
                    .disabled(model.busy || model.thread == nil)
                    .help("将此需求关联到当前会话，不会修改需求内容。")
                    .accessibilityIdentifier("planning.requirement.use-current")

                    Button {
                        model.newThreadForRequirement(requirement.requirementId)
                    } label: {
                        Label("新建会话",systemImage:"plus.bubble")
                    }
                    .buttonStyle(.forgeText)
                    .disabled(model.busy)

                    Menu {
                        Button {
                            beginPlan(requirementId:requirement.requirementId,parentPlanId:nil)
                        } label: {
                            Label("添加根计划",systemImage:"plus")
                        }
                    } label: {
                        Image(systemName:"ellipsis")
                            .frame(width:24,height:24)
                    }
                    .menuStyle(.borderlessButton).menuIndicator(.hidden)
                    .fixedSize()
                }

                semanticSection("目标") {
                    Text(requirement.outcomeStatement.isEmpty ? "尚未填写目标。" : requirement.outcomeStatement)
                        .font(.system(size:13,weight:.medium))
                        .lineSpacing(4)
                        .textSelection(.enabled)
                }

                if !requirement.progressSummary.isEmpty {
                    semanticSection("当前进度") {
                        Text(requirement.progressSummary)
                            .font(.system(size:12.5))
                            .lineSpacing(4)
                            .textSelection(.enabled)
                    }
                }

                if !requirement.remainingWork.isEmpty {
                    semanticSection("下一步") {
                        VStack(alignment:.leading,spacing:8) {
                            ForEach(Array(requirement.remainingWork.enumerated()),id:\.offset) { index, value in
                                HStack(alignment:.top,spacing:9) {
                                    Text("\(index + 1)")
                                        .font(.system(size:9.5,weight:.semibold,design:.rounded))
                                        .foregroundStyle(ForgePalette.secondary)
                                        .frame(width:17,height:17)
                                        .background(ForgePalette.softFill,in:Circle())
                                    Text(value)
                                        .font(.system(size:12))
                                        .lineSpacing(3)
                                        .textSelection(.enabled)
                                }
                            }
                        }
                    }
                }

                autopilotSection(requirement)

                if !requirement.acceptanceCriteria.isEmpty {
                    DisclosureGroup {
                        semanticBulletList(requirement.acceptanceCriteria)
                            .padding(.top,8)
                    } label: {
                        HStack {
                            Text("验收标准")
                            Spacer()
                            Text("\(requirement.acceptanceCriteria.count)")
                                .foregroundStyle(.tertiary)
                        }
                        .font(.system(size:11,weight:.semibold))
                        .foregroundStyle(ForgePalette.secondary)
                    }
                    .padding(.vertical,11)
                    .overlay(alignment:.top) {
                        Rectangle().fill(Color.primary.opacity(0.10)).frame(height:1)
                    }
                }

                DisclosureGroup("记录信息") {
                    VStack(alignment:.leading,spacing:6) {
                        Text(requirement.requirementId)
                            .textSelection(.enabled)
                        Text("版本 r\(requirement.revision) · \(requirement.state)")
                    }
                    .font(.system(size:9.5,design:.monospaced))
                    .foregroundStyle(.tertiary)
                    .padding(.top,7)
                }
                .font(.system(size:10.5,weight:.medium))
                .foregroundStyle(ForgePalette.secondary)
            }

        case .plan(let plan):
            VStack(alignment:.leading,spacing:16) {
                HStack(spacing:9) {
                    Button {
                        model.bindCurrentThreadPlanningContext(
                            requirementId:plan.requirementId,
                            planId:plan.planId,
                            projectId:model.selectedProjectId,
                            repoId:model.projectRepositoryId
                        )
                        if model.error == nil { model.show(.agent) }
                    } label: {
                        Label("在当前会话中继续",systemImage:"arrow.turn.down.right")
                    }
                    .buttonStyle(.forgePrimary)
                    .disabled(model.busy || model.thread == nil)
                    .help("将此计划关联到当前会话，不会修改计划内容。")
                    .accessibilityIdentifier("planning.plan.use-current")

                    Button {
                        model.newThreadForPlan(plan)
                    } label: {
                        Label("新建会话",systemImage:"plus.bubble")
                    }
                    .buttonStyle(.forgeText)
                    .disabled(model.busy)

                    Menu {
                        Button {
                            beginPlan(requirementId:plan.requirementId,parentPlanId:plan.planId)
                        } label: {
                            Label("细化子计划",systemImage:"arrow.turn.down.right")
                        }
                    } label: {
                        Image(systemName:"ellipsis")
                            .frame(width:24,height:24)
                    }
                    .menuStyle(.borderlessButton).menuIndicator(.hidden)
                    .fixedSize()
                }

                semanticSection("目标") {
                    Text(plan.goal.isEmpty ? "未提供目标。" : plan.goal)
                        .font(.system(size:13,weight:.medium))
                        .lineSpacing(4)
                        .textSelection(.enabled)
                }

                if !plan.items.isEmpty {
                    semanticSection("实施顺序") {
                        VStack(alignment:.leading,spacing:10) {
                            ForEach(Array(plan.items.enumerated()),id:\.element.id) { index,item in
                                HStack(alignment:.top,spacing:9) {
                                    Text("\(index + 1)")
                                        .font(.system(size:9.5,weight:.semibold,design:.rounded))
                                        .foregroundStyle(ForgePalette.secondary)
                                        .frame(width:17,height:17)
                                        .background(ForgePalette.softFill,in:Circle())
                                    VStack(alignment:.leading,spacing:3) {
                                        Text(item.objective)
                                            .font(.system(size:12.5))
                                            .lineSpacing(3)
                                        Text(item.id)
                                            .font(.system(size:9,design:.monospaced))
                                            .foregroundStyle(.tertiary)
                                    }
                                }
                            }
                        }
                    }
                }

                if plan.parentPlanId != nil || plan.requirementId != nil {
                    semanticSection("关系") {
                        VStack(alignment:.leading,spacing:5) {
                            if let parentPlanId=plan.parentPlanId,!parentPlanId.isEmpty {
                                semanticRelationButton(
                                    title:"上级计划",
                                    id:parentPlanId,
                                    systemImage:"arrow.turn.up.left"
                                ) {
                                    Task { await model.openPlan(parentPlanId) }
                                }
                            }
                            if let requirementId=plan.requirementId,!requirementId.isEmpty {
                                semanticRelationButton(
                                    title:"所属需求",
                                    id:requirementId,
                                    systemImage:"doc.text"
                                ) {
                                    Task { await model.openRequirement(requirementId) }
                                }
                            }
                        }
                    }
                }

                if !plan.resolvedDecisions.isEmpty || !plan.nonGoals.isEmpty {
                    DisclosureGroup("决策与边界") {
                        VStack(alignment:.leading,spacing:13) {
                            if !plan.resolvedDecisions.isEmpty {
                                VStack(alignment:.leading,spacing:7) {
                                    Text("已确认决策")
                                        .font(.system(size:10.5,weight:.semibold))
                                        .foregroundStyle(ForgePalette.secondary)
                                    semanticBulletList(plan.resolvedDecisions)
                                }
                            }
                            if !plan.nonGoals.isEmpty {
                                VStack(alignment:.leading,spacing:7) {
                                    Text("不做")
                                        .font(.system(size:10.5,weight:.semibold))
                                        .foregroundStyle(ForgePalette.secondary)
                                    semanticBulletList(plan.nonGoals)
                                }
                            }
                        }
                        .padding(.top,9)
                    }
                    .font(.system(size:11,weight:.semibold))
                    .foregroundStyle(ForgePalette.secondary)
                    .padding(.vertical,11)
                    .overlay(alignment:.top) {
                        Rectangle().fill(Color.primary.opacity(0.10)).frame(height:1)
                    }
                }

                DisclosureGroup("记录信息") {
                    VStack(alignment:.leading,spacing:6) {
                        Text(plan.planId).textSelection(.enabled)
                        Text("revision \(plan.revision)")
                        if let source=plan.sourceBasisRevision,!source.isEmpty {
                            Text("source \(source)").textSelection(.enabled)
                        }
                    }
                    .font(.system(size:9.5,design:.monospaced))
                    .foregroundStyle(.tertiary)
                    .padding(.top,7)
                }
                .font(.system(size:10.5,weight:.medium))
                .foregroundStyle(ForgePalette.secondary)
            }
        }
    }
        }

    func semanticRelationButton(
        title:String,
        id:String,
        systemImage:String,
        action:@escaping () -> Void
    ) -> some View {
        Button(action:action) {
            HStack(spacing:7) {
                Image(systemName:systemImage)
                    .font(.system(size:9.5))
                    .foregroundStyle(ForgePalette.secondary)
                    .frame(width:16)
                Text(title)
                    .font(.system(size:11,weight:.medium))
                Text(id)
                    .font(.system(size:9.5,design:.monospaced))
                    .foregroundStyle(.tertiary)
                    .lineLimit(1).truncationMode(.middle)
                Spacer(minLength:0)
                Image(systemName:"chevron.right")
                    .font(.system(size:8.5,weight:.semibold))
                    .foregroundStyle(.tertiary)
            }
            .frame(height:29)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    func semanticSection<Content:View>(_ title:String,@ViewBuilder content:() -> Content) -> some View {
        VStack(alignment:.leading,spacing:9) {
            Text(title).font(.system(size:11,weight:.semibold)).foregroundStyle(ForgePalette.secondary)
            content()
        }
        .padding(.vertical,12)
        .frame(maxWidth:.infinity,alignment:.leading)
        .overlay(alignment:.top) {
            Rectangle()
                .fill(Color.primary.opacity(0.10))
                .frame(height:1)
        }
    }

    func semanticBulletList(_ values:[String]) -> some View {
        VStack(alignment:.leading,spacing:7) {
            ForEach(Array(values.enumerated()),id:\.offset) { _, value in
                HStack(alignment:.top,spacing:8) {
                    Circle().frame(width:4,height:4).padding(.top,6)
                    Text(value).font(.system(size:12)).lineSpacing(3).textSelection(.enabled)
                }
            }
        }
    }
}
