import ForgeBrowserHost
import SwiftUI

struct BrowserHistoryToolbarButton: View {
  let store: ForgeBrowserStore
  let historyStore: ForgeBrowserHistoryStore
  @Environment(\.forgeTheme) private var theme
  @State private var shown = false

  var body: some View {
    Button {
      shown.toggle()
    } label: {
      ForgeIcon(systemName: "clock.arrow.circlepath", size: 12)
        .foregroundStyle(theme.ink.secondary.color)
        .frame(width: 28, height: 28)
        .background(theme.surfaces.controlSecondary.color.opacity(0.75), in: Capsule())
    }
    .buttonStyle(.plain)
    .help(L10n.t("browser.history.title"))
    .accessibilityLabel(L10n.t("browser.history.title"))
    .popover(isPresented: $shown, arrowEdge: .bottom) {
      BrowserHistoryPopoverContent(
        store: store, historyStore: historyStore, onDismiss: { shown = false })
    }
  }
}

struct BrowserHistoryPopoverContent: View {
  let store: ForgeBrowserStore
  @ObservedObject var historyStore: ForgeBrowserHistoryStore
  var onDismiss: () -> Void
  var onNotice: ((String) -> Void)? = nil
  var onClearNotices: (() -> Void)? = nil
  @Environment(\.forgeTheme) private var theme
  @FocusState private var queryFocused: Bool
  @State private var query: String = ""
  @State private var errorNotice: String?

  var body: some View {
    let currentFiltered = historyStore.search(query: query, limit: 60)
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        Text(L10n.t("browser.history.headerCount", "\(historyStore.entries.count)"))
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        if !historyStore.entries.isEmpty {
          Button(L10n.t("common.clearShort")) {
            errorNotice = nil
            onClearNotices?()
            historyStore.clear()
          }
          .buttonStyle(.plain)
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.ink.tertiary.color)
        }
      }

      if let errorNotice, !errorNotice.isEmpty {
        Text(errorNotice)
          .font(.system(size: 11))
          .foregroundStyle(theme.semantic.failed.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      HStack(spacing: 6) {
        ForgeIcon(systemName: "magnifyingglass", size: 11)
          .foregroundStyle(theme.ink.tertiary.color)
        TextField(L10n.t("browser.history.searchPlaceholder"), text: $query)
          .textFieldStyle(.plain)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.primary.color)
          .focused($queryFocused)
          .onSubmit {
            if let first = currentFiltered.first {
              openHistoryItem(first)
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
        theme.surfaces.controlSecondary.color.opacity(0.75), in: RoundedRectangle(cornerRadius: 6))

      if currentFiltered.isEmpty {
        Text(query.isEmpty ? L10n.t("browser.history.empty") : L10n.t("browser.history.noMatches"))
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
          .padding(.vertical, 8)
      } else {
        ForgeScrollView {
          LazyVStack(alignment: .leading, spacing: 5) {
            ForEach(currentFiltered) { item in
              HStack(spacing: 8) {
                Button {
                  openHistoryItem(item)
                } label: {
                  VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                      .font(.system(size: 11.5, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    HStack(spacing: 5) {
                      Text(item.url)
                        .font(.system(size: 10))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                      if item.visitCount > 1 {
                        Text("×\(item.visitCount)")
                          .font(.system(size: 9.5, weight: .medium).monospacedDigit())
                          .foregroundStyle(theme.ink.secondary.color)
                      }
                    }
                  }
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Button {
                  errorNotice = nil
                  onClearNotices?()
                  historyStore.remove(id: item.id)
                } label: {
                  ForgeIcon(systemName: "xmark", size: 9.5)
                    .foregroundStyle(theme.ink.tertiary.color)
                    .frame(width: 20, height: 20)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("common.delete"))
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 6)
              .background(
                theme.surfaces.controlSecondary.color.opacity(0.5),
                in: RoundedRectangle(cornerRadius: 6))
            }
          }
        }
        .frame(maxHeight: 260)
      }
    }
    .padding(12)
    .frame(width: 360)
    .background(theme.surfaces.canvasOpaque.color)
    .onAppear {
      queryFocused = true
    }
  }

  private func openHistoryItem(_ item: ForgeBrowserHistoryEntry) {
    do {
      errorNotice = nil
      onClearNotices?()
      _ = try store.openTab(urlString: item.url, background: false, profile: item.profile)
      onDismiss()
    } catch {
      let message = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      errorNotice = message
      onNotice?(message)
    }
  }
}
