import ForgeExtensionHost
import Foundation
import XCTest

@testable import ForgeNative

final class JSONNumberVsBoolDecodingTests: XCTestCase {
  func testSDUITableKeepsNumericZeroAndOneDistinctFromBooleans() throws {
    let json = """
      {
        "type": "table",
        "headers": ["impressions", "downloads", "active", "archived"],
        "rows": [[0, 1, true, false]]
      }
      """
    let doc = try XCTUnwrap(ForgeSDUIDocument.parse(payloadJSON: json))
    guard case .table(let headers, let rows) = doc.nodes.first else {
      return XCTFail("Expected table node")
    }
    XCTAssertEqual(headers, ["impressions", "downloads", "active", "archived"])
    XCTAssertEqual(rows, [["0", "1", "true", "false"]])
  }

  func testWorkflowConfigValueFromAnyPreservesNumericZeroAndOne() throws {
    let data = try XCTUnwrap("{\"zero\": 0, \"one\": 1, \"yes\": true, \"no\": false}".data(using: .utf8))
    let dict = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])

    XCTAssertEqual(WorkflowConfigValue.fromAny(try XCTUnwrap(dict["zero"])), .number(0))
    XCTAssertEqual(WorkflowConfigValue.fromAny(try XCTUnwrap(dict["one"])), .number(1))
    XCTAssertEqual(WorkflowConfigValue.fromAny(try XCTUnwrap(dict["yes"])), .bool(true))
    XCTAssertEqual(WorkflowConfigValue.fromAny(try XCTUnwrap(dict["no"])), .bool(false))
  }
}
