import ForgeBrowserHost
import SwiftUI

struct BrowserFindBarView: View {
  @ObservedObject var store: ForgeBrowserStore
  @Binding var isPresented: Bool
  var onNotice: ((String) -> Void)? = nil
  var onClearNotices: (() -> Void)? = nil
  @Environment(\.forgeTheme) private var theme
  @FocusState private var queryFocused: Bool
  @State private var query: String = ""
  @State private var lastMatched: Bool?
  @State private var errorNotice: String?
  @State private var findTask: Task<Void, Never>?

  private var hasQuery: Bool {
    !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    HStack(spacing: 8) {
      ForgeIcon(systemName: "magnifyingglass", size: 11.5)
        .foregroundStyle(theme.ink.tertiary.color)
      TextField(L10n.t("browser.findBar.placeholder"), text: $query)
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .foregroundStyle(theme.ink.primary.color)
        .focused($queryFocused)
        .frame(minWidth: 100, idealWidth: 180, maxWidth: 220)
        .onSubmit { runFind(backwards: false) }
        .onChange(of: query) { _ in
          if !hasQuery {
            findTask?.cancel()
            findTask = nil
            lastMatched = nil
            errorNotice = nil
            onClearNotices?()
          } else {
            runFind(backwards: false, debounceMs: 120)
          }
        }
        .onChange(of: store.activeTab?.id) { _ in
          findTask?.cancel()
          findTask = nil
          lastMatched = nil
          errorNotice = nil
        }

      if !query.isEmpty {
        Button {
          query = ""
          findTask?.cancel()
          findTask = nil
          lastMatched = nil
          errorNotice = nil
          onClearNotices?()
          queryFocused = true
        } label: {
          ForgeIcon(systemName: "xmark.circle.fill", size: 11)
            .foregroundStyle(theme.ink.tertiary.color)
        }
        .buttonStyle(.plain)
        .help(L10n.t("browser.findBar.clearQuery"))
        .accessibilityLabel(L10n.t("browser.findBar.clearQuery"))
      }

      if let errorNotice, !errorNotice.isEmpty {
        Text(errorNotice)
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(theme.semantic.failed.color)
          .lineLimit(1)
          .help(errorNotice)
      } else if let lastMatched {
        Text(lastMatched ? L10n.t("browser.findBar.matched") : L10n.t("browser.findBar.noResults"))
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(lastMatched ? theme.semantic.running.color : theme.semantic.failed.color)
          .fixedSize()
      }

      Button {
        runFind(backwards: true)
      } label: {
        ForgeIcon(systemName: "chevron.up", size: 11)
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 22, height: 22)
      }
      .buttonStyle(.plain)
      .disabled(!hasQuery)
      .opacity(hasQuery ? 1 : 0.4)
      .help(L10n.t("browser.findBar.previous"))
      .accessibilityLabel(L10n.t("browser.findBar.previous"))
      .keyboardShortcut("g", modifiers: [.command, .shift])

      Button {
        runFind(backwards: false)
      } label: {
        ForgeIcon(systemName: "chevron.down", size: 11)
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 22, height: 22)
      }
      .buttonStyle(.plain)
      .disabled(!hasQuery)
      .opacity(hasQuery ? 1 : 0.4)
      .help(L10n.t("browser.findBar.next"))
      .accessibilityLabel(L10n.t("browser.findBar.next"))
      .keyboardShortcut("g", modifiers: .command)

      Spacer(minLength: 4)

      Button {
        findTask?.cancel()
        findTask = nil
        errorNotice = nil
        onClearNotices?()
        isPresented = false
      } label: {
        ForgeIcon(systemName: "xmark", size: 11)
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 22, height: 22)
      }
      .buttonStyle(.plain)
      .help(L10n.t("browser.findBar.close"))
      .accessibilityLabel(L10n.t("browser.findBar.close"))
      .keyboardShortcut(.escape, modifiers: [])
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 6)
    .background(theme.surfaces.controlSecondary.color.opacity(0.65))
    .onAppear {
      queryFocused = true
    }
    .onDisappear {
      findTask?.cancel()
      findTask = nil
    }
  }

  private func runFind(backwards: Bool, debounceMs: UInt64 = 0) {
    guard let tabId = store.activeTab?.id, hasQuery else { return }
    let current = query
    findTask?.cancel()
    errorNotice = nil
    onClearNotices?()
    findTask = Task {
      if debounceMs > 0 {
        try? await Task.sleep(nanoseconds: debounceMs * 1_000_000)
        guard !Task.isCancelled, query == current, store.activeTab?.id == tabId else { return }
      }
      do {
        let matched = try await store.findInPage(tabId: tabId, query: current, backwards: backwards)
        guard !Task.isCancelled, query == current, store.activeTab?.id == tabId else { return }
        errorNotice = nil
        lastMatched = matched
      } catch {
        guard !Task.isCancelled, !(error is CancellationError), query == current,
          store.activeTab?.id == tabId
        else { return }
        let message = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        lastMatched = nil
        errorNotice = message
        onNotice?(message)
      }
    }
  }
}
