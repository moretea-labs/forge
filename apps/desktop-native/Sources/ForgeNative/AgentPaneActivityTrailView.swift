import SwiftUI

extension AgentPane {
    func activityTrailRow(_ event: AgentLiveActivityEvent) -> some View {
        HStack(alignment:.top,spacing:8) {
            ZStack {
                Circle()
                    .fill(activityStatusColor(event).opacity(event.status == "running" ? 0.07 : 0.11))
                    .frame(width:21,height:21)
                Image(systemName:activityStatusIcon(event))
                    .font(.system(size:8.5,weight:.semibold))
                    .foregroundStyle(activityStatusColor(event))
            }
            VStack(alignment:.leading,spacing:4) {
                HStack(spacing:6) {
                    Text(event.phase == "tool" ? "工具 · \(event.displayTitle)" : event.displayTitle)
                        .font(.system(size:10.5,weight:.medium))
                        .foregroundStyle(ForgePalette.secondary)
                        .lineLimit(1)
                        .help(event.toolCallId.map { "调用 ID：\($0)" } ?? event.label)
                    Spacer(minLength:4)
                    if let duration = event.durationLabel {
                        Text(duration)
                            .font(.system(size:9,design:.monospaced))
                            .foregroundStyle(.tertiary)
                            .accessibilityIdentifier("agent.activity.duration.\(event.id)")
                    }
                    if let status = activityStatusTitle(event) {
                        Text(status)
                            .font(.system(size:9.5,weight:.semibold))
                            .foregroundStyle(activityStatusColor(event))
                            .accessibilityIdentifier("agent.activity.status.\(event.id)")
                    }
                }
                if event.phase == "tool", event.displayTitle != event.label {
                    Text(event.label)
                        .font(.system(size:8.5,design:.monospaced))
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                }
                if let detail = event.correlationLabel {
                    Text(detail)
                        .font(.system(size:9.5,design:.monospaced))
                        .foregroundStyle(.tertiary)
                        .lineLimit(event.phase == "message" ? 7 : 2)
                        .textSelection(.enabled)
                        .help(event.detail ?? detail)
                }
                if let runtimeTiming = event.runtimeTimingLabel {
                    Text(runtimeTiming)
                        .font(.system(size:9,design:.monospaced))
                        .foregroundStyle(ForgePalette.secondary.opacity(0.72))
                        .help("Forge 服务端分解计时；顶部耗时是本次调用的可见墙钟耗时。")
                        .accessibilityLabel("Forge 服务端计时：\(runtimeTiming)")
                        .accessibilityIdentifier("agent.activity.runtime-timing.\(event.id)")
                }
                if let output=NativeWorkspace.activityOutputPresentation(for:event) {
                    let isExpanded=expandedActivityEventIDs.contains(event.id)
                    let isCopied=copiedActivityEventID == event.id
                    VStack(alignment:.leading,spacing:5) {
                        HStack(spacing:8) {
                            Text("工具输出")
                                .font(.system(size:9,weight:.medium))
                                .foregroundStyle(ForgePalette.secondary)
                            Spacer(minLength:4)
                            Button {
                                if isExpanded { expandedActivityEventIDs.remove(event.id) }
                                else { expandedActivityEventIDs.insert(event.id) }
                                if copiedActivityEventID == event.id { copiedActivityEventID=nil }
                            } label: {
                                Text(isExpanded ? "收起" : "展开")
                                    .font(.system(size:9,weight:.medium))
                            }
                            .buttonStyle(.plain)
                            .help(isExpanded ? "收起此条工具输出" : "展开查看此条保留的完整输出")
                            .accessibilityLabel(isExpanded ? "收起此条工具输出" : "展开此条工具输出")
                            .accessibilityHint("展开后可滚动查看当前保留的输出内容。")
                            .accessibilityIdentifier("agent.activity.output.toggle.\(event.id)")
                            Button {
                                copyAgentText(output.text)
                                copiedActivityEventID=event.id
                            } label: {
                                Image(systemName:isCopied ? "checkmark" : "doc.on.doc")
                                    .font(.system(size:9,weight:.medium))
                            }
                            .buttonStyle(.plain)
                            .foregroundStyle(isCopied ? Color.green : ForgePalette.secondary)
                            .help(isCopied ? "已复制此条工具输出" : "复制此条工具输出")
                            .accessibilityLabel(isCopied ? "已复制此条工具输出" : "复制此条工具输出")
                            .accessibilityIdentifier("agent.activity.output.copy.\(event.id)")
                        }
                        if let truncationLabel=output.truncationLabel {
                            Text(truncationLabel)
                                .font(.system(size:10.5,weight:.medium))
                                .foregroundStyle(Color.orange)
                                .fixedSize(horizontal:false,vertical:true)
                                .frame(maxWidth:.infinity,alignment:.leading)
                                .help(truncationLabel)
                                .accessibilityLabel(truncationLabel)
                                .accessibilityHint("当前输出可能不完整，不应当作完整日志。")
                                .accessibilityIdentifier("agent.activity.output.truncation.\(event.id)")
                        }
                        if isExpanded {
                            ScrollView {
                                Text(output.text)
                                    .font(.system(size:9,design:.monospaced))
                                    .foregroundStyle(ForgePalette.ink.opacity(0.82))
                                    .frame(maxWidth:.infinity,alignment:.leading)
                                    .fixedSize(horizontal:false,vertical:true)
                                    .textSelection(.enabled)
                            }
                            .frame(maxHeight:220)
                            .accessibilityIdentifier("agent.activity.output.detail.\(event.id)")
                        } else {
                            Text(output.text)
                                .font(.system(size:9,design:.monospaced))
                                .foregroundStyle(ForgePalette.ink.opacity(0.82))
                                .lineLimit(6)
                                .textSelection(.enabled)
                        }
                    }
                    .padding(.top,2)
                }
            }
            .frame(maxWidth:.infinity,alignment:.leading)
        }
        .frame(maxWidth:.infinity,alignment:.leading)
        .accessibilityIdentifier("agent.activity.event.\(event.id)")
    }

    func activityStatusTitle(_ event: AgentLiveActivityEvent) -> String? {
        guard event.phase == "tool" else { return nil }
        return event.statusLabel
    }

    func activityStatusColor(_ event: AgentLiveActivityEvent) -> Color {
        if event.phase == "message" { return ForgePalette.secondary }
        switch event.status {
        case "completed": return Color.green
        case "failed": return Color.red
        case "unknown": return Color.orange
        default: return ForgePalette.secondary
        }
    }

    func activityStatusIcon(_ event: AgentLiveActivityEvent) -> String {
        if event.phase == "message" { return "text.bubble" }
        switch event.status {
        case "completed": return "checkmark"
        case "failed": return "exclamationmark"
        case "unknown": return "questionmark.circle"
        default: return activityIcon(event.phase)
        }
    }
}
