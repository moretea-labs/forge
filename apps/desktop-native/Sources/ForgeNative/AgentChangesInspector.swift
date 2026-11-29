import SwiftUI
import UniformTypeIdentifiers
import AppKit

struct AgentChangesPane: View {
    @ObservedObject var model: NativeWorkspace
    var isActive: Bool = true
    @State private var commitMessage = ""
    @State private var restoreSnapshot: AgentGitDiff?
    @State private var focusedPath: String?
    @State private var focusedChanges: AgentGitDiff?
    @State private var focusedLoading = false
    @State private var reviewStaged = false

    var body: some View {
        Group {
            if isActive {
                activeContent
            } else {
                Color.clear
            }
        }
        .onChange(of:isActive) { active in
            guard active else { return }
            if let focusedPath,
               !(model.agentChanges?.nameOnly.contains(focusedPath) ?? false) {
                self.focusedPath = nil
                focusedChanges = nil
                focusedLoading = false
            }
            if let staged = model.agentChanges?.staged { reviewStaged = staged }
        }
    }

    private var activeContent: some View {
        VStack(alignment:.leading,spacing:0) {
            if model.changesLoading {
                VStack(spacing:9) {
                    ProgressView().controlSize(.small)
                    Text("读取当前工作区…")
                        .font(.system(size:11))
                        .foregroundStyle(ForgePalette.secondary)
                }
                .frame(maxWidth:.infinity,maxHeight:.infinity)
            } else if let changes = model.agentChanges {
                let reviewed = focusedChanges ?? changes
                GeometryReader { geometry in
                    if changes.nameOnly.isEmpty {
                        ScrollView {
                            VStack(alignment:.leading,spacing:14) {
                                changeScopeHeader(changes)
                                if !changes.untrackedFiles.isEmpty {
                                    untrackedChangesNotice(changes.untrackedFiles)
                                }
                                Label(changes.untrackedFiles.isEmpty
                                      ? (changes.staged ? "暂存区没有改动" : "工作区没有未提交改动")
                                      : "没有可审查的已跟踪文件改动",
                                      systemImage:"checkmark.circle")
                                    .font(.system(size:12))
                                    .foregroundStyle(ForgePalette.secondary)
                                    .frame(maxWidth:.infinity,alignment:.leading)
                                    .padding(.vertical,10)
                                    .accessibilityIdentifier("changes.empty")
                            }
                            .padding(14)
                        }
                    } else if geometry.size.width >= 780 {
                        // A file navigator and an independent patch reader,
                        // both in the original reviewed checkout scope.
                        HStack(alignment:.top,spacing:0) {
                            ScrollView {
                                VStack(alignment:.leading,spacing:14) {
                                    changeScopeHeader(changes)
                                    if !changes.untrackedFiles.isEmpty {
                                        untrackedChangesNotice(changes.untrackedFiles)
                                    }
                                    changeFileNavigator(changes)
                                }
                                .padding(12)
                            }
                            .frame(width:min(300,max(230,geometry.size.width * 0.27)))
                            .frame(maxHeight:.infinity)
                            .accessibilityIdentifier("changes.file-navigator")

                            ScrollView {
                                changeReviewContent(reviewed)
                                    .padding(.horizontal,18)
                                    .padding(.vertical,14)
                            }
                            .frame(maxWidth:.infinity,maxHeight:.infinity)
                            .accessibilityIdentifier("changes.patch-reader")
                        }
                        .accessibilityIdentifier("changes.review-split")
                    } else {
                        // Keep the diff visible at all times on a 400–700pt
                        // right work surface; a file menu replaces stacked file rows.
                        VStack(alignment:.leading,spacing:0) {
                            HStack(spacing:8) {
                                compactChangeFileMenu(changes)
                                Spacer(minLength:8)
                                Text("\(changes.nameOnly.count) 个文件")
                                    .font(.system(size:10.5))
                                    .foregroundStyle(ForgePalette.secondary)
                                    .monospacedDigit()
                            }
                            .padding(.horizontal,14)
                            .frame(height:36)
                            .accessibilityIdentifier("changes.compact-file-toolbar")

                            ScrollView {
                                VStack(alignment:.leading,spacing:12) {
                                    changeReviewContent(reviewed)
                                    if !changes.untrackedFiles.isEmpty {
                                        untrackedChangesNotice(changes.untrackedFiles)
                                    }
                                }
                                .padding(.horizontal,12).padding(.vertical,8)
                            }
                            .frame(maxWidth:.infinity,maxHeight:.infinity)
                            .accessibilityIdentifier("changes.patch-reader")
                        }
                        .accessibilityIdentifier("changes.review-compact")
                    }
                }
            } else {
                VStack(spacing:10) {
                    Image(systemName:"doc.text.magnifyingglass")
                        .font(.system(size:24,weight:.light))
                        .foregroundStyle(ForgePalette.secondary)
                    Text("打开改动审查后读取当前工作区。")
                        .font(.system(size:11))
                        .foregroundStyle(ForgePalette.secondary)
                }
                .frame(maxWidth:.infinity,maxHeight:.infinity)
            }
        }
        .onChange(of:model.agentChanges?.staged) { staged in
            if let staged { reviewStaged = staged }
        }
        .onChange(of:model.changesLoading) { loading in
            guard loading else { return }
            focusedPath = nil
            focusedChanges = nil
            focusedLoading = false
            restoreSnapshot = nil
        }
        .frame(maxWidth:.infinity,maxHeight:.infinity)
        .background(ForgePalette.canvas)
        .alert("放弃已审查改动？",isPresented:Binding(
            get:{ restoreSnapshot != nil },
            set:{ if !$0 { restoreSnapshot = nil } }
        )) {
            Button("取消",role:.cancel) { restoreSnapshot = nil }
            Button("放弃改动",role:.destructive) {
                guard let snapshot = restoreSnapshot else { return }
                restoreSnapshot = nil
                Task {
                    if await model.restoreAgentChanges(snapshot) {
                        focusedPath = nil
                        focusedChanges = nil
                    }
                }
            }
        } message: {
            Text("仅恢复本次审查中的未暂存文件；已暂存、新文件或内容已变化的文件不会被恢复。")
        }
        .accessibilityElement(children:.contain)
        .accessibilityLabel("改动审查")
    }

