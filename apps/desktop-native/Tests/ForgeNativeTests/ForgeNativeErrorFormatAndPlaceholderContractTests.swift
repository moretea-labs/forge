import ForgeLocalization
import Foundation
import XCTest

/// Independent contract tests complementing `ForgeNativeErrorCodeContractTests`:
/// checks format-specifier parity across locales, bans leaked internal tokens in
/// `bridge.error.*` copy, verifies direct routing of Rust `FORGE_NATIVE_BRIDGE_*`
/// codes through `ForgeNativeBridgeErrorLocalizer`, and locks down parameterized
/// `FORGE_DESKTOP_*` edge cases.
final class ForgeNativeErrorFormatAndPlaceholderContractTests: XCTestCase {
  func testBridgeErrorFormatSpecifiersMatchAcrossLocales() throws {
    let en = try parseBridgeErrorStrings(locale: "en.lproj")
    let zh = try parseBridgeErrorStrings(locale: "zh-Hans.lproj")

    XCTAssertGreaterThanOrEqual(en.count, 10, "Expected bridge.error.* keys in en.lproj")
    XCTAssertEqual(Set(en.keys), Set(zh.keys), "Locale key set mismatch for bridge.error.*")

    for key in en.keys.sorted() {
      let enPlaceholders = extractFormatSpecifiers(from: en[key] ?? "")
      let zhPlaceholders = extractFormatSpecifiers(from: zh[key] ?? "")
      XCTAssertEqual(
        enPlaceholders,
        zhPlaceholders,
        "Format specifier mismatch for \(key): en=\(enPlaceholders) zh-Hans=\(zhPlaceholders)"
      )
    }
  }

  func testBridgeErrorLocalizedStringsContainNoInternalErrorTokens() throws {
    let bannedTokens = [
      "FORGE_NATIVE_",
      "FORGE_DESKTOP_",
      "FORGE_BRIDGE_",
      "SQLITE_",
      "ECONNREFUSED",
      "ECONNRESET",
      "ETIMEDOUT",
      "ENOTFOUND",
      "EHOSTUNREACH",
      "EADDRINUSE",
      "Error Domain=",
      "NSCocoaErrorDomain",
      "NSPOSIXErrorDomain",
      "NSURLErrorDomain",
      "NSOSStatusErrorDomain",
      "kCFErrorDomain",
      "WKErrorDomain",
      "NSError",
    ]
    let posixPattern =
      #"(?<![A-Za-z0-9_])(?:ENOENT|EACCES|EPERM|ENOSPC|EROFS|ENOTDIR|EISDIR|EBUSY|EMFILE|EIO|EEXIST|ENOTEMPTY|ENFILE|EPIPE|ENETUNREACH|ECONNABORTED|EAGAIN|EWOULDBLOCK|EADDRNOTAVAIL)(?![A-Za-z0-9_])"#
    for locale in ["en.lproj", "zh-Hans.lproj"] {
      let strings = try parseBridgeErrorStrings(locale: locale)
      for (key, value) in strings.sorted(by: { $0.key < $1.key }) {
        for token in bannedTokens {
          XCTAssertFalse(
            value.contains(token),
            "\(locale) key \(key) leaked internal token \(token): \(value)"
          )
        }
        XCTAssertNil(
          value.range(of: posixPattern, options: .regularExpression),
          "\(locale) key \(key) leaked POSIX error code: \(value)"
        )
      }
    }
  }

  func testEveryRustStaticForgeNativeBridgeCodeRoutesThroughBridgeLocalizer() throws {
    let bridgeSrc = repoRoot().appendingPathComponent("apps/desktop-native/bridge/src")
    let rsFiles = try collectRustSourceFiles(under: bridgeSrc)
    XCTAssertFalse(rsFiles.isEmpty, "Expected Rust bridge sources under \(bridgeSrc.path)")

    let regex = try NSRegularExpression(pattern: "FORGE_NATIVE_BRIDGE_[A-Z0-9_]+")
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
      discovered.count,
      25,
      "Expected to discover Rust FORGE_NATIVE_BRIDGE_* codes; found \(discovered.count)"
    )

