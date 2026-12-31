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
    .help(L10n.t("browser.storage.tooltip"))
    .accessibilityLabel(L10n.t("browser.storage.tooltip"))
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
  @StateObject private var copyFeedback = ForgeCopyFeedbackController()
  @State private var deletingId: String?
  @State private var errorNotice: String?
  @State private var statusNotice: String?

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
        .help(L10n.t("common.refresh"))
        .accessibilityLabel(L10n.t("common.refresh"))
      }

      if let domain = activeDomain {
        Text(L10n.t("browser.storage.domainProfile", "\(domain)", "\(store.activeTab?.profile ?? store.activeProfile)"))
          .font(.system(size: 10.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }

      HStack(spacing: 6) {
        ForgeIcon(systemName: "magnifyingglass", size: 11)
          .foregroundStyle(theme.ink.tertiary.color)
        TextField(L10n.t("browser.storage.filterPlaceholder"), text: $filterQuery)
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
          .help(L10n.t("common.clearSearch"))
          .accessibilityLabel(L10n.t("common.clearSearch"))
        }
      }
      .padding(.horizontal, 8)
      .frame(height: 26)
      .background(
        theme.surfaces.controlSecondary.color.opacity(0.75), in: RoundedRectangle(cornerRadius: 6))

      if let errorNotice, !errorNotice.isEmpty {
        Text(errorNotice)
          .font(.system(size: 11))
          .foregroundStyle(theme.semantic.failed.color)
          .fixedSize(horizontal: false, vertical: true)
      } else if let statusNotice, !statusNotice.isEmpty {
        Text(statusNotice)
          .font(.system(size: 11))
          .foregroundStyle(theme.semantic.delivered.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      if loading {
        Text(L10n.t("browser.storage.loading"))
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
      Text(cookies.isEmpty ? L10n.t("browser.storage.emptyCookies") : L10n.t("browser.storage.noMatchingCookies"))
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
                Text(previewValue(cookie.value, limit: 48))
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
                  .help(cookie.value.count > 48 ? previewValue(cookie.value, limit: 240) : "")
              }
              Spacer(minLength: 4)
              let copyId = "c:\(cookie.storageInspectorKey)"
              Button {
                copyValue(cookie.value, id: copyId)
              } label: {
                ForgeIcon(systemName: copyFeedback.isCopied(copyId) ? "checkmark" : "doc.on.doc", size: 11)
                  .foregroundStyle(
                    copyFeedback.isCopied(copyId) ? theme.semantic.delivered.color : theme.ink.secondary.color
                  )
                  .frame(width: 22, height: 22)
              }
              .buttonStyle(.plain)
              .help(copyFeedback.isCopied(copyId) ? L10n.t("botAssistantRow.copied") : L10n.t("browser.storage.copyValue"))
              .accessibilityLabel(copyFeedback.isCopied(copyId) ? L10n.t("botAssistantRow.copied") : L10n.t("browser.storage.copyValue"))
              let deleteId = "dc:\(cookie.storageInspectorKey)"
              Button {
                guard deletingId == nil else { return }
                deletingId = deleteId
                errorNotice = nil
                statusNotice = nil
                Task {
                  let result = await store.deleteCookie(
                    profile: store.activeTab?.profile, name: cookie.name, domain: cookie.domain,
                    path: cookie.path)
                  if result.deleted > 0 {
                    await reloadData(clearStatus: false)
                    setStatusNotice(L10n.t("browser.storage.deletedCookie", cookie.name))
                  } else {
                    errorNotice = L10n.t("browser.storage.deleteCookieNotFound", cookie.name)
                  }
                  deletingId = nil
                }
              } label: {
                ForgeIcon(systemName: "trash", size: 11)
                  .foregroundStyle(theme.semantic.failed.color)
                  .opacity(deletingId == deleteId ? 0.45 : 1)
                  .frame(width: 22, height: 22)
              }
              .buttonStyle(.plain)
              .disabled(deletingId != nil)
              .help(L10n.t("browser.storage.deleteCookie"))
              .accessibilityLabel(L10n.t("browser.storage.deleteCookie"))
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
      Text(storageEntries.isEmpty ? L10n.t("browser.storage.emptyLocalStorage") : L10n.t("browser.storage.noMatchingKeys"))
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
                Text(previewValue(entry.value, limit: 64))
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
                  .help(entry.value.count > 64 ? previewValue(entry.value, limit: 240) : "")
              }
              Spacer(minLength: 4)
              let copyId = "s:\(entry.key)"
              Button {
                copyValue(entry.value, id: copyId)
              } label: {
                ForgeIcon(systemName: copyFeedback.isCopied(copyId) ? "checkmark" : "doc.on.doc", size: 11)
                  .foregroundStyle(
                    copyFeedback.isCopied(copyId) ? theme.semantic.delivered.color : theme.ink.secondary.color
                  )
                  .frame(width: 22, height: 22)
              }
              .buttonStyle(.plain)
              .help(copyFeedback.isCopied(copyId) ? L10n.t("botAssistantRow.copied") : L10n.t("browser.storage.copyValue"))
              .accessibilityLabel(copyFeedback.isCopied(copyId) ? L10n.t("botAssistantRow.copied") : L10n.t("browser.storage.copyValue"))
              let deleteId = "ds:\(entry.key)"
              Button {
                guard deletingId == nil, let tabId = store.activeTab?.id else { return }
                deletingId = deleteId
                errorNotice = nil
                statusNotice = nil
                Task {
                  do {
                    _ = try await store.storageSet(
                      tabId: tabId, kind: "local", key: entry.key, value: nil, remove: true)
                    await reloadData(clearStatus: false)
                    setStatusNotice(L10n.t("browser.storage.deletedEntry", entry.key))
                  } catch {
                    errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(
                      error.localizedDescription
                    ).message
                  }
                  deletingId = nil
                }
              } label: {
                ForgeIcon(systemName: "trash", size: 11)
                  .foregroundStyle(theme.semantic.failed.color)
                  .opacity(deletingId == deleteId ? 0.45 : 1)
                  .frame(width: 22, height: 22)
              }
              .buttonStyle(.plain)
              .disabled(deletingId != nil)
              .help(L10n.t("browser.storage.deleteKey"))
              .accessibilityLabel(L10n.t("browser.storage.deleteKey"))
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

  private func previewValue(_ value: String, limit: Int) -> String {
    guard value.count > limit else { return value }
    return String(value.prefix(limit)) + "…"
  }

  private func setStatusNotice(_ message: String) {
    statusNotice = message
    DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) {
      if statusNotice == message { statusNotice = nil }
    }
  }

  private func reloadData(clearStatus: Bool = true) async {
    loading = true
    errorNotice = nil
    if clearStatus { statusNotice = nil }
    defer { loading = false }
    let profile = store.activeTab?.profile ?? store.activeProfile
    let cookieRes = await store.listCookies(profile: profile, domain: activeDomain)
    cookies = cookieRes.cookies.sorted { $0.name < $1.name }

    if let tabId = store.activeTab?.id {
      do {
        if let raw = try await store.storageGet(tabId: tabId, kind: "local", key: nil)
          as? [String: Any],
          let dict = raw["entries"] as? [String: Any]
        {
          storageEntries = dict.keys.sorted().map { ($0, String(describing: dict[$0] ?? "")) }
        } else {
          storageEntries = []
        }
      } catch {
        storageEntries = []
        errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(
          error.localizedDescription
        ).message
      }
    } else {
      storageEntries = []
    }
  }

  private func copyValue(_ value: String, id: String) {
    copyFeedback.copy(value, key: id, durationNanoseconds: 1_200_000_000)
  }
}

extension ForgeBrowserCookieRecord {
  fileprivate var storageInspectorKey: String {
    "\(name)|\(domain)|\(path)"
  }
}
