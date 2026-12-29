import Foundation
import XCTest

@testable import ForgeNative

final class QuickPromptAndCodexSelectionTests: XCTestCase {
  func testQuickPromptStartsProjectlessThreadWhenCheckoutUnavailable() {
    let staleRepoThread = ChatThread(
      botId: ForgeBotProfile.defaultId,
      repoId: "repo-forge",
      checkoutId: "chk-1",
      projectId: "proj-forge",
      provider: "codex_chatgpt",
      model: "codex-chatgpt"
    )
    XCTAssertTrue(
      NativeWorkspace.shouldStartProjectlessThreadForQuickPrompt(
        thread: staleRepoThread,
        checkoutIsAvailable: false,
        repoId: "repo-forge",
        checkoutId: "chk-1",
        projectId: "proj-forge"
      )
    )
  }

  func testQuickPromptKeepsThreadWhenCheckoutAvailableAndContextMatches() {
    let healthyRepoThread = ChatThread(
      botId: ForgeBotProfile.defaultId,
      repoId: "repo-forge",
      checkoutId: "chk-1",
      projectId: "proj-forge",
      provider: "codex_chatgpt",
      model: "codex-chatgpt"
    )
    XCTAssertFalse(
      NativeWorkspace.shouldStartProjectlessThreadForQuickPrompt(
        thread: healthyRepoThread,
        checkoutIsAvailable: true,
        repoId: "repo-forge",
        checkoutId: "chk-1",
        projectId: "proj-forge"
      )
    )
  }

  func testQuickPromptKeepsProjectlessThreadAndDetachesReadOnlyThread() {
    let projectlessThread = ChatThread(
      botId: ForgeBotProfile.defaultId,
      repoId: nil,
      checkoutId: nil,
      projectId: nil,
      provider: "codex_chatgpt",
      model: "codex-chatgpt"
    )
    XCTAssertFalse(
      NativeWorkspace.shouldStartProjectlessThreadForQuickPrompt(
        thread: projectlessThread,
        checkoutIsAvailable: false,
        repoId: nil,
        checkoutId: nil,
        projectId: nil
      )
    )

    let readOnlyThread = ChatThread(
      botId: ForgeBotProfile.defaultId,
      repoId: nil,
      checkoutId: nil,
      projectId: nil,
      readOnly: true,
      provider: "codex_chatgpt",
      model: "codex-chatgpt"
    )
    XCTAssertTrue(
      NativeWorkspace.shouldStartProjectlessThreadForQuickPrompt(
        thread: readOnlyThread,
        checkoutIsAvailable: false,
        repoId: nil,
        checkoutId: nil,
        projectId: nil
      )
    )
  }

  func testQuickPromptStartsProjectlessThreadWhenNoThreadSelected() {
    XCTAssertTrue(
      NativeWorkspace.shouldStartProjectlessThreadForQuickPrompt(
        thread: nil,
        checkoutIsAvailable: false,
        repoId: nil,
        checkoutId: nil,
        projectId: nil
      )
    )
  }

  @MainActor
  func testCodexDefaultProviderCountsAsConfiguredBeforeProbeCompletes() {
    let tempStore = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-codex-default-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: tempStore) }
    let workspace = NativeWorkspace(store: tempStore)
    workspace.codexChatgptStatus = nil
    workspace.localApiSettings = LocalApiSettingsDetail(
      schemaVersion: 2,
      defaultProvider: "codex_chatgpt",
      profiles: []
    )
    XCTAssertTrue(workspace.hasConfiguredModelProvider)
    XCTAssertFalse(workspace.selectedProviderReady)
  }
}
