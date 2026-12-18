import ForgeExtensionHost
import SwiftUI

extension ForgeExtensionsGalleryView {
  func openInBotDraft(_ prompt: String, contextTitle: String? = nil) {
    ForgeWindowRouter.shared.summonBot(
      ForgeBotSummonRequest(prompt: prompt, contextTitle: contextTitle))
  }

  func loadCatalog() async {
    loading = true
    defer { loading = false }
    if let refreshed = await model.refreshExtensionCatalog() {
      catalogReadFailed = !refreshed
    }
  }

  func setEnabled(
    _ entry: ForgeExtensionRegistryEntry,
    enabled: Bool,
    recordUndo: Bool
  ) async {
    let previous = entry.enabled
    if filter != .all {
      graceVisibleIDs.insert(entry.id)
    }
    loading = true
    defer { loading = false }
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "set_enabled",
          "kind": entry.kind.rawValue,
          "id": entry.id,
          "enabled": enabled,
        ]
      )
      await loadCatalog()
      if recordUndo {
        undoToggle = (entry, previous)
        statusBanner = (L10n.t(enabled ? "extensions.status.enabledNamed" : "extensions.status.disabledNamed", entry.title), false)
      }
      if filter != .all {
        let targetId = entry.id
        Task {
          try? await Task.sleep(nanoseconds: 1_000_000_000)
          await MainActor.run {
            withAnimation(.easeInOut(duration: 0.2)) {
              _ = graceVisibleIDs.remove(targetId)
            }
          }
        }
      }
    } catch {
      graceVisibleIDs.remove(entry.id)
      undoToggle = nil
      statusBanner = (L10n.t("workspace.extensions.statusToggleFailed", "\(error.localizedDescription)"), true)
    }
  }

  func rollbackExtension(_ entry: ForgeExtensionRegistryEntry, targetVersion: Int) async {
    loading = true
    defer { loading = false }
    let action = entry.kind == .subsystem ? "rollback_subsystem" : "rollback_component"
    let kindLabel = entry.kind == .subsystem ? L10n.t("sidebar.subsystems") : L10n.t("extensionsHub.action.component")
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        ["action": action, "id": entry.id, "targetVersion": targetVersion]
      )
      statusBanner = (L10n.t("extensionsHub.action.rolledBack", "\(kindLabel)", "\(entry.id)", "\(targetVersion)"), false)
      await loadCatalog()
    } catch {
      statusBanner = (L10n.t("extensionsHub.action.rollbackFailed", "\(error.localizedDescription)"), true)
    }
  }

  func uninstallExtension(_ entry: ForgeExtensionRegistryEntry) async {
    loading = true
    defer { loading = false }
    let kindLabel = entry.kind == .subsystem ? L10n.t("sidebar.subsystems") : L10n.t("extensionsHub.action.component")
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "uninstall_extension",
          "kind": entry.kind.rawValue,
          "id": entry.id,
        ]
      )
      statusBanner = (L10n.t("extensionsHub.action.uninstalled", "\(kindLabel)", "\(entry.title)"), false)
      await loadCatalog()
    } catch {
      statusBanner = (L10n.t("extensionsHub.action.uninstallFailed", "\(error.localizedDescription)"), true)
    }
  }

  func revokeSubsystemCapability(id: String, capability: String) async {
    loading = true
    defer { loading = false }
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "revoke_subsystem_capabilities",
          "id": id,
          "capabilities": [capability],
        ]
      )
      statusBanner = (L10n.t("extensionsHub.action.permissionRevoked", "\(id)", "\(capability)"), false)
      await loadCatalog()
    } catch {
      statusBanner = (L10n.t("extensionsHub.action.revokePermissionFailed", "\(error.localizedDescription)"), true)
    }
  }

  func exportBlueprint(kind: ForgeExtensionKind, id: String) async {
    loading = true
    defer { loading = false }
    do {
      let raw = try await ForgeBridge.request(
        "ext_backup",
        ["action": "export_backup", "mode": "design_only", "kind": kind.rawValue, "id": id]
      )
      if let path = raw["bundleDir"] as? String {
        statusBanner = (L10n.t("extensionsHub.action.blueprintExportedPath", "\(path)"), false)
      } else {
        statusBanner = (L10n.t("extensionsHub.action.blueprintExportedTitle"), false)
      }
    } catch {
      statusBanner = (L10n.t("extensionsHub.action.exportBlueprintFailed", "\(error.localizedDescription)"), true)
    }
  }
}
