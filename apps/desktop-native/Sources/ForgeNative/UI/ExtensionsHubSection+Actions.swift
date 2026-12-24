import ForgeExtensionHost
import SwiftUI

extension ForgeExtensionsGalleryView {
  func openInBotDraft(_ prompt: String, contextTitle: String? = nil) {
    ForgeWindowRouter.shared.summonBot(
      ForgeBotSummonRequest(prompt: prompt, contextTitle: contextTitle))
  }

  func loadCatalog(
    loading: Binding<Bool>,
    catalogReadFailed: Binding<Bool>
  ) async {
    loading.wrappedValue = true
    defer { loading.wrappedValue = false }
    if let refreshed = await model.refreshExtensionCatalog() {
      catalogReadFailed.wrappedValue = !refreshed
    }
  }

  func setEnabled(
    _ entry: ForgeExtensionRegistryEntry,
    enabled: Bool,
    recordUndo: Bool,
    filter: ExtensionGalleryFilter,
    graceVisibleIDs: Binding<Set<String>>,
    loading: Binding<Bool>,
    catalogReadFailed: Binding<Bool>,
    undoToggle: Binding<(entry: ForgeExtensionRegistryEntry, previousEnabled: Bool)?>,
    statusBanner: Binding<(text: String, isError: Bool)?>
  ) async {
    let previous = entry.enabled
    if filter != .all {
      graceVisibleIDs.wrappedValue.insert(entry.id)
    }
    loading.wrappedValue = true
    defer { loading.wrappedValue = false }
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
      await loadCatalog(loading: loading, catalogReadFailed: catalogReadFailed)
      if recordUndo {
        undoToggle.wrappedValue = (entry, previous)
        statusBanner.wrappedValue = (L10n.t(enabled ? "extensions.status.enabledNamed" : "extensions.status.disabledNamed", entry.title), false)
      }
      if filter != .all {
        let targetId = entry.id
        Task {
          try? await Task.sleep(nanoseconds: 1_000_000_000)
          await MainActor.run {
            withAnimation(.easeInOut(duration: 0.2)) {
              _ = graceVisibleIDs.wrappedValue.remove(targetId)
            }
          }
        }
      }
    } catch {
      graceVisibleIDs.wrappedValue.remove(entry.id)
      undoToggle.wrappedValue = nil
      statusBanner.wrappedValue = (
        L10n.t(
          "workspace.extensions.statusToggleFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        ),
        true
      )
    }
  }

  func rollbackExtension(
    _ entry: ForgeExtensionRegistryEntry,
    targetVersion: Int,
    loading: Binding<Bool>,
    catalogReadFailed: Binding<Bool>,
    statusBanner: Binding<(text: String, isError: Bool)?>
  ) async {
    loading.wrappedValue = true
    defer { loading.wrappedValue = false }
    let action = entry.kind == .subsystem ? "rollback_subsystem" : "rollback_component"
    let kindLabel = entry.kind == .subsystem ? L10n.t("sidebar.subsystems") : L10n.t("extensionsHub.action.component")
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        ["action": action, "id": entry.id, "targetVersion": targetVersion]
      )
      statusBanner.wrappedValue = (L10n.t("extensionsHub.action.rolledBack", "\(kindLabel)", "\(entry.id)", "\(targetVersion)"), false)
      await loadCatalog(loading: loading, catalogReadFailed: catalogReadFailed)
    } catch {
      statusBanner.wrappedValue = (
        L10n.t(
          "extensionsHub.action.rollbackFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        ),
        true
      )
    }
  }

  func uninstallExtension(
    _ entry: ForgeExtensionRegistryEntry,
    loading: Binding<Bool>,
    catalogReadFailed: Binding<Bool>,
    statusBanner: Binding<(text: String, isError: Bool)?>
  ) async {
    loading.wrappedValue = true
    defer { loading.wrappedValue = false }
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
      statusBanner.wrappedValue = (L10n.t("extensionsHub.action.uninstalled", "\(kindLabel)", "\(entry.title)"), false)
      await loadCatalog(loading: loading, catalogReadFailed: catalogReadFailed)
    } catch {
      statusBanner.wrappedValue = (
        L10n.t(
          "extensionsHub.action.uninstallFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        ),
        true
      )
    }
  }

  func revokeSubsystemCapability(
    id: String,
    capability: String,
    loading: Binding<Bool>,
    catalogReadFailed: Binding<Bool>,
    statusBanner: Binding<(text: String, isError: Bool)?>
  ) async {
    loading.wrappedValue = true
    defer { loading.wrappedValue = false }
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "revoke_subsystem_capabilities",
          "id": id,
          "capabilities": [capability],
        ]
      )
      statusBanner.wrappedValue = (L10n.t("extensionsHub.action.permissionRevoked", "\(id)", "\(capability)"), false)
      await loadCatalog(loading: loading, catalogReadFailed: catalogReadFailed)
    } catch {
      statusBanner.wrappedValue = (
        L10n.t(
          "extensionsHub.action.revokePermissionFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        ),
        true
      )
    }
  }

  func exportBlueprint(
    kind: ForgeExtensionKind,
    id: String,
    loading: Binding<Bool>,
    statusBanner: Binding<(text: String, isError: Bool)?>
  ) async {
    loading.wrappedValue = true
    defer { loading.wrappedValue = false }
    do {
      let raw = try await ForgeBridge.request(
        "ext_backup",
        ["action": "export_backup", "mode": "design_only", "kind": kind.rawValue, "id": id]
      )
      if let path = raw["bundleDir"] as? String {
        statusBanner.wrappedValue = (L10n.t("extensionsHub.action.blueprintExportedPath", "\(path)"), false)
      } else {
        statusBanner.wrappedValue = (L10n.t("extensionsHub.action.blueprintExportedTitle"), false)
      }
    } catch {
      statusBanner.wrappedValue = (
        L10n.t(
          "extensionsHub.action.exportBlueprintFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        ),
        true
      )
    }
  }
}
