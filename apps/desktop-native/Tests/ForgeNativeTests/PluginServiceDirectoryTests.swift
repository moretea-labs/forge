import XCTest
@testable import ForgeNative

final class PluginServiceDirectoryTests: XCTestCase {
  func testCategorizesPluginsIntoUserFacingServiceGroups() {
    let plugins: [ProjectPluginDetail] = [
      makePlugin(id: "github", name: "GitHub", ready: true),
      makePlugin(id: "ios-runtime", name: "iOS Development", ready: true),
      makePlugin(id: "pks-knowledge", name: "Personal Knowledge System", ready: true),
      makePlugin(id: "browser-automation", name: "Browser", ready: false, health: "degraded"),
    ]

    let groups = PluginServiceDirectory.grouped(plugins)
    XCTAssertEqual(
      groups.map(\.category),
      [.connectedServices, .developmentEnvironment, .knowledgeSources, .automation]
    )
    XCTAssertEqual(groups[0].items.map(\.pluginId), ["github"])
    XCTAssertEqual(groups[1].items.map(\.pluginId), ["ios-runtime"])
    XCTAssertEqual(groups[2].items.map(\.pluginId), ["pks-knowledge"])
    XCTAssertEqual(groups[3].items.map(\.pluginId), ["browser-automation"])
  }

  func testActionableStatusNeverExposesActionCountsAndProvidesRepairEntryWhenNotReady() {
    let ready = PluginServiceDirectory.actionableStatus(
      for: makePlugin(id: "gmail", name: "Gmail", ready: true, actionCount: 190)
    )
    XCTAssertEqual(ready.badge, "已就绪")
    XCTAssertNil(ready.repairActionTitle)
    XCTAssertFalse(ready.summary.contains("190"))
    XCTAssertFalse(ready.summary.contains("项操作"))

    let authNeeded = PluginServiceDirectory.actionableStatus(
      for: makePlugin(id: "asc", name: "App Store Connect", ready: false, health: "unauthorized", actionCount: 42)
    )
    XCTAssertEqual(authNeeded.badge, "需要授权")
    XCTAssertEqual(authNeeded.repairActionTitle, "刷新诊断")
    XCTAssertTrue(authNeeded.needsAttention)
    XCTAssertFalse(authNeeded.summary.contains("42"))

    let broken = PluginServiceDirectory.actionableStatus(
      for: makePlugin(id: "browser", name: "Browser", ready: false, health: "unhealthy", actionCount: 25)
    )
    XCTAssertEqual(broken.badge, "需要修复")
    XCTAssertEqual(broken.repairActionTitle, "重新诊断")
    XCTAssertTrue(broken.needsAttention)

    let disabled = PluginServiceDirectory.actionableStatus(
      for: makePlugin(id: "resend", name: "Resend", enabled: false, ready: false, lifecycle: "disabled", health: "unknown")
    )
    XCTAssertEqual(disabled.badge, "已禁用")
    XCTAssertEqual(disabled.repairActionTitle, "重新检查")
    XCTAssertFalse(disabled.needsAttention)

    let unprobed = PluginServiceDirectory.actionableStatus(
      for: makePlugin(id: "agentmail", name: "AgentMail", enabled: true, ready: false, lifecycle: "enabled", health: "unprobed")
    )
    XCTAssertEqual(unprobed.badge, "已启用")
    XCTAssertFalse(unprobed.needsAttention)
    XCTAssertFalse(unprobed.summary.lowercased().contains("unprobed"))
  }

  func testPluginsPaneUsesServiceGroupingAndNeverDisplaysActionCountInPrimaryRow() throws {
    let testFile = URL(fileURLWithPath: #filePath)
    let packageRoot = testFile
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
    let sourceURL = packageRoot.appendingPathComponent("Sources/ForgeNative/UI/LibraryWorkspaceViews.swift")
    let source = try String(contentsOf: sourceURL, encoding: .utf8)

    XCTAssertTrue(source.contains("PluginServiceDirectory.grouped("))
    XCTAssertTrue(source.contains("PluginServiceDirectory.actionableStatus(for:"))
    XCTAssertFalse(
      source.contains(#"\(item.actionCount) 项操作"#),
      "PluginsPane primary row must show actionable service status rather than raw action counts (#744 item 13)"
    )
  }

  private func makePlugin(
    id: String,
    name: String,
    enabled: Bool = true,
    ready: Bool = true,
    lifecycle: String = "enabled",
    health: String = "ready",
    actionCount: Int = 10
  ) -> ProjectPluginDetail {
    ProjectPluginDetail(
      pluginId: id,
      displayName: name,
      pluginVersion: "1.0.0",
      provider: nil,
      enabled: enabled,
      lifecycle: lifecycle,
      health: health,
      ready: ready,
      capabilities: [],
      actionCount: actionCount
    )
  }
}