    private func selectReviewPath(_ path: String?) {
        guard !focusedLoading else { return }
        if let path {
            focusedPath = path
            focusedChanges = nil
            focusedLoading = true
            Task {
                let snapshot = await model.reviewAgentChanges(paths:[path],staged:reviewStaged)
                focusedLoading = false
                if let snapshot {
                    focusedChanges = snapshot
                } else {
                    focusedPath = nil
                }
            }
        } else {
            focusedPath = nil
            focusedChanges = nil
        }
    }

    private func compactChangeFileMenu(_ changes:AgentGitDiff) -> some View {
        Menu {
            Button {
                selectReviewPath(nil)
            } label: {
                if focusedPath == nil {
                    Label("全部改动",systemImage:"checkmark")
                } else {
                    Text("全部改动")
                }
            }
            Divider()
            ForEach(changes.nameOnly,id:\.self) { path in
                Button {
                    selectReviewPath(path)
                } label: {
                    if focusedPath == path {
                        Label(fileName(path),systemImage:"checkmark")
                    } else {
                        Text(fileName(path))
                    }
                }
                .help(path)
            }
        } label: {
            HStack(spacing:5) {
                Image(systemName:"doc.text")
                Text(focusedPath.map(fileName) ?? "全部改动")
                    .lineLimit(1)
                    .truncationMode(.middle)
                Image(systemName:"chevron.down")
                    .font(.system(size:9,weight:.medium))
            }
            .font(.system(size:11,weight:.medium))
            .foregroundStyle(ForgePalette.ink)
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden)
        .fixedSize()
        .frame(maxWidth:230,alignment:.leading)
        .disabled(focusedLoading)
        .accessibilityLabel("选择审查文件")
        .accessibilityIdentifier("changes.file-selector")
    }

