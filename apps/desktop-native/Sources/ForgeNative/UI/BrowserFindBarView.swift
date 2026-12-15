import ForgeBrowserHost
import SwiftUI

struct BrowserFindBarView: View {
  @ObservedObject var store: ForgeBrowserStore
  @Binding var isPresented: Bool
  @Environment(\.forgeTheme) private var theme
  @State private var query: String = ""
  @State private var lastMatched: Bool?

  var body: some View {
    HStack(spacing: 8) {
      ForgeIcon(systemName: "magnifyingglass", size: 11.5)
        .foregroundStyle(theme.ink.tertiary.color)
      TextField("页内查找…", text: $query)
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .foregroundStyle(theme.ink.primary.color)
        .frame(width: 200)
        .onSubmit { runFind(backwards: false) }
        .onChange(of: query) { _ in
          if query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            lastMatched = nil
          } else {
            runFind(backwards: false)
          }
        }

      if let lastMatched {
        Text(lastMatched ? "已匹配" : "无结果")
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(lastMatched ? theme.semantic.running.color : theme.semantic.failed.color)
      }

      Button {
        runFind(backwards: true)
      } label: {
        ForgeIcon(systemName: "chevron.up", size: 11)
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 22, height: 22)
      }
      .buttonStyle(.plain)
      .help("上一个")

      Button {
        runFind(backwards: false)
      } label: {
        ForgeIcon(systemName: "chevron.down", size: 11)
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 22, height: 22)
      }
      .buttonStyle(.plain)
      .help("下一个")

      Spacer()

      Button {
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
  }

  private func runFind(backwards: Bool) {
    guard let tabId = store.activeTab?.id else { return }
    let current = query
    Task {
      let matched =
        (try? await store.findInPage(tabId: tabId, query: current, backwards: backwards)) ?? false
      lastMatched = matched
    }
  }
}
