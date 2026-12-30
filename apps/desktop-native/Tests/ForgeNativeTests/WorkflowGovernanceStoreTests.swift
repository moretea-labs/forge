import Foundation
import XCTest

@testable import ForgeNative

final class WorkflowGovernanceStoreTests: XCTestCase {
  func testParseConfigSchemaSortsKeysAndAppliesDefaults() {
    let raw: [String: Any] = [
      "zebra": [
        "type": "number",
        "title": "Zebra Limit",
        "description": "Max items",
        "required": true,
        "default": 42,
        "enum": [10, 42],
        "secret": false,
      ],
      "alpha": [
        "secret": true,
      ],
      "invalid": "not-a-dictionary",
    ]

    let specs = WorkflowGovernanceStore.parseConfigSchema(raw)
    XCTAssertEqual(specs.map(\.key), ["alpha", "zebra"])

    XCTAssertEqual(specs[0].type, "string")
    XCTAssertEqual(specs[0].title, "alpha")
    XCTAssertNil(specs[0].description)
    XCTAssertFalse(specs[0].required)
    XCTAssertNil(specs[0].defaultValue)
    XCTAssertTrue(specs[0].enumOptions.isEmpty)
    XCTAssertTrue(specs[0].secret)

    XCTAssertEqual(specs[1].type, "number")
    XCTAssertEqual(specs[1].title, "Zebra Limit")
    XCTAssertEqual(specs[1].description, "Max items")
    XCTAssertTrue(specs[1].required)
    XCTAssertEqual(specs[1].defaultValue, .number(42))
    XCTAssertEqual(specs[1].enumOptions, ["10", "42"])
    XCTAssertFalse(specs[1].secret)
  }

  func testParseBindingsContractSortsKeysAndAppliesDefaults() {
    let raw: [String: Any] = [
      "repo": [
        "kind": "repository",
        "title": "Target Repo",
        "description": "Bound repository",
        "required": true,
        "capability": "repo.read",
        "scopes": ["read", "write"],
      ],
      "fallback": [:] as [String: Any],
      "skip": 123,
    ]

    let bindings = WorkflowGovernanceStore.parseBindingsContract(raw)
    XCTAssertEqual(bindings.map(\.key), ["fallback", "repo"])

    XCTAssertEqual(bindings[0].kind, "capability")
    XCTAssertEqual(bindings[0].title, "fallback")
    XCTAssertFalse(bindings[0].required)
    XCTAssertNil(bindings[0].capability)
    XCTAssertTrue(bindings[0].scopes.isEmpty)

    XCTAssertEqual(bindings[1].kind, "repository")
    XCTAssertEqual(bindings[1].title, "Target Repo")
    XCTAssertEqual(bindings[1].description, "Bound repository")
    XCTAssertTrue(bindings[1].required)
    XCTAssertEqual(bindings[1].capability, "repo.read")
    XCTAssertEqual(bindings[1].scopes, ["read", "write"])
  }

  func testParseConfigUiJSONHandlesNullStringsAndObjects() {
    XCTAssertNil(WorkflowGovernanceStore.parseConfigUiJSON(nil))
    XCTAssertNil(WorkflowGovernanceStore.parseConfigUiJSON(NSNull()))
    XCTAssertNil(WorkflowGovernanceStore.parseConfigUiJSON("   \n  "))
    XCTAssertEqual(
      WorkflowGovernanceStore.parseConfigUiJSON("{\"layout\":\"compact\"}"),
      "{\"layout\":\"compact\"}"
    )
    XCTAssertEqual(
      WorkflowGovernanceStore.parseConfigUiJSON(["b": 2, "a": 1]),
      "{\"a\":1,\"b\":2}"
    )
  }

  func testParseConfigStateDecodesValuesBindingsAndUpdatedAt() throws {
    XCTAssertNil(WorkflowGovernanceStore.parseConfigState(nil))
    let data = try XCTUnwrap(
      """
      {
        "values": { "retries": 3, "enabled": true },
        "bindings": { "primary": "cap.a" },
        "updatedAt": "2026-12-24T00:00:00Z"
      }
      """.data(using: .utf8)
    )
    let raw = try XCTUnwrap(JSONSerialization.jsonObject(with: data))
    let state = try XCTUnwrap(WorkflowGovernanceStore.parseConfigState(raw))

    XCTAssertEqual(state.values["retries"], .number(3))
    XCTAssertEqual(state.values["enabled"], .bool(true))
    XCTAssertEqual(state.bindings, ["primary": "cap.a"])
    XCTAssertEqual(state.updatedAt, "2026-12-24T00:00:00Z")
  }

