import XCTest

@testable import ForgeNative

final class ExternalMcpServerItemTests: XCTestCase {
  func testDecodesHttpAndStdioServersAndBuildsUpsertPayload() throws {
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
          "oauthSupported": true,
          "requireHumanConfirmationForMutations": true
        },
        {
          "id": "local-fs",
          "title": "Local FS",
          "enabled": false,
          "transport": "stdio",
          "command": "npx",
          "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
          "requireHumanConfirmationForMutations": true
        }
      ]
      """.data(using: .utf8)!

    let items = try JSONDecoder().decode([ExternalMcpServerItem].self, from: json)
    XCTAssertEqual(items.count, 2)

    let http = items[0]
    XCTAssertEqual(http.transportLabel, "HTTP")
    XCTAssertEqual(http.endpointSummary, "https://mcp.linear.app/mcp")
    let httpPayload = http.upsertPayload()
    XCTAssertEqual(httpPayload["id"] as? String, "linear")
    XCTAssertEqual(httpPayload["transport"] as? String, "http")
    XCTAssertEqual(httpPayload["url"] as? String, "https://mcp.linear.app/mcp")
    XCTAssertEqual(httpPayload["bearerTokenEnvVar"] as? String, "LINEAR_TOKEN")
    XCTAssertNil(httpPayload["command"])

    let stdio = items[1]
    XCTAssertEqual(stdio.transportLabel, "stdio")
    XCTAssertEqual(
      stdio.endpointSummary,
      "npx -y @modelcontextprotocol/server-filesystem /tmp"
    )
    let stdioPayload = stdio.upsertPayload()
    XCTAssertEqual(stdioPayload["transport"] as? String, "stdio")
    XCTAssertEqual(stdioPayload["command"] as? String, "npx")
    XCTAssertEqual(stdioPayload["enabled"] as? Bool, false)
    XCTAssertNil(stdioPayload["url"])
  }
}
