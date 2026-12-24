import SwiftUI

/// Canonical workspace authority, workflow permission matrix, and local security scan (#649 C06).
struct SettingsPermissionsSection: View {
  let model: NativeWorkspace
  @ObservedObject private var governanceStore: WorkflowGovernanceStore
  @ObservedObject private var projectCatalogStore: ProjectCatalogStore
  @Environment(\.forgeTheme) private var theme

  init(model: NativeWorkspace) {
    self.model = model
    self._governanceStore = ObservedObject(wrappedValue: model.governanceStore)
    self._projectCatalogStore = ObservedObject(wrappedValue: model.projectCatalogStore)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 24) {
      ForgeOpenSection(
        L10n.t("settings.permissions.workspaceExecutionPolicy"),
        subtitle: L10n.t("settings.permissions.sharedAuthorityNote")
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
          Text(ForgeBridgeErrorLocalizer.presentableNotice(err).message)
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
}
