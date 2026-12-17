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
        statusBanner = ("已\(enabled ? "启用" : "停用")「\(entry.title)」", false)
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
      statusBanner = ("状态切换失败：\(error.localizedDescription)", true)
    }
  }

  func rollbackExtension(_ entry: ForgeExtensionRegistryEntry, targetVersion: Int) async {
    loading = true
    defer { loading = false }
    let action = entry.kind == .subsystem ? "rollback_subsystem" : "rollback_component"
    let kindLabel = entry.kind == .subsystem ? "子系统" : "组件"
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        ["action": action, "id": entry.id, "targetVersion": targetVersion]
      )
      statusBanner = ("已将\(kindLabel) \(entry.id) 回退至 v\(targetVersion)", false)
      await loadCatalog()
    } catch {
      statusBanner = ("版本回退失败：\(error.localizedDescription)", true)
    }
  }

  func uninstallExtension(_ entry: ForgeExtensionRegistryEntry) async {
    loading = true
    defer { loading = false }
    let kindLabel = entry.kind == .subsystem ? "子系统" : "组件"
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "uninstall_extension",
          "kind": entry.kind.rawValue,
          "id": entry.id,
        ]
      )
      statusBanner = ("已卸载\(kindLabel)：\(entry.title)", false)
      await loadCatalog()
    } catch {
      statusBanner = ("卸载失败：\(error.localizedDescription)", true)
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
      statusBanner = ("已撤销子系统 \(id) 权限：\(capability)", false)
      await loadCatalog()
    } catch {
      statusBanner = ("撤销权限失败：\(error.localizedDescription)", true)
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
        statusBanner = ("已导出单品蓝图（不含隐私数据）：\(path)", false)
      } else {
        statusBanner = ("单品蓝图导出完成", false)
      }
    } catch {
      statusBanner = ("导出蓝图失败：\(error.localizedDescription)", true)
    }
  }
}
