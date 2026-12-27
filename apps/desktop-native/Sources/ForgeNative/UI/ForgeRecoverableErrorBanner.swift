import AppKit
import ForgeLocalization
import SwiftUI

/// Unified compact recoverable error banner:
/// human-readable primary copy + optional retry action + collapsible technical diagnostics & copy.
struct ForgeRecoverableErrorBanner: View {
  let message: String
  var diagnosticDetail: String? = nil
  var isLoading: Bool = false
  var onRetry: (() -> Void)? = nil
  var copyAccessibilityId: String? = nil

  @State private var showDiagnostics = false
  @State private var copiedDiagnostics = false
  @Environment(\.forgeTheme) private var theme

  static func resolvedNotice(
    message: String,
    diagnosticDetail: String? = nil,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> ForgeBridgeErrorLocalizer.LocalizedNotice {
    let trimmedMessage = message.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedDiagnostic = diagnosticDetail?.trimmingCharacters(in: .whitespacesAndNewlines)
    let localized = ForgeBridgeErrorLocalizer.presentableNotice(trimmedMessage, language: language)
    let effectiveDiagnostic: String? = {
      if let trimmedDiagnostic, !trimmedDiagnostic.isEmpty {
        return trimmedDiagnostic
      }
      if let fromNotice = localized.diagnosticDetail, !fromNotice.isEmpty {
        return fromNotice
      }
      return nil
    }()
    return ForgeBridgeErrorLocalizer.LocalizedNotice(
      message: localized.message,
      diagnosticDetail: effectiveDiagnostic
    )
  }

  var body: some View {
    let notice = Self.resolvedNotice(message: message, diagnosticDetail: diagnosticDetail)
    VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        ForgeIcon(.alertTriangle, size: 12)
          .foregroundStyle(theme.semantic.decision.color)
        Text(notice.message)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 8)
        if let onRetry {
          Button(L10n.t("task.action.retry"), action: onRetry)
            .buttonStyle(.forgeGhost)
            .disabled(isLoading)
        }
      }
      if let detail = notice.diagnosticDetail, !detail.isEmpty {
        DisclosureGroup(isExpanded: $showDiagnostics) {
          VStack(alignment: .leading, spacing: 6) {
            Text(detail)
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
              .textSelection(.enabled)
              .fixedSize(horizontal: false, vertical: true)
            copyButton(detail: detail)
          }
          .padding(.top, 4)
        } label: {
          Text(L10n.t("notice.technicalDetails"))
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 8)
    .background(
      theme.surfaces.canvasRecessed.color.opacity(0.65),
      in: RoundedRectangle(cornerRadius: 10, style: .continuous)
    )
    .onChange(of: message) { _ in
      showDiagnostics = false
      copiedDiagnostics = false
    }
  }

  @ViewBuilder
  private func copyButton(detail: String) -> some View {
    let button = Button(L10n.t(copiedDiagnostics ? "notice.copied" : "notice.copyDiagnostics")) {
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(detail, forType: .string)
      copiedDiagnostics = true
      Task {
        try? await Task.sleep(for: .seconds(1.5))
        copiedDiagnostics = false
      }
    }
    .buttonStyle(.forgeGhost)
    if let copyAccessibilityId {
      button.accessibilityIdentifier(copyAccessibilityId)
    } else {
      button
    }
  }
}
