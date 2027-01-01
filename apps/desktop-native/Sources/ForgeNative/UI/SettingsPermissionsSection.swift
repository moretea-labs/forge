import AppKit
import SwiftUI

/// Canonical workspace authority, workflow permission matrix, and local security scan (#649 C06).
struct SettingsPermissionsSection: View {
  let model: NativeWorkspace
  @ObservedObject private var governanceStore: WorkflowGovernanceStore
  @ObservedObject private var projectCatalogStore: ProjectCatalogStore
  @ObservedObject private var extensionsStore: ExtensionsWorkspaceStore
  @ObservedObject private var permissionMonitor: MacOSPermissionMonitor
  @Environment(\.forgeTheme) private var theme

  init(model: NativeWorkspace, permissionMonitor: MacOSPermissionMonitor? = nil) {
    self.model = model
    self._governanceStore = ObservedObject(wrappedValue: model.governanceStore)
    self._projectCatalogStore = ObservedObject(wrappedValue: model.projectCatalogStore)
    self._extensionsStore = ObservedObject(wrappedValue: model.extensionsStore)
    self._permissionMonitor = ObservedObject(wrappedValue: permissionMonitor ?? .shared)
  }

  private func refreshMacOSPermissions() {
    _ = permissionMonitor.refresh()
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 24) {
      ForgeOpenSection(
        L10n.t("settings.permissions.macos.title"),
        subtitle: L10n.t("settings.permissions.macos.subtitle")
      ) {
        macOSPermissionsSummaryBar
        ForgeListContainer {
          ForEach(Array(MacOSPermissionKind.allCases.enumerated()), id: \.element) { idx, kind in
            macOSPermissionRow(
              kind: kind,
              title: L10n.t(kind.titleKey),
              subtitle: L10n.t(kind.descriptionKey),
              granted: permissionMonitor.snapshot.isGranted(kind),
              showDivider: idx < MacOSPermissionKind.allCases.count - 1
            )
          }
        }
        if permissionMonitor.needsScreenRecordingRelaunchHint {
          ScreenRecordingRelaunchRow(permissionMonitor: permissionMonitor)
        }
        if let pending = permissionMonitor.pendingTaskLabel, !pending.isEmpty {
          HStack(spacing: 6) {
            ForgeMetaBadge(
              text: L10n.t("settings.permissions.macos.waitingBadge"),
              tone: .caution,
              showDot: true
            )
            Text(L10n.t("settings.permissions.macos.waitingNotice", pending))
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.secondary.color)
              .lineLimit(1)
            Spacer(minLength: 4)
            Button(L10n.t("settings.permissions.macos.cancelWaiting")) {
              permissionMonitor.clearPendingTaskResume()
            }
            .buttonStyle(.forgeGhost)
            .accessibilityIdentifier("settings.permissions.macos.cancelWaiting")
          }
          .padding(.top, 2)
        } else if let resumed = permissionMonitor.lastResumedTaskLabel, !resumed.isEmpty {
          HStack(spacing: 6) {
            ForgeMetaBadge(
              text: L10n.t("settings.permissions.macos.resumedBadge"),
              tone: .positive,
              showDot: true
            )
            Text(L10n.t("settings.permissions.macos.resumedNotice", resumed))
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.secondary.color)
              .lineLimit(1)
          }
          .padding(.top, 2)
        } else if permissionMonitor.isPolling && !permissionMonitor.snapshot.allGranted {
          Text(L10n.t("settings.permissions.macos.autoDetecting"))
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(.top, 2)
        }
      }
      .onAppear {
        refreshMacOSPermissions()
        permissionMonitor.startPollingIfNeeded()
      }
      .onDisappear {
        if permissionMonitor.pendingTaskLabel == nil {
          permissionMonitor.stopPolling()
        }
      }
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
        refreshMacOSPermissions()
      }

      ForgeOpenSection(
        L10n.t("settings.permissions.workspaceExecutionPolicy"),
        subtitle: L10n.t("settings.permissions.sharedAuthorityNote"),
        showTopDivider: true
      ) {
        HStack(spacing: 8) {
          Button(L10n.t("settings.bot.askConfirmation")) {
            Task { _ = await model.setRepositoryAccessMode("request") }
          }
          .buttonStyle(model.repositoryAccessMode == "request" ? .forgePrimary : .forgeSecondary)

          Button(L10n.t("settings.bot.fullAccess")) {
            Task { _ = await model.setRepositoryAccessMode("full_access") }
          }
          .buttonStyle(
            model.repositoryAccessMode == "full_access" ? .forgePrimary : .forgeSecondary)

          Spacer()

          ForgeMetaBadge(
            text: model.repositoryAccessMode == "full_access" ? L10n.t("settings.permissions.currentFullAccess") : L10n.t("settings.permissions.currentAskConfirmation"),
            tone: model.repositoryAccessMode == "full_access" ? .caution : .positive,
            showDot: true
          )
        }
      }

      ForgeOpenSection(
        L10n.t("settings.permissions.activeGrants.title"),
        subtitle: L10n.t("settings.permissions.activeGrants.subtitle"),
        showTopDivider: true
      ) {
        HStack(spacing: 8) {
          let activeGrantCount = extensionsStore.allPluginAuthorizationsSnapshot?.items.count ?? 0
          ForgeMetaBadge(
            text: activeGrantCount > 0
              ? L10n.t("settings.permissions.activeGrants.count", "\(activeGrantCount)")
              : L10n.t("settings.permissions.activeGrants.none"),
            tone: activeGrantCount > 0 ? .positive : .neutral,
            showDot: activeGrantCount > 0
          )
          .accessibilityIdentifier("settings.permissions.activeGrants.countBadge")

          Button {
            Task { await model.loadAllPluginAuthorizations() }
          } label: {
            ForgeIcon(.rotateCw, size: 11)
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 24, height: 24)
              .contentShape(Rectangle())
              .forgeHoverFill(cornerRadius: 6)
          }
          .buttonStyle(.plain)
          .disabled(extensionsStore.allPluginAuthorizationsLoading)
          .help(L10n.t("settings.permissions.activeGrants.refreshHelp"))
          .accessibilityLabel(L10n.t("settings.permissions.activeGrants.refreshHelp"))
          .accessibilityIdentifier("settings.permissions.activeGrants.refresh")

          Spacer(minLength: 4)
        }

        if let err = extensionsStore.allPluginAuthorizationsError, !err.isEmpty {
          ForgeRecoverableErrorBanner(
            message: err,
            isLoading: extensionsStore.allPluginAuthorizationsLoading,
            onRetry: { Task { await model.loadAllPluginAuthorizations() } },
            copyAccessibilityId: "settings.permissions.activeGrants.copyError"
          )
        }

        if extensionsStore.allPluginAuthorizationsLoading
          && extensionsStore.allPluginAuthorizationsSnapshot == nil
        {
          HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text(L10n.t("library.loadingPermissions"))
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.secondary.color)
          }
          .padding(.vertical, 6)
        } else if let snapshot = extensionsStore.allPluginAuthorizationsSnapshot {
          if snapshot.items.isEmpty {
            ForgeInlineEmptyNotice(L10n.t("settings.permissions.activeGrants.empty"))
          } else {
            PluginAuthorizationGrantListView(
              items: snapshot.items,
              showPluginBadge: true,
              revokingGrantIds: extensionsStore.revokingPluginAuthorizationIds,
              onRevoke: { grant in
                Task { await model.revokePluginAuthorization(grant) }
              }
            )
          }
        }
      }
      .task {
        await model.loadAllPluginAuthorizations()
      }

      ForgeOpenSection(
        L10n.t("settings.permissions.workflowOverviewTitle"),
        subtitle: L10n.t("settings.permissions.workflowSummaryDescription"),
        showTopDivider: true
      ) {
        if model.workflowCatalog.isEmpty {
          ForgeInlineEmptyNotice(L10n.t("settings.permissions.noWorkflowsInstalled"))
        } else {
          ForgeListContainer {
            ForEach(Array(model.workflowCatalog.enumerated()), id: \.element.id) { idx, wf in
              ForgeListRow(showDivider: idx < model.workflowCatalog.count - 1, verticalPadding: 10)
              {
                HStack(spacing: 12) {
                  VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                      Text(wf.displayTitle)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(theme.ink.primary.color)
                      ForgeMetaBadge(
                        text: wf.isActive ? L10n.t("enum.workflowFilterTab.active") : L10n.t("enum.workflowFilterTab.inactive"),
                        tone: wf.isActive ? .positive : .neutral
                      )
                      if let risk = wf.riskLevel, !risk.isEmpty {
                        ForgeMetaBadge(
                          text: wf.requiresApproval ? L10n.t("settings.permissions.approvalRequired", "\(risk)") : risk,
                          tone: wf.requiresApproval ? .caution : .neutral
                        )
                      }
                    }
                    HStack(spacing: 8) {
                      Text(wf.localizedDescription ?? wf.scopeLabel)
                        .font(.system(size: 11))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                      if !wf.permissions.isEmpty {
                        Text(L10n.t("settings.permissions.permissionLabel", "\(wf.permissions.joined(separator: ", "))"))
                          .font(.system(size: 10.5))
                          .foregroundStyle(theme.ink.secondary.color)
                          .lineLimit(1)
                      }
                    }
                  }

                  Spacer()

                  if !wf.bindingsContract.isEmpty {
                    ForgeMetaBadge(
                      text: L10n.t("settings.permissions.bindingsCount", "\(wf.boundCount)", "\(wf.bindingsContract.count)"),
                      tone: wf.boundCount >= wf.bindingsContract.filter(\.required).count
                        ? .positive : .caution
                    )
                  }
                  if !wf.configSchema.isEmpty {
                    ForgeMetaBadge(
                      text: L10n.t("settings.permissions.paramsCount", "\(wf.config?.values.count ?? 0)", "\(wf.configSchema.count)"),
                      tone: .neutral
                    )
                  }
                }
              }
            }
          }
        }
      }

      ForgeOpenSection(
        L10n.t("settings.permissions.localSecurityScanTitle"),
        subtitle: L10n.t("settings.permissions.localSecurityScanDesc"),
        showTopDivider: true
      ) {
        HStack(spacing: 10) {
          Button(model.securityScanLoading ? L10n.t("settings.permissions.scanning") : L10n.t("settings.permissions.runSecurityScan")) {
            Task { await model.runLocalSecurityScan() }
          }
          .buttonStyle(.forgePrimary)
          .disabled(model.securityScanLoading)

          if let report = model.securityScanReport {
            ForgeMetaBadge(
              text: report.statusLabel,
              tone: report.status == "ok" ? .positive : .caution,
              showDot: true
            )
            Text(
              L10n.t("settings.permissions.scanSummaryCounts", "\(report.activeHigh)", "\(report.activeMedium)", "\(report.reviewedCount)", "\(report.existingFileCount)")
            )
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
          }
          Spacer()
        }

        if let err = model.securityScanError, !err.isEmpty {
          Text(err)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.semantic.decision.color)
        }

        if let report = model.securityScanReport {
          if report.activeFindings.isEmpty {
            ForgeInlineEmptyNotice(L10n.t("settings.permissions.noUnresolvedRisks"))
          } else {
            ForgeListContainer {
              ForEach(Array(report.activeFindings.enumerated()), id: \.element.id) { idx, finding in
                ForgeDisclosureRow(showDivider: idx < report.activeFindings.count - 1) {
                  HStack(spacing: 8) {
                    ForgeMetaBadge(
                      text: finding.severity.uppercased(),
                      tone: finding.severity.lowercased() == "high" ? .caution : .neutral
                    )
                    Text(finding.localizedTitle)
                      .font(.system(size: 12.5, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    Spacer()
                    Text(finding.ruleId)
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.tertiary.color)
                  }
                } detail: {
                  Text(finding.localizedDetail)
                    .font(.system(size: 11.5))
                    .foregroundStyle(theme.ink.secondary.color)
                  Text(finding.filePath)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .textSelection(.enabled)
                  if !finding.snippet.isEmpty {
                    Text(finding.snippet)
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.secondary.color)
                      .padding(8)
                      .frame(maxWidth: .infinity, alignment: .leading)
                      .background(
                        theme.surfaces.canvasRecessed.color,
                        in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                      )
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  private var macOSPermissionsSummaryBar: some View {
    let snap = permissionMonitor.snapshot
    return HStack(spacing: 8) {
      ForgeMetaBadge(
        text: snap.allGranted
          ? L10n.t("settings.permissions.macos.allReady")
          : String(format: L10n.t("settings.permissions.macos.readinessCount"), snap.grantedCount, snap.totalCount),
        tone: snap.allGranted ? .positive : .caution,
        showDot: true
      )
      .accessibilityIdentifier("settings.permissions.macos.readinessBadge")

      Button {
        refreshMacOSPermissions()
      } label: {
        ForgeIcon(.rotateCw, size: 11)
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 22, height: 22)
          .forgeHoverFill(cornerRadius: 6)
      }
      .buttonStyle(.plain)
      .help(L10n.t("settings.permissions.macos.refreshHelp"))
      .accessibilityLabel(L10n.t("settings.permissions.macos.refreshHelp"))
      .accessibilityIdentifier("settings.permissions.macos.refresh")

      Spacer(minLength: 4)

      if !snap.allGranted {
        if snap.hasMissingDragCapablePermission && permissionMonitor.isRunningFromAppBundle {
          ForgeAppDragPill(
            permissionMonitor: permissionMonitor,
            accessibilityId: "settings.permissions.macos.drag.summary"
          )
        }
        if let next = snap.nextMissingPermission {
          Button(L10n.t("settings.permissions.macos.openNextMissing", L10n.t(next.titleKey))) {
            _ = permissionMonitor.openNextMissingSettings()
          }
          .buttonStyle(.forgeSecondary)
          .accessibilityIdentifier("settings.permissions.macos.openNext")
        }
      }
    }
  }

  private func macOSPermissionRow(
    kind: MacOSPermissionKind,
    title: String,
    subtitle: String,
    granted: Bool,
    showDivider: Bool
  ) -> some View {
    let settingsPane = kind.settingsPane
    return ForgeListRow(showDivider: showDivider, verticalPadding: 10) {
      HStack(spacing: 12) {
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(title)
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            ForgeMetaBadge(
              text: L10n.t(granted ? "settings.permissions.macos.granted" : "settings.permissions.macos.missing"),
              tone: granted ? .positive : .caution,
              showDot: true
            )
          }
          Text(subtitle)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
            .fixedSize(horizontal: false, vertical: true)
        }

        Spacer(minLength: 8)

        if !granted {
          if kind.supportsDragToSettings {
            if permissionMonitor.isRunningFromAppBundle {
              ForgeAppDragPill(
                permissionMonitor: permissionMonitor,
                accessibilityId: "settings.permissions.macos.drag.\(settingsPane)"
              )
            } else {
              Button(L10n.t("settings.permissions.macos.revealInFinder")) {
                permissionMonitor.revealAppInFinder()
              }
              .buttonStyle(.forgeGhost)
              .accessibilityIdentifier("settings.permissions.macos.reveal.\(settingsPane)")
            }
          }

          Button(L10n.t("settings.permissions.macos.openSettings")) {
            permissionMonitor.openSystemSettings(for: kind)
          }
          .buttonStyle(.forgeSecondary)
          .accessibilityIdentifier("settings.permissions.macos.open.\(settingsPane)")
        }
      }
    }
  }
}
