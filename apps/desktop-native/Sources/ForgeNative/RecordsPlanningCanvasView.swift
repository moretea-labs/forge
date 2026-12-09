import SwiftUI

extension RecordsPane {
var planningCanvas: some View {
        GeometryReader { viewport in
            let positions = planningCanvasPositions
            let size = planningCanvasSize
            let scale = planningCanvasScale(viewport:viewport.size,content:size)
            let focusIds = planningFocusIds
            let selectedPathIds = planningSelectedPathIds
            let hasSelection = model.selectedRecord != nil
            let columnStep = planningNodeWidth + planningColumnGap
            let maxX = positions.values.map(\.x).max() ?? 0
            let maxDepth = max(0,Int((maxX / max(CGFloat(1),columnStep)).rounded()))

            ScrollViewReader { proxy in
                ScrollView([.horizontal,.vertical]) {
                    ZStack(alignment:.topLeading) {
                        Color.clear
                            .frame(width:1,height:1)
                            .position(x:1,y:1)
                            .id("planning.origin")

                        ForEach(0...maxDepth,id:\.self) { depth in
                            let x=CGFloat(depth) * columnStep
                            RoundedRectangle(cornerRadius:12,style:.continuous)
                                .fill(depth.isMultiple(of:2) ? ForgePalette.softFill.opacity(0.75) : ForgePalette.softFill.opacity(0.42))
                                .frame(width:planningNodeWidth,height:size.height)
                                .offset(x:x,y:0)

                            VStack(alignment:.leading,spacing:2) {
                                Text(depth == 0 ? "起点" : "Plan 第 \(depth) 层")
                                    .font(.system(size:9.5,weight:.semibold))
                                    .foregroundStyle(ForgePalette.ink.opacity(0.82))
                                Text(depth == 0 ? "Requirement / 独立 Plan" : "沿箭头读取父子关系")
                                    .font(.system(size:8.3))
                                    .foregroundStyle(ForgePalette.secondary)
                            }
                            .padding(.horizontal,9)
                            .offset(x:x,y:7)
                        }

                        Canvas { context, _ in
                            for item in planningVisibleRecords {
                                guard let child = positions[item.id],
                                      let parent = planningParent(of:item),
                                      let parentPoint = positions[parent.id] else { continue }
                                let start = CGPoint(
                                    x:parentPoint.x + planningNodeWidth,
                                    y:parentPoint.y + planningNodeHeight / 2
                                )
                                let end = CGPoint(
                                    x:child.x,
                                    y:child.y + planningNodeHeight / 2
                                )
                                let bend = max(start.x + 24,(start.x + end.x) / 2)
                                var path = Path()
                                path.move(to:start)
                                path.addCurve(
                                    to:end,
                                    control1:CGPoint(x:bend,y:start.y),
                                    control2:CGPoint(x:bend,y:end.y)
                                )
                                let onSelectedPath = hasSelection
                                    && selectedPathIds.contains(item.id)
                                    && selectedPathIds.contains(parent.id)
                                let structurallyRelated = !hasSelection
                                    || (focusIds.contains(item.id) && focusIds.contains(parent.id))
                                let edgeColor = onSelectedPath
                                    ? ForgePalette.accent.opacity(0.82)
                                    : (structurallyRelated
                                        ? ForgePalette.accent.opacity(hasSelection ? 0.34 : 0.26)
                                        : ForgePalette.secondary.opacity(0.14))
                                let edgeWidth: CGFloat = onSelectedPath ? 2.35 : (structurallyRelated ? 1.45 : 1)
                                context.stroke(
                                    path,
                                    with:.color(edgeColor),
                                    style:StrokeStyle(lineWidth:edgeWidth,lineCap:.round)
                                )
                                let arrowSize: CGFloat = onSelectedPath ? 7 : (structurallyRelated ? 6 : 5)
                                var arrow = Path()
                                arrow.move(to:end)
                                arrow.addLine(to:CGPoint(x:end.x - arrowSize,y:end.y - arrowSize * 0.72))
                                arrow.move(to:end)
                                arrow.addLine(to:CGPoint(x:end.x - arrowSize,y:end.y + arrowSize * 0.72))
                                context.stroke(
                                    arrow,
                                    with:.color(edgeColor),
                                    style:StrokeStyle(lineWidth:edgeWidth,lineCap:.round,lineJoin:.round)
                                )
                            }
                        }
                        .frame(width:size.width,height:size.height)

                        ForEach(planningVisibleRecords) { item in
                            if let child=positions[item.id],
                               let parent=planningParent(of:item),
                               let parentPoint=positions[parent.id] {
                                let onSelectedPath = hasSelection
                                    && selectedPathIds.contains(item.id)
                                    && selectedPathIds.contains(parent.id)
                                let structurallyRelated = !hasSelection
                                    || (focusIds.contains(item.id) && focusIds.contains(parent.id))
                                if structurallyRelated {
                                let startX=parentPoint.x + planningNodeWidth
                                let endX=child.x
                                let midX=(startX + endX) / 2
                                let midY=((parentPoint.y + child.y) / 2) + planningNodeHeight / 2
                                Text(parent.kind == .requirement ? "拥有" : "细化")
                                    .font(.system(size:7.8,weight:.semibold))
                                    .foregroundStyle(onSelectedPath ? ForgePalette.accent : ForgePalette.secondary)
                                    .padding(.horizontal,5).padding(.vertical,2)
                                    .background(ForgePalette.raisedSurface.opacity(0.94),in:Capsule())
                                    .overlay(Capsule().stroke(
                                        (onSelectedPath ? ForgePalette.accent : ForgePalette.secondary).opacity(0.18),
                                        lineWidth:0.6
                                    ))
                                    .position(x:midX,y:midY)
                                }
                            }
                        }

                        ForEach(planningVisibleRecords) { item in
                            if let point = positions[item.id] {
                                planningCanvasNode(item,focused:!hasSelection || focusIds.contains(item.id))
                                    .offset(x:point.x,y:point.y)
                                    .id(item.id)
                            }
                        }
                    }
                    .frame(width:size.width,height:size.height,alignment:.topLeading)
                    .scaleEffect(scale,anchor:.topLeading)
                    .frame(width:size.width * scale,height:size.height * scale,alignment:.topLeading)
                    .padding(12)
                }
                .scrollIndicators(.visible)
                .onChange(of:planningScrollTarget) { target in
                    guard let target else { return }
                    DispatchQueue.main.async {
                        withAnimation(reduceMotion ? nil : .easeInOut(duration:0.18)) {
                            proxy.scrollTo(target,anchor:.center)
                        }
                        planningScrollTarget=nil
                    }
                }
                .onAppear {
                    planningFitScale=scale
                }
                .onChange(of:scale) { newScale in
                    planningFitScale=newScale
                }
                .overlay(alignment:.bottomLeading) {
                    HStack(spacing:7) {
                        if !collapsedPlanningRecordIds.isEmpty {
                            Button("展开全部") {
                                collapsedPlanningRecordIds.removeAll()
                            }
                            .buttonStyle(.plain)
                            .font(.system(size:9,weight:.medium))
                            .accessibilityIdentifier("planning.expand.all")
                            Divider().frame(height:10)
                        }
                        Text(planningFitToView ? "适配宽度 · \(Int(scale * 100))%" : "\(Int(scale * 100))%")
                    }
                    .font(.system(size:9,design:.monospaced))
                    .foregroundStyle(ForgePalette.secondary.opacity(0.86))
                    .padding(.horizontal,10).padding(.vertical,6)
                    .background(ForgePalette.raisedSurface,in:Capsule())
                    .overlay(Capsule().strokeBorder(ForgePalette.hairline,lineWidth:0.75))
                    .padding(10)
                }
            }
        }
    }
func planningCanvasScale(viewport:CGSize,content:CGSize) -> CGFloat {
        guard planningFitToView else { return planningZoom }
        let width=max(1,viewport.width - 28)
        let fit=width / max(1,content.width)
        return min(1,max(0.72,fit))
    }
var planningChildrenByParent: [String:[ForgeRecord]] {
        var result:[String:[ForgeRecord]] = [:]
        for item in model.records {
            guard let parent=planningParent(of:item) else { continue }
            result[parent.id,default:[]].append(item)
        }
        return result
    }
var planningUnlinkedRecords: [ForgeRecord] {
        let children=planningChildrenByParent
        return model.records.filter {
            planningParent(of:$0) == nil && (children[$0.id] ?? []).isEmpty
        }
    }
var planningGraphRecords: [ForgeRecord] {
        guard !planningShowUnlinked else { return model.records }
        let children=planningChildrenByParent
        return model.records.filter {
            planningParent(of:$0) != nil || !(children[$0.id] ?? []).isEmpty
        }
    }
var planningVisibleRecords: [ForgeRecord] {
        let children=planningChildrenByParent
        let graphRecords=planningGraphRecords
        let graphIds=Set(graphRecords.map(\.id))
        var result:[ForgeRecord]=[]
        var visited=Set<String>()

        func append(_ item:ForgeRecord) {
            guard graphIds.contains(item.id),visited.insert(item.id).inserted else { return }
            result.append(item)
            guard !collapsedPlanningRecordIds.contains(item.id) else { return }
            for child in children[item.id] ?? [] where graphIds.contains(child.id) {
                append(child)
            }
        }

        for root in graphRecords where planningParent(of:root) == nil {
            append(root)
        }
        return result
    }
var planningCanvasPositions: [String:CGPoint] {
        let children=planningChildrenByParent
        let visible=planningVisibleRecords
        let visibleIds=Set(visible.map(\.id))
        let rowStep=planningNodeHeight + planningRowGap
        let columnStep=planningNodeWidth + planningColumnGap
        var positions:[String:CGPoint] = [:]
        var placed=Set<String>()
        var visiting=Set<String>()
        var nextLeaf:CGFloat=0

        func place(_ item:ForgeRecord,depth:Int) -> CGFloat {
            if let existing=positions[item.id] {
                return existing.y + planningNodeHeight / 2
            }
            if visiting.contains(item.id) {
                let center=planningLaneHeaderHeight + nextLeaf * rowStep + planningNodeHeight / 2
                nextLeaf += 1
                positions[item.id]=CGPoint(x:CGFloat(depth) * columnStep,y:center - planningNodeHeight / 2)
                placed.insert(item.id)
                return center
            }

            visiting.insert(item.id)
            let childItems=(children[item.id] ?? []).filter {
                visibleIds.contains($0.id) && !placed.contains($0.id)
            }
            let center:CGFloat
            if childItems.isEmpty {
                center=planningLaneHeaderHeight + nextLeaf * rowStep + planningNodeHeight / 2
                nextLeaf += 1
            } else {
                let centers=childItems.map { place($0,depth:depth + 1) }
                center=((centers.first ?? 0) + (centers.last ?? 0)) / 2
            }
            visiting.remove(item.id)
            if !placed.contains(item.id) {
                positions[item.id]=CGPoint(x:CGFloat(depth) * columnStep,y:center - planningNodeHeight / 2)
                placed.insert(item.id)
            }
            return positions[item.id]!.y + planningNodeHeight / 2
        }

        let roots=visible.filter { planningParent(of:$0) == nil }
        for root in roots where !placed.contains(root.id) {
            _=place(root,depth:0)
            nextLeaf += 0.35
        }
        for item in visible where !placed.contains(item.id) {
            _=place(item,depth:0)
            nextLeaf += 0.35
        }
        return positions
    }
var planningCanvasSize: CGSize {
        let positions=planningCanvasPositions
        let maxX=positions.values.map(\.x).max() ?? 0
        let maxY=positions.values.map(\.y).max() ?? 0
        return CGSize(
            width:max(380,maxX + planningNodeWidth),
            height:max(300,maxY + planningNodeHeight)
        )
    }
var planningFocusIds: Set<String> {
        guard let selectedId=model.selectedRecord,
              let selected=model.records.first(where:{ $0.id == selectedId }) else {
            return Set(model.records.map(\.id))
        }
        let children=planningChildrenByParent
        var result:Set<String>=[selected.id]

        var cursor:ForgeRecord?=selected
        var ancestorGuard=Set<String>()
        while let current=cursor,
              ancestorGuard.insert(current.id).inserted,
              let parent=planningParent(of:current) {
            result.insert(parent.id)
            cursor=parent
        }

        var stack=children[selected.id] ?? []
        while let child=stack.popLast() {
            guard result.insert(child.id).inserted else { continue }
            stack.append(contentsOf:children[child.id] ?? [])
        }
        return result
    }
func planningParent(of item:ForgeRecord) -> ForgeRecord? {
        guard item.kind == .plan else { return nil }
        if let parentId = item.parentPlanId,!parentId.isEmpty {
            return model.records.first { $0.kind == .plan && $0.recordId == parentId }
        }
        if let requirementId = item.requirementId,!requirementId.isEmpty {
            return model.records.first { $0.kind == .requirement && $0.recordId == requirementId }
        }
        return nil
    }
var planningExecutionFocusRecord: ForgeRecord? {
        let activeStates:Set<String>=["running","paused","blocked","failed"]
        for item in model.records where item.kind == .plan {
            guard let status=planningExecutionStatus(item),
                  activeStates.contains(status.runStatus ?? "") else { continue }
            return item
        }
        for item in model.records where item.kind == .requirement {
            guard let status=model.planningAutopilotStatuses[item.recordId] else { continue }
            if status.requiresReapproval || activeStates.contains(status.runStatus ?? "") {
                return item
            }
        }
        return nil
    }
func planningExecutionStatus(_ item:ForgeRecord) -> AutopilotStatusDetail? {
        let requirementId = item.kind == .requirement ? item.recordId : item.requirementId
        guard let requirementId,
              let status=model.planningAutopilotStatuses[requirementId] else { return nil }
        if item.kind == .plan {
            guard status.currentPlanId == item.recordId,
                  ["running","paused","blocked","failed"].contains(status.runStatus ?? "") else { return nil }
        } else if !status.authorized && status.runStatus == nil && !status.requiresReapproval {
            return nil
        }
        return status
    }
func planningExecutionLabel(_ item:ForgeRecord,_ status:AutopilotStatusDetail) -> String {
        if status.requiresReapproval { return "需重新批准" }
        if item.kind == .plan,
           status.runStatus == "paused",
           status.stopReason == "human_checkpoint:\(item.recordId)" {
            return "等待确认"
        }
        if item.kind == .requirement,
           status.runStatus == "paused",
           status.stopReason?.hasPrefix("human_checkpoint:") == true {
            return "等待确认"
        }
        switch status.runStatus {
        case "running": return status.runtimeActive ? (item.kind == .plan ? "当前执行" : "执行中") : "运行未激活"
        case "paused": return item.kind == .plan ? "当前暂停" : "已暂停"
        case "blocked": return item.kind == .plan ? "当前受阻" : "受阻"
        case "failed": return item.kind == .plan ? "当前失败" : "失败"
        case "completed": return "已完成"
        case "cancelled": return "已取消"
        default: return status.authorized ? "已批准" : "未授权"
        }
    }
func planningExecutionColor(_ status:AutopilotStatusDetail) -> Color {
        if status.requiresReapproval { return .orange }
        switch status.runStatus {
        case "running": return status.runtimeActive ? .green : .orange
        case "paused","blocked","failed": return .orange
        case "completed": return .green
        default: return status.authorized ? ForgePalette.accent : ForgePalette.secondary
        }
    }
func planningExecutionHelp(_ item:ForgeRecord,_ status:AutopilotStatusDetail) -> String {
        var parts=[planningExecutionLabel(item,status)]
        if let summary=status.lastSummary,!summary.isEmpty { parts.append(summary) }
        if let reason=status.stopReason,!reason.isEmpty { parts.append(reason) }
        return parts.joined(separator:" · ")
    }
func planningCanvasNode(_ item:ForgeRecord,focused:Bool) -> some View {
        let selected = item.id == model.selectedRecord
        let hovered = hoveredPlanningRecordId == item.id
        let children=planningChildrenByParent[item.id] ?? []
        let collapsed=collapsedPlanningRecordIds.contains(item.id)
        let execution=planningExecutionStatus(item)
        let nodeBackground:Color = selected
            ? ForgePalette.selectionStrong
            : (item.kind == .requirement ? ForgePalette.accent.opacity(0.075) : ForgePalette.raisedSurface.opacity(0.78))
        return ZStack(alignment:.bottomTrailing) {
            Button {
                Task { await model.openRecord(item.id) }
            } label: {
                VStack(alignment:.leading,spacing:7) {
                    HStack(spacing:6) {
                        Image(systemName:item.kind == .requirement ? "scope" : "arrow.triangle.branch")
                            .symbolRenderingMode(.hierarchical)
                            .font(.system(size:10.5,weight:.semibold))
                        Text(planningNodeRole(item).uppercased())
                            .font(.system(size:8.5,weight:.bold))
                            .tracking(0.45)
                        if item.kind == .requirement,!item.state.isEmpty {
                            Text(item.state.uppercased())
                                .font(.system(size:7.5,weight:.medium))
                                .foregroundStyle(ForgePalette.secondary)
                                .lineLimit(1)
                        }
                        Spacer(minLength:4)
                        if let execution {
                            HStack(spacing:4) {
                                Circle()
                                    .fill(planningExecutionColor(execution))
                                    .frame(width:5.5,height:5.5)
                                Text(planningExecutionLabel(item,execution))
                                    .font(.system(size:8,weight:.semibold))
                                    .lineLimit(1)
                            }
                            .padding(.horizontal,6).padding(.vertical,3)
                            .background(planningExecutionColor(execution).opacity(0.10),in:Capsule())
                            .help(planningExecutionHelp(item,execution))
                        }
                    }
                    .foregroundStyle(item.kind == .requirement ? ForgePalette.ink : ForgePalette.secondary)

                    Text(item.title)
                        .font(.system(size:11.5,weight:item.kind == .requirement ? .semibold : .medium))
                        .foregroundStyle(ForgePalette.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth:.infinity,alignment:.leading)

                    Text(item.recordId)
                        .font(.system(size:8.5,design:.monospaced))
                        .foregroundStyle(ForgePalette.secondary)
                        .lineLimit(1).truncationMode(.middle)
                }
                .padding(11)
                .frame(width:planningNodeWidth,height:planningNodeHeight,alignment:.topLeading)
                .background(nodeBackground,in:RoundedRectangle(cornerRadius:13,style:.continuous))
                .overlay(alignment:.leading) {
                    Capsule()
                        .fill(item.kind == .requirement ? ForgePalette.accent.opacity(0.72) : ForgePalette.secondary.opacity(0.28))
                        .frame(width:3)
                        .padding(.vertical,12)
                        .padding(.leading,2)
                }
                .contentShape(RoundedRectangle(cornerRadius:13,style:.continuous))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(item.title)
            .accessibilityValue({
                let relation=planningNodeRole(item)
                if let execution {
                    return "\(relation) · \(item.recordId) · \(planningExecutionLabel(item,execution))"
                }
                return "\(relation) · \(item.recordId)"
            }())
            .accessibilityIdentifier("semantic.canvas.\(item.kind.rawValue).\(item.recordId)")

            if !children.isEmpty || hovered || selected {
                HStack(spacing:4) {
                    if !children.isEmpty {
                        Button {
                            if collapsed {
                                collapsedPlanningRecordIds.remove(item.id)
                            } else {
                                collapsedPlanningRecordIds.insert(item.id)
                            }
                        } label: {
                            HStack(spacing:3) {
                                Image(systemName:collapsed ? "chevron.right" : "chevron.down")
                                Text("\(children.count)")
                                    .font(.system(size:8.5,weight:.bold,design:.monospaced))
                            }
                            .font(.system(size:9,weight:.bold))
                            .padding(.horizontal,6)
                            .frame(height:22)
                            .background(ForgePalette.raisedSurface,in:RoundedRectangle(cornerRadius:7,style:.continuous))
                            .overlay(RoundedRectangle(cornerRadius:7,style:.continuous).strokeBorder(ForgePalette.hairline,lineWidth:0.75))
                        }
                        .buttonStyle(.plain)
                        .help(collapsed ? "展开 \(children.count) 个直接子节点" : "折叠 \(children.count) 个直接子节点")
                        .accessibilityLabel(collapsed ? "展开分支" : "折叠分支")
                        .accessibilityValue("\(children.count) 个直接子节点")
                        .accessibilityIdentifier("planning.collapse.\(item.recordId)")
                    }

                    if hovered || selected {
                        Button {
                        if item.kind == .requirement {
                            beginPlan(requirementId:item.recordId,parentPlanId:nil)
                        } else {
                            beginPlan(requirementId:item.requirementId,parentPlanId:item.recordId)
                        }
                    } label: {
                        Image(systemName:"plus")
                            .font(.system(size:9.5,weight:.bold))
                            .frame(width:24,height:22)
                            .background(ForgePalette.raisedSurface,in:RoundedRectangle(cornerRadius:7,style:.continuous))
                            .overlay(RoundedRectangle(cornerRadius:7,style:.continuous).strokeBorder(ForgePalette.hairline,lineWidth:0.75))
                    }
                    .buttonStyle(.plain)
                    .help(item.kind == .requirement ? "添加根 Plan" : "细化子 Plan")

                    Button {
                        if item.kind == .requirement {
                            model.newThreadForRequirement(item.recordId)
                        } else {
                            model.newThread(requirementId:item.requirementId,planId:item.recordId)
                        }
                    } label: {
                        Image(systemName:"bubble.left")
                            .font(.system(size:9.5,weight:.semibold))
                            .frame(width:24,height:22)
                            .background(ForgePalette.raisedSurface,in:RoundedRectangle(cornerRadius:7,style:.continuous))
                            .overlay(RoundedRectangle(cornerRadius:7,style:.continuous).strokeBorder(ForgePalette.hairline,lineWidth:0.75))
                    }
                        .buttonStyle(.plain)
                        .help(model.zenRefinementActive ? "自动精化进行中，请先按 Esc 停止" : "以此节点新建会话")
                        .disabled(model.busy || model.zenRefinementActive)
                    }
                }
                .padding(7)
                .transition(reduceMotion ? .identity : .opacity)
            }
        }
        .opacity(focused ? 1 : 0.52)
        .onHover { inside in
            if inside { hoveredPlanningRecordId=item.id }
            else if hoveredPlanningRecordId == item.id { hoveredPlanningRecordId=nil }
        }
        .animation(reduceMotion ? nil : .easeOut(duration:0.12),value:hovered)
        .animation(reduceMotion ? nil : .easeOut(duration:0.16),value:focused)
        .accessibilityElement(children:.contain)
    }
}
