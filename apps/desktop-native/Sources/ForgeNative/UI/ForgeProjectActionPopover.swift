import AppKit
import SwiftUI

struct ForgeProjectActionPopover: View {
  let project: ForgeProject
  let isHidden: Bool
  let onToggleHidden: (() -> Void)?
  let onRemove: (() -> Void)?
  let onDismiss: () -> Void

  @State private var mode: Mode = .menu
  @State private var renameDraft = ""
  @ObservedObject private var metadataStore = ForgeProjectMetadataStore.shared
  @Environment(\.forgeTheme) private var theme

  private enum Mode {
    case menu
    case rename
    case confirmRemove
  }

  var body: some View {
    VStack(alignment: .leading, spacing: mode == .menu ? 2 : 8) {
      switch mode {
      case .menu:
        menuBody
      case .rename:
        renameBody
      case .confirmRemove:
        confirmRemoveBody
      }
    }
    .padding(mode == .menu ? 6 : 12)
    .frame(width: mode == .menu ? 196 : 256, alignment: .leading)
  }

  @ViewBuilder
  private var menuBody: some View {
    actionRow(icon: .squarePen, title: "重命名显示名…") {
      renameDraft = metadataStore.effectiveName(for: project)
      mode = .rename
    }

    if let root = project.localRoot, !root.isEmpty {
      actionRow(icon: .copy, title: "复制路径") {
        ForgeProjectMetadataStore.copyPath(root)
        onDismiss()
      }
      actionRow(icon: .externalLink, title: "在 Finder 中显示") {
        ForgeProjectMetadataStore.revealInFinder(root)
        onDismiss()
      }
      actionRow(icon: .code2, title: "在终端中打开") {
        ForgeProjectMetadataStore.openInTerminal(root)
        onDismiss()
      }
    }

    if onToggleHidden != nil || onRemove != nil {
      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.65))
        .frame(height: 0.5)
        .padding(.horizontal, 8)
        .padding(.vertical, 4)

      if let onToggleHidden {
        actionRow(icon: isHidden ? .eye : .eyeOff, title: isHidden ? "取消隐藏" : "隐藏此项目") {
          onToggleHidden()
          onDismiss()
        }
      }

      if onRemove != nil {
        actionRow(icon: .trash2, title: "从列表移除", destructive: true) {
          mode = .confirmRemove
        }
      }
    }
  }

  @ViewBuilder
  private var renameBody: some View {
    Text("重命名显示名")
      .font(.system(size: 12.5, weight: .semibold))
      .foregroundStyle(theme.ink.primary.color)

    TextField("显示名称（留空恢复默认）", text: $renameDraft)
      .textFieldStyle(.plain)
      .font(.system(size: 12.5))
      .padding(.horizontal, 9)
      .padding(.vertical, 6)
      .background(
        theme.surfaces.controlSecondary.color.opacity(0.65),
        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 7, style: .continuous)
          .strokeBorder(theme.strokes.hairline.color.opacity(0.8), lineWidth: 0.5)
      )
      .onSubmit {
        metadataStore.setCustomName(renameDraft, for: project.repoId)
        onDismiss()
      }

    Text("仅修改客户端展示名称，不重命名磁盘目录。")
      .font(.system(size: 11))
      .foregroundStyle(theme.ink.tertiary.color)

    HStack(spacing: 8) {
      Spacer()
      Button("取消") {
        mode = .menu
      }
      .buttonStyle(.forgeGhost)
      Button("保存") {
        metadataStore.setCustomName(renameDraft, for: project.repoId)
        onDismiss()
      }
      .buttonStyle(.forgePrimary)
    }
    .padding(.top, 2)
  }

  @ViewBuilder
  private var confirmRemoveBody: some View {
    Text("确认从列表移除？")
      .font(.system(size: 12.5, weight: .semibold))
      .foregroundStyle(theme.ink.primary.color)

    Text("仅从 Forge 客户端列表中移除，不会删除本地目录或文件。")
      .font(.system(size: 11.5))
      .foregroundStyle(theme.ink.secondary.color)
      .fixedSize(horizontal: false, vertical: true)

    HStack(spacing: 8) {
      Spacer()
      Button("取消") {
        mode = .menu
      }
      .buttonStyle(.forgeGhost)
      Button("确认移除") {
        onRemove?()
        onDismiss()
      }
      .buttonStyle(.forgeSecondary)
      .foregroundStyle(theme.semantic.failed.color)
    }
    .padding(.top, 2)
  }

  private func actionRow(
    icon: ForgeLucideIcon,
    title: String,
    destructive: Bool = false,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 8) {
        ForgeIcon(icon, size: 13)
          .foregroundStyle(destructive ? theme.semantic.failed.color : theme.ink.secondary.color)
          .frame(width: 15, height: 15, alignment: .center)
        Text(title)
          .font(.system(size: 12.5))
          .foregroundStyle(destructive ? theme.semantic.failed.color : theme.ink.primary.color)
        Spacer(minLength: 4)
      }
      .padding(.horizontal, 8)
      .frame(height: 28)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .forgeHoverFill(cornerRadius: 6)
  }
}
