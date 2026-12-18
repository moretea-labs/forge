import XCTest

@testable import ForgeNative

final class ForgeLocalizationTests: XCTestCase {
  private var resourcesRoot: URL {
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeLocalization/Resources")
  }

  private func parseStringsFile(at url: URL) throws -> (dict: [String: String], duplicates: [String]) {
    let text = try String(contentsOf: url, encoding: .utf8)
    let regex = try NSRegularExpression(
      pattern: #"^\s*"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"\s*;\s*$"#,
      options: [.anchorsMatchLines]
    )
    let nsText = text as NSString
    let matches = regex.matches(in: text, range: NSRange(location: 0, length: nsText.length))
    var dict: [String: String] = [:]
    var duplicates: [String] = []
    for match in matches {
      let key = nsText.substring(with: match.range(at: 1))
      let val = nsText.substring(with: match.range(at: 2))
      if dict[key] != nil {
        duplicates.append(key)
      }
      dict[key] = val
    }
    return (dict, duplicates)
  }

  func testChineseAndEnglishStringTablesHaveFullKeyParityAndNonEmptyValues() throws {
    let zhURL = resourcesRoot.appendingPathComponent("zh-Hans.lproj/Localizable.strings")
    let enURL = resourcesRoot.appendingPathComponent("en.lproj/Localizable.strings")
    XCTAssertTrue(FileManager.default.fileExists(atPath: zhURL.path))
    XCTAssertTrue(FileManager.default.fileExists(atPath: enURL.path))

    let zh = try parseStringsFile(at: zhURL)
    let en = try parseStringsFile(at: enURL)

    XCTAssertGreaterThanOrEqual(zh.dict.count, 100, "Expected populated zh-Hans string table")
    XCTAssertTrue(zh.duplicates.isEmpty, "Duplicate zh-Hans keys: \(zh.duplicates)")
    XCTAssertTrue(en.duplicates.isEmpty, "Duplicate en keys: \(en.duplicates)")

    let zhKeys = Set(zh.dict.keys)
    let enKeys = Set(en.dict.keys)
    let missingInEn = zhKeys.subtracting(enKeys).sorted()
    let missingInZh = enKeys.subtracting(zhKeys).sorted()

    XCTAssertTrue(missingInEn.isEmpty, "Keys missing in en.lproj: \(missingInEn)")
    XCTAssertTrue(missingInZh.isEmpty, "Keys missing in zh-Hans.lproj: \(missingInZh)")

    for (k, v) in zh.dict {
      XCTAssertFalse(v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, "Empty zh-Hans value for \(k)")
    }
    for (k, v) in en.dict {
      XCTAssertFalse(v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, "Empty en value for \(k)")
    }
  }

  func testRuntimeLookupResolvesChineseEnglishAndFormattedStrings() {
    XCTAssertEqual(L10n.t("settings.backToApp", language: .zhHans), "返回应用")
    XCTAssertEqual(L10n.t("settings.backToApp", language: .en), "Back to App")

    XCTAssertEqual(L10n.t("nav.bot", language: .zhHans), "对话")
    XCTAssertEqual(L10n.t("nav.bot", language: .en), "Chat")

    XCTAssertEqual(L10n.t("sidebar.pinned", language: .zhHans), "已置顶")
    XCTAssertEqual(L10n.t("sidebar.pinned", language: .en), "Pinned")

    XCTAssertEqual(
      L10n.t("shell.returnToBot", language: .zhHans, "Forge Bot"),
      "返回 Forge Bot"
    )
    XCTAssertEqual(
      L10n.t("shell.returnToBot", language: .en, "Forge Bot"),
      "Back to Forge Bot"
    )

    XCTAssertEqual(
      L10n.t("menubar.activeTasks", language: .en, 3),
      "Active Tasks (3)"
    )
  }

  @MainActor
  func testLanguageStoreLiveSwitchingUpdatesResolvedTitles() {
    let store = ForgeLanguageStore.shared
    let original = store.language
    defer { store.language = original }

    store.language = .en
    XCTAssertEqual(DetaillessDestination.settings.title, "Settings")
    XCTAssertEqual(SettingsTab.general.title, "Appearance & General")
    XCTAssertEqual(ForgeAppearanceMode.dark.title, "Dark")

    store.language = .zhHans
    XCTAssertEqual(DetaillessDestination.settings.title, "设置")
    XCTAssertEqual(SettingsTab.general.title, "外观与通用")
    XCTAssertEqual(ForgeAppearanceMode.dark.title, "暗色")
  }
}
