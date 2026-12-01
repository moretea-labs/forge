import SwiftUI
import AppKit

struct ZenSidebar: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ObservedObject var model: NativeWorkspace
    @Binding var screen: ZenScreen
    @Binding var focusedRequirementId: String?
    let decisionCount: Int
    let onInbox: () -> Void

    // Quick-switch only to other recently used projects. The shared
    // project/checkout picker remains the sole full project selector.
    static func recentProjects(_ projects:[ForgeProject],threads:[ChatThread],
                               selectedRepoId:String?,limit:Int=7) -> [ForgeProject] {
        var lastActivity:[String:Date]=[:]
        for thread in threads {
            guard let repoId=thread.repoId else { continue }
            lastActivity[repoId]=max(lastActivity[repoId] ?? .distantPast,thread.updatedAt)
        }
        let candidates=projects.filter {
            $0.repoId != selectedRepoId && lastActivity[$0.repoId] != nil
        }
        return Array(candidates.sorted { lhs,rhs in
            let left=lastActivity[lhs.repoId] ?? .distantPast
            let right=lastActivity[rhs.repoId] ?? .distantPast
            if left != right { return left > right }
            return lhs.displayName.localizedStandardCompare(rhs.displayName) == .orderedAscending
        }.prefix(max(0,limit)))
    }

    var body: some View {
        VStack(alignment:.leading,spacing:0) {
            Button(action:onInbox) {
                HStack(spacing:9) {
                    Image(systemName:"tray").frame(width:18)
                    Text("需要决策")
                    Spacer()
                    if decisionCount > 0 {
                        Text("\(decisionCount)")
                            .font(.system(size:10,weight:.semibold))
                            .foregroundStyle(.orange)
                    }
                }
                .frame(height:34).padding(.horizontal,10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.horizontal,9)
            .accessibilityIdentifier("zen.inbox")

            Text("最近使用")
                .font(.system(size:11,weight:.medium))
                .foregroundStyle(.secondary)
                .padding(.horizontal,15).frame(height:42)

            ScrollView {
                LazyVStack(alignment:.leading,spacing:3) {
                    let recent=Self.recentProjects(model.projects,threads:model.threads,
                                                   selectedRepoId:model.repoId)
                    if recent.isEmpty {
                        Text("暂无其他最近项目")
                            .font(.system(size:11))
                            .foregroundStyle(.tertiary)
                            .padding(.horizontal,11).padding(.vertical,8)
                    } else {
                        ForEach(recent) { project in
                            Button {
                                guard model.canSwitchZenProject else { return }
                                withAnimation(reduceMotion ? nil : .easeInOut(duration:0.18)) {
                                    model.focusZenProject(project.repoId)
                                }
                            } label: {
                                HStack(spacing:9) {
                                    Image(systemName:"folder")
                                        .font(.system(size:11)).foregroundStyle(.secondary)
                                        .frame(width:17)
                                    Text(project.displayName)
                                        .font(.system(size:12)).lineLimit(1)
                                    Spacer(minLength:0)
                                }
                                .padding(.horizontal,10).frame(height:35)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(ZenPressStyle())
                            .disabled(!model.canSwitchZenProject)
                            .help(model.zenProjectSwitchBlockReason ?? project.displayName)
                            .accessibilityHint(model.zenProjectSwitchBlockReason ?? "切换到此项目")
                            .accessibilityIdentifier("zen.project.\(project.repoId)")
                        }
                    }
                }
                .padding(.horizontal,9).padding(.top,8)
            }
            .scrollIndicators(.hidden)
            Spacer(minLength:0)
        }
        .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.leading)
    }
}
