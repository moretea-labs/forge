import AppKit
import ForgeBrowserHost
import SwiftUI

/// Dedicated built-in browser workspace powered by `ForgeBrowserHost` (WKWebView).
/// Observes only `ForgeBrowserStore` to keep UI updates strictly decoupled from `NativeWorkspace`.
struct BrowserWorkspaceView: View {
  @ObservedObject var store: ForgeBrowserStore
  @Binding var sidebarCollapsed: Bool
  var onContinueInBot: ((String) -> Void)? = nil
  @Environment(\.forgeTheme) private var theme
  @State private var errorNotice: String?
  @State private var sendingToBot = false
  @State private var findBarShown = false
  @FocusState private var addressFocused: Bool

  var body: some View {
    ForgePageShell(
      title: "",
      showHeaderDivider: true,
      leadingExtra: {
        HStack(spacing: 6) {
          navigationControls
        }
      },
      trailing: {
        HStack(spacing: 6) {
          addressBar
          if onContinueInBot != nil, store.activeTab != nil {
            Button {
              sendActivePageToBot()
            } label: {
              HStack(spacing: 4) {
                ForgeIcon(systemName: "sparkles", size: 11.5)
                Text(sendingToBot ? "提取中…" : "发给 Bot")
                  .font(.system(size: 11.5, weight: .medium))
              }
              .foregroundStyle(theme.ink.primary.color)
              .padding(.horizontal, 9)
              .frame(height: 28)
              .background(theme.surfaces.controlSecondary.color, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(sendingToBot)
          }
          if store.rpcPort != nil {
            HStack(spacing: 4) {
              Circle()
                .fill(theme.semantic.running.color)
                .frame(width: 6, height: 6)
              Text("已接入 Forge")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
            }
            .padding(.horizontal, 8)
            .frame(height: 28)
            .background(theme.surfaces.controlSecondary.color.opacity(0.6), in: Capsule())
          }
          if store.activeTab != nil {
            ForgeFlatIconButton(systemName: "magnifyingglass", helpText: "页内查找 (⌘F)") {
              findBarShown.toggle()
            }
            .keyboardShortcut("f", modifiers: .command)
            BrowserStorageInspectorButton(store: store)
            BrowserDiagnosticsToolbarButton(store: store, onContinueInBot: onContinueInBot)
            BrowserPageToolsMenu(store: store, notice: $errorNotice)
          }
          BrowserBookmarksToolbarButton(store: store, bookmarkStore: store.bookmarkStore)
          BrowserHistoryToolbarButton(store: store, historyStore: store.historyStore)
          BrowserDownloadsToolbarButton(manager: store.downloadManager)
          profilePicker
          ForgeFlatIconButton(systemName: "plus", helpText: "新建标签页 (⌘T)") {
            openBlankOrDefaultTab()
          }
          .keyboardShortcut("t", modifiers: .command)
          ForgeFlatIconButton(systemName: "sidebar.right", helpText: "切回右侧浏览器栏 (⌘⇧B)") {
            NotificationCenter.default.post(name: .forgeToggleBrowserSplit, object: nil)
          }
          Button("") { _ = try? store.reopenLastClosedTab() }
            .buttonStyle(.plain)
            .keyboardShortcut("t", modifiers: [.command, .shift])
            .frame(width: 0, height: 0)
            .opacity(0)
          Button("") { addressFocused = true }
            .buttonStyle(.plain)
            .keyboardShortcut("l", modifiers: .command)
            .frame(width: 0, height: 0)
            .opacity(0)
          Button("") {
            if let id = store.activeTab?.id { _ = try? store.adjustZoom(tabId: id, delta: 0.15) }
          }
          .buttonStyle(.plain)
          .keyboardShortcut("=", modifiers: .command)
          .frame(width: 0, height: 0)
          .opacity(0)
          Button("") {
            if let id = store.activeTab?.id { _ = try? store.adjustZoom(tabId: id, delta: -0.15) }
          }
          .buttonStyle(.plain)
          .keyboardShortcut("-", modifiers: .command)
          .frame(width: 0, height: 0)
          .opacity(0)
          Button("") {
            if let id = store.activeTab?.id { _ = try? store.adjustZoom(tabId: id, reset: true) }
          }
          .buttonStyle(.plain)
          .keyboardShortcut("0", modifiers: .command)
          .frame(width: 0, height: 0)
          .opacity(0)
        }
      }
    ) {
      VStack(spacing: 0) {
        if !store.tabs.isEmpty {
          tabStrip
          Rectangle()
            .fill(theme.strokes.hairline.color.opacity(0.65))
            .frame(height: 0.5)
        }

        if let active = store.activeTab, active.controlState != .idle {
          controlBanner(for: active)
          Rectangle()
            .fill(theme.strokes.hairline.color.opacity(0.65))
            .frame(height: 0.5)
        }

        if findBarShown, store.activeTab != nil {
          BrowserFindBarView(store: store, isPresented: $findBarShown)
          Rectangle()
            .fill(theme.strokes.hairline.color.opacity(0.65))
            .frame(height: 0.5)
        }

        if let errorNotice {
          HStack(spacing: 8) {
            Text(errorNotice)
              .font(.system(size: 12))
              .foregroundStyle(theme.semantic.failed.color)
            Spacer()
            Button("关闭") { self.errorNotice = nil }
              .buttonStyle(.plain)
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
          }
          .padding(.horizontal, 14)
          .padding(.vertical, 6)
          .background(theme.surfaces.controlSecondary.color)
        }

        if let active = store.activeTab {
          ForgeBrowserWebViewContainer(store: store, tabId: active.id)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
          emptyBrowserState
        }
      }
    }
    .onAppear {
      if let active = store.activeTab, store.addressInput.isEmpty {
        store.addressInput = active.url
      }
    }
  }

  private var profilePicker: some View {
    Menu {
      ForEach(ForgeBrowserProfileStore.builtInProfiles, id: \.id) { item in
        Button {
          store.activeProfile = item.id
        } label: {
          if store.activeProfile == item.id {
            Text("✓ \(item.label) (\(item.id))")
          } else {
            Text("\(item.label) (\(item.id))")
          }
        }
      }
      Divider()
      Button("清除当前环境缓存与 Cookie") {
        Task {
          let cleared = await store.clearProfileData(store.activeProfile)
          errorNotice = "已清除「\(cleared)」环境的缓存与 Cookie"
        }
      }
    } label: {
      HStack(spacing: 4) {
        ForgeIcon(systemName: "person.crop.circle", size: 11.5)
        Text(
          ForgeBrowserProfileStore.builtInProfiles.first(where: { $0.id == store.activeProfile })?
            .label
            ?? store.activeProfile
        )
        .font(.system(size: 11.5, weight: .medium))
      }
      .foregroundStyle(theme.ink.secondary.color)
      .padding(.horizontal, 8)
      .frame(height: 28)
      .background(theme.surfaces.controlSecondary.color.opacity(0.75), in: Capsule())
    }
    .menuStyle(.borderlessButton)
    .fixedSize()
  }

  private var navigationControls: some View {
    HStack(spacing: 4) {
      ForgeFlatIconButton(systemName: "chevron.left", helpText: "后退 (⌘[)") {
        if let id = store.activeTab?.id { _ = try? store.goBack(tabId: id) }
      }
      .keyboardShortcut("[", modifiers: .command)
      .disabled(!(store.activeTab?.canGoBack ?? false))

      ForgeFlatIconButton(systemName: "chevron.right", helpText: "前进 (⌘])") {
        if let id = store.activeTab?.id { _ = try? store.goForward(tabId: id) }
      }
      .keyboardShortcut("]", modifiers: .command)
      .disabled(!(store.activeTab?.canGoForward ?? false))

      ForgeFlatIconButton(systemName: "arrow.clockwise", helpText: "刷新 (⌘R)") {
        if let id = store.activeTab?.id { _ = try? store.reload(tabId: id) }
      }
      .keyboardShortcut("r", modifiers: .command)
      .disabled(store.activeTab == nil)
    }
  }

  private var addressBar: some View {
    HStack(spacing: 6) {
      ForgeIcon(systemName: "globe", size: 12)
        .foregroundStyle(theme.ink.tertiary.color)
      TextField("输入网址或搜索内容（⌘L）", text: $store.addressInput)
        .focused($addressFocused)
        .textFieldStyle(.plain)
        .font(.system(size: 12.5))
        .foregroundStyle(theme.ink.primary.color)
        .frame(minWidth: 260, idealWidth: 420, maxWidth: 540)
        .onSubmit {
          navigateFromAddressBar()
        }
      if store.activeTab?.isLoading == true {
        ProgressView()
          .controlSize(.mini)
      }
    }
    .padding(.horizontal, 10)
    .frame(height: 28)
    .background(
      theme.surfaces.controlSecondary.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous))
  }

  private var tabStrip: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(store.tabs) { tab in
          let selected = store.activeTab?.id == tab.id
          HStack(spacing: 6) {
            if tab.controlState == .awaitingHandoff {
              Circle()
                .fill(theme.semantic.decision.color)
                .frame(width: 6, height: 6)
            } else if tab.controlState == .agentRunning {
              Circle()
                .fill(theme.semantic.running.color)
                .frame(width: 6, height: 6)
            }
            Text(tab.title.isEmpty ? tab.url : tab.title)
              .font(.system(size: 12, weight: selected ? .medium : .regular))
              .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
              .lineLimit(1)
              .frame(maxWidth: 160, alignment: .leading)
            if tab.profile != "default" {
              Text(tab.profile)
                .font(.system(size: 9.5, weight: .medium))
                .foregroundStyle(theme.ink.tertiary.color)
                .padding(.horizontal, 4)
                .padding(.vertical, 1)
                .background(theme.surfaces.controlSecondary.color, in: Capsule())
            }
            Button {
              try? store.closeTab(tab.id)
            } label: {
              ForgeIcon(systemName: "xmark", size: 9.5)
                .foregroundStyle(theme.ink.tertiary.color)
            }
            .buttonStyle(.plain)
          }
          .padding(.horizontal, 10)
          .frame(height: 28)
          .background(
            selected
              ? theme.surfaces.sidebarSelection.color
              : theme.surfaces.controlSecondary.color.opacity(0.45),
            in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          )
          .contentShape(Rectangle())
          .onTapGesture {
            store.selectTab(tab.id)
          }
          .contextMenu {
            Button("重新加载") { _ = try? store.reload(tabId: tab.id) }
            Button("复制标签页") { _ = try? store.duplicateTab(tabId: tab.id) }
            Button("复制链接") {
              NSPasteboard.general.clearContents()
              NSPasteboard.general.setString(tab.url, forType: .string)
            }
            if let url = URL(string: tab.url), tab.url != "about:blank" {
              Button("在默认浏览器打开") { NSWorkspace.shared.open(url) }
            }
            Divider()
            Button("关闭其他标签页") {
              for other in store.tabs where other.id != tab.id {
                try? store.closeTab(other.id)
              }
            }
            Button("关闭此标签页") { try? store.closeTab(tab.id) }
          }
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 6)
    }
  }

  private func controlBanner(for tab: ForgeBrowserTabSnapshot) -> some View {
    HStack(spacing: 10) {
      Circle()
        .fill(
          tab.controlState == .awaitingHandoff
            ? theme.semantic.decision.color : theme.semantic.running.color
        )
        .frame(width: 7, height: 7)
      Text(
        tab.controlState == .awaitingHandoff
          ? (tab.handoffReason ?? "Forge 等待你完成人工登录或验证")
          : (tab.lastActionSummary.map { "Forge 正在静默控制 · \($0)" } ?? "Forge 正在静默控制此标签页")
      )
      .font(.system(size: 12, weight: .medium))
      .foregroundStyle(theme.ink.primary.color)
      Spacer()
      if tab.controlState == .awaitingHandoff {
        Button("已完成，交回 Forge") {
          _ = try? store.resolveHandoff(tabId: tab.id)
        }
        .buttonStyle(.plain)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(theme.semantic.accent.color)
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .background(theme.surfaces.controlSecondary.color, in: Capsule())
      } else {
        Button("人工接管") {
          _ = try? store.setControlState(tabId: tab.id, state: .idle)
        }
        .buttonStyle(.plain)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .background(theme.surfaces.controlSecondary.color, in: Capsule())
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 7)
    .background(theme.surfaces.controlSecondary.color.opacity(0.6))
  }

  private var emptyBrowserState: some View {
    VStack(spacing: 12) {
      ForgeIcon(systemName: "globe", size: 28)
        .foregroundStyle(theme.ink.tertiary.color)
      Text("Forge 内置浏览器")
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
      Text("受控网页会在这里以持久化登录态运行，支持后台静默操作与一键人工接管，不干扰你的日常浏览器。")
        .font(.system(size: 12.5))
        .foregroundStyle(theme.ink.secondary.color)
        .multilineTextAlignment(.center)
        .frame(maxWidth: 420)
      Button {
        openBlankOrDefaultTab()
      } label: {
        Text("新建标签页")
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
          .padding(.horizontal, 14)
          .padding(.vertical, 6)
          .background(theme.surfaces.controlSecondary.color, in: Capsule())
      }
      .buttonStyle(.plain)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private func openBlankOrDefaultTab() {
    errorNotice = nil
    let target = store.addressInput.trimmingCharacters(in: .whitespacesAndNewlines)
    let url = target.isEmpty ? "https://github.com" : target
    do {
      _ = try store.openTab(urlString: url, background: false)
    } catch {
      errorNotice = error.localizedDescription
    }
  }

  private func navigateFromAddressBar() {
    errorNotice = nil
    let raw = store.addressInput.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty else { return }
    guard let resolved = ForgeBrowserURLPolicy.resolveOmniboxInput(raw) else {
      errorNotice = ForgeBrowserError.invalidURL(raw).localizedDescription
      return
    }
    let target = resolved.absoluteString
    if let tabId = store.activeTab?.id {
      Task {
        do {
          _ = try await store.navigate(tabId: tabId, urlString: target, waitUntilLoad: false)
        } catch {
          errorNotice = error.localizedDescription
        }
      }
    } else {
      do {
        _ = try store.openTab(urlString: target, background: false)
      } catch {
        errorNotice = error.localizedDescription
      }
    }
  }

  private func sendActivePageToBot() {
    guard let tabId = store.activeTab?.id, let onContinueInBot else { return }
    sendingToBot = true
    errorNotice = nil
    Task {
      defer { sendingToBot = false }
      do {
        let ctx = try await store.extractPageContext(tabId: tabId, maxChars: 3500)
        var parts = ["请基于我当前在 Forge 内置浏览器打开的页面协助分析："]
        if !ctx.title.isEmpty { parts.append("标题：\(ctx.title)") }
        if !ctx.url.isEmpty { parts.append("链接：\(ctx.url)") }
        if !ctx.selection.isEmpty {
          parts.append("选中内容：\n\(ctx.selection)")
        } else {
          let article = try? await store.extractReadableArticle(tabId: tabId, maxChars: 4000)
          let cleaned =
            (article?["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
          let bodyText = cleaned.isEmpty ? ctx.text : cleaned
          if !bodyText.isEmpty {
            parts.append("页面正文节选：\n\(bodyText)")
          }
        }
        onContinueInBot(parts.joined(separator: "\n\n"))
      } catch {
        errorNotice = error.localizedDescription
      }
    }
  }

}
