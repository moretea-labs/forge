import AppKit
import SwiftUI

extension SettingsRuntimeSection {
  func localDatabaseSection(historyCleanupShown: Binding<Bool>) -> some View {
    ForgeOpenSection(
      L10n.t("settings.runtime.localDb.title"),
      subtitle: L10n.t("settings.runtime.localDb.directAccessDesc")
    ) {
      ForgeListContainer {
        ForgeListRow {
          HStack {
            Text(L10n.t("settings.runtime.localDb.accessMode"))
              .font(.system(size: 12.5))
              .foregroundStyle(theme.ink.secondary.color)
            Spacer()
            ForgeMetaBadge(
              text: runtimeStore.localDatabaseHealth?.available == true
                ? L10n.t("settings.runtime.localDb.directSqliteWal")
                : L10n.t("settings.runtime.localDb.uninitialized"),
              tone: runtimeStore.localDatabaseHealth?.available == true ? .positive : .neutral,
              showDot: true
            )
          }
        }
        if let health = runtimeStore.localDatabaseHealth, health.available {
          ForgeListRow {
            HStack {
              Text(L10n.t("settings.runtime.localDb.databaseSize"))
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              Text(
                ByteCountFormatter.string(fromByteCount: health.databaseBytes, countStyle: .file)
              )
              .font(.system(size: 12, design: .monospaced))
              .foregroundStyle(theme.ink.primary.color)
            }
          }
          ForgeListRow(showDivider: false) {
            HStack {
              Text(L10n.t("settings.runtime.localDb.requirementsAndRuns"))
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              Text(
                L10n.t(
                  "settings.runtime.localDb.countsSummary", "\(health.requirementCount)",
                  "\(health.runtimeHistoryRowCount)")
              )
              .font(.system(size: 12, design: .monospaced))
              .foregroundStyle(theme.ink.secondary.color)
            }
          }
        }
      }

      HStack(spacing: 8) {
        Button(L10n.t("settings.runtime.localDb.cleanHistoryButton")) {
          historyCleanupShown.wrappedValue = true
        }
        .buttonStyle(.forgePrimary)

        Button(L10n.t("settings.runtime.localDb.refreshStats")) {
          Task { await model.loadLocalDatabaseHealth() }
        }
        .buttonStyle(.forgeSecondary)
        Spacer()
      }
    }
  }

  func mcpServiceSection(copiedEndpoint: Binding<Bool>, endpointCopyResetTask: Binding<Task<Void, Never>?>) -> some View {
    let mcp = runtimeStore.mcpServiceStatus
    let isRunning = mcp?.running == true
    return ForgeOpenSection(
      L10n.t("settings.runtime.mcp.serviceModeTitle"),
      subtitle: L10n.t("settings.runtime.mcp.serviceDescription"),
      showTopDivider: true
    ) {
      ForgeListContainer {
        ForgeListRow {
          HStack {
            VStack(alignment: .leading, spacing: 2) {
              Text(L10n.t("settings.runtime.mcp.serveMcp"))
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(theme.ink.primary.color)
              Text(
                isRunning
                  ? L10n.t("settings.runtime.mcp.gatewayListening")
                  : L10n.t("settings.runtime.mcp.disabledLocalOnly")
              )
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
            }
            Spacer()
            Toggle(
              "",
              isOn: Binding(
                get: { runtimeStore.mcpServiceStatus?.running == true },
                set: { next in
                  Task { await model.setMcpServiceEnabled(next, includeTunnel: false) }
                }
              )
            )
            .toggleStyle(.switch)
            .labelsHidden()
            .disabled(runtimeStore.mcpServiceLoading || mcp?.installed != true)
          }
        }
        if let mcp {
          ForgeListRow {
            HStack {
              Text(L10n.t("settings.runtime.mcp.endpointUrl"))
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              Text(mcp.endpoint)
                .font(.system(size: 11.5, design: .monospaced))
                .foregroundStyle(theme.ink.primary.color)
                .textSelection(.enabled)
              Button(
                copiedEndpoint.wrappedValue
                  ? L10n.t("botAssistantRow.copied") : L10n.t("agentMessageRow.copy")
              ) {
                ForgeClipboard.write(mcp.endpoint)
                copiedEndpoint.wrappedValue = true
                endpointCopyResetTask.wrappedValue?.cancel()
                endpointCopyResetTask.wrappedValue = Task { @MainActor in
                  try? await Task.sleep(nanoseconds: 1_500_000_000)
                  guard !Task.isCancelled else { return }
                  copiedEndpoint.wrappedValue = false
                  endpointCopyResetTask.wrappedValue = nil
                }
              }
              .buttonStyle(.forgeGhost)
            }
          }
          ForgeListRow(showDivider: false) {
            HStack {
              Text(L10n.t("settings.runtime.mcp.remoteTunnel"))
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              ForgeMetaBadge(
                text: mcp.tunnelRunning
                  ? L10n.t("settings.runtime.localDb.connected")
                  : (mcp.tunnelInstalled
                    ? L10n.t("settings.runtime.mcp.notRunning")
                    : L10n.t("botInspectorCapabilities.notConfigured")),
                tone: mcp.tunnelRunning ? .positive : .neutral,
                showDot: true
              )
            }
          }
        }
      }
      if let err = runtimeStore.mcpServiceError, !err.isEmpty {
        ForgeRecoverableErrorBanner(
          message: err,
          diagnosticDetail: runtimeStore.mcpServiceErrorDiagnostic,
          isLoading: runtimeStore.mcpServiceLoading,
          onRetry: {
            Task { await model.loadMcpServiceStatus() }
          }
        )
        .padding(.top, 4)
      }
    }
  }
}
