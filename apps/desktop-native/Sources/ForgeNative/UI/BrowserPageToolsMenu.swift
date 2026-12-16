import AppKit
import ForgeBrowserHost
import SwiftUI

struct BrowserPageToolsMenu: View {
  @ObservedObject var store: ForgeBrowserStore
  @Binding var notice: String?
  @Binding var infoNotice: String?
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    Menu {
      Button("导出当前页为 PDF") {
        exportActivePagePDF()
      }
      if !store.recentlyClosedTabs.isEmpty {
        Button("重新打开已关闭标签页 (⌘⇧T)") {
          _ = try? store.reopenLastClosedTab()
        }
      }
      if let urlStr = store.activeTab?.url, let url = URL(string: urlStr), urlStr != "about:blank" {
        Button("在默认浏览器中打开") {
          NSWorkspace.shared.open(url)
        }
      }
      Divider()
      Menu("设备视口模拟") {
        Button("桌面 (1280×800)") { applyViewport("desktop") }
        Button("平板 (iPad 820×1180)") { applyViewport("tablet") }
        Button("手机 (iPhone 390×844)") { applyViewport("mobile") }
      }
      Menu("页面缩放") {
        Button("放大 (+15%)") { adjustZoom(delta: 0.15) }
        Button("缩小 (-15%)") { adjustZoom(delta: -0.15) }
        Button("重置为 100%") { adjustZoom(reset: true) }
      }
    } label: {
      ForgeIcon(systemName: "ellipsis.circle", size: 12.5)
        .foregroundStyle(theme.ink.secondary.color)
        .frame(width: 28, height: 28)
        .background(theme.surfaces.controlSecondary.color.opacity(0.75), in: Capsule())
    }
    .menuStyle(.borderlessButton)
    .fixedSize()
    .help("页面工具（PDF 导出、视口模拟、缩放）")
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
