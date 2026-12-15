import ForgeExtensionHost
import XCTest

@testable import ForgeNative

final class ForgeInstalledComponentPreviewTests: XCTestCase {
  @MainActor
  func testSyntheticPayloadUsesExactManifestWithoutRealData() throws {
    let component = manifest(
      template: #"{"blocks":[{"type":"text","text":"{{item}} / {{label}}"}]}"#)
    let payload = try XCTUnwrap(ForgeInstalledComponentPreview.syntheticPayload(for: component))
    XCTAssertEqual(payload.componentId, component.id)
    XCTAssertEqual(payload.payloadJSON, #"{"item":"示例数据","label":"示例数据"}"#)
    let document = try XCTUnwrap(
      ForgeSDUIDocument.parse(
        payloadJSON: payload.payloadJSON, manifestTemplate: component.template)
    )
    XCTAssertEqual(document.nodes, [.text("示例数据 / 示例数据", style: "body", tone: .neutral)])
    XCTAssertFalse(component.enabled)
  }

  @MainActor
  func testStaticTemplatePreviewsWithoutInventingPayloadFields() throws {
    let component = manifest(template: #"{"blocks":[{"type":"text","text":"示例"}]}"#)
    let payload = try XCTUnwrap(ForgeInstalledComponentPreview.syntheticPayload(for: component))
    XCTAssertEqual(payload.payloadJSON, "{}")
  }

  @MainActor
  func testMalformedLargeAndWebTemplatesDoNotPreview() {
    XCTAssertNil(
      ForgeInstalledComponentPreview.syntheticPayload(for: manifest(template: "{not json}")))
    XCTAssertNil(
      ForgeInstalledComponentPreview.syntheticPayload(
        for: manifest(template: String(repeating: "x", count: 65_537))))
    XCTAssertNil(
      ForgeInstalledComponentPreview.syntheticPayload(
        for: manifest(template: "<script></script>", renderer: .sandboxedWeb)))
  }

  private func manifest(template: String, renderer: ForgeComponentRendererKind = .declarativeJSON)
    -> ForgeComponentManifest
  {
    ForgeComponentManifest(
      id: "sample-component", version: 1, enabled: false, title: "测试组件",
      description: "", renderer: renderer, template: template, updatedAt: "2026-12-13"
    )
  }
}
