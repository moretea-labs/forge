import AppKit
import SwiftUI

extension BotInspectorPanel {
  func inspectorAttachmentsBody(existingSentPaths: Binding<Set<String>>) -> some View {
    let pendingImages = model.pendingImageURLs
    let pendingContexts = model.pendingContextPaths
    let sentPaths: [String] = {
      var seen = Set<String>()
      var ordered: [String] = []
      for msg in messages {
        guard let paths = msg.contextPaths else { continue }
        for path in paths where seen.insert(path).inserted { ordered.append(path) }
      }
      return ordered
    }()
    return VStack(alignment: .leading, spacing: 12) {
      HStack {
        ForgeSectionHeader(L10n.t("botInspectorAttachments.pendingImages"), count: pendingImages.count)
        Spacer()
        if pendingImages.count > 1 {
          Button(L10n.t("common.clearShort")) {
            model.pendingImageURLs = []
          }
          .buttonStyle(.forgeGhost)
        }
        Button(L10n.t("botInspectorAttachments.addImage")) {
          onChooseImages()
        }
        .buttonStyle(.forgeGhost)
      }

      if pendingImages.isEmpty {
        ForgeInlineEmptyNotice(L10n.t("botInspectorAttachments.noPendingImages"))
      } else {
        ForgeListContainer {
          ForEach(Array(pendingImages.enumerated()), id: \.offset) { idx, url in
            ForgeListRow(showDivider: idx < pendingImages.count - 1, verticalPadding: 7) {
              HStack(spacing: 8) {
                ForgeIcon(systemName: "photo", size: 11)
                  .foregroundStyle(theme.ink.secondary.color)
                Text(url.lastPathComponent)
                  .font(.system(size: 12, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                  .lineLimit(1)
                Spacer()
                Button(L10n.t("botInspectorAttachments.remove")) {
                  model.removePendingImage(url)
                }
                .buttonStyle(.forgeGhost)
              }
            }
          }
        }
      }

      HStack {
        ForgeSectionHeader(L10n.t("botInspectorAttachments.pendingFiles"), count: pendingContexts.count)
        Spacer()
        if pendingContexts.count > 1 {
          Button(L10n.t("common.clearShort")) {
            model.pendingContextPaths = []
          }
          .buttonStyle(.forgeGhost)
        }
        Button(L10n.t("botInspectorAttachments.addFile")) {
          onChooseContextFiles()
        }
        .buttonStyle(.forgeGhost)
      }

      if pendingContexts.isEmpty {
        ForgeInlineEmptyNotice(L10n.t("botInspectorAttachments.noPendingFiles"))
      } else {
        ForgeListContainer {
          ForEach(Array(pendingContexts.enumerated()), id: \.offset) { idx, path in
            ForgeListRow(showDivider: idx < pendingContexts.count - 1, verticalPadding: 7) {
              HStack(spacing: 8) {
                ForgeIcon(systemName: "doc.text", size: 11)
                  .foregroundStyle(theme.ink.secondary.color)
                VStack(alignment: .leading, spacing: 1) {
                  Text(URL(fileURLWithPath: path).lastPathComponent)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  Text(path)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                    .truncationMode(.middle)
                }
                Spacer()
                Button(L10n.t("botInspectorAttachments.remove")) {
                  model.removePendingContextPath(path)
                }
                .buttonStyle(.forgeGhost)
              }
            }
          }
        }
      }

      if !sentPaths.isEmpty {
        ForgeSectionHeader(L10n.t("botInspectorAttachments.referencedFiles"), count: sentPaths.count)
        ForgeListContainer {
          ForEach(Array(sentPaths.enumerated()), id: \.offset) { idx, path in
            let exists = existingSentPaths.wrappedValue.contains(path)
            ForgeListRow(showDivider: idx < sentPaths.count - 1, verticalPadding: 7) {
              HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 1) {
                  HStack(spacing: 5) {
                    Text(URL(fileURLWithPath: path).lastPathComponent)
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    if !exists {
                      ForgeMetaBadge(text: L10n.t("botInspectorAttachments.expired"), tone: .caution)
                    }
                  }
                  Text(path)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                    .truncationMode(.middle)
                }
                Spacer(minLength: 4)
                if exists {
                  Button("Finder") {
                    NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
                  }
                  .buttonStyle(.forgeGhost)
                  Button(L10n.t("enum.browserToolsPanel.downloads")) {
                    let src = URL(fileURLWithPath: path)
                    let panel = NSSavePanel()
                    panel.nameFieldStringValue = src.lastPathComponent
                    if panel.runModal() == .OK, let dest = panel.url {
                      try? FileManager.default.copyItem(at: src, to: dest)
                    }
                  }
                  .buttonStyle(.forgeGhost)
                }
              }
            }
          }
        }
      }
    }
    .task(id: sentPaths) {
      let paths = sentPaths
      guard !paths.isEmpty else {
        existingSentPaths.wrappedValue = []
        return
      }
      let checked = await Task.detached(priority: .utility) {
        var existing = Set<String>()
        let fm = FileManager.default
        for p in paths where fm.fileExists(atPath: p) { existing.insert(p) }
        return existing
      }.value
      if !Task.isCancelled { existingSentPaths.wrappedValue = checked }
    }
  }
}
