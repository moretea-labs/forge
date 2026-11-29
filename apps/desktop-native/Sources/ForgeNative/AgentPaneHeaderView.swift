import SwiftUI

extension AgentPane {
    var conversationHeader: some View {
        HStack(spacing:8) {
            Text(model.thread?.title ?? "新会话")
                .font(.system(size:12,weight:.medium))
                .foregroundStyle(ForgePalette.ink)
                .lineLimit(1)
                .truncationMode(.tail)
                .accessibilityIdentifier("agent.conversation.title")
            Spacer(minLength:8)
            agentWorkspaceStatusChip
                .frame(width:ForgeClientDesign.Shell.workspaceStatusSlotWidth,alignment:.trailing)
            inspectorToggleButton
        }
        .padding(.horizontal,16)
        .frame(height:ForgeClientDesign.Shell.conversationHeaderHeight)
        .accessibilityElement(children:.contain)
        .accessibilityIdentifier("agent.conversation.header")
    }

    var agentScopeLabel: String {
        [model.semanticProject?.displayName, model.project?.label, model.checkoutBranch]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
            .joined(separator:" › ")
    }

    var agentWorkspaceStatusColor: Color {
        if model.busy || model.zenRefinementActive { return .orange }
        if !model.checkoutIsAvailable { return .orange }
        if model.selectedProviderReady { return .green }
        return ForgePalette.secondary
    }

    /// Keep the compact status slot informative without turning refresh into an ambiguous dot action.
    var agentWorkspaceStatusChip: some View {
        Menu {
            Button(model.agentWorkspaceStatusLabel) {}
                .disabled(true)
            if !agentScopeLabel.isEmpty {
                Button(agentScopeLabel) {}
                    .disabled(true)
            }
            Button(model.agentWorkspaceStatusDetail) {}
                .disabled(true)
            Divider()
            Button {
                Task { await model.refresh() }
            } label: {
                Label("刷新工作区",systemImage:"arrow.clockwise")
            }
        } label: {
            Circle()
                .fill(agentWorkspaceStatusColor)
                .frame(width:6,height:6)
                .frame(width:24,height:24)
                .contentShape(RoundedRectangle(cornerRadius:8,style:.continuous))
                .forgeHoverFill(cornerRadius:8)
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden)
        .help("查看工作区状态")
        .accessibilityLabel("工作区状态")
        .accessibilityValue("\(agentScopeLabel.isEmpty ? (model.thread?.title ?? "Forge") : agentScopeLabel) · \(model.agentWorkspaceStatusLabel)")
        .accessibilityHint("打开状态详情和刷新操作")
        .accessibilityIdentifier("agent.workspace-scope")
    }
}
