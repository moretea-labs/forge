import ForgeBrowserHost
import SwiftUI

struct BrowserBookmarksToolbarButton: View {
  @ObservedObject var store: ForgeBrowserStore
  @ObservedObject var bookmarkStore: ForgeBrowserBookmarkStore
  @Environment(\.forgeTheme) private var theme
  @State private var shown = false

  private var activeIsBookmarked: Bool {
    guard let url = store.activeTab?.url else { return false }
    return bookmarkStore.isBookmarked(url: url)
  }

  var body: some View {
    Button {
      shown.toggle()
    } label: {
      ForgeIcon(systemName: activeIsBookmarked ? "star.fill" : "star", size: 12)
        .foregroundStyle(
          activeIsBookmarked ? theme.semantic.running.color : theme.ink.secondary.color
        )
        .frame(width: 28, height: 28)
        .background(theme.surfaces.controlSecondary.color.opacity(0.75), in: Capsule())
    }
    .buttonStyle(.plain)
    .help("书签与常用工作台")
    .popover(isPresented: $shown, arrowEdge: .bottom) {
      BrowserBookmarksPopoverContent(
        store: store, bookmarkStore: bookmarkStore, onDismiss: { shown = false })
    }
  }
}

private struct BrowserBookmarksPopoverContent: View {
  @ObservedObject var store: ForgeBrowserStore
  @ObservedObject var bookmarkStore: ForgeBrowserBookmarkStore
  let onDismiss: () -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("常用工作台与书签")
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        if let active = store.activeTab, active.url != "about:blank", !active.url.isEmpty {
          Button(bookmarkStore.isBookmarked(url: active.url) ? "已收藏" : "收藏当前页") {
            _ = try? bookmarkStore.add(
              title: active.title, urlString: active.url, profile: active.profile)
          }
          .buttonStyle(.plain)
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
          .padding(.horizontal, 8)
          .padding(.vertical, 3)
          .background(theme.surfaces.controlSecondary.color, in: Capsule())
        }
      }

      ForgeScrollView {
        LazyVStack(alignment: .leading, spacing: 6) {
          ForEach(bookmarkStore.bookmarks) { item in
            HStack(spacing: 8) {
              Button {
                openBookmark(item)
              } label: {
                VStack(alignment: .leading, spacing: 2) {
                  Text(item.title)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  Text("\(item.url) · \(item.profile)")
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                    .truncationMode(.middle)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)

              Button {
                bookmarkStore.remove(id: item.id)
              } label: {
                ForgeIcon(systemName: "xmark", size: 10)
                  .foregroundStyle(theme.ink.tertiary.color)
                  .frame(width: 20, height: 20)
              }
              .buttonStyle(.plain)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(
              theme.surfaces.controlSecondary.color.opacity(0.55),
              in: RoundedRectangle(cornerRadius: 8))
          }
        }
      }
      .frame(maxHeight: 260)
    }
    .padding(12)
    .frame(width: 340)
    .background(theme.surfaces.canvasOpaque.color)
  }

  private func openBookmark(_ item: ForgeBrowserBookmark) {
    store.activeProfile = item.profile
    _ = try? store.openTab(urlString: item.url, background: false, profile: item.profile)
    onDismiss()
  }
}
