import AppKit
import ForgeBrowserHost
import SwiftUI

struct BrowserDiagnosticsToolbarButton: View {
  @ObservedObject var store: ForgeBrowserStore
  var onContinueInBot: ((String) -> Void)? = nil
  @Environment(\.forgeTheme) private var theme
  @State private var shown = false

  private var activeDiagnostics: [ForgeBrowserDiagnosticEntry] {
    guard let tabId = store.activeTab?.id else { return [] }
    return (try? store.diagnostics(tabId: tabId)) ?? []
  }

  private var activeDialogs: [ForgeBrowserDialogRecord] {
    guard let tabId = store.activeTab?.id else { return [] }
    return (try? store.dialogs(tabId: tabId)) ?? []
  }

  var body: some View {
    let entries = activeDiagnostics
    let dialogs = activeDialogs
    let total = entries.count + dialogs.count
    return Button {
      shown.toggle()
    } label: {
      HStack(spacing: 4) {
        ForgeIcon(systemName: "exclamationmark.triangle", size: 11.5)
          .foregroundStyle(
            entries.isEmpty ? theme.ink.secondary.color : theme.semantic.decision.color)
        if total > 0 {
          Text("\(total)")
            .font(.system(size: 11, weight: .semibold).monospacedDigit())
            .foregroundStyle(
              entries.isEmpty ? theme.ink.secondary.color : theme.semantic.decision.color)
        }
      }
      .padding(.horizontal, 8)
      .frame(height: 28)
      .background(theme.surfaces.controlSecondary.color.opacity(0.6), in: Capsule())
    }
    .buttonStyle(.plain)
    .help(L10n.t("browser.diagnostics.tooltip"))
    .popover(isPresented: $shown, arrowEdge: .bottom) {
      BrowserDiagnosticsPopoverContent(
        store: store,
        entries: entries,
        dialogs: dialogs,
        onContinueInBot: onContinueInBot,
        onDismiss: { shown = false }
      )
    }
  }
}

