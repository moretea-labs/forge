import AppKit
import ForgeBrowserHost
import SwiftUI

struct BrowserDownloadsToolbarButton: View {
  @ObservedObject var manager: ForgeBrowserDownloadManager
  @Environment(\.forgeTheme) private var theme
  @State private var shown = false

  private var hasActiveDownload: Bool {
    manager.downloads.contains { $0.status == .inProgress }
  }

  var body: some View {
    Button {
      shown.toggle()
    } label: {
      HStack(spacing: 4) {
        ForgeIcon(systemName: "arrow.down.circle", size: 12)
        if !manager.downloads.isEmpty {
          Text("\(manager.downloads.count)")
            .font(.system(size: 11, weight: .semibold, design: .monospaced))
        }
      }
      .foregroundStyle(hasActiveDownload ? theme.semantic.running.color : theme.ink.secondary.color)
      .padding(.horizontal, 8)
      .frame(height: 28)
      .background(theme.surfaces.controlSecondary.color.opacity(0.75), in: Capsule())
    }
    .buttonStyle(.plain)
    .help("内置浏览器下载记录")
    .popover(isPresented: $shown, arrowEdge: .bottom) {
      BrowserDownloadsPopoverContent(manager: manager)
    }
  }
}

private struct BrowserDownloadsPopoverContent: View {
  @ObservedObject var manager: ForgeBrowserDownloadManager
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("浏览器下载")
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        if !manager.downloads.isEmpty {
          Button("清空记录") {
            manager.clearHistory()
          }
          .buttonStyle(.plain)
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        }
      }

      if manager.downloads.isEmpty {
        Text("暂无下载记录。网页或 Forge 触发的导出文件会自动保存在 ~/.forge/runtime/browser-downloads/。")
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.vertical, 8)
      } else {
        ForgeScrollView {
          LazyVStack(alignment: .leading, spacing: 8) {
            ForEach(manager.downloads) { item in
              downloadRow(item)
            }
          }
        }
        .frame(maxHeight: 260)
      }
    }
    .padding(12)
    .frame(width: 340)
    .background(theme.surfaces.canvasOpaque.color)
  }

  private func downloadRow(_ item: ForgeBrowserDownloadRecord) -> some View {
    HStack(alignment: .center, spacing: 8) {
      ForgeIcon(
        systemName: item.status == .completed
          ? "checkmark.circle.fill"
          : (item.status == .failed ? "exclamationmark.triangle.fill" : "arrow.down.circle"),
        size: 13
      )
      .foregroundStyle(
        item.status == .completed
          ? theme.semantic.running.color
          : (item.status == .failed ? theme.semantic.failed.color : theme.ink.secondary.color)
      )

      VStack(alignment: .leading, spacing: 2) {
        Text(item.suggestedFilename)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
          .truncationMode(.middle)
        Text(subtitle(for: item))
          .font(.system(size: 10.5))
          .foregroundStyle(theme.ink.tertiary.color)
          .lineLimit(1)
      }

      Spacer(minLength: 4)

      if item.status == .completed, let path = item.localPath {
        Button {
          NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
        } label: {
          Text("显示")
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(theme.surfaces.controlSecondary.color, in: Capsule())
        }
        .buttonStyle(.plain)
      }
    }
    .padding(8)
    .background(
      theme.surfaces.controlSecondary.color.opacity(0.55), in: RoundedRectangle(cornerRadius: 8))
  }

  private func subtitle(for item: ForgeBrowserDownloadRecord) -> String {
    switch item.status {
    case .inProgress:
      return "正在下载 · \(item.profile)"
    case .failed:
      return item.errorMessage ?? "下载失败"
    case .completed:
      let formatted = ByteCountFormatter.string(fromByteCount: item.bytesWritten, countStyle: .file)
      return "\(formatted) · \(item.profile)"
    }
  }
}
