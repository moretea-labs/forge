import XCTest

@testable import ForgeNative

final class ColdStartReadinessTests: XCTestCase {
  func testNewUserColdStartShowsUnifiedChecklist() {
    let snap = UnifiedColdStartReadinessSnapshot.resolve(
      selectedProvider: "api",
      codexSignedIn: nil,
      codexChecking: false,
      providerReady: false,
      workspaceName: nil,
      hasBoundWorkspace: false,
      hasRegisteredProjects: false,
      accessibilityGranted: false,
      screenRecordingGranted: false
    )
    XCTAssertEqual(snap.providerState, .apiNotConfigured)
    XCTAssertFalse(snap.workspaceReady)
    XCTAssertFalse(snap.permissionsReady)
    XCTAssertEqual(snap.missingPermissionCount, 2)
    XCTAssertEqual(snap.completedPillarCount, 0)
    XCTAssertTrue(snap.shouldShowCard)
  }

  func testCodexSignedOutDoesNotReportReady() {
    let checking = UnifiedColdStartReadinessSnapshot.resolve(
      selectedProvider: "codex_chatgpt",
      codexSignedIn: nil,
      codexChecking: true,
      providerReady: false,
      workspaceName: nil,
      hasBoundWorkspace: false,
      hasRegisteredProjects: false,
      accessibilityGranted: true,
      screenRecordingGranted: true
    )
    XCTAssertEqual(checking.providerState, .codexChecking)
    XCTAssertTrue(checking.shouldShowCard)

    let signedOut = UnifiedColdStartReadinessSnapshot.resolve(
      selectedProvider: "codex_chatgpt",
      codexSignedIn: false,
      codexChecking: false,
      providerReady: false,
      workspaceName: "Forge",
      hasBoundWorkspace: true,
      hasRegisteredProjects: true,
      accessibilityGranted: true,
      screenRecordingGranted: false
    )
    XCTAssertEqual(signedOut.providerState, .codexSignedOut)
    XCTAssertTrue(signedOut.workspaceReady)
    XCTAssertEqual(signedOut.missingPermissionCount, 1)
    XCTAssertEqual(signedOut.completedPillarCount, 1)
    XCTAssertTrue(signedOut.shouldShowCard)
  }

  func testReadyApiProfileAutoCollapsesCardSilently() {
    let snap = UnifiedColdStartReadinessSnapshot.resolve(
      selectedProvider: "api:openai",
      codexSignedIn: nil,
      codexChecking: false,
      providerReady: true,
      workspaceName: "Forge",
      hasBoundWorkspace: true,
      hasRegisteredProjects: true,
      accessibilityGranted: true,
      screenRecordingGranted: true
    )
    XCTAssertEqual(snap.providerState, .ready)
    XCTAssertEqual(snap.completedPillarCount, 3)
    XCTAssertFalse(snap.shouldShowCard)
  }

  @MainActor
  func testWorkspaceSelectedProviderReadyReflectsCodexLoginState() {
    let tempStore = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-codex-ready-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: tempStore) }
    let workspace = NativeWorkspace(store: tempStore)
    workspace.localApiSettings = LocalApiSettingsDetail(
      schemaVersion: 2,
      defaultProvider: "codex_chatgpt",
      profiles: []
    )
    workspace.codexChatgptStatus = nil
    XCTAssertFalse(workspace.selectedProviderReady)

    workspace.codexChatgptStatus = CodexChatgptStatus(
      installed: true,
      signedIn: false,
      accountType: nil,
      email: nil,
      planType: nil,
      executable: "/usr/local/bin/codex"
    )
    XCTAssertFalse(workspace.selectedProviderReady)

    workspace.codexChatgptStatus = CodexChatgptStatus(
      installed: true,
      signedIn: true,
      accountType: "chatgpt",
      email: "dev@example.com",
      planType: "pro",
      executable: "/usr/local/bin/codex"
    )
    XCTAssertTrue(workspace.selectedProviderReady)
  }
}
