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
    XCTAssertEqual(disabled.badge, "已停用")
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

  func testMatchingOfficialPluginAndCatalogDeduplication() {
    let connected = [
      makePlugin(id: "forge-design", name: "Forge Design", ready: true),
      makePlugin(id: "pks-local", name: "Personal Knowledge Assistant", ready: true),
    ]
    let official = [
      makeOfficial(
        id: "forge-design",
        name: "Forge Design",
        version: "1.2.0",
        description: "Figma 与前端设计系统协作桥接",
        installedVersion: "1.1.0"
      ),
      makeOfficial(
        id: "official-pks",
        name: "Personal Knowledge Assistant",
        version: "1.0.0",
        description: "本地知识库检索与语义问答",
        installedVersion: "1.0.0"
      ),
      makeOfficial(
        id: "forge-linear",
        name: "Linear",
        version: "0.9.0",
        description: "同步 Linear Issue 与项目进度",
        installedVersion: nil
      ),
    ]

    let matchedById = PluginServiceDirectory.matchingOfficialPlugin(for: connected[0], in: official)
    XCTAssertEqual(matchedById?.pluginId, "forge-design")

    let matchedByName = PluginServiceDirectory.matchingOfficialPlugin(for: connected[1], in: official)
    XCTAssertEqual(matchedByName?.pluginId, "official-pks")

    let catalogOnly = PluginServiceDirectory.catalogOnlyOfficialPlugins(official, connected: connected)
    XCTAssertEqual(catalogOnly.map(\.pluginId), ["forge-linear"])
  }

  func testRowSubtitlePrioritizesAttentionThenOfficialDescriptionThenCapabilities() {
    let official = makeOfficial(
      id: "custom-design-ext",
      name: "Custom Design Sync",
      version: "1.0.0",
      description: "实时读取设计节点并同步规范",
      installedVersion: "1.0.0"
    )

    let unhealthy = makePlugin(id: "custom-design-ext", name: "Custom Design Sync", ready: false, health: "unauthorized")
    let unhealthyStatus = PluginServiceDirectory.actionableStatus(for: unhealthy)
    XCTAssertEqual(
      PluginServiceDirectory.rowSubtitle(for: unhealthy, official: official, status: unhealthyStatus),
      unhealthyStatus.summary
    )

    let unprobed = makePlugin(id: "custom-design-ext", name: "Custom Design Sync", enabled: true, ready: false, health: "unprobed")
    let unprobedStatus = PluginServiceDirectory.actionableStatus(for: unprobed)
    XCTAssertEqual(
      PluginServiceDirectory.rowSubtitle(for: unprobed, official: official, status: unprobedStatus),
      "实时读取设计节点并同步规范"
    )

    let withCaps = makePlugin(
      id: "custom-ci",
      name: "Custom CI",
      enabled: true,
      ready: false,
      health: "unprobed",
      capabilities: ["forge.custom.pull_requests", "forge.custom.issues", "forge.custom.releases", "forge.custom.actions"]
    )
    let withCapsStatus = PluginServiceDirectory.actionableStatus(for: withCaps)
    XCTAssertEqual(
      PluginServiceDirectory.rowSubtitle(for: withCaps, official: nil, status: withCapsStatus),
      "custom pull requests · custom issues · custom releases"
    )

    let bare = makePlugin(id: "custom", name: "Custom", enabled: true, ready: false, health: "unprobed")
    let bareStatus = PluginServiceDirectory.actionableStatus(for: bare)
    XCTAssertEqual(
      PluginServiceDirectory.rowSubtitle(for: bare, official: nil, status: bareStatus),
      bareStatus.summary
    )

    let disabledWithOfficial = makePlugin(
      id: "custom-design-ext",
      name: "Custom Design Sync",
      enabled: false,
      ready: false,
      lifecycle: "disabled",
      health: "unknown"
    )
    let disabledStatus = PluginServiceDirectory.actionableStatus(for: disabledWithOfficial)
    XCTAssertEqual(
      PluginServiceDirectory.rowSubtitle(
        for: disabledWithOfficial,
        official: official,
        status: disabledStatus
      ),
      "实时读取设计节点并同步规范"
    )
  }

  func testHumanizedPluginNamesDescriptionsAndCapabilitiesNeverExposeRawUnifiedJargon() {
    let pluginMgmt = makePlugin(
      id: "plugin_management",
      name: "Forge Plugin Management",
      enabled: true,
      ready: true,
      capabilities: [
        "unified-plugin-inventory-and-lifecycle",
        "external-plugin-registration-management",
        "plugin-capability-authorization-management",
      ]
    )
    let displayTitle = PluginServiceDirectory.localizedDisplayName(for: pluginMgmt)
    let subtitle = PluginServiceDirectory.rowSubtitle(
      for: pluginMgmt,
      official: nil,
      status: PluginServiceDirectory.actionableStatus(for: pluginMgmt)
    )
    let capLabels = PluginServiceDirectory.formattedCapabilityLabels(pluginMgmt.capabilities, limit: 6)

    XCTAssertEqual(displayTitle, "插件管理")
    XCTAssertFalse(subtitle.lowercased().contains("unified"))
    XCTAssertTrue(capLabels.allSatisfy { !$0.lowercased().contains("unified") })
    XCTAssertEqual(capLabels, ["插件清单与启停", "外部插件接入", "插件权限管理"])

    let fallbackLabel = PluginServiceDirectory.localizedCapabilityLabel("unified_sync_engine_v1")
    XCTAssertFalse(fallbackLabel.lowercased().contains("unified"))
    XCTAssertFalse(fallbackLabel.lowercased().contains("v1"))
    XCTAssertEqual(fallbackLabel, "sync engine")
  }

  func testArchitectureLayersSeparateDriversFromExternalConnectorsAndBadgeMcp() {
    let items: [ProjectPluginDetail] = [
      makePlugin(id: "computer", name: "Forge Computer", ready: true),
      makePlugin(id: "browser", name: "Browser", ready: true),
      makePlugin(id: "ios", name: "iOS Development", ready: true),
      makePlugin(id: "local_system", name: "Local System", ready: true),
      makePlugin(id: "app_store_connect", name: "App Store Connect", ready: true),
      makePlugin(id: "apple_ads", name: "Apple Ads", ready: true),
      makePlugin(id: "gmail", name: "Gmail", ready: true),
      makePlugin(id: "mail", name: "Mail", ready: true),
      makePlugin(id: "github", name: "GitHub", enabled: false, ready: false, lifecycle: "disabled", health: "disabled"),
      makePlugin(id: "mcp:figma", name: "Figma MCP", ready: true),
    ]

    let groups = PluginServiceDirectory.groupedByArchitectureLayer(items)
    XCTAssertEqual(groups.map(\.layer), [.drivers, .connectors])
    XCTAssertEqual(
      Set(groups[0].items.map(\.pluginId)),
      Set(["computer", "browser", "ios", "local_system"])
    )
    XCTAssertEqual(
      Set(groups[1].items.map(\.pluginId)),
      Set(["app_store_connect", "apple_ads", "gmail", "mail", "github", "mcp:figma"])
    )
    XCTAssertEqual(PluginServiceDirectory.connectorProtocolBadge(for: items.last!), "MCP")
    XCTAssertNil(PluginServiceDirectory.connectorProtocolBadge(for: items[0]))
  }

  private func makeOfficial(
    id: String,
    name: String,
    version: String,
    description: String,
    installedVersion: String?,
    compatible: Bool = true
  ) -> PluginManagementItem {
    PluginManagementItem(
      pluginId: id,
      name: name,
      version: version,
      description: description,
      compatible: compatible,
      compatibilityReason: nil,
      installedVersion: installedVersion,
      enabled: installedVersion != nil,
      authorizationCount: 0,
      authorizationExpiresAt: nil
    )
  }

  private func makePlugin(
    id: String,
    name: String,
    enabled: Bool = true,
    ready: Bool = true,
    lifecycle: String = "enabled",
    health: String = "ready",
    capabilities: [String] = [],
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
      capabilities: capabilities,
      actionCount: actionCount
    )
  }
}
