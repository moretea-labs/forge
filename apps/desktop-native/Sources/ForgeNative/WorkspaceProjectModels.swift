import Foundation

struct ZenGitHubBoardItem: Decodable, Identifiable {
  let id: String
  let title: String
  let status: String
  let number: Int?
  let url: String?
  let isDraft: Bool
}

struct ForgeProject: Identifiable, Decodable {
  let repoId: String
  let displayName: String
  let localRoot: String?
  let checkoutId: String?
  let remoteUrl: String?
  let defaultBranch: String?
  var workspaceId: String? = nil
  var aliases: [String]? = nil
  var tags: [String]? = nil
  var repositoryType: String? = nil
  var id: String { repoId }
  var isGitRepository: Bool { repositoryType != "directory" }
  var abbreviatedPath: String {
    guard let localRoot, !localRoot.isEmpty else { return "" }
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    if localRoot == home { return "~" }
    if localRoot.hasPrefix(home + "/") {
      return "~" + localRoot.dropFirst(home.count)
    }
    return localRoot
  }
  var label: String {
    guard let remoteUrl, remoteUrl.contains("github.com") else { return displayName }
    return remoteUrl.replacingOccurrences(of: ".git", with: "").split(separator: "/").suffix(2)
      .joined(separator: "/")
  }
}

struct ForgeSemanticProjectPlacement: Decodable, Equatable {
  let repositoryId: String
}

struct ForgeSemanticProject: Identifiable, Decodable, Equatable {
  let projectId: String
  let workspaceId: String?
  let displayName: String
  let status: String
  let revision: Int
  let placements: [ForgeSemanticProjectPlacement]?
  let requirementCount: Int?
  var rootRequirementId: String? = nil
  var defaultRequirementPriority: String? = nil
  var id: String { projectId }
  var repositoryIds: [String] { placements?.map(\.repositoryId) ?? [] }
}

struct ForgeProjectRequirementSummary: Decodable, Identifiable, Equatable {
  let requirementId: String
  let revision: Int
  let projectId: String
  let repoId: String?
  let parentRequirementId: String?
  let rootRequirementId: String?
  let title: String
  let status: String
  let priority: String?
  var origin: String? = nil
  var triageStage: String? = nil
  var journeyTag: String? = nil
  var verificationState: String? = nil
  var deferredUntil: String? = nil
  var deferReason: String? = nil
  let assignee: String?
  let progressSummary: String
  let remainingWorkCount: Int
  let acceptedEvidenceCount: Int
  let dependencyCount: Int
  let linkedPlanCount: Int
  let blockingDependencyIds: [String]
  let updatedAt: String
  var id: String { requirementId }
}

struct ForgeProjectRevisionRecord: Decodable, Identifiable, Equatable {
  let revision: Int
  let recordedAt: String
  let action: String
  var id: Int { revision }
}

struct ForgeProjectTaskTreeRow: Identifiable, Equatable {
  let task: ForgeProjectRequirementSummary
  let depth: Int
  let parentUnavailable: Bool
  var id: String { task.id }
}

struct ForgeSemanticProjectDetail: Decodable, Equatable {
  let project: ForgeSemanticProject
  let requirementCount: Int
  let taskStatusCounts: [String: Int]
  let taskPriorityCounts: [String: Int]
  let blockedTaskCount: Int
  let requirements: [ForgeProjectRequirementSummary]
  let limit: Int
  let offset: Int
  let hasMore: Bool
  let requirementsTruncated: Bool
  let revisionHistory: [ForgeProjectRevisionRecord]

  var nextRequirementOffset: Int { max(0, offset) + max(0, limit) }

  /// Rebuild from all loaded pages of the canonical task projection. A parent
  /// arriving on a later page automatically reparents its already loaded child.
  var taskTreeRows: [ForgeProjectTaskTreeRow] {
    let ids = Set(requirements.map(\.id))
    var children: [String: [ForgeProjectRequirementSummary]] = [:]
    var roots: [ForgeProjectRequirementSummary] = []
    for task in requirements {
      if let parent = task.parentRequirementId, ids.contains(parent) {
        children[parent, default: []].append(task)
      } else {
        roots.append(task)
      }
    }
    var rows: [ForgeProjectTaskTreeRow] = []
    var visited = Set<String>()
    func appendTree(_ root: ForgeProjectRequirementSummary, parentUnavailable: Bool) {
      var stack: [(ForgeProjectRequirementSummary, Int)] = [(root, 0)]
      while let (task, depth) = stack.popLast() {
        guard visited.insert(task.id).inserted else { continue }
        rows.append(
          ForgeProjectTaskTreeRow(
            task: task, depth: depth, parentUnavailable: depth == 0 && parentUnavailable
          ))
        for child in (children[task.id] ?? []).reversed() {
          stack.append((child, depth + 1))
        }
      }
    }
    for root in roots {
      appendTree(root, parentUnavailable: root.parentRequirementId != nil)
    }
    // A corrupt cycle must not hide tasks or cause infinite recursion.
    for task in requirements where !visited.contains(task.id) {
      appendTree(task, parentUnavailable: true)
    }
    return rows
  }

  func appending(_ page: ForgeSemanticProjectDetail) -> ForgeSemanticProjectDetail {
    var seen = Set(requirements.map(\.requirementId))
    let newRows = page.requirements.filter { seen.insert($0.requirementId).inserted }
    return ForgeSemanticProjectDetail(
      project: page.project,
      requirementCount: page.requirementCount,
      taskStatusCounts: page.taskStatusCounts,
      taskPriorityCounts: page.taskPriorityCounts,
      blockedTaskCount: page.blockedTaskCount,
      requirements: requirements + newRows,
      limit: page.limit,
      offset: page.offset,
      hasMore: page.hasMore,
      requirementsTruncated: page.requirementsTruncated,
      revisionHistory: page.revisionHistory
    )
  }
}
