import AppKit
import ForgeBrowserHost
import SwiftUI

/// Advanced runtime health, diagnostics, and local cleanup (#649 C06).
struct SettingsRuntimeSection: View {
  let model: NativeWorkspace
  @ObservedObject var runtimeStore: RuntimeConnectionStore
  @Environment(\.forgeTheme) var theme

  init(model: NativeWorkspace) {
    self.model = model
    self._runtimeStore = ObservedObject(wrappedValue: model.runtimeStore)
  }

  @State private var cleanupLoading = false
  @State private var cleanupError: String?
  @State private var cleanupSafeCount = 0
  @State private var cleanupTotalCount = 0
  @State private var cleanupBytes: Int64 = 0
  @State private var cleanupCandidates:
    [(id: String, title: String, kind: String, reason: String, safe: Bool)] = []
  @State private var showAllCleanupCandidates = false
  @State private var cleanupNotice: String?
  @State private var diagnosing = false
  @State private var historyCleanupShown = false
  @State private var copiedEndpoint = false
  @State private var endpointCopyResetTask: Task<Void, Never>?
  @State private var workerStderrLines: [String] = []
  @State private var showWorkerStderr = false
  @State private var copiedStderr = false
  @State private var stderrCopyResetTask: Task<Void, Never>?

  static func localizedConnectionTitle(_ raw: String) -> String {
    let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    switch normalized {
    case "forge controller configured":
      return L10n.t("settings.runtime.controllerConfigured")
    case "openai secure mcp tunnel", "connect openai secure mcp tunnel":
      return L10n.t("settings.runtime.secureMcpTunnel")
    default:
      if normalized.contains("secure mcp tunnel") {
        return L10n.t("settings.runtime.secureMcpTunnel")
      }
      return raw
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 22) {
      localDatabaseSection(historyCleanupShown: $historyCleanupShown)
      mcpServiceSection(copiedEndpoint: $copiedEndpoint, endpointCopyResetTask: $endpointCopyResetTask)
      ForgeOpenSection(
        L10n.t("settings.runtime.environmentAndConnection"),
        subtitle: L10n.t("settings.runtime.sectionSubtitle")
      ) {
        ForgeListContainer {
          ForgeListRow {
            HStack {
              Text(L10n.t("settings.runtime.runtimeStatus"))
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              ForgeMetaBadge(
                text: model.runtimeStatus?.label ?? L10n.t("settings.runtime.notLoaded"),
                tone: (model.runtimeStatus?.ready == true) ? .positive : .neutral,
                showDot: true
              )
            }
          }
          if let conn = model.connectionStatus {
            ForgeListRow {
              HStack {
                Text(Self.localizedConnectionTitle(conn.controller.title))
                  .font(.system(size: 12.5))
                  .foregroundStyle(theme.ink.secondary.color)
                Spacer()
                ForgeMetaBadge(
                  text: conn.controller.ready ? L10n.t("botInspectorCapabilities.ready") : L10n.t("plugin.service.notReady"),
                  tone: conn.controller.ready ? .positive : .caution,
                  showDot: true
                )
              }
            }
            ForgeListRow(showDivider: model.runtimeStatus?.detail.isEmpty == false) {
              HStack {
                Text(Self.localizedConnectionTitle(conn.tunnel.title))
                  .font(.system(size: 12.5))
                  .foregroundStyle(theme.ink.secondary.color)
                Spacer()
                ForgeMetaBadge(
                  text: conn.tunnel.ready ? L10n.t("botInspectorCapabilities.ready") : L10n.t("settings.localVault.disconnected"),
                  tone: conn.tunnel.ready ? .positive : .neutral,
                  showDot: true
                )
              }
            }
          }
          if let detail = model.runtimeStatus?.detail, !detail.isEmpty {
            ForgeListRow(showDivider: false) {
              Text(detail)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
            }
          }
        }

        HStack(spacing: 8) {
          Button(L10n.t("settings.localVault.refreshStatus")) {
            Task { await model.loadRuntimePage() }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(model.runtimeLoading || diagnosing)

          Button(diagnosing ? L10n.t("settings.runtime.diagnosing") : L10n.t("settings.runtime.runDiagnostics")) {
            Task {
              diagnosing = true
              defer { diagnosing = false }
              await model.diagnoseRuntime()
            }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(model.runtimeLoading || diagnosing)

          if model.connectionStatus?.repairAvailable == true {
            Button(model.connectionStatus?.repairLabel ?? L10n.t("settings.runtime.repairConnection")) {
              Task { await model.repairControllerConnection() }
            }
            .buttonStyle(.forgePrimary)
            .disabled(model.connectionLoading)
          }
          Spacer()
        }
      }

      if let diag = model.runtimeDiagnostics {
        ForgeOpenSection(
          L10n.t("settings.runtime.diagnosticProbeResult", "\(diag.passed)", "\(diag.failed)"),
          showTopDivider: true
        ) {
          ForgeListContainer {
            ForEach(Array(diag.probes.enumerated()), id: \.element.id) { idx, probe in
              ForgeListRow(showDivider: idx < diag.probes.count - 1, verticalPadding: 7) {
                HStack {
                  Text(probe.label)
                    .font(.system(size: 12))
                    .foregroundStyle(theme.ink.primary.color)
                  Spacer()
                  ForgeMetaBadge(
                    text: probe.ok ? L10n.t("settings.runtime.passed") : L10n.t("designSystem.status.failed"),
                    tone: probe.ok ? .positive : .caution,
                    showDot: true
                  )
                }
              }
            }
          }
        }
      }

      workerStderrDiagnosticsSection

      SettingsBuiltInBrowserSection()

      runtimeCleanupSection
    }
    .task {
      await model.loadLocalDatabaseHealth()
      await model.loadMcpServiceStatus()
      workerStderrLines = await ForgeBridgePersistentWorker.shared.recentStderrLines()
      if model.runtimeStatus == nil && !model.runtimeLoading {
        await model.loadRuntimePage()
      }
    }
    .sheet(isPresented: $historyCleanupShown) {
      HistoryCleanupSheet {
        handleHistoryCleanupCompleted()
      }
    }
  }

  private func handleHistoryCleanupCompleted() {
    Task {
      await model.loadLocalDatabaseHealth()
      await model.loadGlobalActivity()
    }
  }

  private var workerStderrDiagnosticsSection: some View {
    ForgeOpenSection(
      "ForgeBridge Worker Stderr",
      subtitle: workerStderrLines.isEmpty
        ? L10n.t("settings.runtime.workerStderrEmptySubtitle")
        : L10n.t("settings.runtime.workerStderrCountSubtitle", "\(workerStderrLines.count)"),
      showTopDivider: true
    ) {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 8) {
          Button(showWorkerStderr ? L10n.t("settings.runtime.workerStderrHide") : L10n.t("settings.runtime.workerStderrShow")) {
            showWorkerStderr.toggle()
            if showWorkerStderr {
              Task {
                workerStderrLines = await ForgeBridgePersistentWorker.shared.recentStderrLines()
              }
            }
          }
          .buttonStyle(.forgeSecondary)
          Button(L10n.t("settings.runtime.workerStderrRefresh")) {
            Task {
              workerStderrLines = await ForgeBridgePersistentWorker.shared.recentStderrLines()
            }
          }
          .buttonStyle(.forgeSecondary)
          if !workerStderrLines.isEmpty {
            Button(copiedStderr ? L10n.t("settings.runtime.workerStderrCopied") : L10n.t("settings.runtime.workerStderrCopy")) {
              ForgeClipboard.write(workerStderrLines.joined(separator: "\n"))
              copiedStderr = true
              stderrCopyResetTask?.cancel()
              stderrCopyResetTask = Task { @MainActor in
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                guard !Task.isCancelled else { return }
                copiedStderr = false
                stderrCopyResetTask = nil
              }
            }
            .buttonStyle(.forgeSecondary)
          }
          Spacer()
        }
        if showWorkerStderr {
          if workerStderrLines.isEmpty {
            Text(L10n.t("settings.runtime.workerStderrEmptyBody"))
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.secondary.color)
          } else {
            ForgeScrollView {
              Text(workerStderrLines.joined(separator: "\n"))
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(theme.ink.primary.color)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
                .padding(8)
            }
            .frame(maxHeight: 180)
            .background(
              RoundedRectangle(cornerRadius: 6)
                .fill(theme.ink.primary.color.opacity(0.05))
            )
          }
        }
      }
    }
  }

  private var runtimeCleanupSection: some View {
    ForgeOpenSection(
      L10n.t("settings.runtime.cleanupTitle"),
      subtitle: L10n.t("settings.runtime.cleanupDescription"),
      showTopDivider: true
    ) {
      HStack(spacing: 8) {
        Button(cleanupLoading ? L10n.t("settings.permissions.scanning") : L10n.t("settings.runtime.scanCleanableItems")) {
          Task { await previewRuntimeCleanup() }
        }
        .buttonStyle(.forgeSecondary)
        .disabled(cleanupLoading || model.repoId == nil)

        if cleanupSafeCount > 0 {
          Button(L10n.t("settings.runtime.cleanSafeItemsCount", "\(cleanupSafeCount)")) {
            Task { await applyRuntimeCleanup() }
          }
          .buttonStyle(.forgeDestructive)
          .disabled(cleanupLoading)
        }

        if cleanupTotalCount > 0 {
          let formattedSize = ByteCountFormatter.string(
            fromByteCount: cleanupBytes, countStyle: .file)
          Text(L10n.t("settings.runtime.cleanupSummary", "\(cleanupTotalCount)", "\(cleanupSafeCount)", "\(formattedSize)"))
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
        }
        Spacer()
      }

      if let cleanupNotice, !cleanupNotice.isEmpty {
        Text(cleanupNotice)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.delivered.color)
      }

      if let cleanupError, !cleanupError.isEmpty {
        HStack(spacing: 8) {
          Text(cleanupError)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.semantic.decision.color)
          Spacer()
          Button(L10n.t("task.action.retry")) {
            Task { await previewRuntimeCleanup() }
          }
          .buttonStyle(.forgeGhost)
          .disabled(cleanupLoading || model.repoId == nil)
        }
      }

      if !cleanupCandidates.isEmpty {
        let visibleCandidates =
          showAllCleanupCandidates ? cleanupCandidates : Array(cleanupCandidates.prefix(15))
        ForgeListContainer {
          ForEach(Array(visibleCandidates.enumerated()), id: \.element.id) { idx, item in
            ForgeListRow(
              showDivider: idx < visibleCandidates.count - 1, verticalPadding: 7
            ) {
              HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                  HStack(spacing: 6) {
                    Text(item.title)
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    ForgeMetaBadge(text: item.kind, tone: .neutral)
                  }
                  Text(item.reason)
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                }
                Spacer()
                ForgeMetaBadge(
                  text: item.safe ? L10n.t("settings.runtime.safeToClean") : L10n.t("settings.runtime.inUse"),
                  tone: item.safe ? .positive : .caution
                )
              }
            }
          }
        }
        if cleanupCandidates.count > 15 {
          HStack {
            Button {
              showAllCleanupCandidates.toggle()
            } label: {
              HStack(spacing: 4) {
                Text(
                  showAllCleanupCandidates
                    ? L10n.t("botInspectorCapabilities.showLess")
                    : L10n.t("botInspectorCapabilities.showAll", "\(cleanupCandidates.count)")
                )
                .font(.system(size: 11, weight: .medium))
                ForgeIcon(systemName: showAllCleanupCandidates ? "chevron.up" : "chevron.down", size: 9.5)
              }
              .foregroundStyle(theme.semantic.accent.color)
            }
            .buttonStyle(.plain)
            Spacer()
          }
          .padding(.top, -4)
        }
      }
    }
  }

  private func previewRuntimeCleanup() async {
    guard let repoId = model.repoId else { return }
    cleanupLoading = true
    cleanupError = nil
    cleanupNotice = nil
    showAllCleanupCandidates = false
    defer { cleanupLoading = false }
    do {
      let raw = try await ForgeBridge.request(
        "runtime_cleanup_preview",
        [
          "repoId": repoId,
          "minAgeMinutes": 30,
          "includeTempDirs": true,
          "includeTerminalLocalJobs": true,
          "includeLegacyRuns": true,
          "includeHistoricalAttention": true,
          "maxCandidates": 50,
          "applyMode": "sync",
        ]
      )
      let summary = raw["summary"] as? [String: Any] ?? [:]
      cleanupTotalCount = summary["total"] as? Int ?? 0
      cleanupSafeCount = summary["safe"] as? Int ?? 0
      cleanupBytes = (summary["logicalBytes"] as? NSNumber)?.int64Value ?? 0
      let rows = raw["candidates"] as? [[String: Any]] ?? []
      cleanupCandidates = rows.compactMap { row in
        guard let kind = row["kind"] as? String,
          let reason = row["reason"] as? String,
          let safe = row["safe"] as? Bool
        else { return nil }
        let cid = row["id"] as? String
        let pathStr = row["path"] as? String
        let title =
          (cid?.isEmpty == false ? cid : nil)
          ?? (pathStr.map { URL(fileURLWithPath: $0).lastPathComponent })
          ?? kind
        let kindLabel = Self.localizedCleanupKind(kind)
        return (
          id: "\(kind):\(cid ?? pathStr ?? reason)", title: title, kind: kindLabel, reason: reason,
          safe: safe
        )
      }
      if cleanupCandidates.isEmpty {
        cleanupNotice = L10n.t("settings.runtime.workspaceClean")
      }
    } catch {
      cleanupError = Self.cleanupErrorMessage(
        for: error.localizedDescription,
        unavailableKey: "settings.runtime.cleanupScanUnavailable",
        failedTemplateKey: "historyCleanup.scanFailed"
      )
    }
  }

  static func cleanupErrorMessage(
    for raw: String,
    unavailableKey: String,
    failedTemplateKey: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.contains("TOOL_NOT_FOUND") {
      return L10n.t(unavailableKey, language: language)
    }
    let reason = ForgeBridgeErrorLocalizer.contextualNotice(
      trimmed,
      fallbackKey: "bridge.error.generic",
      language: language
    ).message
    return L10n.t(failedTemplateKey, language: language, reason)
  }

  static func localizedCleanupKind(_ kind: String) -> String {
    switch kind {
    case "temp_dir": return L10n.t("settings.runtime.tempDirectory")
    case "local_job": return L10n.t("settings.runtime.localJob")
    case "legacy_run": return L10n.t("settings.runtime.legacyRun")
    case "attention_marker": return L10n.t("settings.runtime.pastReminders")
    default: return kind
    }
  }

  private func applyRuntimeCleanup() async {
    guard let repoId = model.repoId else { return }
    cleanupLoading = true
    cleanupError = nil
    cleanupNotice = nil
    defer { cleanupLoading = false }
    do {
      let raw = try await ForgeBridge.request(
        "runtime_cleanup_apply",
        [
          "repoId": repoId,
          "minAgeMinutes": 30,
          "includeTempDirs": true,
          "includeTerminalLocalJobs": true,
          "includeLegacyRuns": true,
          "includeHistoricalAttention": true,
          "maxCandidates": 50,
          "confirmCleanup": true,
          "requestId": "native-cleanup-\(UUID().uuidString)",
          "applyMode": "sync",
        ]
      )
      let removed = raw["removed"] as? Int ?? 0
      let failed = raw["failed"] as? Int ?? 0
      cleanupNotice =
        failed > 0
        ? L10n.t("settings.runtime.cleanupCompletedPartial", "\(removed)", "\(failed)")
        : L10n.t("settings.runtime.cleanupCompletedAll", "\(removed)")
      cleanupCandidates = []
      cleanupSafeCount = 0
      cleanupTotalCount = 0
      cleanupBytes = 0
    } catch {
      cleanupError = Self.cleanupErrorMessage(
        for: error.localizedDescription,
        unavailableKey: "settings.runtime.cleanupExecuteUnavailable",
        failedTemplateKey: "settings.runtime.cleanupFailed"
      )
    }
  }
}

