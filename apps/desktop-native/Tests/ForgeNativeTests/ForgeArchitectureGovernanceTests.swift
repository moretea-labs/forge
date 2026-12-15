import XCTest

/// Automated Architecture & Performance Governance Gate for Forge Client (`apps/desktop-native`).
/// Companion to `ForgeDesignGovernanceTests` and enforced by `apps/desktop-native/ARCHITECTURE.md`.
///
/// Uses shrink-only ratchets for existing technical debt so:
/// 1. New code cannot introduce new architectural or performance regressions.
/// 2. Existing debt can only stay flat or shrink toward zero.
final class ForgeArchitectureGovernanceTests: XCTestCase {
  private var packageRoot: URL {
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
  }

  private var forgeNativeRoot: URL {
    packageRoot.appendingPathComponent("Sources/ForgeNative")
  }

  private var extensionHostRoot: URL {
    packageRoot.appendingPathComponent("Sources/ForgeExtensionHost")
  }

  private func swiftFiles(under root: URL) throws -> [URL] {
    let enumerator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil)
    var files: [URL] = []
    while let url = enumerator?.nextObject() as? URL {
      if url.pathExtension == "swift" {
        files.append(url)
      }
    }
    return files.sorted { $0.path < $1.path }
  }

  private func relativePath(_ url: URL) -> String {
    url.path.replacingOccurrences(
      of: packageRoot.appendingPathComponent("Sources/").path + "/", with: "")
  }

  private func strippedComments(_ text: String) -> String {
    text.components(separatedBy: .newlines)
      .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
      .joined(separator: "\n")
  }

  func testArchitectureAuthorityDocumentExists() {
    let archDoc = packageRoot.appendingPathComponent("ARCHITECTURE.md")
    XCTAssertTrue(
      FileManager.default.fileExists(atPath: archDoc.path),
      "apps/desktop-native/ARCHITECTURE.md must exist as the single architecture & performance authority."
    )
  }

  /// Rule 1a: Prevent further `@Published` bloat on monolithic `NativeWorkspace`.
  /// Baseline on 2026-12-13: 23 `@Published` properties (down from 107 via AgentStreamState + 13 domain stores).
  func testNativeWorkspacePublishedPropertyRatchet() throws {
    let file = forgeNativeRoot.appendingPathComponent("NativeWorkspace.swift")
    let code = strippedComments(try String(contentsOf: file, encoding: .utf8))
    let count = code.components(separatedBy: "@Published").count - 1
    XCTAssertLessThanOrEqual(
      count, 23,
      "Do not add new @Published properties to monolithic NativeWorkspace (found \(count), ratchet 23). Put new state in a domain store."
    )
    XCTAssertFalse(code.contains("@Published var streamedAnswer"))
    XCTAssertFalse(code.contains("@Published var streamedReasoning"))
    XCTAssertFalse(code.contains("@Published var liveActivity"))
  }

  /// Rule 1b: Prevent new UI files from subscribing directly to monolithic `NativeWorkspace`.
  /// Baseline on 2026-12-13: 32 files under Sources/ForgeNative/.
  func testNativeWorkspaceObserverSpreadRatchet() throws {
    var observingFiles: [String] = []
    for file in try swiftFiles(under: forgeNativeRoot) {
      let code = strippedComments(try String(contentsOf: file, encoding: .utf8))
      if code.contains("ObservedObject") && code.contains(": NativeWorkspace") {
        observingFiles.append(relativePath(file))
      }
    }
    XCTAssertLessThanOrEqual(
      observingFiles.count, 32,
      "Do not bind new views directly to monolithic NativeWorkspace (found \(observingFiles.count) files, ratchet 32)."
    )
  }

  /// Rule 2: Prevent eager `VStack` inside `ForgeScrollView` (use `LazyVStack` for lists/messages).
  func testNoNewEagerVStackInsideForgeScrollView() throws {
    for file in try swiftFiles(under: forgeNativeRoot) {
      let rel = relativePath(file)
      let lines = try String(contentsOf: file, encoding: .utf8).components(separatedBy: .newlines)
      for idx in 0..<lines.count {
        if lines[idx].contains("ForgeScrollView") {
          let windowEnd = min(lines.count, idx + 6)
          let snippet = lines[idx..<windowEnd].joined(separator: "\n")
          if snippet.contains("VStack(") && !snippet.contains("LazyVStack(") {
            // Allow small non-looping settings/form sections that do not use ForEach directly inside the VStack
            let loopWindowEnd = min(lines.count, idx + 15)
            let loopSnippet = lines[idx..<loopWindowEnd].joined(separator: "\n")
            if loopSnippet.contains("ForEach(") {
              XCTFail(
                "Use LazyVStack inside ForgeScrollView for dynamic ForEach lists in \(rel):\(idx + 1)"
              )
            }
          }
        }
      }
    }
  }

  /// Rule 3: Single IPC subprocess boundary (`Process()` only in `ForgeBridge.swift`).
  func testProcessSpawningIsolatedToForgeBridge() throws {
    let allSources = try swiftFiles(under: forgeNativeRoot) + swiftFiles(under: extensionHostRoot)
    for file in allSources {
      let rel = relativePath(file)
      if rel == "ForgeNative/ForgeBridge.swift" { continue }
      let code = strippedComments(try String(contentsOf: file, encoding: .utf8))
      XCTAssertFalse(
        code.contains("Process()"),
        "Spawning Process() outside ForgeBridge.swift is forbidden (\(rel)). Route through ForgeBridge."
      )
    }
  }

  /// Rule 4: Main-thread synchronous JSONEncoder disk writes ratchet.
  /// Baseline allowlist on 2026-12-13: `ForgeNative/ThreadStorageEngine.swift` (indexed dirty-only persistence).
  func testNoNewMainThreadSyncDiskPersistence() throws {
    let allowlist: Set<String> = [
      "ForgeNative/ThreadStorageEngine.swift"
    ]
    for file in try swiftFiles(under: forgeNativeRoot) {
      let rel = relativePath(file)
      if allowlist.contains(rel) { continue }
      let code = strippedComments(try String(contentsOf: file, encoding: .utf8))
      XCTAssertFalse(
        code.contains("JSONEncoder().encode(") && code.contains(".write(to:"),
        "Move synchronous JSONEncoder().encode(...).write(to:) off @MainActor into a background actor in \(rel)."
      )
    }
  }

  /// Rule 5: File-size & god-object budget.
  /// Any new file must be <= 500 lines; existing large files are capped by a shrink-only ratchet.
  func testFileLineCountBudgets() throws {
    let legacyRatchets: [String: Int] = [
      "ForgeNative/DesignSystem/ForgeIcon.swift": 1030,
      "ForgeNative/DesignSystem/ForgeSurfacePrimitives.swift": 805,
      "ForgeNative/UI/ForgeShellView.swift": 745,
      "ForgeNative/UI/BotChatView.swift": 755,
      "ForgeNative/UI/ActivityWorkspaceView.swift": 755,
      "ForgeNative/NativeWorkspace+SemanticRecords.swift": 680,
      "ForgeNative/NativeWorkspace+InboxAndRefresh.swift": 680,
      "ForgeNative/UI/ExtensionsHubSection.swift": 670,
      "ForgeNative/NativeWorkspace+AgentProfilesAndPlugins.swift": 660,
      "ForgeNative/NativeWorkspace.swift": 710,
      "ForgeNative/NativeWorkspace+Execution.swift": 650,
      "ForgeNative/NativeWorkspace+ThreadManagement.swift": 575,
      "ForgeNative/UI/BotComposerPanel.swift": 655,
      "ForgeNative/UI/AgentSessionView.swift": 655,
      "ForgeNative/UI/BotInspectorPanel.swift": 640,
      "ForgeNative/UI/LibraryWorkspaceViews.swift": 600,
      "ForgeNative/DesignSystem/ForgeTheme.swift": 600,
      "ForgeNative/WorkspaceModels.swift": 580,
      "ForgeNative/NativeWorkspace+Autopilot.swift": 570,
      "ForgeExtensionHost/ForgeContentParser.swift": 535,
      "ForgeNative/WorkflowGovernanceModels.swift": 525,
      "ForgeNative/RuntimeAndExtensionModels.swift": 545,
    ]
    let defaultCap = 500
    let allSources = try swiftFiles(under: forgeNativeRoot) + swiftFiles(under: extensionHostRoot)
    for file in allSources {
      let rel = relativePath(file)
      let lineCount = try String(contentsOf: file, encoding: .utf8).components(
        separatedBy: .newlines
      ).count
      let cap = legacyRatchets[rel] ?? defaultCap
      XCTAssertLessThanOrEqual(
        lineCount, cap,
        "File \(rel) has \(lineCount) lines (budget \(cap)). Split responsibilities into smaller modules."
      )
    }
  }

  /// Rule 6: Conversation storage must remain indexed & lazily loaded.
  func testThreadStorageUsesIndexedLazyArchitecture() throws {
    let storageEngine = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("ThreadStorageEngine.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(storageEngine.contains("struct ThreadIndexEntry"))
    XCTAssertTrue(storageEngine.contains("struct ThreadStorageIndex"))
    XCTAssertTrue(storageEngine.contains("ThreadPersistenceActor"))

    let threadMgmt = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("NativeWorkspace+ThreadManagement.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(threadMgmt.contains("ensureThreadLoaded("))
    XCTAssertTrue(threadMgmt.contains("ThreadStorageEngine.persist("))
  }

  /// Rule 7: Markdown parsing inside ForgeContentRenderView must stay cached.
  func testMarkdownRenderingUsesCache() throws {
    let renderer = try String(
      contentsOf: extensionHostRoot.appendingPathComponent("ForgeContentRenderer.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(renderer.contains("NSCache<"))
    XCTAssertTrue(renderer.contains("ForgeContentParseCache.blocks("))
    XCTAssertTrue(renderer.contains("struct ForgeContentRenderView: View, Equatable"))
  }

  /// Rule 8: Projection caching, thread memory LRU eviction, and menu bar icon caching stay wired.
  func testProjectionCachingAndMemoryLRU() throws {
    let workspace = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("NativeWorkspace.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(workspace.contains("cachedPendingDecisionCards"))
    XCTAssertTrue(workspace.contains("cachedScopedActivityItems"))

    let threadMgmt = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("NativeWorkspace+ThreadManagement.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(threadMgmt.contains("maxLoadedThreadsInMemory"))

    let menuBar = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("UI/ForgeMenuBarController.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(menuBar.contains("statusImageCache"))
  }

  /// Rule 9: Composer typing is isolated from `@Published var threads` and ForgeBridge coalesces concurrent reads.
  func testComposerDraftIsolationAndBridgeCoalescing() throws {
    let streamState = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("AgentStreamState.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(streamState.contains("final class ForgeComposerState"))

    let workspace = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("NativeWorkspace.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(workspace.contains("let composerState = ForgeComposerState()"))
    XCTAssertTrue(workspace.contains("get { composerState.text }"))

    let composer = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("UI/BotComposerPanel.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(composer.contains("$composerState.text"))

    let spotlight = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("UI/BotSpotlightPanelController.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(spotlight.contains("$composerState.text"))

    let bridge = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("ForgeBridge.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(bridge.contains("actor ForgeBridgeReadCoalescer"))

    let domainStores = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("WorkspaceDomainStores.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(domainStores.contains("final class KnowledgeWorkspaceStore"))
    XCTAssertTrue(domainStores.contains("final class WorkflowGovernanceStore"))
    XCTAssertTrue(domainStores.contains("final class ExtensionsWorkspaceStore"))
    XCTAssertTrue(domainStores.contains("final class RuntimeConnectionStore"))
    XCTAssertTrue(domainStores.contains("final class SettingsWorkspaceStore"))
    XCTAssertTrue(domainStores.contains("final class ZenGitHubBoardStore"))
    XCTAssertTrue(domainStores.contains("final class AutomationWorkspaceStore"))
    XCTAssertTrue(domainStores.contains("final class GlobalActivityStore"))
    XCTAssertTrue(domainStores.contains("final class GitContextStore"))
    XCTAssertTrue(domainStores.contains("final class ZenAndRecordsStore"))
    XCTAssertTrue(domainStores.contains("final class ProjectCatalogStore"))
    XCTAssertTrue(domainStores.contains("final class UserRequestsStatusStore"))
    XCTAssertTrue(domainStores.contains("final class NavigationAndSearchStore"))
  }
}
