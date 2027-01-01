import XCTest

@testable import ForgeNative

final class ExternalMcpServerItemTests: XCTestCase {
  func testDecodesHttpAndStdioServersAndBuildsUpsertPayloadWithFullFidelity() throws {
    let json = """
      [
        {
          "id": "linear",
          "title": "Linear",
          "description": "Issue tracking",
          "enabled": true,
          "transport": "http",
          "url": "https://mcp.linear.app/mcp",
          "bearerTokenEnvVar": "LINEAR_TOKEN",
          "bearerTokenFile": {
            "path": "~/.config/linear/token.json",
            "jsonKey": "auth.accessToken"
          },
          "headers": {
            "X-Workspace": "forge",
            "X-Region": "jp"
          },
          "oauthSupported": true,
          "requireHumanConfirmationForMutations": true
        },
        {
          "id": "local-fs",
          "title": "Local FS",
          "enabled": false,
          "transport": "stdio",
          "command": "npx",
          "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/dev/My Projects"],
          "envKeys": ["FS_ROOT", "LOG_LEVEL"],
          "requireHumanConfirmationForMutations": true
        }
      ]
      """.data(using: .utf8)!

    let items = try JSONDecoder().decode([ExternalMcpServerItem].self, from: json)
    XCTAssertEqual(items.count, 2)

    let http = items[0]
    XCTAssertEqual(http.transportLabel, "HTTP")
    XCTAssertEqual(http.endpointSummary, "https://mcp.linear.app/mcp")
    XCTAssertEqual(
      http.bearerTokenFile,
      ExternalMcpBearerTokenFileRef(
        path: "~/.config/linear/token.json", jsonKey: "auth.accessToken")
    )
    XCTAssertEqual(http.headers, ["X-Workspace": "forge", "X-Region": "jp"])
    XCTAssertEqual(http.oauthSupported, true)

    let httpPayload = http.upsertPayload()
    XCTAssertEqual(httpPayload["id"] as? String, "linear")
    XCTAssertEqual(httpPayload["transport"] as? String, "http")
    XCTAssertEqual(httpPayload["url"] as? String, "https://mcp.linear.app/mcp")
    XCTAssertEqual(httpPayload["bearerTokenEnvVar"] as? String, "LINEAR_TOKEN")
    let tokenFile = httpPayload["bearerTokenFile"] as? [String: Any]
    XCTAssertEqual(tokenFile?["path"] as? String, "~/.config/linear/token.json")
    XCTAssertEqual(tokenFile?["jsonKey"] as? String, "auth.accessToken")
    XCTAssertEqual(
      httpPayload["headers"] as? [String: String], ["X-Workspace": "forge", "X-Region": "jp"])
    XCTAssertEqual(httpPayload["oauthSupported"] as? Bool, true)
    XCTAssertNil(httpPayload["command"])

    let stdio = items[1]
    XCTAssertEqual(stdio.transportLabel, "stdio")
    XCTAssertEqual(
      stdio.endpointSummary,
      "npx -y @modelcontextprotocol/server-filesystem \"/Users/dev/My Projects\""
    )
    XCTAssertEqual(stdio.envKeys, ["FS_ROOT", "LOG_LEVEL"])
    let stdioPayload = stdio.upsertPayload()
    XCTAssertEqual(stdioPayload["transport"] as? String, "stdio")
    XCTAssertEqual(stdioPayload["command"] as? String, "npx")
    XCTAssertEqual(stdioPayload["envKeys"] as? [String], ["FS_ROOT", "LOG_LEVEL"])
    XCTAssertEqual(stdioPayload["enabled"] as? Bool, false)
    XCTAssertNil(stdioPayload["url"])
  }

  func testShellArgsParseAndFormatRoundTripWithSpacesQuotesAndEscapes() {
    let original = [
      "-y",
      "--root=/Users/greyson/My Folder/sub dir",
      "--label",
      "hello \"world\"",
      "plain",
    ]
    let formatted = ExternalMcpServerItem.formatShellArgs(original)
    XCTAssertEqual(ExternalMcpServerItem.parseShellArgs(formatted), original)

    let singleAndEscaped = ExternalMcpServerItem.parseShellArgs(
      "--dir '/Volumes/Data Drive/notes' --file my\\ file.txt"
    )
    XCTAssertEqual(
      singleAndEscaped, ["--dir", "/Volumes/Data Drive/notes", "--file", "my file.txt"])
  }