private struct SettingsBuiltInBrowserSection: View {
  @ObservedObject private var store = ForgeBrowserStore.shared
  @AppStorage("forge.browser.preferClientWebView") private var preferClientWebView = false
  @State private var preferenceSaveError: String?
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    ForgeOpenSection(
      L10n.t("settings.runtime.embeddedBrowserTitle"),
      subtitle: L10n.t("settings.runtime.wkWebViewEngineDesc"),
      showTopDivider: true
    ) {
      ForgeListContainer {
        ForgeListRow {
          HStack {
            Text(L10n.t("settings.runtime.localRpcHost"))
              .font(.system(size: 12.5))
              .foregroundStyle(theme.ink.secondary.color)
            Spacer()
            ForgeMetaBadge(
              text: store.rpcPort.map { L10n.t("settings.runtime.readyOnLocalPort", "\($0)") } ?? L10n.t("settings.runtime.mcp.notRunning"),
              tone: store.rpcPort != nil ? .positive : .neutral,
              showDot: true
            )
          }
        }
        ForgeListRow {
          HStack {
            VStack(alignment: .leading, spacing: 2) {
              Text(L10n.t("settings.runtime.preferBuiltInBrowser"))
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.primary.color)
              Text(L10n.t("settings.runtime.silentWkWebViewToggleDesc"))
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.secondary.color)
            }
            Spacer()
            Toggle("", isOn: $preferClientWebView)
              .labelsHidden()
              .accessibilityLabel(L10n.t("settings.runtime.preferBuiltInBrowser"))
              .toggleStyle(.switch)
              .onChange(of: preferClientWebView) { enabled in
                persistPreferenceAsync(enabled)
              }
          }
        }
        if let preferenceSaveError {
          ForgeListRow {
            Text(preferenceSaveError)
              .font(.system(size: 11))
              .foregroundStyle(theme.semantic.failed.color)
              .textSelection(.enabled)
          }
        }
        ForgeListRow(showDivider: store.pendingHandoffCount > 0) {
          HStack {
            Text(L10n.t("settings.runtime.activeTabsAndIsolation"))
              .font(.system(size: 12.5))
              .foregroundStyle(theme.ink.secondary.color)
            Spacer()
            let profileDisplay =
              store.activeProfile.lowercased() == "default"
              ? L10n.t("browser.profile.default")
              : store.activeProfile
            Text(L10n.t("settings.runtime.tabsAndProfile", "\(store.tabs.count)", "\(profileDisplay)"))
              .font(.system(size: 12).monospacedDigit())
              .foregroundStyle(theme.ink.primary.color)
          }
        }
        if store.pendingHandoffCount > 0 {
          ForgeListRow(showDivider: false) {
            HStack {
              Text(L10n.t("settings.runtime.awaitingTakeover"))
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              ForgeMetaBadge(
                text: L10n.t("settings.runtime.pendingActionsCount", "\(store.pendingHandoffCount)"),
                tone: .caution,
                showDot: true
              )
            }
          }
        }
      }

      HStack(spacing: 8) {
        Button(L10n.t("settings.runtime.openRightBrowserPane")) {
          ForgeWindowRouter.shared.openBrowserPane(ForgeBrowserPaneRequest(action: .open))
        }
        .buttonStyle(.forgeSecondary)

        Button(L10n.t("settings.runtime.openFullScreenBrowser")) {
          ForgeWindowRouter.shared.navigate(to: DetaillessDestination.browser)
        }
        .buttonStyle(.forgeSecondary)

        Spacer()
      }
    }
  }

  private func persistPreferenceAsync(_ enabled: Bool) {
    Task.detached(priority: .utility) {
      do {
        try ForgeClientBrowserPreferenceStore.write(enabled)
        await MainActor.run {
          preferenceSaveError = nil
        }
      } catch {
        let message = L10n.t(
          "settings.runtime.browserPrefSaveFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        )
        NSLog("[ForgeNative] Failed to persist client browser preference: %@", error.localizedDescription)
        await MainActor.run {
          preferenceSaveError = message
        }
      }
    }
  }

}
