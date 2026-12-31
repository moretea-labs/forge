import AppKit
import ForgeExtensionHost
import SwiftUI

extension ForgeExtensionsGalleryView {
  func copyExportPath(
    _ path: String,
    copiedExportPath: Binding<Bool>,
    exportCopyResetTask: Binding<Task<Void, Never>?>
  ) {
    ForgeClipboard.write(path)
    copiedExportPath.wrappedValue = true
    exportCopyResetTask.wrappedValue?.cancel()
    exportCopyResetTask.wrappedValue = Task { @MainActor in
      try? await Task.sleep(nanoseconds: 1_500_000_000)
      guard !Task.isCancelled else { return }
      copiedExportPath.wrappedValue = false
      exportCopyResetTask.wrappedValue = nil
    }
  }

  func pinComponentAsMicroApp(
    _ entry: ForgeExtensionRegistryEntry,
    statusBanner: Binding<(text: String, isError: Bool)?>
  ) async -> String? {
    do {
      let raw = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "pin_component_as_subsystem",
          "componentId": entry.id,
          "title": entry.title,
        ]
      )
      await model.refreshExtensionCatalog()
      let subId =
        ((raw["entry"] as? [String: Any])?["id"] as? String) ?? "\(entry.id)-app"
      statusBanner.wrappedValue = (
        L10n.t("extensionsHub.action.pinnedAsApp", entry.title), false
      )
      ForgeWindowRouter.shared.openSubsystem(subId)
      return nil
    } catch {
      return ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }

  func openInBotDraft(_ prompt: String, contextTitle: String? = nil) {
    ForgeWindowRouter.shared.summonBot(
      ForgeBotSummonRequest(prompt: prompt, contextTitle: contextTitle))
  }

  func loadCatalog(
    loading: Binding<Bool>,
    catalogReadFailed: Binding<Bool>,
    showSpinner: Bool = true
  ) async {
    if showSpinner {
      loading.wrappedValue = true
    }
    defer {
      if showSpinner {
        loading.wrappedValue = false
      }
    }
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
    graceTasks: Binding<[String: Task<Void, Never>]>,
    mutatingKeys: Binding<Set<String>>,
    loading: Binding<Bool>,
    catalogReadFailed: Binding<Bool>,
    undoToggle: Binding<(entry: ForgeExtensionRegistryEntry, previousEnabled: Bool)?>,
    statusBanner: Binding<(text: String, isError: Bool)?>,
    exportedBundlePath: Binding<String?>
  ) async {
    let previous = entry.enabled
    let entryKey = "\(entry.kind.rawValue):\(entry.id)"
    let targetId = entry.id
    graceTasks.wrappedValue.removeValue(forKey: targetId)?.cancel()
    if filter != .all {
      graceVisibleIDs.wrappedValue.insert(targetId)
    }
    mutatingKeys.wrappedValue.insert(entryKey)
    defer { mutatingKeys.wrappedValue.remove(entryKey) }
    exportedBundlePath.wrappedValue = nil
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
      await loadCatalog(loading: loading, catalogReadFailed: catalogReadFailed, showSpinner: false)
      if recordUndo {
        undoToggle.wrappedValue = (entry, previous)
        statusBanner.wrappedValue = (
          L10n.t(
            enabled ? "extensions.status.enabledNamed" : "extensions.status.disabledNamed",
            entry.title
          ),
          false
        )
      }
      if filter != .all {
        graceTasks.wrappedValue[targetId] = Task {
          try? await Task.sleep(nanoseconds: 1_000_000_000)
          guard !Task.isCancelled else { return }
          await MainActor.run {
            graceTasks.wrappedValue.removeValue(forKey: targetId)
            withAnimation(.easeInOut(duration: 0.2)) {
              _ = graceVisibleIDs.wrappedValue.remove(targetId)
            }
          }
        }
      }
    } catch {
      graceTasks.wrappedValue.removeValue(forKey: targetId)?.cancel()
      graceVisibleIDs.wrappedValue.remove(targetId)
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

  @discardableResult
  func rollbackExtension(
    _ entry: ForgeExtensionRegistryEntry,
    targetVersion: Int,
    mutatingKeys: Binding<Set<String>>,
    loading: Binding<Bool>,
    catalogReadFailed: Binding<Bool>,
    statusBanner: Binding<(text: String, isError: Bool)?>,
    exportedBundlePath: Binding<String?>
  ) async -> String? {
    let entryKey = "\(entry.kind.rawValue):\(entry.id)"
    mutatingKeys.wrappedValue.insert(entryKey)
    defer { mutatingKeys.wrappedValue.remove(entryKey) }
    exportedBundlePath.wrappedValue = nil
    let action = entry.kind == .subsystem ? "rollback_subsystem" : "rollback_component"
    let kindLabel =
      entry.kind == .subsystem
      ? L10n.t("sidebar.subsystems")
      : L10n.t("extensionsHub.action.component")
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        ["action": action, "id": entry.id, "targetVersion": targetVersion]
      )
      await loadCatalog(loading: loading, catalogReadFailed: catalogReadFailed, showSpinner: false)
      statusBanner.wrappedValue = (
        L10n.t(
          "extensionsHub.action.rolledBack", "\(kindLabel)", "\(entry.id)", "\(targetVersion)"),
        false
      )
      return nil
    } catch {
      let message = L10n.t(
        "extensionsHub.action.rollbackFailed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
      statusBanner.wrappedValue = (message, true)
      return message
    }
  }

  func uninstallExtension(
    _ entry: ForgeExtensionRegistryEntry,
    mutatingKeys: Binding<Set<String>>,
    loading: Binding<Bool>,
    catalogReadFailed: Binding<Bool>,
    confirmingUninstallKey: Binding<String?>,
    detailEntry: Binding<ForgeExtensionRegistryEntry?>,
    previewComponent: Binding<ForgeExtensionRegistryEntry?>,
    statusBanner: Binding<(text: String, isError: Bool)?>,
    exportedBundlePath: Binding<String?>
  ) async {
    let entryKey = "\(entry.kind.rawValue):\(entry.id)"
    mutatingKeys.wrappedValue.insert(entryKey)
    defer { mutatingKeys.wrappedValue.remove(entryKey) }
    exportedBundlePath.wrappedValue = nil
    let kindLabel =
      entry.kind == .subsystem
      ? L10n.t("sidebar.subsystems")
      : L10n.t("extensionsHub.action.component")
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "uninstall_extension",
          "kind": entry.kind.rawValue,
          "id": entry.id,
        ]
      )
      if confirmingUninstallKey.wrappedValue == entryKey {
        confirmingUninstallKey.wrappedValue = nil
      }
      if detailEntry.wrappedValue?.id == entry.id && detailEntry.wrappedValue?.kind == entry.kind {
        detailEntry.wrappedValue = nil
      }
      if previewComponent.wrappedValue?.id == entry.id
        && previewComponent.wrappedValue?.kind == entry.kind
      {
        previewComponent.wrappedValue = nil
      }
      await loadCatalog(loading: loading, catalogReadFailed: catalogReadFailed, showSpinner: false)
      statusBanner.wrappedValue = (
        L10n.t("extensionsHub.action.uninstalled", "\(kindLabel)", "\(entry.title)"),
        false
      )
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

  @discardableResult
  func revokeSubsystemCapability(
    id: String,
    capability: String,
    mutatingKeys: Binding<Set<String>>,
    loading: Binding<Bool>,
    catalogReadFailed: Binding<Bool>,
    statusBanner: Binding<(text: String, isError: Bool)?>,
    exportedBundlePath: Binding<String?>
  ) async -> String? {
    let entryKey = "\(ForgeExtensionKind.subsystem.rawValue):\(id)"
    mutatingKeys.wrappedValue.insert(entryKey)
    defer { mutatingKeys.wrappedValue.remove(entryKey) }
    exportedBundlePath.wrappedValue = nil
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "revoke_subsystem_capabilities",
          "id": id,
          "capabilities": [capability],
        ]
      )
      await loadCatalog(loading: loading, catalogReadFailed: catalogReadFailed, showSpinner: false)
      statusBanner.wrappedValue = (
        L10n.t("extensionsHub.action.permissionRevoked", "\(id)", "\(capability)"),
        false
      )
      return nil
    } catch {
      let message = L10n.t(
        "extensionsHub.action.revokePermissionFailed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
      statusBanner.wrappedValue = (message, true)
      return message
    }
  }

  func exportBlueprint(
    kind: ForgeExtensionKind,
    id: String,
    mutatingKeys: Binding<Set<String>>,
    statusBanner: Binding<(text: String, isError: Bool)?>,
    exportedBundlePath: Binding<String?>,
    copiedExportPath: Binding<Bool>
  ) async {
    let entryKey = "\(kind.rawValue):\(id)"
    mutatingKeys.wrappedValue.insert(entryKey)
    defer { mutatingKeys.wrappedValue.remove(entryKey) }
    copiedExportPath.wrappedValue = false
    do {
      let raw = try await ForgeBridge.request(
        "ext_backup",
        ["action": "export_backup", "mode": "design_only", "kind": kind.rawValue, "id": id]
      )
      if let path = raw["bundleDir"] as? String, !path.isEmpty {
        exportedBundlePath.wrappedValue = path
        statusBanner.wrappedValue = (
          L10n.t("extensionsHub.action.blueprintExportedPath", "\(path)"), false
        )
      } else {
        exportedBundlePath.wrappedValue = nil
        statusBanner.wrappedValue = (L10n.t("extensionsHub.action.blueprintExportedTitle"), false)
      }
    } catch {
      exportedBundlePath.wrappedValue = nil
      statusBanner.wrappedValue = (
        L10n.t(
          "extensionsHub.action.exportBlueprintFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        ),
        true
      )
    }
  }

  func importBlueprint(
    mutatingKeys: Binding<Set<String>>,
    loading: Binding<Bool>,
    catalogReadFailed: Binding<Bool>,
    statusBanner: Binding<(text: String, isError: Bool)?>,
    exportedBundlePath: Binding<String?>
  ) async {
    let panel = NSOpenPanel()
    panel.canChooseFiles = false
    panel.canChooseDirectories = true
    panel.allowsMultipleSelection = false
    panel.prompt = L10n.t("extensionsHub.importBlueprint")
    guard panel.runModal() == .OK, let bundleURL = panel.url else { return }

    let key = "blueprint:import"
    mutatingKeys.wrappedValue.insert(key)
    defer { mutatingKeys.wrappedValue.remove(key) }
    exportedBundlePath.wrappedValue = nil

    do {
      _ = try await ForgeBridge.request(
        "ext_backup",
        ["action": "import_backup", "bundleDir": bundleURL.path]
      )
      await loadCatalog(loading: loading, catalogReadFailed: catalogReadFailed, showSpinner: false)
      statusBanner.wrappedValue = (
        L10n.t("extensionsHub.action.blueprintImported", bundleURL.lastPathComponent), false
      )
    } catch {
      statusBanner.wrappedValue = (
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message, true
      )
    }
  }
}
