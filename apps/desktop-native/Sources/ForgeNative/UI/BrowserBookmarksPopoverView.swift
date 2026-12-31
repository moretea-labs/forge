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
    .help(L10n.t("browser.bookmarks.title"))
    .accessibilityLabel(L10n.t("browser.bookmarks.title"))
    .popover(isPresented: $shown, arrowEdge: .bottom) {
      BrowserBookmarksPopoverContent(
        store: store, bookmarkStore: bookmarkStore, onDismiss: { shown = false })
    }
  }
}

struct BrowserBookmarksPopoverContent: View {
  @ObservedObject var store: ForgeBrowserStore
  @ObservedObject var bookmarkStore: ForgeBrowserBookmarkStore
  let onDismiss: () -> Void
  var onNotice: ((String) -> Void)? = nil
  var onClearNotices: (() -> Void)? = nil
  @Environment(\.forgeTheme) private var theme
  @FocusState private var queryFocused: Bool
  @State private var query: String = ""
  @State private var errorNotice: String?

  private func computeFilteredBookmarks() -> [ForgeBrowserBookmark] {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return bookmarkStore.bookmarks }
    return bookmarkStore.bookmarks.filter {
      $0.title.localizedCaseInsensitiveContains(trimmed)
        || $0.url.localizedCaseInsensitiveContains(trimmed)
        || $0.profile.localizedCaseInsensitiveContains(trimmed)
    }
  }

  var body: some View {
    let currentFiltered = computeFilteredBookmarks()
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text(L10n.t("browser.bookmarks.headerCount", "\(bookmarkStore.bookmarks.count)"))
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        if let active = store.activeTab, active.url != "about:blank", !active.url.isEmpty {
          let existing = bookmarkStore.bookmarks.first(where: { $0.url == active.url })
          Button(existing != nil ? L10n.t("browser.bookmarks.removeFavorite") : L10n.t("browser.bookmarks.addCurrentPage")) {
            if let existing {
              errorNotice = nil
              onClearNotices?()
              bookmarkStore.remove(id: existing.id)
            } else {
              do {
                errorNotice = nil
                onClearNotices?()
                _ = try bookmarkStore.add(
                  title: active.title, urlString: active.url, profile: active.profile)
              } catch {
                let message = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
                errorNotice = message
                onNotice?(message)
              }
            }
          }
          .buttonStyle(.plain)
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(
            existing != nil ? theme.semantic.running.color : theme.ink.primary.color
          )
          .padding(.horizontal, 8)
          .padding(.vertical, 3)
          .background(theme.surfaces.controlSecondary.color, in: Capsule())
        }
      }

      if let errorNotice, !errorNotice.isEmpty {
        Text(errorNotice)
          .font(.system(size: 11))
          .foregroundStyle(theme.semantic.failed.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      if !bookmarkStore.bookmarks.isEmpty {
        HStack(spacing: 6) {
          ForgeIcon(systemName: "magnifyingglass", size: 11)
            .foregroundStyle(theme.ink.tertiary.color)
          TextField(L10n.t("browser.bookmarks.searchPlaceholder"), text: $query)
            .textFieldStyle(.plain)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.primary.color)
            .focused($queryFocused)
            .onSubmit {
              if let first = currentFiltered.first {
                openBookmark(first)
              }
            }
          if !query.isEmpty {
            Button {
              query = ""
            } label: {
              ForgeIcon(systemName: "xmark.circle.fill", size: 11)
                .foregroundStyle(theme.ink.tertiary.color)
            }
            .buttonStyle(.plain)
            .help(L10n.t("common.clearSearch"))
            .accessibilityLabel(L10n.t("common.clearSearch"))
          }
        }
        .padding(.horizontal, 8)
        .frame(height: 26)
        .background(
          theme.surfaces.controlSecondary.color.opacity(0.75), in: RoundedRectangle(cornerRadius: 6)
        )
      }

      if currentFiltered.isEmpty {
        Text(
          bookmarkStore.bookmarks.isEmpty
            ? L10n.t("browser.bookmarks.empty") : L10n.t("browser.bookmarks.noMatches")
        )
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.tertiary.color)
        .padding(.vertical, 8)
      } else {
        ForgeScrollView {
          LazyVStack(alignment: .leading, spacing: 6) {
            ForEach(currentFiltered) { item in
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
                  errorNotice = nil
                  onClearNotices?()
                  bookmarkStore.remove(id: item.id)
                } label: {
                  ForgeIcon(systemName: "xmark", size: 10)
                    .foregroundStyle(theme.ink.tertiary.color)
                    .frame(width: 20, height: 20)
                }
                .buttonStyle(.plain)
                .help(L10n.t("browser.bookmarks.deleteBookmark"))
                .accessibilityLabel(L10n.t("browser.bookmarks.deleteBookmark"))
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
    }
    .padding(12)
    .frame(width: 340)
    .background(theme.surfaces.canvasOpaque.color)
    .onAppear {
      if !bookmarkStore.bookmarks.isEmpty {
        queryFocused = true
      }
    }
  }

  private func openBookmark(_ item: ForgeBrowserBookmark) {
    do {
      errorNotice = nil
      onClearNotices?()
      _ = try store.openTab(urlString: item.url, background: false, profile: item.profile)
      store.activeProfile = item.profile
      onDismiss()
    } catch {
      let message = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      errorNotice = message
      onNotice?(message)
    }
  }
}
