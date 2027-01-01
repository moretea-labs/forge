import AppKit
import SwiftUI

struct PersistentServiceInspectorSheet: View {
  let service: PersistentAutomationService
  let ownerLabel: String
  let ownerTone: ForgeNeutralTone
  let runtimeLabel: String
  let runtimeTone: ForgeNeutralTone

  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme
  @State private var selectedStream: String = "stdout"
  @State private var logResult: LaunchdLogTailResult?
  @State private var isLoading = false
  @State private var loadGeneration = 0
  @State private var copiedHint = false

  private var sameLogPaths: Bool {
    guard let out = service.metadata.standardOutPath, let err = service.metadata.standardErrorPath else {
      return false
    }
    return out == err
  }

  private var activeLogPath: String? {
    if sameLogPaths {
      return service.metadata.standardOutPath
    }
    return selectedStream == "stderr" ? service.metadata.standardErrorPath : service.metadata.standardOutPath
  }

  private var streamOptions: [String] {
    if sameLogPaths {
      return ["combined"]
    }
    var opts: [String] = []
    if service.metadata.standardOutPath != nil { opts.append("stdout") }
    if service.metadata.standardErrorPath != nil { opts.append("stderr") }
    return opts
  }

  private var activeStreamTitle: String {
    switch selectedStream {
    case "combined": return "Stdout & Stderr"
    case "stderr": return "Stderr"
    default: return "Stdout"
    }
  }

