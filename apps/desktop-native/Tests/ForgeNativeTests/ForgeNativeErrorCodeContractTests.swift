import ForgeLocalization
import Foundation
import XCTest

/// Cross-language contract tests verifying that every static `FORGE_NATIVE_*` code emitted by
/// the Rust bridge and every `FORGE_DESKTOP_*` / `FORGE_NATIVE_*` code thrown by Swift callers
/// localizes cleanly through `ForgeBridgeErrorLocalizer` without leaking internal identifiers.
final class ForgeNativeErrorCodeContractTests: XCTestCase {
  func testAllRustStaticForgeNativeCodesLocalizeWithoutLeak() throws {
    let bridgeSrc = repoRoot().appendingPathComponent("apps/desktop-native/bridge/src")
    let rsFiles = try collectFiles(under: bridgeSrc, matchingExtension: "rs") { url in
      url.lastPathComponent != "tests.rs"
    }
    XCTAssertFalse(rsFiles.isEmpty, "Expected Rust bridge source files under \(bridgeSrc.path)")

    let regex = try NSRegularExpression(pattern: "FORGE_NATIVE_[A-Z0-9_]+")
    var discovered = Set<String>()
    for file in rsFiles {
      let text = try String(contentsOf: file, encoding: .utf8)
      let nsText = text as NSString
      for match in regex.matches(in: text, range: NSRange(location: 0, length: nsText.length)) {
        let code = nsText.substring(with: match.range)
        if !code.hasSuffix("_") {
          discovered.insert(code)
        }
      }
    }

    XCTAssertGreaterThanOrEqual(
      discovered.count, 30,
      "Expected to discover Rust FORGE_NATIVE_* error codes; found only \(discovered.count)"
    )

    for code in discovered.sorted() {
      assertNoInternalPrefixLeak(code, prefix: "FORGE_NATIVE_")
      assertNoInternalPrefixLeak(
        "Operation failed (\(code): internal detail)",
        prefix: "FORGE_NATIVE_"
      )
    }
  }

  func testAllSwiftThrownForgeErrorCodesLocalizeWithoutLeak() throws {
    let swiftSrc = repoRoot().appendingPathComponent("apps/desktop-native/Sources/ForgeNative")
    let swiftFiles = try collectFiles(under: swiftSrc, matchingExtension: "swift")
    XCTAssertFalse(swiftFiles.isEmpty, "Expected Swift source files under \(swiftSrc.path)")

    let regex = try NSRegularExpression(
      pattern: #"ForgeBridgeError\.remote\("(FORGE_(?:DESKTOP|NATIVE)_[A-Z0-9_]+)""#
    )
    var discovered = Set<String>()
    for file in swiftFiles {
      let text = try String(contentsOf: file, encoding: .utf8)
      let nsText = text as NSString
      for match in regex.matches(in: text, range: NSRange(location: 0, length: nsText.length))
      where match.numberOfRanges > 1 {
        discovered.insert(nsText.substring(with: match.range(at: 1)))
      }
    }

    XCTAssertGreaterThanOrEqual(
      discovered.count, 10,
      "Expected to discover Swift-thrown Forge error codes; found only \(discovered.count)"
    )

    for code in discovered.sorted() {
      let prefix = code.hasPrefix("FORGE_DESKTOP_") ? "FORGE_DESKTOP_" : "FORGE_NATIVE_"
      assertNoInternalPrefixLeak(code, prefix: prefix)
    }
  }

  func testDynamicRustFieldValidationCodesLocalizeWithoutLeak() {
    let dynamicCodes = [
      "FORGE_NATIVE_BRIDGE_projectId_REQUIRED",
      "FORGE_NATIVE_BRIDGE_projectId_TOO_LONG",
      "FORGE_NATIVE_BRIDGE_projectId_INVALID",
      "FORGE_NATIVE_BRIDGE_checkpointPlanIds_INVALID",
      "FORGE_NATIVE_BRIDGE_skillIds_REQUIRED",
      "FORGE_NATIVE_BRIDGE_skillIds_INVALID",
      "FORGE_NATIVE_BRIDGE_requirement_id_REQUIRED",
    ]
    for code in dynamicCodes {
      assertNoInternalPrefixLeak(code, prefix: "FORGE_NATIVE_")
      assertNoInternalPrefixLeak("Request rejected: \(code)", prefix: "FORGE_NATIVE_")
    }
  }


