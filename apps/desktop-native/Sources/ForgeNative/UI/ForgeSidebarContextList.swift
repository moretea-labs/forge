import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Contextual middle section of the desktop sidebar:
/// registered workspaces on `.project`, recent conversation threads otherwise.
struct ForgeSidebarContextList: View {
  @ObservedObject var model: NativeWorkspace
  let destination: DetaillessDestination
  let activeSubsystemId: String?
  let onSelectDestination: (DetaillessDestination) -> Void
  let onOpenCommandPalette: () -> Void
  let onAddLocalProject: () -> Void

  @Environment(\.forgeTheme) private var theme
  @State private var renamingThreadId: String?
  @State private var renameDraft = ""
  @FocusState private var renameInputFocused: Bool

  var body: some View {
    if destination == .project && activeSubsystemId == nil {
      registeredProjectsList
    } else {
      recentThreadsList
    }
  }

  private var registeredProjectsList: some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack {
        Text("已注册工作区")
          .font(.system(size: 10.5, weight: .semibold))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
        Button {
          onAddLocalProject()
        } label: {
          Image(systemName: "plus")
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 22, height: 22)
            .forgeHoverFill(cornerRadius: 5)
        }
        .buttonStyle(.plain)
        .help("添加本地工作区")
      }
      .padding(.horizontal, 12)
      .padding(.top, 8)

      ScrollView {
        LazyVStack(spacing: 2) {
          if model.projects.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
              Text("暂无已注册工作区")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.tertiary.color)
              Button("添加本地工作区") {
                onAddLocalProject()
              }
              .buttonStyle(.forgeSecondary)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
          }
          ForEach(model.projects) { project in
            let isSelected = project.repoId == model.repoId
            Button {
              model.openProject(project.repoId)
            } label: {
              HStack(spacing: 7) {
                Image(systemName: isSelected ? "folder.fill" : "folder")
                  .font(.system(size: 11))
                  .foregroundStyle(
                    isSelected ? theme.semantic.accent.color : theme.ink.secondary.color
                  )
                  .frame(width: 14)
                Text(project.displayName)
                  .font(.system(size: 12, weight: isSelected ? .medium : .regular))
                  .foregroundStyle(
                    isSelected ? theme.ink.primary.color : theme.ink.secondary.color
                  )
                  .lineLimit(1)
                Spacer(minLength: 0)
              }
              .padding(.horizontal, 10)
              .frame(height: 28)
              .background(
                isSelected ? theme.surfaces.sidebarSelection.color : .clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
              )
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .forgeHoverFill(cornerRadius: 7)
          }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
      }
    }
  }

  private var recentThreadsList: some View {
    let historyThreads = model.threads.filter {
      !$0.messages.isEmpty || ($0.id == model.activeConversationId && model.busy)
    }
    return VStack(alignment: .leading, spacing: 4) {
      HStack {
        Text("最近对话")
          .font(.system(size: 10.5, weight: .semibold))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
      }
      .padding(.horizontal, 12)
      .padding(.top, 8)

      ScrollView {
        LazyVStack(spacing: 2) {
          if historyThreads.isEmpty {
            Text("暂无历史对话")
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.horizontal, 10)
              .padding(.vertical, 8)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
          ForEach(historyThreads.prefix(15)) { item in
            let isSelected =
              activeSubsystemId == nil && destination == .bot && item.id == model.selectedThreadId
            let isThreadBusy = model.busy && item.id == model.selectedThreadId
            if renamingThreadId == item.id {
              TextField("输入对话标题…", text: $renameDraft)
                .textFieldStyle(.plain)
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.primary.color)
                .focused($renameInputFocused)
                .padding(.horizontal, 10)
                .frame(height: 28)
                .background(
                  theme.surfaces.input.color,
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
                .onAppear {
                  renameInputFocused = true
                }
                .onSubmit {
                  model.renameThread(item.id, to: renameDraft)
                  renamingThreadId = nil
                }
                .onExitCommand {
                  renamingThreadId = nil
                }
            } else {
              Button {
                onSelectDestination(.bot)
                model.selectThread(item.id)
              } label: {
                HStack(spacing: 6) {
                  if isThreadBusy {
                    ForgeStatusDot(status: .running, size: 6)
                  }
                  Text(item.title.isEmpty ? "新对话" : item.title)
                    .font(.system(size: 12.5, weight: isSelected ? .medium : .regular))
                    .foregroundStyle(
                      isSelected ? theme.ink.primary.color : theme.ink.secondary.color
                    )
                    .lineLimit(1)
                  Spacer(minLength: 4)
                }
                .padding(.horizontal, 10)
                .frame(height: 30)
                .background(
                  isSelected ? theme.surfaces.sidebarSelection.color : .clear,
                  in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .forgeHoverFill(cornerRadius: 7)
              .contextMenu {
                Button("重命名对话") {
                  renameDraft = item.title
                  renamingThreadId = item.id
                }
                Button("导出 Markdown…") {
                  exportThreadMarkdown(item)
                }
                Divider()
                Button("删除对话", role: .destructive) {
                  model.deleteThread(item.id)
                }
              }
            }
          }
          if historyThreads.count > 15 {
            Button {
              onOpenCommandPalette()
            } label: {
              HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                  .font(.system(size: 10))
                Text("还有 \(historyThreads.count - 15) 条更早对话 · ⌘K 搜索")
                  .font(.system(size: 11))
                Spacer(minLength: 0)
              }
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.horizontal, 10)
              .frame(height: 26)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .forgeHoverFill(cornerRadius: 7)
          }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
      }
    }
  }

  private func exportThreadMarkdown(_ thread: ChatThread) {
    let panel = NSSavePanel()
    panel.allowedContentTypes = [.plainText]
    let safeTitle = thread.title.trimmingCharacters(in: .whitespacesAndNewlines)
    panel.nameFieldStringValue = (safeTitle.isEmpty ? "forge-conversation" : safeTitle) + ".md"
    if panel.runModal() == .OK, let url = panel.url {
      try? thread.markdownTranscript.write(to: url, atomically: true, encoding: .utf8)
    }
  }
}
