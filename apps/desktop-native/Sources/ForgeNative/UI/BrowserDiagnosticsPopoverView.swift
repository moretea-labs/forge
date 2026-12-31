import AppKit
import ForgeBrowserHost
import SwiftUI

struct BrowserDiagnosticsToolbarButton: View {
  @ObservedObject var store: ForgeBrowserStore
  var onContinueInBot: ((String) -> Void)? = nil
  var onNotice: ((String) -> Void)? = nil
  var onClearNotices: (() -> Void)? = nil
  @Environment(\.forgeTheme) private var theme
  @State private var shown = false

  private struct LoadedSnapshot {
    let entries: [ForgeBrowserDiagnosticEntry]
    let dialogs: [ForgeBrowserDialogRecord]
    let diagnosticsError: String?
    let dialogsError: String?

    var firstError: String? { diagnosticsError ?? dialogsError }
  }

  private func loadSnapshot() -> LoadedSnapshot {
    guard let tabId = store.activeTab?.id else {
      return LoadedSnapshot(entries: [], dialogs: [], diagnosticsError: nil, dialogsError: nil)
    }
    var entries: [ForgeBrowserDiagnosticEntry] = []
    var diagnosticsError: String?
    do {
      entries = try store.diagnostics(tabId: tabId)
    } catch {
      diagnosticsError = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
    var dialogs: [ForgeBrowserDialogRecord] = []
    var dialogsError: String?
    do {
      dialogs = try store.dialogs(tabId: tabId)
    } catch {
      dialogsError = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
    return LoadedSnapshot(
      entries: entries,
      dialogs: dialogs,
      diagnosticsError: diagnosticsError,
      dialogsError: dialogsError
    )
  }

  var body: some View {
    let snapshot = loadSnapshot()
    let entries = snapshot.entries
    let dialogs = snapshot.dialogs
    let total = entries.count + dialogs.count
    let hasError = snapshot.firstError != nil
    let iconColor = hasError
      ? theme.semantic.failed.color
      : (entries.isEmpty ? theme.ink.secondary.color : theme.semantic.decision.color)
    return Button {
      let willShow = !shown
      shown = willShow
      if willShow, let errorMessage = snapshot.firstError {
        onNotice?(errorMessage)
      }
    } label: {
      HStack(spacing: 4) {
        ForgeIcon(systemName: "exclamationmark.triangle", size: 11.5)
          .foregroundStyle(iconColor)
        if total > 0 {
          Text("\(total)")
            .font(.system(size: 11, weight: .semibold).monospacedDigit())
            .foregroundStyle(iconColor)
        }
      }
      .padding(.horizontal, 8)
      .frame(height: 28)
      .background(theme.surfaces.controlSecondary.color.opacity(0.6), in: Capsule())
    }
    .buttonStyle(.plain)
    .help(snapshot.firstError ?? L10n.t("browser.diagnostics.tooltip"))
    .popover(isPresented: $shown, arrowEdge: .bottom) {
      BrowserDiagnosticsPopoverContent(
        store: store,
        entries: entries,
        dialogs: dialogs,
        diagnosticsError: snapshot.diagnosticsError,
        dialogsError: snapshot.dialogsError,
        onContinueInBot: onContinueInBot,
        onClearNotices: onClearNotices,
        onDismiss: { shown = false }
      )
    }
  }
}

private struct BrowserDiagnosticsPopoverContent: View {
  let store: ForgeBrowserStore
  let entries: [ForgeBrowserDiagnosticEntry]
  let dialogs: [ForgeBrowserDialogRecord]
  let diagnosticsError: String?
  let dialogsError: String?
  var onContinueInBot: ((String) -> Void)?
  var onClearNotices: (() -> Void)?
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
      if entries.isEmpty && diagnosticsError == nil && (!dialogs.isEmpty || dialogsError != nil) {
        selectedTab = "dialogs"
      }
    }
    .onChange(of: store.activeTab?.id) { _ in
      copiedIndex = nil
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
    if let diagnosticsError, !diagnosticsError.isEmpty {
      Text(diagnosticsError)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.semantic.failed.color)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, 6)
    } else if entries.isEmpty {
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
                .accessibilityLabel(copiedIndex == idx ? L10n.t("botAssistantRow.copied") : L10n.t("browser.diagnostics.copyDetails"))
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
    if let dialogsError, !dialogsError.isEmpty {
      Text(dialogsError)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.semantic.failed.color)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, 6)
    } else if dialogs.isEmpty {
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
    onClearNotices?()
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
