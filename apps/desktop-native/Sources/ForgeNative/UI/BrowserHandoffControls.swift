import AppKit
import ForgeBrowserHost
import SwiftUI

struct BrowserNoticeBanner: View {
  let rawNotice: String
  let isError: Bool
  var activePageLabel: String? = nil
  var onAskBot: ((String) -> Void)? = nil
  var actionLabel: String? = nil
  var onAction: (() -> Void)? = nil
  let onDismiss: () -> Void
  @State private var copied = false
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let localized = ForgeBridgeErrorLocalizer.presentableNotice(rawNotice)
    HStack(spacing: 8) {
      Text(localized.message)
        .font(.system(size: 11.5))
        .foregroundStyle(isError ? theme.semantic.failed.color : theme.semantic.delivered.color)
        .lineLimit(2)
        .textSelection(.enabled)
      Spacer(minLength: 6)
      if isError {
        if let onAskBot {
          Button(L10n.t("browser.notice.askBot")) {
            let page = activePageLabel ?? "about:blank"
            onAskBot(L10n.t("browser.notice.askBotPrompt", page, localized.diagnosticDetail ?? rawNotice))
          }
          .buttonStyle(.plain)
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.semantic.accent.color)
        }
        Button(L10n.t(copied ? "notice.copied" : "notice.copyDiagnostics")) {
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString(localized.diagnosticDetail ?? rawNotice, forType: .string)
          copied = true
        }
        .buttonStyle(.plain)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
      } else if let actionLabel, let onAction {
        Button {
          onAction()
        } label: {
          HStack(spacing: 3) {
            Text(actionLabel)
              .font(.system(size: 10.5, weight: .semibold))
              .lineLimit(1)
            ForgeIcon(systemName: "arrow.right", size: 9)
          }
          .foregroundStyle(theme.semantic.accent.color)
          .padding(.horizontal, 7)
          .padding(.vertical, 2.5)
          .background(theme.semantic.accent.color.opacity(0.12), in: Capsule())
        }
        .buttonStyle(.plain)
        .fixedSize()
      }
      Button(L10n.t("botComposerRouting.close")) {
        copied = false
        onDismiss()
      }
      .buttonStyle(.plain)
      .font(.system(size: 11, weight: .medium))
      .foregroundStyle(theme.ink.secondary.color)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 6)
    .background(theme.surfaces.controlSecondary.color)
  }
}

enum BrowserHandoffActionHelper {
  @MainActor
  static func takeOver(
    store: ForgeBrowserStore,
    tabId: String,
    onError: (String?) -> Void,
    onInfo: (String?) -> Void,
    onHandoffNoticeState: (Bool) -> Void = { _ in }
  ) {
    onError(nil)
    onInfo(nil)
    onHandoffNoticeState(false)
    do {
      _ = try store.setControlState(tabId: tabId, state: .idle)
    } catch {
      onError(ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }
  }

  @MainActor
  static func handBack(
    store: ForgeBrowserStore,
    tabId: String,
    onError: (String?) -> Void,
    onInfo: (String?) -> Void,
    onHandoffNoticeState: (Bool) -> Void = { _ in }
  ) {
    onError(nil)
    onInfo(nil)
    onHandoffNoticeState(false)
    do {
      let result = try store.resolveHandoffWithReceipt(tabId: tabId)
      onInfo(BrowserHandoffResumeFormatter.notice(for: result))
      onHandoffNoticeState(BrowserHandoffResumeFormatter.shouldOfferNextJump(for: result))
    } catch {
      onError(ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }
  }
}

enum BrowserHandoffResumeFormatter {
  static func shouldOfferNextJump(for result: ForgeBrowserHandoffResumeResult) -> Bool {
    result.remainingPendingCount > 0
  }

  static func notice(for result: ForgeBrowserHandoffResumeResult) -> String {
    let label = result.tab.title.isEmpty ? result.tab.url : result.tab.title
    switch result.resumeState {
    case .resuming:
      if result.remainingPendingCount > 0 {
        return L10n.t(
          "browser.handoff.resumingWithRemaining",
          label,
          String(result.remainingPendingCount)
        )
      }
      return L10n.t("browser.handoff.resumingReceipt", label)
    case .handedBackAwaitingController:
      if result.remainingPendingCount > 0 {
        return L10n.t(
          "browser.handoff.awaitingControllerWithRemaining",
          label,
          String(result.remainingPendingCount)
        )
      }
      return L10n.t("browser.handoff.awaitingControllerReceipt", label)
    }
  }
}
