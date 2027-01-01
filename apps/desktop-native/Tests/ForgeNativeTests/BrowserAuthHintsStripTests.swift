import ForgeBrowserHost
import ForgeLocalization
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
    XCTAssertEqual(model.statusLabel, L10n.t("browser.authHints.status.savedVaultUnlocked", "1"))
    XCTAssertEqual(model.recommendedActionLabel, L10n.t("browser.authHints.action.vaultAutofillReady"))
    XCTAssertEqual(model.credentialsAction, .manageCredentials)
    XCTAssertFalse(model.shouldHighlightAction)
    XCTAssertFalse(model.showHandoffAction)
    XCTAssertEqual(model.grantSummaries, ["\(L10n.t("browser.authHints.provider.forgeVault")) · alice@example.com"])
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
    XCTAssertEqual(model.statusLabel, L10n.t("browser.authHints.status.savedBrowserPassword", "1"))
    XCTAssertEqual(model.recommendedActionLabel, L10n.t("browser.authHints.action.savedPasswordAutofill"))
    XCTAssertEqual(model.credentialsAction, .manageCredentials)
    XCTAssertEqual(model.grantSummaries, [L10n.t("browser.authHints.provider.browserPassword")])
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
    XCTAssertEqual(lockedModel.statusLabel, L10n.t("browser.authHints.status.savedVaultLocked", "1"))
    XCTAssertEqual(lockedModel.recommendedActionLabel, L10n.t("browser.authHints.action.unlockVaultOrUseSaved"))
    XCTAssertEqual(lockedModel.credentialsAction, .unlockVault)
    XCTAssertTrue(lockedModel.shouldHighlightAction)
    XCTAssertTrue(lockedModel.showHandoffAction)
    XCTAssertEqual(
      lockedModel.handoffReason,
      L10n.t("browser.authHints.defaultHandoffReason", "accounts.example.com")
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
    XCTAssertEqual(handoffModel.statusLabel, L10n.t("browser.authHints.status.manualLogin"))
    XCTAssertEqual(handoffModel.recommendedActionLabel, L10n.t("browser.authHints.action.manualHandoff"))
    XCTAssertNil(handoffModel.credentialsAction)
    XCTAssertTrue(handoffModel.shouldHighlightAction)
    XCTAssertTrue(handoffModel.showHandoffAction)
    XCTAssertEqual(
      handoffModel.handoffReason,
      L10n.t("browser.authHints.defaultHandoffReason", "sso.example.com")
    )
    XCTAssertNil(handoffModel.guidanceText)
    XCTAssertFalse(handoffModel.hasDetails)
  }

  func testEnrollOrAuthorizeCredentialHighlightsActionAndOpensCredentials() {
    let hints = ForgeBrowserAuthHints(
      detectedAuthPage: true,
      origin: "https://login.example.com",
      browserProvider: "forge-client-webview",
      localVaultAttached: true,
      localVaultUnlocked: true,
      matchingGrants: [],
      recommendedAction: "enroll_or_authorize_credential",
      requiresHumanSubmitConfirmation: true,
      handoffRecommended: false,
      guidance: "Authorize a credential for this origin."
    )

    let model = BrowserAuthHintsPresentation(hints: hints)
    XCTAssertEqual(model.credentialsAction, .authorizeCredential)
    XCTAssertEqual(model.credentialsAction?.label, L10n.t("browser.authHints.cta.authorizeCredential"))
    XCTAssertEqual(model.credentialsAction?.iconSystemName, "key.fill")
    XCTAssertTrue(model.shouldHighlightAction)
    XCTAssertFalse(model.showHandoffAction)
  }

  func testStripVisibleDuringAwaitingHandoffAndRespectsLocalDismissal() {
    let hints = ForgeBrowserAuthHints(
      detectedAuthPage: true,
      origin: "https://sso.example.com",
      browserProvider: "forge-client-webview",
      localVaultAttached: false,
      localVaultUnlocked: false,
      matchingGrants: [],
      recommendedAction: "request_human_handoff",
      requiresHumanSubmitConfirmation: true,
      handoffRecommended: true,
      guidance: ""
    )

    XCTAssertTrue(BrowserAuthHintsPresentation.shouldDisplayStrip(for: .idle, authHints: hints))
    XCTAssertTrue(
      BrowserAuthHintsPresentation.shouldDisplayStrip(for: .agentRunning, authHints: hints)
    )
    XCTAssertTrue(
      BrowserAuthHintsPresentation.shouldDisplayStrip(for: .awaitingHandoff, authHints: hints)
    )
    XCTAssertFalse(
      BrowserAuthHintsPresentation.shouldDisplayStrip(
        for: .awaitingHandoff,
        authHints: hints,
        isDismissed: true
      )
    )
    XCTAssertFalse(BrowserAuthHintsPresentation.shouldDisplayStrip(for: .idle, authHints: nil))
    XCTAssertEqual(
      BrowserAuthHintsDismissalState.dismissKey(tabId: "tab_1", origin: "https://sso.example.com"),
      "tab_1|https://sso.example.com"
    )
  }

  func testHandoffResumeFormatterSurfacesControllerStateAndRemainingCount() {
    let tab = ForgeBrowserTabSnapshot(
      id: "tab_a",
      profile: "default",
      url: "https://example.com/login",
      title: "Example Login",
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      background: false,
      controlState: .agentRunning,
      createdAt: "2026-12-28T00:00:00Z",
      updatedAt: "2026-12-28T00:00:00Z"
    )
    let resumingSingle = ForgeBrowserHandoffResumeResult(
      tab: tab,
      remainingPendingCount: 0,
      nextPendingTab: nil,
      resumeState: .resuming
    )
    XCTAssertEqual(
      BrowserHandoffResumeFormatter.notice(for: resumingSingle),
      L10n.t("browser.handoff.resumingReceipt", "Example Login")
    )

    let resumingMulti = ForgeBrowserHandoffResumeResult(
      tab: tab,
      remainingPendingCount: 2,
      nextPendingTab: nil,
      resumeState: .resuming
    )
    XCTAssertEqual(
      BrowserHandoffResumeFormatter.notice(for: resumingMulti),
      L10n.t("browser.handoff.resumingWithRemaining", "Example Login", "2")
    )

    let offlineSingle = ForgeBrowserHandoffResumeResult(
      tab: tab,
      remainingPendingCount: 0,
      nextPendingTab: nil,
      resumeState: .handedBackAwaitingController
    )
    XCTAssertEqual(
      BrowserHandoffResumeFormatter.notice(for: offlineSingle),
      L10n.t("browser.handoff.awaitingControllerReceipt", "Example Login")
    )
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

  func testAllBrowserAuthHintIconsMapToLucideIcons() {
    let symbols = [
      "lock.open.fill",
      "lock.shield",
      "shield.lefthalf.filled",
      "key.fill",
      "key.horizontal.fill",
      "person.badge.key.fill",
      "chevron.up",
      "chevron.down",
      "xmark",
    ]
    for symbol in symbols {
      XCTAssertNotNil(
        ForgeLucideIcon.fromSystemName(symbol),
        "Expected Lucide mapping for BrowserAuthHintsStrip icon \(symbol)"
      )
    }
    XCTAssertEqual(ForgeLucideIcon.fromSystemName("lock.open.fill"), .lockOpen)
  }

  @MainActor
  func testHandoffActionHelperAndFormatterOfferNextJumpWhenRemaining() throws {
    let store = ForgeBrowserStore()
    let tab1 = try store.openTab(urlString: "https://one.example.com", background: false)
    let tab2 = try store.openTab(urlString: "https://two.example.com", background: true)
    _ = try store.requestHandoff(tabId: tab1.id, reason: "OAuth 1")
    _ = try store.requestHandoff(tabId: tab2.id, reason: "2FA 2")

    var err: String?
    var info: String?
    var hasNext = false

    BrowserHandoffActionHelper.handBack(
      store: store,
      tabId: tab1.id,
      onError: { err = $0 },
      onInfo: { info = $0 },
      onHandoffNoticeState: { hasNext = $0 }
    )
    XCTAssertNil(err)
    XCTAssertNotNil(info)
    XCTAssertTrue(hasNext)

    BrowserHandoffActionHelper.handBack(
      store: store,
      tabId: tab2.id,
      onError: { err = $0 },
      onInfo: { info = $0 },
      onHandoffNoticeState: { hasNext = $0 }
    )
    XCTAssertNil(err)
    XCTAssertNotNil(info)
    XCTAssertFalse(hasNext)

    BrowserHandoffActionHelper.takeOver(
      store: store,
      tabId: tab1.id,
      onError: { err = $0 },
      onInfo: { info = $0 },
      onHandoffNoticeState: { hasNext = $0 }
    )
    XCTAssertNil(err)
    XCTAssertNil(info)
    XCTAssertFalse(hasNext)
    XCTAssertEqual(store.tabs.first(where: { $0.id == tab1.id })?.controlState, ForgeBrowserControlState.idle)
  }

  func testUpdatingHintsAfterVaultUnlockFlipsStripToAutofillReady() {
    let lockedHints = ForgeBrowserAuthHints(
      detectedAuthPage: true,
      origin: "https://accounts.example.com",
      browserProvider: "forge-client-webview",
      localVaultAttached: true,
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
      guidance: "Unlock the local vault."
    )

    let unlockedHints = BrowserAuthHintsPresentation.updatingHints(
      lockedHints,
      vaultAttached: true,
      vaultUnlocked: true
    )
    XCTAssertTrue(unlockedHints.localVaultUnlocked)
    XCTAssertEqual(unlockedHints.recommendedAction, "autofill_forge_vault_password")
    XCTAssertFalse(unlockedHints.handoffRecommended)

    let model = BrowserAuthHintsPresentation(hints: unlockedHints)
    XCTAssertEqual(model.iconSystemName, "lock.open.fill")
    XCTAssertEqual(model.statusLabel, L10n.t("browser.authHints.status.savedVaultUnlocked", "1"))
    XCTAssertEqual(model.recommendedActionLabel, L10n.t("browser.authHints.action.vaultAutofillReady"))
    XCTAssertFalse(model.showHandoffAction)
  }

  func testUpdatingHintsAfterAuthorizedCredentialSaveAddsGrantAndDeduplicates() {
    let initialHints = ForgeBrowserAuthHints(
      detectedAuthPage: true,
      origin: "https://login.example.com",
      browserProvider: "forge-client-webview",
      localVaultAttached: true,
      localVaultUnlocked: true,
      matchingGrants: [],
      recommendedAction: "enroll_or_authorize_credential",
      requiresHumanSubmitConfirmation: true,
      handoffRecommended: true,
      guidance: "Authorize a credential."
    )

    let updated = BrowserAuthHintsPresentation.updatingHints(
      initialHints,
      vaultAttached: true,
      vaultUnlocked: true,
      authorizedAccount: "  alice@example.com  "
    )
    XCTAssertEqual(updated.matchingGrants.count, 1)
    XCTAssertEqual(updated.matchingGrants.first?.provider, "forge_local_vault")
    XCTAssertEqual(updated.matchingGrants.first?.account, "alice@example.com")
    XCTAssertEqual(updated.recommendedAction, "autofill_forge_vault_password")
    XCTAssertFalse(updated.handoffRecommended)

    let deduped = BrowserAuthHintsPresentation.updatingHints(
      updated,
      vaultAttached: true,
      vaultUnlocked: true,
      authorizedAccount: "ALICE@example.com"
    )
    XCTAssertEqual(deduped.matchingGrants.count, 1)
  }

  func testAllStripCredentialActionsStayInlineInPopover() {
    XCTAssertTrue(BrowserAuthHintsRouting.shouldOpenInlinePopover(for: .unlockVault))
    XCTAssertTrue(BrowserAuthHintsRouting.shouldOpenInlinePopover(for: .authorizeCredential))
    XCTAssertTrue(BrowserAuthHintsRouting.shouldOpenInlinePopover(for: .manageCredentials))
  }

  func testInlineVaultMatchingEnforcesStrictSchemeHostAndPortOrigin() {
    let entries = [
      LocalVaultEntryItem(id: "e1", origin: "https://login.example.com:443/auth", account: "https-default", kind: "password", createdAt: nil, updatedAt: nil),
      LocalVaultEntryItem(id: "e2", origin: "http://login.example.com", account: "http-downgrade", kind: "password", createdAt: nil, updatedAt: nil),
      LocalVaultEntryItem(id: "e3", origin: "https://login.example.com:8443", account: "other-port", kind: "password", createdAt: nil, updatedAt: nil),
      LocalVaultEntryItem(id: "e4", origin: "https://evil-login.example.com", account: "subdomain-spoof", kind: "password", createdAt: nil, updatedAt: nil),
      LocalVaultEntryItem(id: "e5", origin: "https://LOGIN.EXAMPLE.COM/callback", account: "upper-host", kind: "password", createdAt: nil, updatedAt: nil),
    ]

    let matches = BrowserInlineVaultMatching.matchingEntries(entries, forOrigin: "https://login.example.com")
    XCTAssertEqual(matches.map(\.id), ["e1", "e5"])

    let portMatches = BrowserInlineVaultMatching.matchingEntries(entries, forOrigin: "https://login.example.com:8443")
    XCTAssertEqual(portMatches.map(\.id), ["e3"])

    XCTAssertTrue(BrowserInlineVaultMatching.matchingEntries(entries, forOrigin: "file:///tmp/login.html").isEmpty)
    XCTAssertEqual(BrowserInlineVaultMatching.displayOrigin("https://login.example.com:8443/signin"), "https://login.example.com:8443")
    XCTAssertEqual(BrowserInlineVaultMatching.displayOrigin("http://login.example.com:80/signin"), "http://login.example.com")
  }

  func testUpdatingHintsSetsFutureExpiryForOptimisticGrant() {
    let initial = ForgeBrowserAuthHints(
      detectedAuthPage: true,
      origin: "https://login.example.com",
      browserProvider: "forge-client-webview",
      localVaultAttached: true,
      localVaultUnlocked: true,
      matchingGrants: [],
      recommendedAction: "enroll_or_authorize_credential",
      requiresHumanSubmitConfirmation: true,
      handoffRecommended: true,
      guidance: ""
    )
    let before = Date()
    let updated = BrowserAuthHintsPresentation.updatingHints(
      initial,
      vaultAttached: true,
      vaultUnlocked: true,
      authorizedAccount: "alice@example.com"
    )
    guard let expiresAt = updated.matchingGrants.first?.expiresAt,
      let expiryDate = ForgeBrowserISO8601.date(from: expiresAt)
    else {
      return XCTFail("Expected valid ISO-8601 expiresAt on optimistic grant")
    }
    XCTAssertGreaterThan(expiryDate.timeIntervalSince(before), 3000)
  }

  @MainActor
  func testFillAccountInputRejectsMismatchedAndInvalidOrigins() async throws {
    let store = ForgeBrowserStore()
    let tab = try store.openTab(urlString: "https://other.example.com/home", background: false)
    do {
      _ = try await store.fillAccountInput(
        tabId: tab.id,
        account: "alice@example.com",
        expectedOrigin: "https://login.example.com"
      )
      XCTFail("Expected originMismatch error when tab URL does not match expectedOrigin")
    } catch let error as ForgeBrowserError {
      if case .originMismatch(let expected, let actual) = error {
        XCTAssertEqual(expected, "https://login.example.com")
        XCTAssertEqual(actual, "https://other.example.com")
      } else {
        XCTFail("Unexpected ForgeBrowserError: \(error)")
      }
    }

    do {
      _ = try await store.fillAccountInput(
        tabId: tab.id,
        account: "alice@example.com",
        expectedOrigin: "file:///tmp/login.html"
      )
      XCTFail("Expected originMismatch error for non-HTTP(S) expectedOrigin")
    } catch is ForgeBrowserError {
      // expected
    }
  }
}
