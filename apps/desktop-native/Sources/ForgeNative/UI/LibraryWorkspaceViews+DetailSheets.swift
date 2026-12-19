import SwiftUI

extension ExtensionsWorkspaceView {
  @ViewBuilder
  func officialPluginDetailSheet(_ initialItem: PluginManagementItem) -> some View {
    let item =
      model.pluginManagement.first(where: { $0.pluginId == initialItem.pluginId }) ?? initialItem
    let needsInstallOrUpdate = item.compatible && item.installedVersion != item.version
    VStack(alignment: .leading, spacing: 16) {
      HStack(alignment: .top, spacing: 12) {
        let badge = pluginBadgeStyle(id: item.pluginId)
        ForgeIconBadge(systemName: badge.symbol, tone: badge.tone, size: 38)
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 8) {
            Text(PluginServiceDirectory.localizedDisplayName(pluginId: item.pluginId, fallback: item.name))
              .font(.system(size: 16, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            ForgeMetaBadge(text: "v\(item.version)", tone: .neutral)
            if !item.compatible {
              ForgeMetaBadge(text: L10n.t("libraryWorkspace.incompatible"), tone: .caution)
            } else if item.installedVersion == item.version {
              ForgeMetaBadge(text: L10n.t("library.installed"), tone: .positive)
            }
          }
          Text(item.pluginId)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
            .textSelection(.enabled)
        }
        Spacer()
        Button(L10n.t("botComposerRouting.close")) { selectedOfficialPlugin = nil }
          .buttonStyle(.forgeGhost)
          .keyboardShortcut(.cancelAction)
      }

      if let summary = PluginServiceDirectory.localizedDescription(
        pluginId: item.pluginId,
        fallbackName: item.name,
        officialDescription: item.description
      ), !summary.isEmpty {
        Text(summary)
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      ForgeOpenSection(L10n.t("library.activePermissions")) {
        pluginAuthorizationsDetail(pluginId: item.pluginId)
      }

      if needsInstallOrUpdate {
        HStack {
          Spacer()
          Button(
            item.installedVersion == nil
              ? L10n.t("libraryWorkspace.installPlugin")
              : L10n.t("library.updateToVersion", "\(item.version)")
          ) {
            Task { await model.installOfficialPlugin(item) }
          }
          .buttonStyle(.forgePrimary)
          .disabled(model.pluginManagementLoading)
        }
      }
    }
    .padding(20)
    .frame(width: 480)
  }

  @ViewBuilder
  func connectedPluginDetailSheet(_ initialItem: ProjectPluginDetail) -> some View {
    let item = model.plugins.first(where: { $0.pluginId == initialItem.pluginId }) ?? initialItem
    let status = PluginServiceDirectory.actionableStatus(for: item)
    let official = PluginServiceDirectory.matchingOfficialPlugin(for: item, in: model.pluginManagement)
    let badge = pluginBadgeStyle(id: item.pluginId)
    let versionText: String? = {
      if let v = item.pluginVersion?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty {
        return v.hasPrefix("v") ? v : "v\(v)"
      }
      if let v = official?.version.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty {
        return v.hasPrefix("v") ? v : "v\(v)"
      }
      return nil
    }()
    let hasUpdate =
      official.map { $0.compatible && $0.installedVersion != nil && $0.installedVersion != $0.version }
      ?? false

    VStack(alignment: .leading, spacing: 16) {
      HStack(alignment: .top, spacing: 12) {
        ForgeIconBadge(systemName: badge.symbol, tone: badge.tone, size: 38)
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 8) {
            Text(PluginServiceDirectory.localizedDisplayName(for: item))
              .font(.system(size: 16, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            if let versionText {
              ForgeMetaBadge(text: versionText, tone: .neutral)
            }
            ForgeMetaBadge(
              text: status.badge,
              tone: status.needsAttention ? .caution : (item.ready ? .positive : .neutral),
              showDot: true
            )
          }
          Text(item.pluginId)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
            .textSelection(.enabled)
        }
        Spacer()
        Button(L10n.t("botComposerRouting.close")) { selectedConnectedPlugin = nil }
          .buttonStyle(.forgeGhost)
          .keyboardShortcut(.cancelAction)
      }

      if let desc = PluginServiceDirectory.localizedDescription(for: item, official: official),
        !desc.isEmpty
      {
        Text(desc)
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      Text(status.summary)
        .font(.system(size: 12))
        .foregroundStyle(
          status.needsAttention ? theme.semantic.decision.color : theme.ink.tertiary.color
        )
        .fixedSize(horizontal: false, vertical: true)

      if !item.capabilities.isEmpty {
        let capabilityLabels = PluginServiceDirectory.formattedCapabilityLabels(
          item.capabilities,
          limit: 12
        )
        if !capabilityLabels.isEmpty {
          ForgeOpenSection(L10n.t("library.capabilities")) {
            ForgeFlowLayout(alignment: .leading, spacing: 6) {
              ForEach(capabilityLabels, id: \.self) { label in
                ForgeMetaBadge(text: label, tone: .neutral)
              }
            }
          }
        }
      }

      ForgeOpenSection(L10n.t("library.activePermissions")) {
        pluginAuthorizationsDetail(pluginId: item.pluginId)
      }

      if hasUpdate || status.needsAttention {
        HStack(spacing: 8) {
          Spacer()
          if status.needsAttention {
            Button(status.repairActionTitle ?? L10n.t("plugin.service.refreshDiagnostics")) {
              Task { await model.loadPluginsPage() }
            }
            .buttonStyle(.forgeSecondary)
            .disabled(model.pluginsLoading)
          }
          if hasUpdate, let official {
            Button(L10n.t("library.updateToVersion", "\(official.version)")) {
              Task { await model.installOfficialPlugin(official) }
            }
            .buttonStyle(.forgePrimary)
            .disabled(model.pluginManagementLoading)
          }
        }
      }
    }
    .padding(20)
    .frame(width: 480)
  }

  @ViewBuilder
  func pluginAuthorizationsDetail(pluginId: String) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      if model.pluginAuthorizationLoading && model.pluginAuthorizationRequestedPluginId == pluginId
      {
        Text(L10n.t("library.loadingPermissions"))
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
      } else if let err = model.pluginAuthorizationError,
        model.pluginAuthorizationRequestedPluginId == pluginId
      {
        Text(err)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
      } else if let snapshot = model.pluginAuthorizationSnapshot, snapshot.pluginId == pluginId {
        if snapshot.items.isEmpty {
          Text(L10n.t("library.noActivePermissions"))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
        } else {
          ForEach(snapshot.items, id: \.grantId) { grant in
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                Text(PluginServiceDirectory.localizedCapabilityLabel(grant.capabilityId))
                  .font(.system(size: 12, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                Text("\(grant.targetId) · \(grant.scopes.joined(separator: ", "))")
                  .font(.system(size: 10.5))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
              Spacer()
              Button(L10n.t("botInlineCard.revoke")) {
                Task { await model.revokePluginAuthorization(grant) }
              }
              .buttonStyle(.forgeDestructive)
            }
            .padding(.vertical, 3)
          }
        }
      }
    }
    .padding(12)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
  }
}
