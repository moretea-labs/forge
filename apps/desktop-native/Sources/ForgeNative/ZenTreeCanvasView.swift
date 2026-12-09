import SwiftUI
import AppKit

struct ZenTreeCanvas: View {
    let root: ForgeRecord
    let records: [ForgeRecord]
    let selectedId: String?
    let executionStatuses: [String:AutopilotStatusDetail]
    let hasRepository:Bool
    let executionBusy: Bool
    let refinementActive: Bool
    let unresolvedOutcomeRequirementIds: Set<String>
    let onSelect: (ForgeRecord) -> Void
    let onAction: (ForgeRecord,ZenNodeAction) -> Void
    @State private var hoveredNodeId: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var zoom:CGFloat = 1

    private func setZoom(_ value:CGFloat) {
        withAnimation(reduceMotion ? nil : .easeInOut(duration:0.16)) {
            zoom = min(1.65,max(0.35,value))
        }
    }


    @ViewBuilder
    private func nodeToolbar(_ item:ForgeRecord) -> some View {
        let canChange=ZenWorkspacePane.requirementAllowsActions(root.state)
            && (item.kind == .requirement || item.requirementId == root.recordId)
        HStack(spacing:1) {
            if canChange {
                Button {
                    onAction(item,.addPlan)
                } label: {
                    Image(systemName:"plus").frame(width:26,height:26)
                }
                .help(item.kind == .requirement ? "新增 Plan" : "新增子 Plan")
                .accessibilityLabel(item.kind == .requirement ? "新增 Plan" : "新增子 Plan")
                .accessibilityIdentifier("zen.node.add-plan.\(item.recordId)")
                Button {
                    onAction(item,.edit)
                } label: {
                    Image(systemName:"pencil").frame(width:26,height:26)
                }
                .help("编辑节点")
                .accessibilityLabel("编辑节点")
                .accessibilityIdentifier("zen.node.edit.\(item.recordId)")
            }
            Menu {
                if canChange {
                    Button("使用 Agent 优化",systemImage:"sparkles") {
                        onAction(item,.optimize)
                    }
                    .disabled(refinementActive)
                    .help(refinementActive ? "自动精化进行中，请先按 Esc 停止" : "使用 Agent 优化")
                }
                Button("Review",systemImage:"checkmark.seal") {
                    onAction(item,.review)
                }
                .disabled(refinementActive)
                .help(refinementActive ? "自动精化进行中，请先按 Esc 停止" : "审阅此节点")
                if canChange && item.kind == .requirement {
                    Divider()
                    if let status=executionStatuses[item.recordId],
                       let operation=ZenWorkspacePane.executionOperation(
                         status:status,outcomeUnknown:unresolvedOutcomeRequirementIds.contains(item.recordId)
                       ) {
                        Button(
                            ZenWorkspacePane.executionLabel(
                                operation:operation,runStatus:status.runStatus,
                                needsBudgetRenewal:status.needsBudgetRenewal,
                                 hasPendingProcessRecovery:status.hasPendingProcessRecovery
                            ),
                            systemImage:operation == "authorize" ? "lock.open" :
                                operation == "accept_checkpoint" ? "checkmark.seal" :
                                (operation == "pause" ? "pause" : "play")
                        ) {
                            onAction(item,operation == "authorize" ? .executionSettings : .toggleExecution)
                        }
                        .disabled(executionBusy)
                    }
                    if hasRepository && !unresolvedOutcomeRequirementIds.contains(item.kind == .requirement ? item.recordId : (item.requirementId ?? "")) {
                        Button("执行设置",systemImage:"slider.horizontal.3") {
                            onAction(item,.executionSettings)
                        }
                    }
                    if hasRepository { Divider() }
                    Button("验收完成",systemImage:"checkmark.circle") {
                        onAction(item,.complete)
                    }
                    Button("取消 Requirement",systemImage:"xmark.circle",role:.destructive) {
                        onAction(item,.cancel)
                    }
                }
            } label: {
                Image(systemName:"ellipsis").frame(width:27,height:26)
            }
            .menuStyle(.borderlessButton).menuIndicator(.hidden)
            .fixedSize()
            .simultaneousGesture(TapGesture().onEnded {
                onSelect(item)
            })
            .help("更多节点操作")
            .accessibilityLabel("更多节点操作")
            .accessibilityIdentifier("zen.node.menu.\(item.recordId)")
        }
        .font(.system(size:11,weight:.medium))
        .buttonStyle(.plain)
        .foregroundStyle(Color.primary)
        // The card reserves this header area for actions; no second raised surface.
    }

