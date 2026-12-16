import ForgeBrowserHost
import SwiftUI

struct BrowserFindBarView: View {
  @ObservedObject var store: ForgeBrowserStore
  @Binding var isPresented: Bool
  @Environment(\.forgeTheme) private var theme
  @FocusState private var queryFocused: Bool
  @State private var query: String = ""
  @State private var lastMatched: Bool?
  @State private var findTask: Task<Void, Never>?

  private var hasQuery: Bool {
    !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    HStack(spacing: 8) {
      ForgeIcon(systemName: "magnifyingglass", size: 11.5)
        .foregroundStyle(theme.ink.tertiary.color)
      TextField("页内查找…", text: $query)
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
          } else {
            runFind(backwards: false, debounceMs: 120)
          }
        }

      if !query.isEmpty {
        Button {
          query = ""
          findTask?.cancel()
          findTask = nil
          lastMatched = nil
          queryFocused = true
        } label: {
          ForgeIcon(systemName: "xmark.circle.fill", size: 11)
            .foregroundStyle(theme.ink.tertiary.color)
        }
        .buttonStyle(.plain)
        .help("清除查找词")
      }

      if let lastMatched {
        Text(lastMatched ? "已匹配" : "无结果")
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
      .help("上一个 (⇧⌘G)")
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
      .help("下一个 (⌘G)")
      .keyboardShortcut("g", modifiers: .command)

      Spacer(minLength: 4)

      Button {
        findTask?.cancel()
        findTask = nil
        isPresented = false
      } label: {
        ForgeIcon(systemName: "xmark", size: 11)
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 22, height: 22)
      }
      .buttonStyle(.plain)
      .help("关闭查找 (Esc)")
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
    findTask = Task {
      if debounceMs > 0 {
        try? await Task.sleep(nanoseconds: debounceMs * 1_000_000)
        guard !Task.isCancelled, query == current else { return }
      }
      let matched =
        (try? await store.findInPage(tabId: tabId, query: current, backwards: backwards)) ?? false
      guard !Task.isCancelled, query == current else { return }
      lastMatched = matched
    }
  }
}