  func testProbeResultDecodesStructuredDetailStatusLatencyAndMissingEnvKeys() {
    let missingCmd = ExternalMcpProbeResult.decode(from: [
      "ok": false,
      "status": "command_missing",
      "latencyMs": 12,
      "detail": "Stdio MCP command not found or not executable: uvx",
    ])
    XCTAssertFalse(missingCmd.ok)
    XCTAssertEqual(missingCmd.status, "command_missing")
    XCTAssertEqual(missingCmd.latencyMs, 12)
    XCTAssertEqual(missingCmd.detail, "Stdio MCP command not found or not executable: uvx")
    XCTAssertEqual(missingCmd.message, "Stdio MCP command not found or not executable: uvx")

    let missingCred = ExternalMcpProbeResult.decode(from: [
      "ok": false,
      "status": "credential_missing",
      "missingEnvKeys": ["LINEAR_TOKEN", "TEAM_ID"],
      "detail": "Configured bearer credential unavailable",
    ])
    XCTAssertFalse(missingCred.ok)
    XCTAssertEqual(missingCred.status, "credential_missing")
    XCTAssertEqual(missingCred.missingEnvKeys, ["LINEAR_TOKEN", "TEAM_ID"])
    XCTAssertTrue(missingCred.message.contains("Configured bearer credential unavailable"))
    XCTAssertTrue(missingCred.message.contains("LINEAR_TOKEN, TEAM_ID"))

    let ready = ExternalMcpProbeResult.decode(from: [
      "ok": true,
      "status": "ready",
      "toolCount": 14,
      "latencyMs": 85,
      "detail": "MCP handshake succeeded (14 tools).",
    ])
    XCTAssertTrue(ready.ok)
    XCTAssertEqual(ready.status, "ready")
    XCTAssertEqual(ready.toolCount, 14)
    XCTAssertEqual(ready.latencyMs, 85)
    XCTAssertTrue(ready.message.contains("14"))
    XCTAssertTrue(ready.message.contains("85ms"))
  }

  func testToolsListOutcomeDecodesToolsAndHints() {
    let outcome = ExternalMcpToolsListOutcome.decode(from: [
      "id": "linear",
      "totalCount": 2,
      "tools": [
        [
          "name": "list_issues",
          "description": "List team issues",
          "readOnlyHint": true,
        ],
        [
          "name": "delete_issue",
          "description": "Delete an issue",
          "destructiveHint": true,
        ],
      ],
    ])
    XCTAssertTrue(outcome.ok)
    XCTAssertEqual(outcome.totalCount, 2)
    XCTAssertEqual(outcome.tools.count, 2)
    XCTAssertEqual(outcome.tools[0].name, "list_issues")
    XCTAssertEqual(outcome.tools[0].readOnlyHint, true)
    XCTAssertEqual(outcome.tools[1].destructiveHint, true)
  }

  func testSearchAndStatusFilterMatchExternalMcpServersAndFailedProbes() {
    let server = ExternalMcpServerItem(
      id: "linear-mcp",
      title: "Linear",
      description: "Issue tracker",
      enabled: true,
      transport: "http",
      url: "https://mcp.linear.app/mcp"
    )
    let failedProbe = ExternalMcpProbeResult(
      ok: false,
      status: "credential_missing",
      detail: "Missing LINEAR_TOKEN",
      message: "Missing LINEAR_TOKEN"
    )
    XCTAssertTrue(server.matchesSearch("linear"))
    XCTAssertTrue(server.matchesSearch("mcp.linear.app"))
    XCTAssertTrue(server.matchesSearch("LINEAR_TOKEN", probe: failedProbe))
    XCTAssertFalse(server.matchesSearch("github", probe: failedProbe))

    XCTAssertTrue(server.matchesStatusFilter(.all, probe: failedProbe))
    XCTAssertTrue(server.matchesStatusFilter(.enabled, probe: failedProbe))
    XCTAssertFalse(server.matchesStatusFilter(.disabled, probe: failedProbe))
    XCTAssertTrue(server.matchesStatusFilter(.attention, probe: failedProbe))
    XCTAssertFalse(server.matchesStatusFilter(.attention, probe: nil))
  }

  func testEnvKeysParseAndFormatRoundTripAndDeduplicates() {
    let parsed = ExternalMcpServerItem.parseEnvKeys("  FS_ROOT, LOG_LEVEL\nFS_ROOT  OPENAI_API_KEY , ")
    XCTAssertEqual(parsed, ["FS_ROOT", "LOG_LEVEL", "OPENAI_API_KEY"])
    XCTAssertEqual(
      ExternalMcpServerItem.formatEnvKeys(parsed),
      "FS_ROOT, LOG_LEVEL, OPENAI_API_KEY"
    )
    XCTAssertEqual(ExternalMcpServerItem.parseEnvKeys("   \n , "), [])
  }

  func testProbeResultDecodesAuthRequiredAndUnreachableWithHttpStatusAndOAuthChallenge() {
    let authRequired = ExternalMcpProbeResult.decode(from: [
      "ok": false,
      "status": "auth_required",
      "httpStatus": 401,
      "oauthChallenge": true,
      "latencyMs": 42,
      "detail": "Server requires OAuth bearer token",
    ])
    XCTAssertFalse(authRequired.ok)
    XCTAssertEqual(authRequired.status, "auth_required")
    XCTAssertEqual(authRequired.httpStatus, 401)
    XCTAssertTrue(authRequired.oauthChallenge)
    XCTAssertEqual(authRequired.latencyMs, 42)
    XCTAssertFalse(authRequired.localizedStatusLabel.isEmpty)
    XCTAssertNotEqual(authRequired.localizedStatusLabel, "auth_required")

    let unreachable = ExternalMcpProbeResult.decode(from: [
      "ok": false,
      "status": "unreachable",
      "httpStatus": 503,
      "oauthChallenge": false,
      "detail": "Connection refused",
    ])
    XCTAssertFalse(unreachable.ok)
    XCTAssertEqual(unreachable.status, "unreachable")
    XCTAssertEqual(unreachable.httpStatus, 503)
    XCTAssertFalse(unreachable.oauthChallenge)
    XCTAssertFalse(unreachable.localizedStatusLabel.isEmpty)
    XCTAssertNotEqual(unreachable.localizedStatusLabel, "unreachable")
  }
}
