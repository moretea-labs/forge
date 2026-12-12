import AppKit
import SwiftUI

/// Workspace/project selector trigger and floating picker popover above the Bot composer.
struct BotProjectPickerPopover: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var showProjectPopover: Bool
  @Binding var showRoutingPopover: Bool

  @State private var projectTriggerHover = false
  @State private var projectSearchQuery = ""
  @State private var hoveredProjectId: String?
  @State private var showHiddenProjects = false
  @State private var pendingRemoveProject: ForgeProject?
  @AppStorage("forge.v3.hiddenProjectIds") private var hiddenProjectIdsRaw = ""
  @AppStorage("forge.v3.removedProjectIds") private var removedProjectIdsRaw = ""
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    composerProjectTrigger
      .overlay(alignment: .bottomLeading) {
        if showProjectPopover {
          projectPopoverCard
            .fixedSize(horizontal: false, vertical: true)
            .padding(.bottom, 28)
            .transition(.opacity.combined(with: .scale(scale: 0.98, anchor: .bottomLeading)))
        }
      }
      .alert(
        "确认移除工作区？",
        isPresented: Binding(
          get: { pendingRemoveProject != nil },
          set: { if !$0 { pendingRemoveProject = nil } }
        ),
        presenting: pendingRemoveProject
      ) { proj in
        Button("移除", role: .destructive) {
          removeProjectFromList(proj)
          pendingRemoveProject = nil
        }
        Button("取消", role: .cancel) {
          pendingRemoveProject = nil
        }
      } message: { proj in
        Text("将从工作区列表中移除「\(proj.displayName)」，不会删除本地磁盘文件。")
      }
  }

  private var composerProjectTrigger: some View {
    let activeProjectName: String? =
      model.repoId != nil
      ? (model.semanticProject?.displayName ?? model.project?.displayName)
      : nil
    return Button {
      showRoutingPopover = false
      showProjectPopover.toggle()
    } label: {
      HStack(spacing: 4) {
        if let activeProjectName {
          Text(activeProjectName)
            .font(.system(size: 11.5, weight: .medium))
            .lineLimit(1)
        }
        Image(systemName: "chevron.down")
          .font(.system(size: 8.5, weight: .semibold))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .foregroundStyle(
        (projectTriggerHover || showProjectPopover)
          ? theme.ink.primary.color : theme.ink.secondary.color
      )
      .padding(.horizontal, activeProjectName == nil ? 0 : 8)
      .frame(minWidth: 24, minHeight: 22)
      .frame(height: 22)
      .background(
        (projectTriggerHover || showProjectPopover)
          ? theme.surfaces.controlSecondary.color : .clear,
        in: RoundedRectangle(cornerRadius: 6, style: .continuous)
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { projectTriggerHover = $0 }
    .padding(.leading, 4)
  }

  private var hiddenProjectIds: Set<String> {
    Set(hiddenProjectIdsRaw.split(separator: ",").map(String.init))
  }

  private var removedProjectIds: Set<String> {
    Set(removedProjectIdsRaw.split(separator: ",").map(String.init))
  }

  private func toggleHiddenProject(_ repoId: String) {
    var set = hiddenProjectIds
    if set.contains(repoId) {
      set.remove(repoId)
    } else {
      set.insert(repoId)
    }
    hiddenProjectIdsRaw = set.sorted().joined(separator: ",")
  }

  private func removeProjectFromList(_ proj: ForgeProject) {
    var set = removedProjectIds
    set.insert(proj.repoId)
    removedProjectIdsRaw = set.sorted().joined(separator: ",")
    model.projects.removeAll { $0.repoId == proj.repoId }
    if model.repoId == proj.repoId {
      switchToAssistantMainThread()
    }
  }

  private func switchToAssistantMainThread() {
    let existing =
      model.threads.first(where: { $0.repoId == nil && !$0.messages.isEmpty })
      ?? model.threads.first(where: { $0.repoId == nil && $0.id != model.selectedThreadId })
    if let existing {
      model.selectThread(existing.id)
      return
    }
    model.repoId = nil
    model.checkoutId = nil
    model.checkoutRoot = nil
    model.checkoutBranch = nil
    model.selectedProjectId = nil
    if model.thread?.messages.isEmpty != true {
      model.newThread()
    } else if let idx = model.threads.firstIndex(where: { $0.id == model.selectedThreadId }) {
      model.threads[idx].repoId = nil
      model.threads[idx].checkoutId = nil
      model.threads[idx].projectId = nil
      model.persist()
    }
  }

  private var projectPopoverCard: some View {
    let query = projectSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let availableProjects = model.projects.filter { !removedProjectIds.contains($0.repoId) }
    let hiddenCount = availableProjects.filter { hiddenProjectIds.contains($0.repoId) }.count
    let filteredProjects = availableProjects.filter { proj in
      let matchesQuery = query.isEmpty || proj.displayName.lowercased().contains(query)
      let visibleByHide = showHiddenProjects || !query.isEmpty || !hiddenProjectIds.contains(proj.repoId)
      return matchesQuery && visibleByHide
    }

    return VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 6) {
        HStack(spacing: 6) {
          TextField("搜索项目…", text: $projectSearchQuery)
            .textFieldStyle(.plain)
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.primary.color)
          if !projectSearchQuery.isEmpty {
            Button {
              projectSearchQuery = ""
            } label: {
              Text("清空")
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            .buttonStyle(.plain)
          }
        }
        .padding(.horizontal, 9)
        .frame(height: 28)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous)
        )

        Button {
          showProjectPopover = false
          projectSearchQuery = ""
          chooseWorkspaceFolder()
        } label: {
          Image(systemName: "plus")
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 28, height: 28)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("添加本地工作区")
      }
      .padding(.bottom, 4)

      Button {
        showProjectPopover = false
        projectSearchQuery = ""
        if model.repoId != nil {
          switchToAssistantMainThread()
        }
      } label: {
        HStack(spacing: 8) {
          VStack(alignment: .leading, spacing: 1) {
            Text("助手模式")
              .font(.system(size: 12, weight: model.repoId == nil ? .medium : .regular))
              .foregroundStyle(theme.ink.primary.color)
            Text("自动识别工作目录")
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.tertiary.color)
          }
          Spacer()
          if model.repoId == nil {
            Text("当前")
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.tertiary.color)
          }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 6)
        .background(
          model.repoId == nil ? theme.surfaces.controlSecondary.color.opacity(0.65) : .clear,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous)
        )
        .forgeHoverFill(cornerRadius: 7)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      if !availableProjects.isEmpty {
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)
          .padding(.vertical, 4)

        if filteredProjects.isEmpty {
          Text("无匹配项目")
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(.horizontal, 9)
            .padding(.vertical, 8)
        } else {
          let listHeight = min(CGFloat(filteredProjects.count) * 30 + 4, 220)
          ScrollView {
            VStack(alignment: .leading, spacing: 2) {
              ForEach(filteredProjects) { proj in
                let isSelected = proj.repoId == model.repoId
                let isHovered = hoveredProjectId == proj.repoId
                let isHidden = hiddenProjectIds.contains(proj.repoId)

                HStack(spacing: 6) {
                  Button {
                    showProjectPopover = false
                    projectSearchQuery = ""
                    model.openProject(proj.repoId)
                  } label: {
                    HStack(spacing: 6) {
                      Text(proj.displayName)
                        .font(.system(size: 12, weight: isSelected ? .medium : .regular))
                        .foregroundStyle(
                          isHidden ? theme.ink.tertiary.color : theme.ink.primary.color
                        )
                        .lineLimit(1)
                      Spacer(minLength: 4)
                    }
                    .contentShape(Rectangle())
                  }
                  .buttonStyle(.plain)

                  if isHovered {
                    Button {
                      toggleHiddenProject(proj.repoId)
                    } label: {
                      Image(systemName: isHidden ? "eye" : "eye.slash")
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .frame(width: 20, height: 20)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help(isHidden ? "取消隐藏" : "隐藏此项目")

                    Button {
                      pendingRemoveProject = proj
                    } label: {
                      Image(systemName: "trash")
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .frame(width: 20, height: 20)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("移除此项目")
                  } else if isSelected {
                    Text("当前")
                      .font(.system(size: 10.5))
                      .foregroundStyle(theme.ink.tertiary.color)
                  }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(
                  isSelected ? theme.surfaces.controlSecondary.color.opacity(0.65) : .clear,
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
                .forgeHoverFill(cornerRadius: 7)
                .onHover { inside in
                  hoveredProjectId = inside ? proj.repoId : (hoveredProjectId == proj.repoId ? nil : hoveredProjectId)
                }
              }
            }
          }
          .frame(height: listHeight)
        }

        if hiddenCount > 0 && query.isEmpty {
          Button {
            showHiddenProjects.toggle()
          } label: {
            Text(showHiddenProjects ? "收起已隐藏项目" : "显示已隐藏 (\(hiddenCount))")
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.horizontal, 9)
              .padding(.vertical, 4)
              .frame(maxWidth: .infinity, alignment: .leading)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
        }
      }
    }
    .padding(6)
    .frame(width: 256)
    .background(
      theme.surfaces.card.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
    .shadow(
      color: Color.black.opacity(theme.isDark ? 0.28 : 0.07),
      radius: 14,
      x: 0,
      y: 4
    )
  }

  private func chooseWorkspaceFolder() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.prompt = "添加工作区"
    if panel.runModal() == .OK, let url = panel.url {
      Task {
        _ = await model.registerProject(path: url.path, openConversation: true)
      }
    }
  }
}
