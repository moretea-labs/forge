import XCTest

@testable import ForgeNative

final class RequirementCreationSafetyTests: XCTestCase {
  func testValidateCriteriaAllows33And50ItemsWithoutTruncationAndRejects51() {
    var criteria33 = (1...32).map { "criterion-\($0)" }
    criteria33.append("不得发布")
    XCTAssertNil(CreateRequirementSheet.validateCriteria(criteria33))

    var criteria50 = (1...49).map { "criterion-\($0)" }
    criteria50.append("不得发布")
    XCTAssertNil(CreateRequirementSheet.validateCriteria(criteria50))

    let criteria51 = (1...51).map { "criterion-\($0)" }
    let errorMsg = CreateRequirementSheet.validateCriteria(criteria51)
    XCTAssertNotNil(errorMsg)
    XCTAssertTrue(errorMsg?.contains("51") == true)
  }

  func testValidateCriteriaRejectsLineExceeding500Utf8Bytes() {
    let longLine = String(repeating: "a", count: 501)
    let errorMsg = CreateRequirementSheet.validateCriteria(["ok", longLine])
    XCTAssertNotNil(errorMsg)
    XCTAssertTrue(errorMsg?.contains("2") == true)
  }

  func testValidateCriteriaRejectsMultibyteUtf8LineOver500Bytes() {
    let exactLimit = String(repeating: "测", count: 166)  // 498 UTF-8 bytes
    XCTAssertNil(CreateRequirementSheet.validateCriteria([exactLimit]))

    let overLimit = String(repeating: "测", count: 167)  // 501 UTF-8 bytes
    let errorMsg = CreateRequirementSheet.validateCriteria(["ok", overLimit])
    XCTAssertNotNil(errorMsg)
    XCTAssertTrue(errorMsg?.contains("2") == true)
  }
}
