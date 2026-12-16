import AppKit
import ForgeBrowserHost
import SwiftUI

struct BrowserStorageInspectorButton: View {
  let store: ForgeBrowserStore
  @Environment(\.forgeTheme) private var theme
  @State private var shown = false

  var body: some View {
    Button {
      shown.toggle()
    } label: {
      ForgeIcon(systemName: "key.horizontal", size: 12)
        .foregroundStyle(theme.ink.secondary.color)
        .frame(width: 28, height: 28)
        .background(theme.surfaces.controlSecondary.color.opacity(0.75), in: Capsule())
    }
    .buttonStyle(.plain)
    .help("查看当前页面 Cookie 与 LocalStorage")
    .popover(isPresented: $shown, arrowEdge: .bottom) {
      BrowserStorageInspectorContent(store: store)
    }
  }
}

private struct BrowserStorageInspectorContent: View {
  @ObservedObject var store: ForgeBrowserStore
  @Environment(\.forgeTheme) private var theme
  @State private var selectedSection: String = "cookies"
  @State private var cookies: [ForgeBrowserCookieRecord] = []
  @State private var storageEntries: [(key: String, value: String)] = []
  @State private var loading = false
  @State private var filterQuery: String = ""
  @State private var copiedId: String?

  private var activeDomain: String? {
    guard let urlStr = store.activeTab?.url, let url = URL(string: urlStr) else { return nil }
    return url.host
  }

