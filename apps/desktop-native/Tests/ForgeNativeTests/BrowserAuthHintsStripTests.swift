import ForgeBrowserHost
import XCTest

@testable import ForgeNative

final class BrowserAuthHintsStripTests: XCTestCase {
  func testVaultUnlockedGrantPresentationSurfacesActionGuidanceAndAccount() {
    let hints = ForgeBrowserAuthHints(
      detectedAuthPage: true,
      origin: "https://login.example.com",
      browserProvider: "forge-client-webview",
      localVaultAttached: true,
      localVaultUnlocked: true,
      matchingGrants: [
        ForgeBrowserAuthHintGrant(
          provider: "forge_local_vault",
          accountBound: true,
          account: "alice@example.com",
          expiresAt: "2026-12-31T00:00:00.000Z"
        )
      ],
      recommendedAction: "autofill_forge_vault_password",
      requiresHumanSubmitConfirmation: true,
      handoffRecommended: false,
      guidance: "An active Forge local vault grant is ready and unlocked."
    )

    let model = BrowserAuthHintsPresentation(hints: hints)
    XCTAssertEqual(model.iconSystemName, "lock.open.fill")
    XCTAssertEqual(model.statusLabel, "1 saved · vault unlocked")
    XCTAssertEqual(model.recommendedActionLabel, "Vault autofill ready")
    XCTAssertFalse(model.shouldHighlightAction)
    XCTAssertFalse(model.showHandoffAction)
    XCTAssertEqual(model.grantSummaries, ["Forge Vault · alice@example.com"])
    XCTAssertEqual(model.guidanceText, "An active Forge local vault grant is ready and unlocked.")
    XCTAssertTrue(model.hasDetails)
  }

  func testBrowserPasswordManagerGrantDoesNotMisreportVaultState() {
    let hints = ForgeBrowserAuthHints(
      detectedAuthPage: true,
      origin: "https://id.example.com",
      browserProvider: "forge-client-webview",
      localVaultAttached: false,
      localVaultUnlocked: false,
      matchingGrants: [
        ForgeBrowserAuthHintGrant(
          provider: "browser_password_manager",
          accountBound: false,
          account: nil,
          expiresAt: "2026-12-31T00:00:00.000Z"
        )
      ],
      recommendedAction: "autofill_saved_password",
      requiresHumanSubmitConfirmation: true,
      handoffRecommended: false,
      guidance: "Call autofill_saved_password with the exact origin."
    )

    let model = BrowserAuthHintsPresentation(hints: hints)
    XCTAssertEqual(model.iconSystemName, "key.fill")
    XCTAssertEqual(model.statusLabel, "1 saved · browser password")
    XCTAssertEqual(model.recommendedActionLabel, "Saved password autofill")
    XCTAssertEqual(model.grantSummaries, ["Browser Password"])
    XCTAssertFalse(model.shouldHighlightAction)
    XCTAssertFalse(model.showHandoffAction)
  }

  func testLockedVaultAndHandoffHighlightRecommendedAction() {
    let lockedHints = ForgeBrowserAuthHints(
      detectedAuthPage: true,
      origin: "https://accounts.example.com",
      browserProvider: "forge-client-webview",
      localVaultAttached: false,
      localVaultUnlocked: false,
      matchingGrants: [
        ForgeBrowserAuthHintGrant(
          provider: "forge_local_vault",
          accountBound: true,
          account: "ops@example.com",
          expiresAt: "2026-12-31T00:00:00.000Z"
        )
      ],
      recommendedAction: "unlock_local_vault_or_use_saved_password",
      requiresHumanSubmitConfirmation: true,
      handoffRecommended: true,
      guidance: "Unlock the local vault on this Mac, or call request_human_handoff."
    )

    let lockedModel = BrowserAuthHintsPresentation(hints: lockedHints)
    XCTAssertEqual(lockedModel.iconSystemName, "lock.shield")
    XCTAssertEqual(lockedModel.statusLabel, "1 saved · vault locked")
    XCTAssertEqual(lockedModel.recommendedActionLabel, "Unlock vault or use saved")
    XCTAssertTrue(lockedModel.shouldHighlightAction)
    XCTAssertTrue(lockedModel.showHandoffAction)
    XCTAssertEqual(
      lockedModel.handoffReason,
      "Unlock the local vault on this Mac, or call request_human_handoff."
    )

    let handoffHints = ForgeBrowserAuthHints(
      detectedAuthPage: true,
      origin: "https://sso.example.com",
      browserProvider: "forge-client-webview",
      localVaultAttached: false,
      localVaultUnlocked: false,
      matchingGrants: [],
      recommendedAction: "request_human_handoff",
      requiresHumanSubmitConfirmation: true,
      handoffRecommended: true,
      guidance: "   "
    )

    let handoffModel = BrowserAuthHintsPresentation(hints: handoffHints)
    XCTAssertEqual(handoffModel.iconSystemName, "person.badge.key.fill")
    XCTAssertEqual(handoffModel.statusLabel, "Auth page detected · manual login")
    XCTAssertEqual(handoffModel.recommendedActionLabel, "Manual sign-in handoff")
    XCTAssertTrue(handoffModel.shouldHighlightAction)
    XCTAssertTrue(handoffModel.showHandoffAction)
    XCTAssertEqual(handoffModel.handoffReason, "Manual sign-in required on sso.example.com.")
    XCTAssertNil(handoffModel.guidanceText)
    XCTAssertFalse(handoffModel.hasDetails)
  }

  func testOriginStringNormalizesDefaultPortsAndRejectsNonHttpSchemes() {
    XCTAssertEqual(
      ForgeBrowserAuthHints.originString(for: "https://login.example.com:443/signin"),
      "https://login.example.com"
    )
    XCTAssertEqual(
      ForgeBrowserAuthHints.originString(for: "http://localhost:80/callback"),
      "http://localhost"
    )
    XCTAssertEqual(
      ForgeBrowserAuthHints.originString(for: "https://login.example.com:8443/signin"),
      "https://login.example.com:8443"
    )
    XCTAssertEqual(
      ForgeBrowserAuthHints.originString(for: "http://localhost:3000/auth"),
      "http://localhost:3000"
    )
    XCTAssertNil(ForgeBrowserAuthHints.originString(for: "about:blank"))
    XCTAssertNil(ForgeBrowserAuthHints.originString(for: "file:///tmp/page.html"))
    XCTAssertNil(ForgeBrowserAuthHints.originString(for: "data:text/html,hi"))

    let parsed = ForgeBrowserAuthHints.from(dictionary: [
      "origin": "https://login.example.com:443/signin",
      "browserProvider": "forge-client-webview",
      "recommendedAction": "request_human_handoff",
      "detectedAuthPage": true,
    ])
    XCTAssertEqual(parsed?.origin, "https://login.example.com")
  }
}