private struct BrowserDiagnosticsPopoverContent: View {
  let store: ForgeBrowserStore
  let entries: [ForgeBrowserDiagnosticEntry]
  let dialogs: [ForgeBrowserDialogRecord]
  var onContinueInBot: ((String) -> Void)?
  var onDismiss: () -> Void
  @Environment(\.forgeTheme) private var theme
  @State private var selectedTab: String = "diagnostics"
  @State private var copiedIndex: Int?

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 6) {
        sectionPill(id: "diagnostics", label: L10n.t("browser.diagnostics.tabCount", "\(entries.count)"))
        sectionPill(id: "dialogs", label: L10n.t("browser.diagnostics.dialogsCount", "\(dialogs.count)"))
        Spacer()
        if selectedTab == "diagnostics", !entries.isEmpty, onContinueInBot != nil {
          Button(L10n.t("browser.diagnostics.sendToBot")) {
            sendDiagnosticsToBot()
          }
          .buttonStyle(.forgeSecondary)
        }
      }

      if selectedTab == "diagnostics" {
        diagnosticsList
      } else {
        dialogsList
      }
    }
    .padding(12)
    .frame(width: 370)
    .background(theme.surfaces.canvasOpaque.color)
    .onAppear {
      if entries.isEmpty && !dialogs.isEmpty {
        selectedTab = "dialogs"
      }
    }
  }

  private func sectionPill(id: String, label: String) -> some View {
    let active = selectedTab == id
    return Button {
      selectedTab = id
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
  private var diagnosticsList: some View {
    if entries.isEmpty {
      Text(L10n.t("browser.diagnostics.emptyErrors"))
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)
        .padding(.vertical, 6)
    } else {
      ForgeScrollView {
        LazyVStack(alignment: .leading, spacing: 6) {
          ForEach(Array(entries.suffix(15).reversed().enumerated()), id: \.offset) { idx, item in
            VStack(alignment: .leading, spacing: 2) {
              HStack(spacing: 6) {
                Text(item.kind.uppercased())
                  .font(.system(size: 10, weight: .semibold))
                  .foregroundStyle(theme.semantic.failed.color)
                if let status = item.status {
                  Text("HTTP \(status)")
                    .font(.system(size: 10).monospacedDigit())
                    .foregroundStyle(theme.ink.secondary.color)
                }
                Spacer()
                Button {
                  let detail = [item.kind.uppercased(), item.message, item.url]
                    .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n")
                  NSPasteboard.general.clearContents()
                  NSPasteboard.general.setString(detail, forType: .string)
                  copiedIndex = idx
                  DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) {
                    if copiedIndex == idx { copiedIndex = nil }
                  }
                } label: {
                  ForgeIcon(systemName: copiedIndex == idx ? "checkmark" : "doc.on.doc", size: 10)
                    .foregroundStyle(
                      copiedIndex == idx ? theme.semantic.delivered.color : theme.ink.tertiary.color
                    )
                    .frame(width: 18, height: 18)
                }
                .buttonStyle(.plain)
                .help(copiedIndex == idx ? L10n.t("botAssistantRow.copied") : L10n.t("browser.diagnostics.copyDetails"))
              }
              Text(item.message)
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.primary.color)
                .textSelection(.enabled)
                .lineLimit(3)
              if let url = item.url, !url.isEmpty {
                Text(url)
                  .font(.system(size: 10))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .textSelection(.enabled)
                  .lineLimit(1)
              }
            }
            .padding(7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
              theme.surfaces.controlSecondary.color.opacity(0.6),
              in: RoundedRectangle(cornerRadius: 6))
          }
        }
      }
      .frame(maxHeight: 260)
    }
  }

  @ViewBuilder
  private var dialogsList: some View {
    if dialogs.isEmpty {
      Text(L10n.t("browser.diagnostics.emptyDialogs"))
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)
        .padding(.vertical, 6)
    } else {
      ForgeScrollView {
        LazyVStack(alignment: .leading, spacing: 6) {
          ForEach(Array(dialogs.reversed())) { record in
            VStack(alignment: .leading, spacing: 3) {
              HStack(spacing: 6) {
                Text(record.kind.uppercased())
                  .font(.system(size: 10, weight: .semibold))
                  .foregroundStyle(theme.semantic.accent.color)
                Text(record.accepted ? L10n.t("browser.diagnostics.confirmed") : L10n.t("designSystem.status.canceled"))
                  .font(.system(size: 10, weight: .medium))
                  .foregroundStyle(
                    record.accepted ? theme.semantic.running.color : theme.ink.tertiary.color)
              }
              Text(record.message)
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.primary.color)
                .textSelection(.enabled)
                .lineLimit(3)
              if let reply = record.responseText, !reply.isEmpty {
                Text(L10n.t("browser.diagnostics.dialogInput", "\(reply)"))
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.secondary.color)
                  .lineLimit(1)
              }
            }
            .padding(7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
              theme.surfaces.controlSecondary.color.opacity(0.6),
              in: RoundedRectangle(cornerRadius: 6))
          }
        }
      }
      .frame(maxHeight: 260)
    }
  }

  private func sendDiagnosticsToBot() {
    guard let active = store.activeTab, let onContinueInBot else { return }
    onDismiss()
    let lines = entries.suffix(10).map { item in
      let status = item.status.map { " [HTTP \($0)]" } ?? ""
      let urlPart = item.url.map { " (\($0))" } ?? ""
      return "- [\(item.kind)]\(status) \(item.message)\(urlPart)"
    }
    let prompt = [
      L10n.t("browser.diagnostics.botPromptIntro"),
      L10n.t("browser.diagnostics.pageSummary", "\(active.title)", "\(active.url)"),
      L10n.t("browser.diagnostics.recentHeader") + lines.joined(separator: "\n"),
    ].joined(separator: "\n\n")
    onContinueInBot(prompt)
  }
}