    private var levels: [[ForgeRecord]] {
        var result:[[ForgeRecord]]=[[root]]
        var visited:Set<String>=[root.id]
        let plans=records.filter{$0.kind == .plan && $0.requirementId == root.recordId}
        let ids=Set(plans.map(\.recordId))
        while let parents=result.last,!parents.isEmpty,result.count <= plans.count {
            var next:[ForgeRecord]=[]
            for parent in parents {
                let children=plans.filter { record in
                    if parent.kind == .requirement {
                        guard let parentId=record.parentPlanId else { return true }
                        return !ids.contains(parentId)
                    }
                    return record.parentPlanId == parent.recordId
                }
                for child in children where visited.insert(child.id).inserted {
                    next.append(child)
                }
            }
            if next.isEmpty { break }
            result.append(next)
        }
        return result
    }

    var body: some View {
        GeometryReader { viewport in
            let rows=levels
            let layout=ZenTreeGeometry(rows:rows,viewport:viewport.size)
            let width=layout.width
            let height=layout.height
            ScrollView([.horizontal,.vertical]) {
                ZStack(alignment:.topLeading) {
                    Canvas { context,_ in
                        for row in 1..<rows.count {
                            for child in rows[row] {
                                guard let parentId=layout.parentById[child.id],
                                      let parent=rows[row-1].first(where:{$0.id == parentId})
                                else { continue }
                                let start=layout.point(for:parent,row:row-1)
                                let end=layout.point(for:child,row:row)
                                var path=Path()
                                path.move(to:CGPoint(x:start.x,y:start.y+ZenTreeGeometry.nodeHeight/2))
                                path.addCurve(to:CGPoint(x:end.x,y:end.y-ZenTreeGeometry.nodeHeight/2),
                                              control1:CGPoint(x:start.x,y:(start.y+end.y)/2),
                                              control2:CGPoint(x:end.x,y:(start.y+end.y)/2))
                                context.stroke(path,with:.color(.secondary.opacity(0.28)),
                                               style:StrokeStyle(lineWidth:1.2,lineCap:.round))
                            }
                        }
                    }
                    .frame(width:width,height:height)

                    ForEach(0..<rows.count,id:\.self) { row in
                        ForEach(rows[row]) { item in
                            ZStack(alignment:.topTrailing) {
                                Button { onSelect(item) } label: {
                                    VStack(alignment:.leading,spacing:0) {
                                        HStack(spacing:6) {
                                            Image(systemName:item.kind == .requirement ? "scope" : "list.bullet.rectangle")
                                                .font(.system(size:11,weight:.medium))
                                            Text(item.kind == .requirement ? "Requirement" : "Plan")
                                                .font(.system(size:10,weight:.medium))
                                            Spacer(minLength:0)
                                        }
                                        .foregroundStyle(.secondary)
                                        .frame(height:28,alignment:.topLeading)
                                        .padding(.trailing,92)
                                        .padding(.bottom,4)
                                        Text(item.title)
                                            .font(.system(size:13,weight:.semibold))
                                            .foregroundStyle(.primary)
                                            .lineLimit(2)
                                            .multilineTextAlignment(.leading)
                                            .frame(maxWidth:.infinity,alignment:.leading)
                                        Spacer(minLength:0)
                                        if let status=ZenWorkspacePane.nodeStatus(
                                            for:item,root:root,executionStatuses:executionStatuses,
                                             unresolvedOutcomeRequirementIds:unresolvedOutcomeRequirementIds
                                        ) {
                                            HStack(spacing:5) {
                                                Image(systemName:status.symbol)
                                                    .font(.system(size:9,weight:.semibold))
                                                    .foregroundStyle(status.color)
                                                Text(status.label)
                                                    .font(.system(size:9.5,weight:.medium))
                                                    .foregroundStyle(.secondary)
                                                    .lineLimit(1)
                                            }
                                            .padding(.top,3)
                                        }
                                    }
                                    .frame(width:194,height:80,alignment:.topLeading)
                                    .padding(.horizontal,13)
                                    .padding(.vertical,12)
                                    .background(ForgePalette.raisedSurface,
                                                in:RoundedRectangle(cornerRadius:12,style:.continuous))
                                    .overlay {
                                        RoundedRectangle(cornerRadius:12,style:.continuous)
                                            .strokeBorder(item.id == selectedId
                                                          ? ForgePalette.primaryHairlineFocused
                                                          : ForgePalette.floatingStroke,
                                                          lineWidth:item.id == selectedId ? 1 : 0.5)
                                    }
                                    .contentShape(RoundedRectangle(cornerRadius:12,style:.continuous))
                                }
                                .buttonStyle(ZenPressStyle())
                                .accessibilityIdentifier("zen.canvas.node.\(item.recordId)")
                                if hoveredNodeId == item.id || selectedId == item.id {
                                    nodeToolbar(item)
                                        .padding(5)
                                        .transition(reduceMotion ? .identity : .opacity)
                                }
                            }
                            .onHover { isHovering in
                                withAnimation(reduceMotion ? nil : .easeOut(duration:0.12)) {
                                    if isHovering {
                                        hoveredNodeId=item.id
                                    } else if hoveredNodeId == item.id {
                                        hoveredNodeId=nil
                                    }
                                }
                            }
                            .position(layout.point(for:item,row:row))
                        }
                    }
                }
                .frame(width:width,height:height)
                .scaleEffect(zoom,anchor:.topLeading)
                .frame(width:width*zoom,height:height*zoom,alignment:.topLeading)
            }
            .scrollIndicators(.visible)
            .overlay(alignment:.topTrailing) {
                HStack(spacing:4) {
                    Button {
                        setZoom(zoom-0.15)
                    } label: {
                        Image(systemName:"minus.magnifyingglass").frame(width:30,height:30)
                    }
                    .disabled(zoom <= 0.35)
                    .help("缩小画布")
                    .accessibilityLabel("缩小画布")
                    Text("\(Int((zoom*100).rounded()))%")
                        .font(.system(size:10,weight:.medium,design:.monospaced))
                        .frame(width:43)
                        .accessibilityLabel("画布缩放 \(Int((zoom*100).rounded()))%")
                    Button {
                        setZoom(zoom+0.15)
                    } label: {
                        Image(systemName:"plus.magnifyingglass").frame(width:30,height:30)
                    }
                    .disabled(zoom >= 1.65)
                    .help("放大画布")
                    .accessibilityLabel("放大画布")
                    Button {
                        setZoom(min(1,viewport.size.width/width,viewport.size.height/height))
                    } label: {
                        Image(systemName:"arrow.up.left.and.arrow.down.right")
                            .frame(width:30,height:30)
                    }
                    .help("适配全图")
                    .accessibilityLabel("适配全图")
                }
                .buttonStyle(.plain)
                .padding(.horizontal,7).padding(.vertical,5)
                .background(ForgePalette.raisedSurface,in:RoundedRectangle(cornerRadius:10,style:.continuous))
                .overlay(RoundedRectangle(cornerRadius:10,style:.continuous).strokeBorder(ForgePalette.hairline,lineWidth:0.75))
                .padding(15)
            }
        }
        .onChange(of:root.id) { _ in
            zoom=1
            hoveredNodeId=nil
        }
        .background(Color.clear)
        .accessibilityIdentifier("zen.requirement.canvas")
    }
}