    for code in discovered.sorted() {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let notice = ForgeNativeBridgeErrorLocalizer.localizeWithDiagnostics(
          code,
          language: language
        )
        XCTAssertNotNil(
          notice,
          "ForgeNativeBridgeErrorLocalizer returned nil for \(code) (\(language))"
        )
        if let notice {
          XCTAssertFalse(notice.message.isEmpty, "Empty message for \(code) (\(language))")
          XCTAssertFalse(
            notice.message.contains("FORGE_NATIVE_"),
            "Leaked FORGE_NATIVE_ for \(code) (\(language)): \(notice.message)"
          )
          XCTAssertEqual(notice.diagnosticDetail, code)
        }
      }
    }
  }

  func testParameterizedDesktopErrorCodesSanitizeAndPreserveDiagnostics() {
    let samples = [
      "FORGE_DESKTOP_API_TURN_CANCELLED_AFTER_TOOL:shell",
      "FORGE_DESKTOP_API_TURN_FAILED_AFTER_TOOL:shell",
      "FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:shell",
      "FORGE_DESKTOP_CODEX_USAGE_LIMIT_EXCEEDED:100",
      "FORGE_DESKTOP_API_TURN_FAILED_AFTER_TOOL:",
      "FORGE_DESKTOP_CODEX_USAGE_LIMIT_EXCEEDED:   ",
    ]

    for raw in samples {
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let notice = ForgeBridgeErrorLocalizer.presentableNotice(raw, language: language)
        XCTAssertFalse(notice.message.isEmpty, "Empty notice for \(raw) (\(language))")
        XCTAssertFalse(
          notice.message.contains("FORGE_DESKTOP_"),
          "Leaked FORGE_DESKTOP_ for \(raw) (\(language)): \(notice.message)"
        )
        XCTAssertEqual(notice.diagnosticDetail, trimmed)
      }
    }
  }

  func testParameterizedDesktopErrorCodesWithExtendedPosixAndAppleDomainsSuppressDetail() {
    let extendedTokens = [
      "EPIPE: broken pipe",
      "ENETUNREACH: network is unreachable",
      "ECONNABORTED: software caused connection abort",
      "EWOULDBLOCK: operation would block",
      "EADDRNOTAVAIL: can't assign requested address",
      "NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork Code=-1009",
      "WKErrorDomain error 4",
    ]

    for token in extendedTokens {
      let raw = "FORGE_DESKTOP_LOCAL_SETTINGS_READ_FAILED: \(token)"
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let notice = ForgeBridgeErrorLocalizer.presentableNotice(raw, language: language)
        XCTAssertFalse(notice.message.isEmpty, "Empty notice for \(raw) (\(language))")
        XCTAssertFalse(
          notice.message.contains("FORGE_DESKTOP_"),
          "Leaked FORGE_DESKTOP_ for \(raw) (\(language)): \(notice.message)"
        )
        XCTAssertFalse(
          notice.message.contains(token),
          "Leaked internal detail \(token) for \(raw) (\(language)): \(notice.message)"
        )
        XCTAssertEqual(notice.diagnosticDetail, raw)
      }
    }

    let safeMessages = [
      "MEIO configuration updated.",
      "PREPIPE validation finished.",
      "MYEEXIST flag preserved.",
    ]
    for msg in safeMessages {
      let notice = ForgeBridgeErrorLocalizer.presentableNotice(msg, language: .en)
      XCTAssertEqual(
        notice.message,
        msg,
        "Expected word-bounded safe identifier to pass through unchanged: \(msg)"
      )
      XCTAssertNil(notice.diagnosticDetail)
    }
  }

  private func parseBridgeErrorStrings(locale: String) throws -> [String: String] {
    let url = repoRoot()
      .appendingPathComponent("apps/desktop-native/Sources/ForgeLocalization/Resources")
      .appendingPathComponent(locale)
      .appendingPathComponent("Localizable.strings")
    let content = try String(contentsOf: url, encoding: .utf8)
    let regex = try NSRegularExpression(
      pattern: #"^"(bridge\.error\.[^"]+)"\s*=\s*"((?:\\.|[^"\\])*)";"#,
      options: [.anchorsMatchLines]
    )
    let nsContent = content as NSString
    var result: [String: String] = [:]
    for match in regex.matches(in: content, range: NSRange(location: 0, length: nsContent.length))
    where match.numberOfRanges > 2 {
      result[nsContent.substring(with: match.range(at: 1))] =
        nsContent.substring(with: match.range(at: 2))
    }
    return result
  }

  private func extractFormatSpecifiers(from value: String) -> [String] {
    let pattern = #"%(?!%)(?:\d+\$)?[-+#0 ]*(?:\d+)?(?:\.\d+)?(?:hh|h|ll|l|q|z|t|j)?[@dDuUxXoOfFeEgGcCsSp]"#
    guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
    let nsValue = value as NSString
    return regex.matches(in: value, range: NSRange(location: 0, length: nsValue.length))
      .map { nsValue.substring(with: $0.range) }
      .sorted()
  }

  private func repoRoot() -> URL {
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()  // ForgeNativeTests
      .deletingLastPathComponent()  // Tests
      .deletingLastPathComponent()  // desktop-native
      .deletingLastPathComponent()  // apps
      .deletingLastPathComponent()  // repo root
  }

  private func collectRustSourceFiles(under root: URL) throws -> [URL] {
    guard let enumerator = FileManager.default.enumerator(
      at: root,
      includingPropertiesForKeys: [.isRegularFileKey],
      options: [.skipsHiddenFiles]
    ) else {
      return []
    }
    var results: [URL] = []
    for case let url as URL in enumerator {
      guard url.pathExtension == "rs", url.lastPathComponent != "tests.rs" else { continue }
      let values = try url.resourceValues(forKeys: [.isRegularFileKey])
      if values.isRegularFile == true {
        results.append(url)
      }
    }
    return results.sorted { $0.path < $1.path }
  }
}