  func testAllSwiftDeclaredForgeErrorCodeLiteralsLocalizeWithoutLeak() throws {
    let sourcesRoot = repoRoot().appendingPathComponent("apps/desktop-native/Sources")
    let targets = ["ForgeNative", "ForgeBrowserHost", "ForgeExtensionHost"]
    let regex = try NSRegularExpression(
      pattern: #""((?:FORGE_DESKTOP_|FORGE_NATIVE_API_|FORGE_NATIVE_BRIDGE_|FORGE_NATIVE_KNOWLEDGE_|FORGE_NATIVE_COMPONENT_)[A-Z0-9_]+)""#
    )
    var discovered = Set<String>()
    for target in targets {
      let dir = sourcesRoot.appendingPathComponent(target)
      let swiftFiles = try collectFiles(under: dir, matchingExtension: "swift")
      for file in swiftFiles {
        let content = try String(contentsOf: file, encoding: .utf8)
        let nsContent = content as NSString
        for match in regex.matches(in: content, range: NSRange(location: 0, length: nsContent.length))
        where match.numberOfRanges > 1 {
          let code = nsContent.substring(with: match.range(at: 1))
          if !code.hasSuffix("_") {
            discovered.insert(code)
          }
        }
      }
    }

    XCTAssertGreaterThanOrEqual(
      discovered.count, 20,
      "Expected to discover Swift Forge error code literals across targets; found only \(discovered.count)"
    )

    for code in discovered.sorted() {
      let prefix = code.hasPrefix("FORGE_DESKTOP_") ? "FORGE_DESKTOP_" : "FORGE_NATIVE_"
      assertNoInternalPrefixLeak(code, prefix: prefix)
    }
  }