  func testWorkflowCatalogItemsSkipsBlankIdsAndIgnoresBooleanRevision() throws {
    let data = try XCTUnwrap(
      """
      {
        "workflows": [
          { "descriptor": { "workflowId": "   " } },
          {
            "workflowId": "wf.bool_rev",
            "revision": true,
            "status": "active",
            "scope": { "kind": "project", "projectId": "proj_1" }
          },
          {
            "descriptor": { "workflowId": "wf.num_rev", "version": "2.1", "title": "Numeric" },
            "revision": 7,
            "package": {
              "tags": ["ops"],
              "publisher": { "kind": "official" },
              "risk": { "level": "low", "requiresApproval": false }
            }
          }
        ]
      }
      """.data(using: .utf8)
    )
    let raw = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    let items = WorkflowGovernanceStore.workflowCatalogItems(raw)

    XCTAssertEqual(items.map(\.workflowId), ["wf.bool_rev", "wf.num_rev"])
    XCTAssertNil(items[0].revision)
    XCTAssertEqual(items[0].scopeKind, "project")
    XCTAssertEqual(items[0].scopeProjectId, "proj_1")
    XCTAssertEqual(items[0].status, "active")

    XCTAssertEqual(items[1].revision, 7)
    XCTAssertEqual(items[1].version, "2.1")
    XCTAssertEqual(items[1].title, "Numeric")
    XCTAssertEqual(items[1].tags, ["ops"])
    XCTAssertEqual(items[1].publisherKind, "official")
    XCTAssertEqual(items[1].riskLevel, "low")
    XCTAssertFalse(items[1].requiresApproval)
  }

  func testEventAutomationRulesHandlesFallbacksAndDisabledStates() {
    let raw: [String: Any] = [
      "rules": [
        [
          "ruleId": "r1",
          "name": "On PR Open",
          "eventType": "pr.opened",
          "enabled": false,
          "targetWorkflowId": "wf.review",
        ],
        [
          "id": "r2",
          "title": "On Release",
          "trigger": "release.published",
          "status": "Disabled",
          "action": "notify",
        ],
        [:] as [String: Any],
      ]
    ]

    let rules = WorkflowGovernanceStore.eventAutomationRules(raw)
    XCTAssertEqual(rules.count, 3)

    XCTAssertEqual(rules[0].id, "r1")
    XCTAssertEqual(rules[0].name, "On PR Open")
    XCTAssertEqual(rules[0].eventType, "pr.opened")
    XCTAssertFalse(rules[0].enabled)
    XCTAssertEqual(rules[0].targetSummary, "wf.review")

    XCTAssertEqual(rules[1].id, "r2")
    XCTAssertEqual(rules[1].name, "On Release")
    XCTAssertEqual(rules[1].eventType, "release.published")
    XCTAssertFalse(rules[1].enabled)
    XCTAssertEqual(rules[1].targetSummary, "notify")

    XCTAssertEqual(rules[2].id, "rule-2")
    XCTAssertEqual(rules[2].name, "rule-2")
    XCTAssertEqual(rules[2].eventType, "event")
    XCTAssertTrue(rules[2].enabled)
    XCTAssertNil(rules[2].targetSummary)
  }

  func testMergeWorkflowCatalogsPreservesOrderAndPrefersProjectOverride() {
    let controller = WorkflowGovernanceStore.workflowCatalogItems([
      "workflows": [
        ["workflowId": "wf.a", "status": "inactive"],
        ["workflowId": "wf.b", "status": "active"],
      ]
    ])
    let project = WorkflowGovernanceStore.workflowCatalogItems([
      "workflows": [
        ["workflowId": "wf.b", "status": "project_override"],
        ["workflowId": "wf.c", "status": "active"],
      ]
    ])

    let merged = WorkflowGovernanceStore.mergeWorkflowCatalogs(
      controller: controller, project: project
    )
    XCTAssertEqual(merged.map(\.workflowId), ["wf.a", "wf.b", "wf.c"])
    XCTAssertEqual(merged[1].status, "project_override")
  }

  func testBuiltinReleaseGrowthWorkflowsExposeLocalizedMetadataAndEffectFlags() {
    let items = WorkflowGovernanceStore.workflowCatalogItems([
      "workflows": [
        ["workflowId": "agentmail.mail-watch-event", "status": "active"],
        ["workflowId": "appstore.observe-release", "status": "active"],
        ["workflowId": "x.observe-post-metrics", "status": "active"],
        ["workflowId": "x.publish-post", "status": "active"],
        ["workflowId": "x.reply-to-comment", "status": "active"],
      ]
    ])
    XCTAssertEqual(items.count, 5)
    for item in items {
      XCTAssertNotEqual(item.displayTitle, item.workflowId, "Missing displayTitle for \(item.workflowId)")
      XCTAssertFalse(item.displayTitle.hasPrefix("workflow.catalog.builtin."))
      let desc = item.localizedDescription ?? ""
      XCTAssertFalse(desc.isEmpty, "Missing localizedDescription for \(item.workflowId)")
      XCTAssertFalse(desc.hasPrefix("workflow.catalog.builtin."))
    }
    let effectIds = items.filter(\.isRemoteWriteEffectWorkflow).map(\.workflowId)
    XCTAssertEqual(effectIds, ["x.publish-post", "x.reply-to-comment"])
  }
}