  private var nonZeroExitCode: Int? {
    if case .loaded(let code) = service.runtimeState, let code, code != 0 {
      return code
    }
    return nil
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      headerRow
      if let exitCode = nonZeroExitCode {
        HStack(spacing: 8) {
          ForgeIcon(.alertTriangle, size: 12)
            .foregroundStyle(theme.semantic.decision.color)
          Text(L10n.t("automation.services.inspector.exitBlocker", "\(exitCode)"))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        )
      }
      metadataCard
      if streamOptions.isEmpty {
        ForgeInlineEmptyNotice(L10n.t("automation.services.logs.noneConfigured"))
      } else {
        logControlsRow
        logBody
      }
      Spacer(minLength: 0)
      footerRow
    }
    .padding(18)
    .frame(minWidth: 640, idealWidth: 700, minHeight: 460, idealHeight: 520)
    .background(theme.surfaces.canvasOpaque.color)
    .task {
      if let first = streamOptions.first {
        selectedStream = first
      }
      loadSelectedLog()
    }
    .onChange(of: selectedStream) { _ in
      loadSelectedLog()
    }
  }

  private var headerRow: some View {
    HStack(alignment: .center, spacing: 8) {
      VStack(alignment: .leading, spacing: 4) {
        Text(service.label)
          .font(.system(size: 14, weight: .semibold, design: .monospaced))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
          .truncationMode(.middle)
          .textSelection(.enabled)

        HStack(spacing: 6) {
          ForgeMetaBadge(text: ownerLabel, tone: ownerTone)
          ForgeMetaBadge(text: runtimeLabel, tone: runtimeTone, showDot: true)
          ForgeMetaBadge(text: ForgeLaunchdInventory.cadenceSummary(for: service.metadata), tone: .neutral)
        }
      }
      Spacer(minLength: 8)
      Button(L10n.t("common.close")) { dismiss() }
        .buttonStyle(.forgeSecondary(size: .sm))
    }
  }

  private var metadataCard: some View {
    ForgeListContainer {
      if let plistURL = service.plistURL {
        ForgeListRow(
          showDivider: service.metadata.programCommand != nil
            || service.metadata.nextEligibleTriggerAt != nil
            || service.metadata.workingDirectory != nil
            || activeLogPath != nil,
          verticalPadding: 7
        ) {
          pathRow(title: "Plist", path: plistURL.path)
        }
      }
      if let command = service.metadata.programCommand {
        ForgeListRow(
          showDivider: service.metadata.nextEligibleTriggerAt != nil
            || service.metadata.workingDirectory != nil
            || activeLogPath != nil,
          verticalPadding: 7
        ) {
          infoRow(title: L10n.t("automation.services.inspector.command"), value: command)
        }
      }
      if let nextTrigger = service.metadata.nextEligibleTriggerAt {
        ForgeListRow(
          showDivider: service.metadata.workingDirectory != nil || activeLogPath != nil,
          verticalPadding: 7
        ) {
          infoRow(title: L10n.t("automation.services.inspector.nextTrigger"), value: nextTrigger)
        }
      }
      if let workDir = service.metadata.workingDirectory {
        ForgeListRow(showDivider: activeLogPath != nil, verticalPadding: 7) {
          pathRow(title: L10n.t("automation.services.inspector.workingDir"), path: workDir)
        }
      }
      if let logPath = activeLogPath {
        ForgeListRow(showDivider: false, verticalPadding: 7) {
          pathRow(title: activeStreamTitle, path: logPath)
        }
      }
    }
  }

  private func infoRow(title: String, value: String) -> some View {
    HStack(spacing: 8) {
      Text(title)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.tertiary.color)
        .frame(width: 72, alignment: .leading)
      Text(value)
        .font(.system(size: 11, design: .monospaced))
        .foregroundStyle(theme.ink.secondary.color)
        .lineLimit(2)
        .truncationMode(.middle)
        .textSelection(.enabled)
      Spacer(minLength: 0)
    }
  }

  private func pathRow(title: String, path: String) -> some View {
    HStack(spacing: 8) {
      Text(title)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.tertiary.color)
        .frame(width: 72, alignment: .leading)
      Text(path)
        .font(.system(size: 11, design: .monospaced))
        .foregroundStyle(theme.ink.secondary.color)
        .lineLimit(1)
        .truncationMode(.middle)
        .textSelection(.enabled)
      Spacer(minLength: 6)
      Button(L10n.t("automation.services.inspector.reveal")) {
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
      }
      .buttonStyle(.forgeGhost)
    }
  }

  private var logControlsRow: some View {
    HStack(spacing: 8) {
      if streamOptions.count > 1 {
        ForgeSegmentedControl(options: streamOptions, selection: $selectedStream) { option in
          option == "stderr" ? "Stderr" : "Stdout"
        }
      } else {
        Text(activeStreamTitle)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
      }

      if case .loaded(_, let modifiedAt, let truncated) = logResult {
        if let modifiedAt {
          Text(L10n.t("automation.services.logs.updatedAt", compactTime(modifiedAt)))
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        if truncated {
          ForgeMetaBadge(text: L10n.t("automation.services.logs.tailBadge"), tone: .neutral)
        }
      }

      Spacer(minLength: 8)

      if case .loaded(let text, _, _) = logResult, !text.isEmpty {
        Button(copiedHint ? L10n.t("common.copied") : L10n.t("automation.services.logs.copyRedacted")) {
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString(text, forType: .string)
          copiedHint = true
          Task {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            await MainActor.run { copiedHint = false }
          }
        }
        .buttonStyle(.forgeGhost)
      }

      ForgeFlatIconButton(
        systemName: "arrow.clockwise",
        helpText: L10n.t("common.refresh"),
        isLoading: isLoading
      ) {
        loadSelectedLog()
      }
    }
  }

  @ViewBuilder
  private var logBody: some View {
    if isLoading && logResult == nil {
      HStack(spacing: 8) {
        ProgressView().controlSize(.small)
        Text(L10n.t("common.loading"))
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.secondary.color)
      }
      .padding(.vertical, 12)
    } else if let result = logResult {
      switch result {
      case .loaded(let text, _, _):
        ForgeScrollView {
          Text(text)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.primary.color)
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)
            .padding(10)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        )
      case .empty:
        ForgeInlineEmptyNotice(L10n.t("automation.services.logs.empty"))
      case .missing:
        ForgeInlineEmptyNotice(L10n.t("automation.services.logs.missing"))
      case .unreadable(let detail):
        ForgeRecoverableErrorBanner(
          message: L10n.t("automation.services.logs.unreadable"),
          diagnosticDetail: detail,
          isLoading: isLoading,
          onRetry: loadSelectedLog
        )
      }
    }
  }

  private var footerRow: some View {
    HStack {
      Text(L10n.t("automation.services.logs.redactionNotice"))
        .font(.system(size: 11))
        .foregroundStyle(theme.ink.tertiary.color)
      Spacer()
    }
  }

  private func loadSelectedLog() {
    loadGeneration &+= 1
    let expectedGeneration = loadGeneration
    guard let path = activeLogPath else {
      logResult = nil
      isLoading = false
      return
    }
    isLoading = true
    Task.detached(priority: .utility) {
      let next = ForgeLaunchdInventory.readRedactedLogTail(at: path)
      await MainActor.run {
        guard loadGeneration == expectedGeneration else { return }
        logResult = next
        isLoading = false
      }
    }
  }

  private func compactTime(_ iso: String) -> String {
    if let tIdx = iso.firstIndex(of: "T") {
      return String(iso[iso.index(after: tIdx)...].prefix(8))
    }
    return iso
  }
}
