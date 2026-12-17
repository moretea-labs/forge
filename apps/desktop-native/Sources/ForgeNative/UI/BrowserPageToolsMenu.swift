import AppKit
import ForgeBrowserHost
import SwiftUI

struct BrowserPageToolsMenu: View {
  enum Panel: String, CaseIterable, Identifiable {
    case tools = "工具"
    case bookmarks = "书签"
    case history = "历史"
    case downloads = "下载"
    var id: String { rawValue }
  }

  @ObservedObject var store: ForgeBrowserStore
  @Binding var notice: String?
  @Binding var infoNotice: String?
  var onToggleFindBar: (() -> Void)? = nil
  @Environment(\.forgeTheme) private var theme
  @State private var isPresented = false
  @State private var activePanel: Panel = .tools

  private var activeProfileLabel: String {
    ForgeBrowserProfileStore.builtInProfiles.first(where: { $0.id == store.activeProfile })?.label
      ?? store.activeProfile
  }

  var body: some View {
    ForgeFlatIconButton(
      systemName: "ellipsis.circle",
      helpText: "浏览器工具（书签、历史、下载、环境与页面操作）"
    ) {
      activePanel = .tools
      isPresented.toggle()
    }
    .accessibilityIdentifier("browser.header.overflowMenu")
    .popover(isPresented: $isPresented, arrowEdge: .bottom) {
      VStack(alignment: .leading, spacing: 8) {
        ForgeSegmentedControl(
          options: Panel.allCases,
          selection: $activePanel,
          title: { $0.rawValue }
        )
        .padding(.horizontal, 10)
        .padding(.top, 10)

        Rectangle()
          .fill(theme.strokes.hairline.color.opacity(0.65))
          .frame(height: 0.5)

        switch activePanel {
        case .tools:
          toolsPanel
        case .bookmarks:
          BrowserBookmarksPopoverContent(
            store: store,
            bookmarkStore: store.bookmarkStore,
            onDismiss: { isPresented = false }
          )
        case .history:
          BrowserHistoryPopoverContent(
            store: store,
            historyStore: store.historyStore,
            onDismiss: { isPresented = false }
          )
        case .downloads:
          BrowserDownloadsPopoverContent(manager: store.downloadManager)
        }
      }
      .frame(width: activePanel == .tools ? 268 : 340)
    }
  }

  private var toolsPanel: some View {
    VStack(alignment: .leading, spacing: 2) {
      if store.activeTab != nil {
        if let onToggleFindBar {
          popoverRow(icon: .search, title: "页内查找 (⌘F)") {
            isPresented = false
            onToggleFindBar()
          }
        }
        popoverRow(icon: .fileText, title: "导出当前页为 PDF") {
          isPresented = false
          exportActivePagePDF()
        }
        if let urlStr = store.activeTab?.url, let url = URL(string: urlStr), urlStr != "about:blank" {
          popoverRow(icon: .externalLink, title: "在默认浏览器中打开") {
            isPresented = false
            NSWorkspace.shared.open(url)
          }
        }
      }

      if !store.recentlyClosedTabs.isEmpty {
        popoverRow(icon: .cornerUpLeft, title: "重新打开已关闭标签页 (⌘⇧T)") {
          isPresented = false
          _ = try? store.reopenLastClosedTab()
        }
      }

      if store.activeTab != nil {
        sectionDivider

        HStack(spacing: 6) {
          Text("缩放")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer()
          compactChip("−") { adjustZoom(delta: -0.15) }
          compactChip("100%") { adjustZoom(reset: true) }
          compactChip("+") { adjustZoom(delta: 0.15) }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)

        HStack(spacing: 6) {
          Text("视口")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer()
          compactChip("桌面") {
            isPresented = false
            applyViewport("desktop")
          }
          compactChip("平板") {
            isPresented = false
            applyViewport("tablet")
          }
          compactChip("手机") {
            isPresented = false
            applyViewport("mobile")
          }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
      }

      sectionDivider

      HStack {
        Text("浏览器环境")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
        Text(activeProfileLabel)
          .font(.system(size: 10.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .padding(.horizontal, 8)
      .padding(.top, 2)
      .padding(.bottom, 2)

      ForEach(ForgeBrowserProfileStore.builtInProfiles, id: \.id) { item in
        let isCurrent = store.activeProfile == item.id
        Button {
          store.activeProfile = item.id
        } label: {
          HStack(spacing: 8) {
            ForgeIcon(systemName: "person.crop.circle", size: 12)
              .foregroundStyle(isCurrent ? theme.semantic.accent.color : theme.ink.secondary.color)
              .frame(width: 18, height: 18)
            Text("\(item.label) (\(item.id))")
              .font(.system(size: 12, weight: isCurrent ? .medium : .regular))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)
            Spacer()
            if isCurrent {
              ForgeIcon(.check, size: 11.5)
                .foregroundStyle(theme.semantic.accent.color)
            }
          }
          .padding(.horizontal, 8)
          .padding(.vertical, 5)
          .background(
            isCurrent ? theme.surfaces.controlSecondary.color.opacity(0.65) : .clear,
            in: RoundedRectangle(cornerRadius: 7, style: .continuous)
          )
          .forgeHoverFill(cornerRadius: 7)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }

      popoverRow(icon: .trash2, title: "清除当前环境缓存与 Cookie", muted: true) {
        isPresented = false
        Task {
          let cleared = await store.clearProfileData(store.activeProfile)
          notice = nil
          infoNotice = "已清除「\(cleared)」环境的缓存与 Cookie"
        }
      }
    }
    .padding(.horizontal, 8)
    .padding(.bottom, 10)
  }

  private var sectionDivider: some View {
    Rectangle()
      .fill(theme.strokes.hairline.color.opacity(0.65))
      .frame(height: 0.5)
      .padding(.horizontal, 8)
      .padding(.vertical, 4)
  }

  private func compactChip(_ title: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(title)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
        .padding(.horizontal, 7)
        .frame(height: 22)
        .background(theme.surfaces.controlSecondary.color, in: Capsule())
    }
    .buttonStyle(.plain)
  }

  private func popoverRow(
    icon: ForgeLucideIcon,
    title: String,
    muted: Bool = false,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 8) {
        ForgeIcon(icon, size: 12.5)
          .foregroundStyle(muted ? theme.ink.tertiary.color : theme.ink.secondary.color)
          .frame(width: 18, height: 18)
        Text(title)
          .font(.system(size: 12))
          .foregroundStyle(muted ? theme.ink.secondary.color : theme.ink.primary.color)
          .lineLimit(1)
        Spacer()
      }
      .padding(.horizontal, 8)
      .padding(.vertical, 6)
      .forgeHoverFill(cornerRadius: 7)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }

  private func exportActivePagePDF() {
    guard let tabId = store.activeTab?.id else { return }
    Task {
      do {
        let res = try await store.exportPDF(tabId: tabId, filename: nil, asBase64: false)
        if let path = res["localPath"] as? String {
          notice = nil
          infoNotice = "已导出 PDF：\(URL(fileURLWithPath: path).lastPathComponent)"
          NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
        }
      } catch {
        notice = error.localizedDescription
      }
    }
  }

  private func applyViewport(_ preset: String) {
    guard let tabId = store.activeTab?.id else { return }
    _ = try? store.setViewport(tabId: tabId, preset: preset)
    _ = try? store.reload(tabId: tabId)
  }

  private func adjustZoom(delta: Double? = nil, reset: Bool = false) {
    guard let tabId = store.activeTab?.id else { return }
    _ = try? store.adjustZoom(tabId: tabId, delta: delta, reset: reset)
  }
}
