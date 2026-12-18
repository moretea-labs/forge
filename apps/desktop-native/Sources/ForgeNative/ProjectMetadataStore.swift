import AppKit
import Combine
import Foundation

struct ForgeWorkspaceGroup: Identifiable {
  let id: String
  let title: String
  let subtitle: String
  let parentPath: String
  let projects: [ForgeProject]
}

@MainActor
final class ForgeProjectMetadataStore: ObservableObject {
  static let shared = ForgeProjectMetadataStore()

  private let namesKey = "forge.v4.projectCustomNames"
  private let tagsKey = "forge.v4.projectCustomTags"

  @Published private var customNames: [String: String] = [:]
  @Published private var customTags: [String: [String]] = [:]

  private init() {
    if let saved = UserDefaults.standard.dictionary(forKey: namesKey) as? [String: String] {
      customNames = saved
    }
    if let savedTags = UserDefaults.standard.dictionary(forKey: tagsKey) as? [String: [String]] {
      customTags = savedTags
    }
  }

  func effectiveName(for project: ForgeProject) -> String {
    if let custom = customNames[project.repoId]?.trimmingCharacters(in: .whitespacesAndNewlines),
      !custom.isEmpty
    {
      return custom
    }
    return project.displayName
  }

  func setCustomName(_ name: String?, for repoId: String) {
    let trimmed = name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if trimmed.isEmpty {
      customNames.removeValue(forKey: repoId)
    } else {
      customNames[repoId] = trimmed
    }
    UserDefaults.standard.set(customNames, forKey: namesKey)
  }

  func effectiveTags(for project: ForgeProject) -> [String] {
    customTags[project.repoId] ?? project.tags ?? []
  }

  func setTags(_ tags: [String], for repoId: String) {
    let clean = tags.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter {
      !$0.isEmpty
    }
    if clean.isEmpty {
      customTags.removeValue(forKey: repoId)
    } else {
      customTags[repoId] = clean
    }
    UserDefaults.standard.set(customTags, forKey: tagsKey)
  }

  func matchesQuery(_ project: ForgeProject, query: String) -> Bool {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return true }
    return effectiveName(for: project).localizedCaseInsensitiveContains(q)
      || project.displayName.localizedCaseInsensitiveContains(q)
      || (project.localRoot?.localizedCaseInsensitiveContains(q) ?? false)
      || (project.remoteUrl?.localizedCaseInsensitiveContains(q) ?? false)
      || effectiveTags(for: project).contains(where: { $0.localizedCaseInsensitiveContains(q) })
  }

  func groupedByParentFolder(_ projects: [ForgeProject]) -> [ForgeWorkspaceGroup] {
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    var buckets:
      [String: (title: String, subtitle: String, parentPath: String, items: [ForgeProject])] = [:]

    for proj in projects {
      let rawRoot = proj.localRoot?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      if rawRoot.isEmpty {
        let key = "__other__"
        var entry = buckets[key] ?? (title: L10n.t("project.metadata.otherLocation"), subtitle: L10n.t("project.metadata.noLocalDirectory"), parentPath: "", items: [])
        entry.items.append(proj)
        buckets[key] = entry
      } else {
        let parentURL = URL(fileURLWithPath: rawRoot).deletingLastPathComponent()
        let parentPath = parentURL.path
        let abbreviated =
          (parentPath == home || parentPath.hasPrefix(home + "/"))
          ? "~" + String(parentPath.dropFirst(home.count))
          : parentPath
        let title = parentURL.lastPathComponent.isEmpty ? parentPath : parentURL.lastPathComponent
        var entry =
          buckets[parentPath] ?? (
            title: title, subtitle: abbreviated, parentPath: parentPath, items: []
          )
        entry.items.append(proj)
        buckets[parentPath] = entry
      }
    }

    return buckets.map { key, value in
      let sortedItems = value.items.sorted {
        effectiveName(for: $0).localizedCaseInsensitiveCompare(effectiveName(for: $1))
          == .orderedAscending
      }
      return ForgeWorkspaceGroup(
        id: key,
        title: value.title,
        subtitle: value.subtitle,
        parentPath: value.parentPath,
        projects: sortedItems
      )
    }
    .sorted { lhs, rhs in
      if lhs.id == "__other__" { return false }
      if rhs.id == "__other__" { return true }
      if lhs.projects.count != rhs.projects.count {
        return lhs.projects.count > rhs.projects.count
      }
      return lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
    }
  }

  static func copyPath(_ path: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(path, forType: .string)
  }

  static func revealInFinder(_ path: String) {
    NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
  }

  static func openInTerminal(_ path: String) {
    let url = URL(fileURLWithPath: path)
    if let terminalURL = NSWorkspace.shared.urlForApplication(
      withBundleIdentifier: "com.apple.Terminal")
    {
      NSWorkspace.shared.open(
        [url], withApplicationAt: terminalURL, configuration: NSWorkspace.OpenConfiguration())
    }
  }
}