  func testContextualNoticeLocalizesKnownAndParameterizedErrorCodes() {
    let cases: [(raw: String, prefix: String)] = [
      ("FORGE_DESKTOP_API_HTTP_503", "FORGE_DESKTOP_"),
      ("FORGE_DESKTOP_API_MODELS_HTTP_401", "FORGE_DESKTOP_"),
      ("FORGE_DESKTOP_API_TURN_CANCELLED_AFTER_TOOL:shell", "FORGE_DESKTOP_"),
      ("FORGE_DESKTOP_API_TURN_FAILED_AFTER_TOOL:shell", "FORGE_DESKTOP_"),
      ("FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:shell", "FORGE_DESKTOP_"),
      ("FORGE_DESKTOP_CODEX_USAGE_LIMIT_EXCEEDED:100", "FORGE_DESKTOP_"),
      ("FORGE_NATIVE_API_STREAM_INTERRUPTED", "FORGE_NATIVE_"),
      ("FORGE_NATIVE_KNOWLEDGE_NOT_FOUND", "FORGE_NATIVE_"),
      ("FORGE_NATIVE_COMPONENT_INVALID_MANIFEST", "FORGE_NATIVE_"),
    ]
    for item in cases {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let notice = ForgeBridgeErrorLocalizer.contextualNotice(
          item.raw,
          fallbackKey: "bridge.error.generic",
          language: language
        )
        XCTAssertFalse(
          notice.message.isEmpty,
          "Empty contextualNotice for \(item.raw) (\(language))"
        )
        XCTAssertFalse(
          notice.message.contains(item.prefix),
          "contextualNotice leaked \(item.prefix) for \(item.raw) (\(language)): \(notice.message)"
        )
      }
    }
  }

  func testAllBridgeErrorLocalizationKeysHaveParityAndNoInternalPrefixLeak() throws {
    let resourcesRoot = repoRoot().appendingPathComponent(
      "apps/desktop-native/Sources/ForgeLocalization/Resources"
    )
    let enURL = resourcesRoot.appendingPathComponent("en.lproj/Localizable.strings")
    let zhURL = resourcesRoot.appendingPathComponent("zh-Hans.lproj/Localizable.strings")

    let enEntries = try parseBridgeErrorStrings(from: enURL)
    let zhEntries = try parseBridgeErrorStrings(from: zhURL)

    XCTAssertGreaterThanOrEqual(
      enEntries.count, 16,
      "Expected at least 16 bridge.error.* keys in en.lproj/Localizable.strings; found \(enEntries.count)"
    )
    XCTAssertEqual(
      Set(enEntries.keys),
      Set(zhEntries.keys),
      "en.lproj and zh-Hans.lproj bridge.error.* keys diverged"
    )

    for (label, entries) in [("en", enEntries), ("zh-Hans", zhEntries)] {
      for (key, value) in entries.sorted(by: { $0.key < $1.key }) {
        XCTAssertFalse(
          value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          "Empty localized value for \(key) (\(label))"
        )
        XCTAssertFalse(
          value.contains("FORGE_DESKTOP_"),
          "Localized string \(key) (\(label)) leaked FORGE_DESKTOP_: \(value)"
        )
        XCTAssertFalse(
          value.contains("FORGE_NATIVE_"),
          "Localized string \(key) (\(label)) leaked FORGE_NATIVE_: \(value)"
        )
      }
    }
  }

  func testEmbeddedAndWrappedForgeErrorCodesLocalizeWithoutLeak() {
    let cases: [String] = [
      "Request failed (FORGE_NATIVE_BRIDGE_TIMEOUT: socket closed)",
      "请求失败（FORGE_NATIVE_KNOWLEDGE_WRITE_REQUIRES_FULL_ACCESS: denied）",
      "组件加载异常（FORGE_NATIVE_COMPONENT_BLOCK_INDEX_INVALID: idx=9）",
      "Upstream error: FORGE_NATIVE_API_STREAM_INTERRUPTED: eof",
      "Desktop wrapper (FORGE_DESKTOP_API_TOOL_FAILED: FORGE_NATIVE_BRIDGE_TIMEOUT)",
      "调用失败（FORGE_DESKTOP_LOCAL_VAULT_LOCKED）",
    ]
    for raw in cases {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let notice = ForgeBridgeErrorLocalizer.presentableNotice(raw, language: language)
        XCTAssertFalse(
          notice.message.isEmpty,
          "Empty localized message for \(raw) (\(language))"
        )
        XCTAssertFalse(
          notice.message.contains("FORGE_DESKTOP_"),
          "Localized message leaked FORGE_DESKTOP_ for \(raw) (\(language)): \(notice.message)"
        )
        XCTAssertFalse(
          notice.message.contains("FORGE_NATIVE_"),
          "Localized message leaked FORGE_NATIVE_ for \(raw) (\(language)): \(notice.message)"
        )
        XCTAssertEqual(
          notice.diagnosticDetail,
          raw,
          "Expected diagnosticDetail to preserve raw text for \(raw) (\(language))"
        )
      }
    }
  }

  func testNativeBridgeLocalizerHandlesKnownAndUnknownCodesWithoutLeak() {
    let samples = [
      "FORGE_NATIVE_BRIDGE_BOT_CONTROL_ACTION_UNSUPPORTED",
      "FORGE_NATIVE_BRIDGE_UNKNOWN_FUTURE_CODE:internal",
      "FORGE_NATIVE_KNOWLEDGE_FEEDBACK_UNCONFIRMED",
      "FORGE_NATIVE_KNOWLEDGE_UNKNOWN_FUTURE_CODE",
      "FORGE_NATIVE_COMPONENT_BLOCK_INDEX_INVALID",
      "FORGE_NATIVE_COMPONENT_UNKNOWN_FUTURE_CODE",
    ]
    for raw in samples {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let notice = ForgeNativeBridgeErrorLocalizer.localizeWithDiagnostics(
          raw, language: language
        )
        XCTAssertNotNil(notice, "Expected localized notice for \(raw) (\(language))")
        if let notice {
          XCTAssertFalse(notice.message.isEmpty)
          XCTAssertFalse(
            notice.message.contains("FORGE_NATIVE_"),
            "Native bridge localizer leaked FORGE_NATIVE_ for \(raw) (\(language)): \(notice.message)"
          )
          XCTAssertEqual(notice.diagnosticDetail, raw)
        }
      }
    }
    XCTAssertNil(ForgeNativeBridgeErrorLocalizer.localizeWithDiagnostics("FORGE_DESKTOP_API_TIMEOUT"))
    XCTAssertNil(ForgeNativeBridgeErrorLocalizer.localizeWithDiagnostics("Plain user message"))
  }

  func testAllRustStaticForgeDesktopCodesLocalizeWithoutLeak() throws {
    let bridgeSrc = repoRoot().appendingPathComponent("apps/desktop-native/bridge/src")
    let rsFiles = try collectFiles(under: bridgeSrc, matchingExtension: "rs") { url in
      url.lastPathComponent != "tests.rs"
    }
    XCTAssertFalse(rsFiles.isEmpty, "Expected Rust bridge source files under \(bridgeSrc.path)")

    let regex = try NSRegularExpression(pattern: "FORGE_DESKTOP_[A-Z0-9_]+")
    var discovered = Set<String>()
    for file in rsFiles {
      let text = try String(contentsOf: file, encoding: .utf8)
      let nsText = text as NSString
      for match in regex.matches(in: text, range: NSRange(location: 0, length: nsText.length)) {
        let code = nsText.substring(with: match.range)
        if !code.hasSuffix("_") {
          discovered.insert(code)
        }
      }
    }

    XCTAssertGreaterThanOrEqual(
      discovered.count, 100,
      "Expected to discover Rust FORGE_DESKTOP_* error codes; found only \(discovered.count)"
    )

    for code in discovered.sorted() {
      assertNoInternalPrefixLeak(code, prefix: "FORGE_DESKTOP_")
    }
  }

  func testContextualNoticeUsesFallbackForUncodedErrorsAndHidesWrappedCodes() {
    let wrappedCases: [(raw: String, prefix: String)] = [
      ("Request failed (FORGE_DESKTOP_LOCAL_VAULT_LOCKED: keychain locked)", "FORGE_DESKTOP_"),
      ("请求失败（FORGE_NATIVE_BRIDGE_TIMEOUT: eof）", "FORGE_NATIVE_"),
    ]
    for item in wrappedCases {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let notice = ForgeBridgeErrorLocalizer.contextualNotice(
          item.raw,
          fallbackKey: "bridge.error.generic",
          language: language
        )
        XCTAssertFalse(notice.message.isEmpty)
        XCTAssertFalse(
          notice.message.contains(item.prefix),
          "contextualNotice leaked \(item.prefix) for \(item.raw) (\(language)): \(notice.message)"
        )
        XCTAssertEqual(notice.diagnosticDetail, item.raw)
      }
    }

    let plainRaw = "Temporary network hiccup"
    for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
      let fallback = ForgeBridgeErrorLocalizer.contextualNotice(
        plainRaw,
        fallbackKey: "bridge.error.generic",
        language: language
      )
      XCTAssertEqual(
        fallback.message,
        L10n.t("bridge.error.generic", language: language),
        "Expected uncoded error to use fallbackKey copy for \(language)"
      )
      XCTAssertEqual(fallback.diagnosticDetail, plainRaw)
    }
  }

  func testPlainUserMessagesPassThroughWithoutSpuriousDiagnostics() {
    let samples = [
      "Please sign in again to continue.",
      "操作已取消，请稍后重试。",
    ]
    for message in samples {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let notice = ForgeBridgeErrorLocalizer.presentableNotice(message, language: language)
        XCTAssertEqual(notice.message, message)
        XCTAssertNil(notice.diagnosticDetail)
      }
    }
  }

  func testHttpStatusErrorCodesFormatStatusAndRejectMalformedSuffixes() {
    let validCases: [(raw: String, expectedStatus: String, key: String)] = [
      ("FORGE_DESKTOP_API_HTTP_429", "429", "bridge.error.apiHttpStatus"),
      ("FORGE_DESKTOP_API_MODELS_HTTP_404", "404", "bridge.error.apiModelsHttpStatus"),
    ]
    for item in validCases {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let template = L10n.t(item.key, language: language)
        XCTAssertTrue(
          template.contains("%@"),
          "Expected %@ placeholder in \(item.key) (\(language)): \(template)"
        )
        let notice = ForgeBridgeErrorLocalizer.presentableNotice(item.raw, language: language)
        XCTAssertEqual(notice.message, String(format: template, item.expectedStatus))
        XCTAssertFalse(notice.message.contains("FORGE_DESKTOP_"))
        XCTAssertEqual(notice.diagnosticDetail, item.raw)
      }
    }

    let malformedCases: [(raw: String, fallbackKey: String)] = [
      ("FORGE_DESKTOP_API_HTTP_INVALID", "bridge.error.generic"),
      ("FORGE_DESKTOP_API_MODELS_HTTP_", "bridge.error.category.apiModels"),
    ]
    for item in malformedCases {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let notice = ForgeBridgeErrorLocalizer.presentableNotice(item.raw, language: language)
        XCTAssertEqual(notice.message, L10n.t(item.fallbackKey, language: language))
        XCTAssertFalse(notice.message.contains("FORGE_DESKTOP_"))
        XCTAssertEqual(notice.diagnosticDetail, item.raw)
      }
    }
  }

  func testNativeKnowledgeLocalizerHandlesAllKnownWrappedAndForeignCodes() {
    let directSamples = [
      "FORGE_NATIVE_KNOWLEDGE_WRITE_REQUIRES_FULL_ACCESS",
      "FORGE_NATIVE_KNOWLEDGE_INPUT_INVALID:missing_title",
      "FORGE_NATIVE_KNOWLEDGE_FEEDBACK_INPUT_INVALID",
      "FORGE_NATIVE_KNOWLEDGE_WRITE_UNCONFIRMED",
      "FORGE_NATIVE_KNOWLEDGE_FEEDBACK_UNCONFIRMED",
      "FORGE_NATIVE_KNOWLEDGE_UNKNOWN_FUTURE_CODE",
    ]
    for raw in directSamples {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let notice = ForgeNativeKnowledgeErrorLocalizer.localizeWithDiagnostics(
          raw, language: language
        )
        XCTAssertNotNil(notice, "Expected localized notice for \(raw) (\(language))")
        if let notice {
          XCTAssertFalse(notice.message.isEmpty)
          XCTAssertFalse(
            notice.message.contains("FORGE_NATIVE_"),
            "Knowledge localizer leaked FORGE_NATIVE_ for \(raw) (\(language)): \(notice.message)"
          )
          XCTAssertEqual(notice.diagnosticDetail, raw)
        }
      }
    }

    let wrappedSamples = [
      "请求失败（FORGE_NATIVE_KNOWLEDGE_INPUT_INVALID: bad field）",
      "Failed (FORGE_NATIVE_KNOWLEDGE_WRITE_UNCONFIRMED)",
    ]
    for raw in wrappedSamples {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let notice = ForgeNativeKnowledgeErrorLocalizer.presentableNotice(raw, language: language)
        XCTAssertFalse(notice.message.isEmpty)
        XCTAssertFalse(notice.message.contains("FORGE_NATIVE_"))
        XCTAssertEqual(notice.diagnosticDetail, raw)
      }
    }

    XCTAssertNil(
      ForgeNativeKnowledgeErrorLocalizer.localizeWithDiagnostics("FORGE_NATIVE_BRIDGE_TIMEOUT")
    )
    XCTAssertNil(
      ForgeNativeKnowledgeErrorLocalizer.localizeWithDiagnostics("FORGE_DESKTOP_API_TIMEOUT")
    )
    XCTAssertNil(
      ForgeNativeKnowledgeErrorLocalizer.localizeWithDiagnostics("Plain user message")
    )
  }

  func testEmptyAndWhitespaceErrorsReturnFallbackWithoutSpuriousDiagnostics() {
    for raw in ["", "   \n\t  "] {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let notice = ForgeBridgeErrorLocalizer.contextualNotice(
          raw,
          fallbackKey: "bridge.error.generic",
          language: language
        )
        XCTAssertEqual(notice.message, L10n.t("bridge.error.generic", language: language))
        XCTAssertNil(notice.diagnosticDetail)
      }
    }

    let padded = "  FORGE_NATIVE_BRIDGE_TIMEOUT: eof  "
    for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
      let notice = ForgeBridgeErrorLocalizer.presentableNotice(padded, language: language)
      XCTAssertFalse(notice.message.isEmpty)
      XCTAssertFalse(notice.message.contains("FORGE_NATIVE_"))
      XCTAssertEqual(notice.diagnosticDetail, "FORGE_NATIVE_BRIDGE_TIMEOUT: eof")
    }
  }

  func testExtendedPosixSocketAppleDomainsAndWordBoundaryContract() {
    let extendedSamples: [(raw: String, token: String)] = [
      ("ENOENT: no such file or directory", "ENOENT"),
      ("EACCES: permission denied", "EACCES"),
      ("EPERM: operation not permitted", "EPERM"),
      ("ENOSPC: no space left on device", "ENOSPC"),
      ("EROFS: read-only file system", "EROFS"),
      ("ENOTDIR: not a directory", "ENOTDIR"),
      ("EISDIR: is a directory", "EISDIR"),
      ("EBUSY: resource busy", "EBUSY"),
      ("EMFILE: too many open files", "EMFILE"),
      ("EIO: input/output error", "EIO"),
      ("EEXIST: file already exists", "EEXIST"),
      ("ENOTEMPTY: directory not empty", "ENOTEMPTY"),
      ("ENFILE: file table overflow", "ENFILE"),
      ("EPIPE: broken pipe", "EPIPE"),
      ("ENETUNREACH: network is unreachable", "ENETUNREACH"),
      ("ECONNABORTED: software caused connection abort", "ECONNABORTED"),
      ("EAGAIN: resource temporarily unavailable", "EAGAIN"),
      ("EWOULDBLOCK: operation would block", "EWOULDBLOCK"),
      ("EADDRNOTAVAIL: cannot assign requested address", "EADDRNOTAVAIL"),
      ("NSOSStatusErrorDomain Code=-50", "NSOSStatusErrorDomain"),
      ("kCFErrorDomainCFNetwork Code=-1009", "kCFErrorDomainCFNetwork"),
      ("WKErrorDomain error 4", "WKErrorDomain"),
      ("SQLITE_BUSY: database is locked", "SQLITE_BUSY"),
    ]

    for sample in extendedSamples {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let generic = L10n.t("bridge.error.generic", language: language)
        let notice = ForgeBridgeErrorLocalizer.presentableNotice(sample.raw, language: language)
        XCTAssertEqual(
          notice.message,
          generic,
          "Expected generic fallback for \(sample.raw) (\(language))"
        )
        XCTAssertFalse(
          notice.message.contains(sample.token),
          "presentableNotice leaked \(sample.token) (\(language)): \(notice.message)"
        )
        XCTAssertEqual(notice.diagnosticDetail, sample.raw)

        let wrapped = "FORGE_DESKTOP_LOCAL_SETTINGS_READ_FAILED: \(sample.raw)"
        let localized = ForgeBridgeErrorLocalizer.localizeWithDiagnostics(wrapped, language: language)
        XCTAssertNotNil(localized)
        XCTAssertFalse(
          localized?.message.contains(sample.token) ?? true,
          "localizeWithDiagnostics leaked \(sample.token) (\(language)): \(localized?.message ?? "")"
        )
        XCTAssertEqual(localized?.diagnosticDetail, wrapped)
      }
    }

    let safeWords = [
      "REGION sync completed.",
      "MEIO configuration saved.",
      "PREPIPE check succeeded.",
      "MYEEXIST flag updated.",
      "REAGAIN retry queued.",
    ]
    for msg in safeWords {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let notice = ForgeBridgeErrorLocalizer.presentableNotice(msg, language: language)
        XCTAssertEqual(notice.message, msg, "Unexpected false-positive on safe word: \(msg)")
        XCTAssertNil(notice.diagnosticDetail)
      }
    }
  }

  private func parseBridgeErrorStrings(from url: URL) throws -> [String: String] {
    let content = try String(contentsOf: url, encoding: .utf8)
    let regex = try NSRegularExpression(
      pattern: #"^"(bridge\.error\.[^"]+)"\s*=\s*"((?:\\.|[^"\\])*)";"#,
      options: [.anchorsMatchLines]
    )
    let nsContent = content as NSString
    var result: [String: String] = [:]
    for match in regex.matches(in: content, range: NSRange(location: 0, length: nsContent.length))
    where match.numberOfRanges > 2 {
      let key = nsContent.substring(with: match.range(at: 1))
      let value = nsContent.substring(with: match.range(at: 2))
      result[key] = value
    }
    return result
  }

  private func assertNoInternalPrefixLeak(
    _ raw: String,
    prefix: String,
    file: StaticString = #filePath,
    line: UInt = #line
  ) {
    for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
      let notice = ForgeBridgeErrorLocalizer.presentableNotice(raw, language: language)
      XCTAssertFalse(
        notice.message.isEmpty,
        "Empty localized message for \(raw) (\(language))",
        file: file,
        line: line
      )
      XCTAssertFalse(
        notice.message.contains(prefix),
        "Localized message leaked \(prefix) for \(raw) (\(language)): \(notice.message)",
        file: file,
        line: line
      )
      XCTAssertEqual(
        notice.diagnosticDetail,
        raw,
        "Expected diagnosticDetail to preserve raw error for \(raw) (\(language))",
        file: file,
        line: line
      )
    }
  }

  func testBrowserAndSettingsUIErrorNoticesRouteThroughLocalizer() throws {
    let root = repoRoot()
    let targets = [
      (
        relPath: "apps/desktop-native/Sources/ForgeNative/UI/BrowserWorkspaceView.swift",
        property: "errorNotice",
        allowedMarkers: ["ForgeBridgeErrorLocalizer.presentableNotice", "ForgeBridgeErrorLocalizer.contextualNotice"],
        minCheckedAssignments: 6
      ),
      (
        relPath: "apps/desktop-native/Sources/ForgeNative/UI/BrowserSplitDrawerView.swift",
        property: "errorNotice",
        allowedMarkers: ["ForgeBridgeErrorLocalizer.presentableNotice", "ForgeBridgeErrorLocalizer.contextualNotice"],
        minCheckedAssignments: 6
      ),
      (
        relPath: "apps/desktop-native/Sources/ForgeNative/UI/SettingsRuntimeSection.swift",
        property: "cleanupError",
        allowedMarkers: ["Self.cleanupErrorMessage(", "ForgeBridgeErrorLocalizer."],
        minCheckedAssignments: 2
      ),
      (
        relPath: "apps/desktop-native/Sources/ForgeNative/NativeWorkspace+PluginAuthorizations.swift",
        property: "pluginManagementError",
        allowedMarkers: [
          "Self.pluginManagementLoadErrorMessage(",
          "Self.pluginInstallationWarning(",
          "ForgeBridgeErrorLocalizer.presentableNotice",
        ],
        minCheckedAssignments: 2
      ),
    ]

    for target in targets {
      let fileURL = root.appendingPathComponent(target.relPath)
      let lines = try String(contentsOf: fileURL, encoding: .utf8).components(separatedBy: .newlines)
      let assignPattern = try NSRegularExpression(pattern: "\\b" + target.property + "\\s*=\\s*(?!=)")
      var checkedCount = 0

      for (idx, line) in lines.enumerated() {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("//") { continue }
        let nsLine = line as NSString
        guard assignPattern.firstMatch(in: line, range: NSRange(location: 0, length: nsLine.length)) != nil else {
          continue
        }
        let endIdx = min(lines.count - 1, idx + 3)
        let window = lines[idx...endIdx].joined(separator: " ")
        guard window.contains("localizedDescription") else { continue }
        checkedCount += 1
        let routed = target.allowedMarkers.contains(where: { window.contains($0) })
        XCTAssertTrue(
          routed,
          "Expected \(target.relPath):\(idx + 1) to route \(target.property) through a localizer, got: \(window)"
        )
      }

      XCTAssertGreaterThanOrEqual(
        checkedCount,
        target.minCheckedAssignments,
        "Expected at least \(target.minCheckedAssignments) localizedDescription \(target.property) assignments in \(target.relPath), found \(checkedCount)"
      )
    }
  }

  func testCoreWorkspaceStoreAndSheetErrorNoticesRouteThroughLocalizer() throws {
    let root = repoRoot()
    let allowedMarkers = [
      "ForgeBridgeErrorLocalizer.presentableNotice",
      "ForgeBridgeErrorLocalizer.contextualNotice",
    ]
    let targets: [(relPath: String, minSites: Int)] = [
      ("apps/desktop-native/Sources/ForgeNative/NativeWorkspace+InboxAndRefresh.swift", 4),
      ("apps/desktop-native/Sources/ForgeNative/NativeWorkspace+RuntimeAndSettings.swift", 13),
      ("apps/desktop-native/Sources/ForgeNative/NativeWorkspace+SemanticMutations.swift", 4),
      ("apps/desktop-native/Sources/ForgeNative/NativeWorkspace+ProviderProbes.swift", 2),
      ("apps/desktop-native/Sources/ForgeNative/NativeWorkspace+RepositoryAndContext.swift", 5),
      ("apps/desktop-native/Sources/ForgeNative/NativeWorkspace+ProjectAndPlanning.swift", 3),
      ("apps/desktop-native/Sources/ForgeNative/NativeWorkspace+AutopilotLoading.swift", 3),
      ("apps/desktop-native/Sources/ForgeNative/AgentVoiceDictation.swift", 2),
      ("apps/desktop-native/Sources/ForgeNative/RuntimeBotControlStore.swift", 1),
      ("apps/desktop-native/Sources/ForgeNative/GitContextStore+Operations.swift", 4),
      ("apps/desktop-native/Sources/ForgeNative/UI/RequirementDetailSheet.swift", 1),
      ("apps/desktop-native/Sources/ForgeNative/UI/RequirementsWorkspaceView+Actions.swift", 1),
    ]

    for target in targets {
      let fileURL = root.appendingPathComponent(target.relPath)
      let lines = try String(contentsOf: fileURL, encoding: .utf8).components(separatedBy: .newlines)
      var checkedCount = 0

      for (idx, line) in lines.enumerated() {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("//") { continue }
        guard trimmed.contains("localizedDescription") else { continue }
        checkedCount += 1
        let startIdx = max(0, idx - 1)
        let endIdx = min(lines.count - 1, idx + 4)
        let window = lines[startIdx...endIdx].joined(separator: " ")
        let routed = allowedMarkers.contains(where: { window.contains($0) })
        XCTAssertTrue(
          routed,
          "Expected \(target.relPath):\(idx + 1) to route localizedDescription through ForgeBridgeErrorLocalizer.presentableNotice/contextualNotice, got: \(trimmed)"
        )
      }

      XCTAssertGreaterThanOrEqual(
        checkedCount,
        target.minSites,
        "Expected at least \(target.minSites) localizedDescription sites in \(target.relPath), found \(checkedCount)"
      )
    }
  }

  private func repoRoot() -> URL {
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()  // ForgeNativeTests
      .deletingLastPathComponent()  // Tests
      .deletingLastPathComponent()  // desktop-native
      .deletingLastPathComponent()  // apps
      .deletingLastPathComponent()  // repo root
  }

  private func collectFiles(
    under root: URL,
    matchingExtension ext: String,
    include: (URL) -> Bool = { _ in true }
  ) throws -> [URL] {
    guard let enumerator = FileManager.default.enumerator(
      at: root,
      includingPropertiesForKeys: [.isRegularFileKey],
      options: [.skipsHiddenFiles]
    ) else {
      return []
    }
    var results: [URL] = []
    for case let url as URL in enumerator {
      guard url.pathExtension == ext, include(url) else { continue }
      let values = try url.resourceValues(forKeys: [.isRegularFileKey])
      if values.isRegularFile == true {
        results.append(url)
      }
    }
    return results.sorted { $0.path < $1.path }
  }
}