  private var filteredCookies: [ForgeBrowserCookieRecord] {
    let q = filterQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return cookies }
    return cookies.filter {
      $0.name.localizedCaseInsensitiveContains(q)
        || $0.value.localizedCaseInsensitiveContains(q)
        || $0.domain.localizedCaseInsensitiveContains(q)
    }
  }

  private var filteredStorageEntries: [(key: String, value: String)] {
    let q = filterQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return storageEntries }
    return storageEntries.filter {
      $0.key.localizedCaseInsensitiveContains(q) || $0.value.localizedCaseInsensitiveContains(q)
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 6) {
        sectionPill(id: "cookies", label: "Cookies (\(cookies.count))")
        sectionPill(id: "storage", label: "LocalStorage (\(storageEntries.count))")
        Spacer()
        Button {
          Task { await reloadData() }
        } label: {
          ForgeIcon(systemName: "arrow.clockwise", size: 11.5)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 24, height: 24)
        }
        .buttonStyle(.plain)
        .help("刷新")
      }

      if let domain = activeDomain {
        Text("域名：\(domain) · 环境：\(store.activeTab?.profile ?? store.activeProfile)")
          .font(.system(size: 10.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }

      HStack(spacing: 6) {
        ForgeIcon(systemName: "magnifyingglass", size: 11)
          .foregroundStyle(theme.ink.tertiary.color)
        TextField("筛选名称、键或值…", text: $filterQuery)
          .textFieldStyle(.plain)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.primary.color)
        if !filterQuery.isEmpty {
          Button {
            filterQuery = ""
          } label: {
            ForgeIcon(systemName: "xmark.circle.fill", size: 11)
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .buttonStyle(.plain)
        }
      }
      .padding(.horizontal, 8)
      .frame(height: 26)
      .background(
        theme.surfaces.controlSecondary.color.opacity(0.75), in: RoundedRectangle(cornerRadius: 6))

      if loading {
        Text("读取中…")
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
          .padding(.vertical, 8)
      } else if selectedSection == "cookies" {
        cookiesList
      } else {
        storageList
      }
    }
    .padding(12)
    .frame(width: 380)
    .background(theme.surfaces.canvasOpaque.color)
    .task(id: "\(store.activeTab?.id ?? "")|\(store.activeTab?.url ?? "")") { await reloadData() }
  }

  private func sectionPill(id: String, label: String) -> some View {
    let active = selectedSection == id
    return Button {
      selectedSection = id
    } label: {
      Text(label)
        .font(.system(size: 11, weight: active ? .semibold : .medium))
        .foregroundStyle(active ? theme.ink.primary.color : theme.ink.secondary.color)
        .padding(.horizontal, 9)
        .padding(.vertical, 4)
        .background(
          active
            ? theme.surfaces.controlSecondary.color
            : theme.surfaces.controlSecondary.color.opacity(0.35),
          in: Capsule()
        )
    }
    .buttonStyle(.plain)
  }

  @ViewBuilder
  private var cookiesList: some View {
    let matched = filteredCookies
    if matched.isEmpty {
      Text(cookies.isEmpty ? "当前域名下暂无 Cookie。" : "未找到匹配的 Cookie。")
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.tertiary.color)
        .padding(.vertical, 8)
    } else {
      ForgeScrollView {
        LazyVStack(alignment: .leading, spacing: 6) {
          ForEach(
            matched,
            id: \.storageInspectorKey
          ) { cookie in
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                  Text(cookie.name)
                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  if cookie.isHTTPOnly {
                    badge("HttpOnly")
                  }
                  if cookie.isSecure {
                    badge("Secure")
                  }
                }
                Text(String(cookie.value.prefix(48)))
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
              }
              Spacer(minLength: 4)
              let copyId = "c:\(cookie.storageInspectorKey)"
              Button {
                copyValue(cookie.value, id: copyId)
              } label: {
                ForgeIcon(systemName: copiedId == copyId ? "checkmark" : "doc.on.doc", size: 11)
                  .foregroundStyle(
                    copiedId == copyId ? theme.semantic.delivered.color : theme.ink.secondary.color
                  )
                  .frame(width: 22, height: 22)
              }
              .buttonStyle(.plain)
              .help(copiedId == copyId ? "已复制" : "复制值")
              Button {
                Task {
                  _ = await store.deleteCookie(
                    profile: store.activeTab?.profile, name: cookie.name, domain: cookie.domain,
                    path: cookie.path)
                  await reloadData()
                }
              } label: {
                ForgeIcon(systemName: "trash", size: 11)
                  .foregroundStyle(theme.semantic.failed.color)
                  .frame(width: 22, height: 22)
              }
              .buttonStyle(.plain)
              .help("删除 Cookie")
            }
            .padding(8)
            .background(
              theme.surfaces.controlSecondary.color.opacity(0.5),
              in: RoundedRectangle(cornerRadius: 8))
          }
        }
      }
      .frame(maxHeight: 260)
    }
  }

  @ViewBuilder
  private var storageList: some View {
    let matched = filteredStorageEntries
    if matched.isEmpty {
      Text(storageEntries.isEmpty ? "当前页面暂无 LocalStorage 键值。" : "未找到匹配的键值。")
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.tertiary.color)
        .padding(.vertical, 8)
    } else {
      ForgeScrollView {
        LazyVStack(alignment: .leading, spacing: 6) {
          ForEach(matched, id: \.key) { entry in
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                Text(entry.key)
                  .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                  .foregroundStyle(theme.ink.primary.color)
                  .lineLimit(1)
                Text(String(entry.value.prefix(64)))
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
              }
              Spacer(minLength: 4)
              let copyId = "s:\(entry.key)"
              Button {
                copyValue(entry.value, id: copyId)
              } label: {
                ForgeIcon(systemName: copiedId == copyId ? "checkmark" : "doc.on.doc", size: 11)
                  .foregroundStyle(
                    copiedId == copyId ? theme.semantic.delivered.color : theme.ink.secondary.color
                  )
                  .frame(width: 22, height: 22)
              }
              .buttonStyle(.plain)
              .help(copiedId == copyId ? "已复制" : "复制值")
              Button {
                guard let tabId = store.activeTab?.id else { return }
                Task {
                  _ = try? await store.storageSet(
                    tabId: tabId, kind: "local", key: entry.key, value: nil, remove: true)
                  await reloadData()
                }
              } label: {
                ForgeIcon(systemName: "trash", size: 11)
                  .foregroundStyle(theme.semantic.failed.color)
                  .frame(width: 22, height: 22)
              }
              .buttonStyle(.plain)
              .help("删除键值")
            }
            .padding(8)
            .background(
              theme.surfaces.controlSecondary.color.opacity(0.5),
              in: RoundedRectangle(cornerRadius: 8))
          }
        }
      }
      .frame(maxHeight: 260)
    }
  }

  private func badge(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 9.5, weight: .medium))
      .foregroundStyle(theme.ink.secondary.color)
      .padding(.horizontal, 5)
      .padding(.vertical, 1.5)
      .background(theme.surfaces.controlSecondary.color, in: Capsule())
  }

  private func reloadData() async {
    loading = true
    defer { loading = false }
    let profile = store.activeTab?.profile ?? store.activeProfile
    let cookieRes = await store.listCookies(profile: profile, domain: activeDomain)
    cookies = cookieRes.cookies.sorted { $0.name < $1.name }

    if let tabId = store.activeTab?.id,
      let raw = try? await store.storageGet(tabId: tabId, kind: "local", key: nil)
        as? [String: Any],
      let dict = raw["entries"] as? [String: Any]
    {
      storageEntries = dict.keys.sorted().map { ($0, String(describing: dict[$0] ?? "")) }
    } else {
      storageEntries = []
    }
  }

  private func copyValue(_ value: String, id: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(value, forType: .string)
    copiedId = id
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) {
      if copiedId == id { copiedId = nil }
    }
  }
}

extension ForgeBrowserCookieRecord {
  fileprivate var storageInspectorKey: String {
    "\(name)|\(domain)|\(path)"
  }
}
