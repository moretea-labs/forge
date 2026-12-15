import SwiftUI

/// Canonical workspace authority, workflow permission matrix, and local security scan (#649 C06).
struct SettingsPermissionsSection: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var governanceStore: WorkflowGovernanceStore
  @ObservedObject private var projectCatalogStore: ProjectCatalogStore
  @Environment(\.forgeTheme) private var theme

  init(model: NativeWorkspace) {
    self._model = ObservedObject(wrappedValue: model)
    self._governanceStore = ObservedObject(wrappedValue: model.governanceStore)
    self._projectCatalogStore = ObservedObject(wrappedValue: model.projectCatalogStore)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 24) {
      ForgeOpenSection(
        "当前工作区执行授权策略",
        subtitle: "与 Bot、扩展详情共享同一权威授权状态；点击状态标签不会隐式扩权。"
      ) {
        HStack(spacing: 8) {
          Button("请求确认") {
            Task { _ = await model.setRepositoryAccessMode("request") }
          }
          .buttonStyle(model.repositoryAccessMode == "request" ? .forgePrimary : .forgeSecondary)

          Button("完全访问") {
            Task { _ = await model.setRepositoryAccessMode("full_access") }
          }
          .buttonStyle(
            model.repositoryAccessMode == "full_access" ? .forgePrimary : .forgeSecondary)

          Spacer()

          ForgeMetaBadge(
            text: model.repositoryAccessMode == "full_access" ? "当前：完全访问" : "当前：请求确认",
            tone: model.repositoryAccessMode == "full_access" ? .caution : .positive,
            showDot: true
          )
        }
      }

      ForgeOpenSection(
        "工作流权限与动态绑定概览",
        subtitle: "各工作流包自主声明的权限边界、风险审批门禁与凭据绑定状态（在「工作流」页中按声明动态配置）。",
        showTopDivider: true
      ) {
        if model.workflowCatalog.isEmpty {
          ForgeInlineEmptyNotice("当前尚未安装任何工作流包；安装后将在此展示其声明权限与绑定状态。")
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
                        text: wf.isActive ? "已启用" : "已停用",
                        tone: wf.isActive ? .positive : .neutral
                      )
                      if let risk = wf.riskLevel, !risk.isEmpty {
                        ForgeMetaBadge(
                          text: wf.requiresApproval ? "\(risk) · 需审批" : risk,
                          tone: wf.requiresApproval ? .caution : .neutral
                        )
                      }
                    }
                    HStack(spacing: 8) {
                      Text(wf.workflowId)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                      if !wf.permissions.isEmpty {
                        Text("权限：\(wf.permissions.joined(separator: ", "))")
                          .font(.system(size: 10.5))
                          .foregroundStyle(theme.ink.secondary.color)
                          .lineLimit(1)
                      }
                    }
                  }

                  Spacer()

                  if !wf.bindingsContract.isEmpty {
                    ForgeMetaBadge(
                      text: "绑定 \(wf.boundCount)/\(wf.bindingsContract.count)",
                      tone: wf.boundCount >= wf.bindingsContract.filter(\.required).count
                        ? .positive : .caution
                    )
                  }
                  if !wf.configSchema.isEmpty {
                    ForgeMetaBadge(
                      text: "参数 \(wf.config?.values.count ?? 0)/\(wf.configSchema.count)",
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
        "本地安全配置扫描",
        subtitle: "检测本机配置文件与仓库中的明文密钥、危险权限放行及未审查暴露面。",
        showTopDivider: true
      ) {
        HStack(spacing: 10) {
          Button(model.securityScanLoading ? "扫描中…" : "立即扫描本地安全配置") {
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
              "高危 \(report.activeHigh) · 中危 \(report.activeMedium) · 已审查 \(report.reviewedCount) · 检查文件 \(report.existingFileCount)"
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
            ForgeInlineEmptyNotice("未发现未处理的风险项。")
          } else {
            ForgeListContainer {
              ForEach(Array(report.activeFindings.enumerated()), id: \.element.id) { idx, finding in
                ForgeDisclosureRow(showDivider: idx < report.activeFindings.count - 1) {
                  HStack(spacing: 8) {
                    ForgeMetaBadge(
                      text: finding.severity.uppercased(),
                      tone: finding.severity.lowercased() == "high" ? .caution : .neutral
                    )
                    Text(finding.title)
                      .font(.system(size: 12.5, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    Spacer()
                    Text(finding.ruleId)
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.tertiary.color)
                  }
                } detail: {
                  Text(finding.detail)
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