    private func changeFileNavigator(_ changes:AgentGitDiff) -> some View {
        VStack(alignment:.leading,spacing:6) {
            Button {
                selectReviewPath(nil)
            } label: {
                HStack(spacing:7) {
                    Image(systemName:"rectangle.stack")
                        .font(.system(size:10))
                    Text("全部改动")
                        .font(.system(size:10.5,weight:.medium))
                    Spacer(minLength:0)
                    Text("\(changes.nameOnly.count)")
                        .font(.system(size:9.5))
                        .foregroundStyle(.tertiary)
                }
                .padding(.horizontal,8)
                .frame(height:26)
                .background(focusedPath == nil ? ForgePalette.selection : Color.clear)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(focusedLoading)

            ForEach(changes.nameOnly,id:\.self) { path in
                Button {
                    selectReviewPath(path)
                } label: {
                    HStack(spacing:8) {
                        Image(systemName:"doc")
                            .font(.system(size:10))
                            .foregroundStyle(ForgePalette.secondary)
                            .frame(width:14)
                        VStack(alignment:.leading,spacing:1) {
                            Text(fileName(path))
                                .font(.system(size:10.5,weight:.medium))
                                .lineLimit(1)
                            if !parentPath(path).isEmpty {
                                Text(parentPath(path))
                                    .font(.system(size:9,design:.monospaced))
                                    .foregroundStyle(.tertiary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }
                        Spacer(minLength:0)
                    }
                    .padding(.horizontal,8)
                    .frame(height:26)
                    .background(focusedPath == path ? ForgePalette.selection : Color.clear)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(focusedLoading)
            }
        }
    }

    private func changeReviewContent(_ reviewed:AgentGitDiff) -> some View {
        VStack(alignment:.leading,spacing:14) {
            if focusedLoading {
                HStack(spacing:7) {
                    ProgressView().controlSize(.small)
                    Text("读取文件改动…")
                        .font(.system(size:10.5))
                        .foregroundStyle(ForgePalette.secondary)
                }
            } else {
                HStack(spacing:8) {
                    if !reviewed.stat.isEmpty {
                        Text(reviewed.stat.split(separator:"\n").last.map(String.init)?
                                .trimmingCharacters(in:.whitespaces) ?? reviewed.stat)
                            .font(.system(size:9.5,design:.monospaced))
                            .foregroundStyle(ForgePalette.secondary)
                            .lineLimit(1)
                            .textSelection(.enabled)
                    }
                    Spacer(minLength:8)
                    if !reviewed.patch.isEmpty {
                        Button {
                            copyAgentText(reviewed.patch)
                        } label: {
                            Label("复制改动",systemImage:"doc.on.doc")
                                .font(.system(size:9.5,weight:.medium))
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(ForgePalette.secondary)
                        .help("复制当前已审查改动")
                    }
                }
            }

            if !focusedLoading && !reviewed.patch.isEmpty {
                ScrollView(.horizontal) {
                    AgentDiffPatchView(patch:reviewed.patch)
                        .fixedSize(horizontal:true,vertical:false)
                }
                .scrollIndicators(.automatic)
                .accessibilityIdentifier("changes.patch-scroll")
            }

            if reviewed.truncated {
                Label("改动内容过多，无法提交。请缩小本次审查范围。",systemImage:"exclamationmark.triangle")
                    .font(.system(size:10.5))
                    .foregroundStyle(ForgePalette.secondary)
            }

            VStack(alignment:.leading,spacing:8) {
                HStack {
                    Text("提交已审查改动")
                        .font(.system(size:11,weight:.semibold))
                    Spacer()
                    Text(focusedPath ?? "\(reviewed.nameOnly.count) 个文件")
                        .font(.system(size:10))
                        .foregroundStyle(.tertiary)
                }
                TextField("提交说明",text:$commitMessage)
                    .textFieldStyle(.plain)
                    .font(.system(size:11.5))
                    .padding(.vertical,6)
                HStack(spacing:10) {
                    Text("提交前会再次确认这些改动未变化。")
                        .font(.system(size:9.5))
                        .foregroundStyle(.tertiary)
                        .lineLimit(2)
                    Spacer(minLength:8)
                    if reviewed.staged {
                        Text("已暂存改动仅支持提交")
                            .font(.system(size:9.5,weight:.medium))
                            .foregroundStyle(.tertiary)
                            .help("不会跨越暂存区边界放弃改动")
                    } else {
                        Button(role:.destructive) {
                            restoreSnapshot = reviewed
                        } label: {
                            Text("放弃")
                                .font(.system(size:11,weight:.medium))
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(.red)
                        .disabled(model.changesLoading || focusedLoading
                                  || reviewed.truncated || reviewed.patch.isEmpty)
                        .help("放弃当前已复查的未暂存改动")
                    }
                    Button {
                        let snapshot = reviewed
                        let message = commitMessage
                        Task {
                            if await model.commitAgentChanges(snapshot,message:message) {
                                commitMessage = ""
                                focusedPath = nil
                                focusedChanges = nil
                            }
                        }
                    } label: {
                        Text("提交")
                            .font(.system(size:11,weight:.semibold))
                            .foregroundStyle(ForgePalette.accent)
                    }
                    .buttonStyle(.plain)
                    .disabled(model.changesLoading || focusedLoading || reviewed.truncated
                              || reviewed.patch.isEmpty
                              || commitMessage.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty)
                }
            }
            .padding(.top,4)
        }
        .frame(maxWidth:.infinity,alignment:.leading)
    }

    private func untrackedChangesNotice(_ paths:[String]) -> some View {
        VStack(alignment:.leading,spacing:4) {
            Text("\(paths.count) 个新文件未纳入本次审查")
                .font(.system(size:10.5,weight:.medium))
                .foregroundStyle(Color.orange.opacity(0.9))
            ForEach(Array(paths.prefix(4)),id:\.self) { path in
                Text(path)
                    .font(.system(size:9.5,design:.monospaced))
                    .foregroundStyle(ForgePalette.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            if paths.count > 4 {
                Text("另有 \(paths.count - 4) 个新文件")
                    .font(.system(size:9.5))
                    .foregroundStyle(.tertiary)
            }
            Text("这些文件不会自动纳入提交或放弃操作。")
                .font(.system(size:9.5))
                .foregroundStyle(.tertiary)
        }
        .accessibilityIdentifier("changes.untracked")
    }

    private func changeScopeHeader(_ changes: AgentGitDiff) -> some View {
        VStack(alignment:.leading,spacing:8) {
            HStack(spacing:8) {
                Label(changes.branch,systemImage:"arrow.triangle.branch")
                    .font(.system(size:11,weight:.semibold))
                    .lineLimit(1)
                Spacer(minLength:8)
                Text(changes.staged ? "已暂存" : "未暂存")
                    .font(.system(size:8.5,weight:.semibold))
                    .foregroundStyle(changes.staged ? ForgePalette.accent : ForgePalette.secondary)
                    .padding(.horizontal,7)
                    .frame(height:20)

            }
            HStack {
                Text("\(changes.nameOnly.count) 个文件")
                    .font(.system(size:9.5,weight:.medium))
                    .foregroundStyle(ForgePalette.secondary)
                Spacer(minLength:0)
            }
        }
        .padding(.horizontal,2)
        .padding(.vertical,4)
    }

    private func fileName(_ path: String) -> String {
        path.split(separator:"/").last.map(String.init) ?? path
    }

    private func parentPath(_ path: String) -> String {
        let parts = path.split(separator:"/")
        guard parts.count > 1 else { return "" }
        return parts.dropLast().joined(separator:"/")
    }
}

struct AgentDiffPatchView: View {
    let patch: String

    private var lines: [String] {
        patch.split(separator:"\n",omittingEmptySubsequences:false).map(String.init)
    }

    var body: some View {
        LazyVStack(alignment:.leading,spacing:0) {
            ForEach(Array(lines.enumerated()),id:\.offset) { _, line in
                Text(line.isEmpty ? " " : line)
                    .font(.system(size:10,design:.monospaced))
                    .foregroundStyle(foreground(line))
                    .textSelection(.enabled)
                    .padding(.horizontal,2)
                    .padding(.vertical,1)
                    .frame(maxWidth:.infinity,alignment:.leading)
                    .background(background(line))
            }
        }
        .padding(.vertical,2)
    }

    private func background(_ line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++") { return Color.green.opacity(0.07) }
        if line.hasPrefix("-") && !line.hasPrefix("---") { return Color.red.opacity(0.065) }
        if line.hasPrefix("@@") { return ForgePalette.selection.opacity(0.72) }
        return .clear
    }

    private func foreground(_ line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++") { return Color.green.opacity(0.82) }
        if line.hasPrefix("-") && !line.hasPrefix("---") { return Color.red.opacity(0.80) }
        if line.hasPrefix("@@") || line.hasPrefix("diff --git") { return ForgePalette.secondary }
        return ForgePalette.ink
    }
}
