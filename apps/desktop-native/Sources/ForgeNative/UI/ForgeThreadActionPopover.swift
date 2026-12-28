import SwiftUI

struct ForgeThreadActionPopover: View {
  let isPinned: Bool
  var isArchived: Bool = false
  let onTogglePin: () -> Void
  var onToggleArchive: () -> Void = {}
  let onRename: () -> Void
  let onExportMarkdown: () -> Void
  let onDelete: () -> Void
  let onDismiss: () -> Void

  @State private var confirmDelete = false
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: confirmDelete ? 8 : 2) {
      if confirmDelete {
        confirmDeleteBody
      } else {
        menuBody
      }
    }
    .padding(confirmDelete ? 12 : 6)
    .frame(width: confirmDelete ? 236 : 184, alignment: .leading)
  }

  @ViewBuilder
  private var menuBody: some View {
    if !isArchived {
      actionRow(icon: .sparkles, title: isPinned ? L10n.t("threadAction.unpin") : L10n.t("threadAction.pinThread")) {
        onTogglePin()
        onDismiss()
      }
    }
    actionRow(
      icon: .inbox,
      title: isArchived
        ? L10n.t("threadAction.unarchiveThread")
        : L10n.t("threadAction.archiveThread")
    ) {
      onToggleArchive()
      onDismiss()
    }
    actionRow(icon: .squarePen, title: L10n.t("threadAction.renameThread")) {
      onDismiss()
      onRename()
    }
    actionRow(icon: .externalLink, title: L10n.t("threadAction.exportMarkdown")) {
      onDismiss()
      onExportMarkdown()
    }

    Rectangle()
      .fill(theme.strokes.hairline.color.opacity(0.65))
      .frame(height: 0.5)
      .padding(.horizontal, 8)
      .padding(.vertical, 4)

    actionRow(icon: .trash2, title: L10n.t("threadAction.deleteThread"), destructive: true) {
      confirmDelete = true
    }
  }

  @ViewBuilder
  private var confirmDeleteBody: some View {
    Text(L10n.t("threadAction.confirmDeleteTitle"))
      .font(.system(size: 12.5, weight: .semibold))
      .foregroundStyle(theme.ink.primary.color)

    Text(L10n.t("threadAction.deleteConfirmNotice"))
      .font(.system(size: 11.5))
      .foregroundStyle(theme.ink.secondary.color)
      .fixedSize(horizontal: false, vertical: true)

    HStack(spacing: 8) {
      Spacer()
      Button(L10n.t("browser.tab.cancel")) {
        confirmDelete = false
      }
      .buttonStyle(.forgeGhost)
      Button(L10n.t("botManagement.confirmDelete")) {
        onDelete()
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
