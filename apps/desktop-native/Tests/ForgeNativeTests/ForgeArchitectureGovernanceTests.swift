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
  /// Tightened from 23 -> 16 -> 15 -> 14 -> 13 -> 11 after migrating `page` and `conversationScrollRequest` into `NavigationAndSearchStore`.
  func testNativeWorkspacePublishedPropertyRatchet() throws {
    let file = forgeNativeRoot.appendingPathComponent("NativeWorkspace.swift")
    let code = strippedComments(try String(contentsOf: file, encoding: .utf8))
    let count = code.components(separatedBy: "@Published").count - 1
    XCTAssertLessThanOrEqual(
      count, 11,
      "Do not add new @Published properties to monolithic NativeWorkspace (found \(count), ratchet 11). Put new state in a domain store."
    )
    XCTAssertFalse(code.contains("@Published var streamedAnswer"))
    XCTAssertFalse(code.contains("@Published var streamedReasoning"))
    XCTAssertFalse(code.contains("@Published var liveActivity"))
  }

  /// Rule 1b: Prevent new UI files from subscribing directly to monolithic `NativeWorkspace`.
  /// Tightened from 34 -> 22 -> 17 -> 16 -> 15 -> 11 -> 10 -> 9 -> 8 -> 7 -> 6 -> 5 -> 4 -> 3 -> 2 -> 1 -> 0 exact `@ObservedObject ...: NativeWorkspace` files.
  func testNativeWorkspaceObserverSpreadRatchet() throws {
    let regexPattern =
      #"@ObservedObject\s+(?:private\s+|fileprivate\s+|internal\s+)?"#
      + #"var\s+\w+\s*:\s*NativeWorkspace\b"#
    let pattern = try NSRegularExpression(pattern: regexPattern)
    var observingFiles: [String] = []
    for file in try swiftFiles(under: forgeNativeRoot) {
      let code = strippedComments(try String(contentsOf: file, encoding: .utf8))
      let range = NSRange(code.startIndex..<code.endIndex, in: code)
      if pattern.firstMatch(in: code, options: [], range: range) != nil {
        observingFiles.append(relativePath(file))
      }
    }
    XCTAssertLessThanOrEqual(
      observingFiles.count, 0,
      "Do not bind new views directly to monolithic NativeWorkspace (found \(observingFiles.count) files, ratchet 0)."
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
      if rel == "ForgeNative/ForgeBridge.swift" || rel == "ForgeNative/ForgeBridgeTransport.swift" {
        continue
      }
      let code = strippedComments(try String(contentsOf: file, encoding: .utf8))
      XCTAssertFalse(
        code.contains("Process()"),
        "Spawning Process() outside ForgeBridge.swift is forbidden (\(rel)). Route through ForgeBridge."
      )
    }
  }

  /// Rule 4: Zero main-thread synchronous JSONEncoder disk writes.
  /// All `conversations.json` and `.threads/*.json` writes are serialized inside `actor ThreadPersistenceActor`.
  func testNoNewMainThreadSyncDiskPersistence() throws {
    for file in try swiftFiles(under: forgeNativeRoot) {
      let rel = relativePath(file)
      let code = strippedComments(try String(contentsOf: file, encoding: .utf8))
      if rel == "ForgeNative/ThreadStorageEngine.swift" {
        // Verify JSONEncoder disk writes exist ONLY inside `actor ThreadPersistenceActor`, never in `enum ThreadStorageEngine`.
        let parts = code.components(separatedBy: "enum ThreadStorageEngine")
        XCTAssertEqual(parts.count, 2)
        XCTAssertTrue(parts[0].contains("actor ThreadPersistenceActor"))
        XCTAssertFalse(
          parts[1].contains(".write(to:"),
          "ThreadStorageEngine must not perform synchronous disk writes outside ThreadPersistenceActor."
        )
        continue
      }
      XCTAssertFalse(
        code.contains("JSONEncoder().encode(") && code.contains(".write(to:"),
        "Move synchronous JSONEncoder().encode(...).write(to:) off @MainActor into a background actor in \(rel)."
      )
    }
  }

  /// Rule 4b (HL-03): BotLocalIntentRouter must only match explicit `/` slash commands;
  /// natural-language substring heuristics and length caps are forbidden.
  func testNoNaturalLanguageKeywordInterceptionInBotIntentRouter() throws {
    let file = forgeNativeRoot.appendingPathComponent("BotLocalIntentSystem.swift")
    let code = strippedComments(try String(contentsOf: file, encoding: .utf8))
    let routerSection = code.components(separatedBy: "struct BotInlineSystemItem").first ?? code
    XCTAssertFalse(
      routerSection.contains("trimmed.count <="),
      "HL-03: Do not use length thresholds to intercept natural language in BotLocalIntentRouter."
    )
    XCTAssertFalse(
      routerSection.contains("\"nl:"),
      "HL-03: Do not reintroduce natural-language substring rules in BotLocalIntentRouter; route natural language to the model."
    )
  }

  /// Rule 4c (HL-02): Shrink-only ratchet on global `busy` guards to prevent new single-slot bottlenecks
  /// while migrating toward `ExecutionSessionRegistry`.
  func testGlobalBusyGuardSpreadRatchet() throws {
    var count = 0
    for file in try swiftFiles(under: forgeNativeRoot) {
      let code = strippedComments(try String(contentsOf: file, encoding: .utf8))
      for line in code.components(separatedBy: .newlines) {
        if line.contains("guard !busy") || line.contains("if busy") {
          count += 1
        }
      }
    }
    XCTAssertLessThanOrEqual(
      count, 10,
      "HL-02: Do not add new global `busy` guards (found \(count), ratchet 10). Scope execution state by threadId/botId."
    )
  }

  /// Rule 5: File-size & god-object budget.
  /// Target is ~500 lines (soft guideline with a buffer up to 650 lines so files around 500 lines don't force churn).
  func testFileLineCountBudgets() throws {
    let legacyRatchets: [String: Int] = [
      "ForgeNative/ForgeClientSettingsRpcController.swift": 685,
      "ForgeNative/RuntimeBotControlStore.swift": 895,
      "ForgeNative/UI/BotInlineCardBodies.swift": 680,
      "ForgeNative/UI/BotInspectorPanel.swift": 1145,
      "ForgeNative/UI/BrowserWorkspaceView.swift": 745,
      "ForgeNative/WorkflowExecutionReceipt.swift": 696,
      "ForgeExtensionHost/ForgeContentRenderer.swift": 685,
    ]
    let softTarget = 500
    let hardCap = 650
    let allSources = try swiftFiles(under: forgeNativeRoot) + swiftFiles(under: extensionHostRoot)
    var softWarnings: [String] = []
    for file in allSources {
      let rel = relativePath(file)
      let lineCount = try String(contentsOf: file, encoding: .utf8).components(
        separatedBy: .newlines
      ).count
      let cap = legacyRatchets[rel] ?? hardCap
      if lineCount > softTarget && lineCount <= cap {
        softWarnings.append("\(rel): \(lineCount) lines (soft target ~\(softTarget), hard cap \(cap))")
      }
      XCTAssertLessThanOrEqual(
        lineCount, cap,
        "File \(rel) has \(lineCount) lines (hard cap \(cap), soft target ~\(softTarget)). Split responsibilities into smaller modules."
      )
    }
    if !softWarnings.isEmpty {
      print("[ArchitectureGovernance] Soft line-count warnings:\n" + softWarnings.joined(separator: "\n"))
    }
  }

  /// Rule 6: Conversation storage must remain indexed, lazily loaded, and serialized via ThreadPersistenceActor.
  func testThreadStorageUsesIndexedLazyArchitecture() throws {
    let storageEngine = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("ThreadStorageEngine.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(storageEngine.contains("struct ThreadIndexEntry"))
    XCTAssertTrue(storageEngine.contains("struct ThreadStorageIndex"))
    XCTAssertTrue(storageEngine.contains("struct ThreadPersistenceSnapshot"))
    XCTAssertTrue(storageEngine.contains("actor ThreadPersistenceActor"))

    let threadMgmt = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("NativeWorkspace+ThreadManagement.swift"),
      encoding: .utf8
    )
    let persistence = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("NativeWorkspace+Persistence.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(threadMgmt.contains("ensureThreadLoaded("))
    XCTAssertTrue(persistence.contains("ThreadPersistenceActor.shared.persistSnapshot("))
    XCTAssertFalse(threadMgmt.contains("ThreadStorageEngine.persist("))
    XCTAssertFalse(persistence.contains("ThreadStorageEngine.persist("))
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
      contentsOf: forgeNativeRoot.appendingPathComponent("UI/BotSpotlightView.swift"),
      encoding: .utf8
    )
    XCTAssertFalse(spotlight.contains("$composerState.text"))
    XCTAssertTrue(spotlight.contains("draftsByBotId"))

    let bridgeTransport = try String(
      contentsOf: forgeNativeRoot.appendingPathComponent("ForgeBridgeTransport.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(bridgeTransport.contains("actor ForgeBridgeReadCoalescer"))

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

  /// Rule 10 (P1-2): All window/shell routes must go through typed `ForgeWindowRouter` instead of `NotificationCenter`.
  func testWindowRoutingUsesTypedRouterWithoutNotificationCenter() throws {
    for file in try swiftFiles(under: forgeNativeRoot) {
      let rel = relativePath(file)
      let code = strippedComments(try String(contentsOf: file, encoding: .utf8))
      XCTAssertFalse(
        code.contains("Notification.Name(\"forge."),
        "P1-2: Do not add stringly-typed Notification.Name(\"forge.*\") in \(rel). Add a case to ForgeWindowRoute."
      )
      XCTAssertFalse(
        code.contains("NotificationCenter.default.post(name: .forge"),
        "P1-2: Use ForgeWindowRouter.shared instead of NotificationCenter.default.post in \(rel)."
      )
    }
  }

  /// Rule 11 (i18n): Shrink-only ratchet preventing new hardcoded Chinese UI string literals.
  /// All new UI copy must go through `L10n.t("...")` with paired `zh-Hans.lproj` / `en.lproj` entries.
  /// Baseline tightened from 2,599 -> 2,393 -> 16 (only bilingual `/browser` slash-command input aliases + 1 concurrent file).
  func testHardcodedChineseStringLiteralRatchet() throws {
    let browserHostRoot = packageRoot.appendingPathComponent("Sources/ForgeBrowserHost")
    let allSources =
      try swiftFiles(under: forgeNativeRoot)
      + swiftFiles(under: extensionHostRoot)
      + swiftFiles(under: browserHostRoot)
    let regex = try NSRegularExpression(pattern: #""[^"\n]*[\u4e00-\u9fff][^"\n]*""#)
    var totalCount = 0
    for file in allSources {
      let rel = relativePath(file)
      if rel == "ForgeLocalization/ForgeL10n.swift" {
        continue
      }
      let code = strippedComments(try String(contentsOf: file, encoding: .utf8))
      let nsCode = code as NSString
      totalCount += regex.numberOfMatches(
        in: code,
        options: [],
        range: NSRange(location: 0, length: nsCode.length)
      )
    }
    XCTAssertLessThanOrEqual(
      totalCount, 16,
      "i18n ratchet violated: found \(totalCount) hardcoded Chinese string literals (cap 16). Add keys to zh-Hans.lproj / en.lproj and use L10n.t(\"...\")."
    )
  }
}
