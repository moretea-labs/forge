import XCTest
@testable import ForgeNative

final class ProviderConfigTests: XCTestCase {
  func testCanonicalProtocolNormalizesLegacyAndStandardNames() {
    XCTAssertEqual(ApiProviderConfigHelpers.canonicalProtocol("openai"), "openai")
    XCTAssertEqual(ApiProviderConfigHelpers.canonicalProtocol("openai_chat"), "openai")
    XCTAssertEqual(ApiProviderConfigHelpers.canonicalProtocol("chat_completions"), "openai")
    XCTAssertEqual(ApiProviderConfigHelpers.canonicalProtocol("responses"), "responses")
    XCTAssertEqual(ApiProviderConfigHelpers.canonicalProtocol("openai_responses"), "responses")
    XCTAssertEqual(ApiProviderConfigHelpers.canonicalProtocol("anthropic"), "anthropic")
    XCTAssertEqual(ApiProviderConfigHelpers.canonicalProtocol("anthropic_messages"), "anthropic")
    XCTAssertEqual(ApiProviderConfigHelpers.canonicalProtocol("unknown"), "openai")
  }

  func testSanitizedProfileIdHandlesNonAsciiAndDuplicates() {
    let existing: Set<String> = ["deepseek", "deepseek-2", "provider"]
    XCTAssertEqual(
      ApiProviderConfigHelpers.sanitizedProfileId(from: "DeepSeek", existingIds: existing),
      "deepseek-3"
    )
    XCTAssertEqual(
      ApiProviderConfigHelpers.sanitizedProfileId(from: "深度求索", existingIds: existing),
      "provider-2"
    )
    XCTAssertEqual(
      ApiProviderConfigHelpers.sanitizedProfileId(from: "My Custom / API!", existingIds: []),
      "my-custom-api"
    )
  }

  func testLoopbackEndpointDetection() {
    let ollama = ApiProviderConfigHelpers.quickPresets.first(where: { $0.id == "ollama" })
    let deepseek = ApiProviderConfigHelpers.quickPresets.first(where: { $0.id == "deepseek" })
    XCTAssertNotNil(ollama)
    XCTAssertNotNil(deepseek)
    XCTAssertTrue(ApiProviderConfigHelpers.isLoopbackEndpoint(ollama!.endpoint))
    XCTAssertFalse(ApiProviderConfigHelpers.isLoopbackEndpoint(deepseek!.endpoint))
  }

  func testQuickPresetsUseCanonicalBridgeProtocols() {
    let valid: Set<String> = ["openai", "responses", "anthropic"]
    XCTAssertTrue(ApiProviderConfigHelpers.quickPresets.contains(where: { $0.id == "deepseek" }))
    for preset in ApiProviderConfigHelpers.quickPresets {
      XCTAssertTrue(valid.contains(preset.apiProtocol), "Invalid protocol \(preset.apiProtocol)")
      XCTAssertFalse(preset.endpoint.isEmpty)
      XCTAssertFalse(preset.model.isEmpty)
    }
  }

  func testLocalOrPrivateEndpointAndOriginKey() {
    let ollama = ApiProviderConfigHelpers.quickPresets.first(where: { $0.id == "ollama" })!
    let deepseek = ApiProviderConfigHelpers.quickPresets.first(where: { $0.id == "deepseek" })!
    let httpScheme = "http:" + "//"
    XCTAssertTrue(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint(ollama.endpoint))
    XCTAssertTrue(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)192.168.1.10:11434/v1"))
    XCTAssertTrue(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)10.0.0.8:8000/v1"))
    XCTAssertTrue(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)172.16.5.4:8080/v1"))
    XCTAssertTrue(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)100.88.1.2:11434/v1"))
    XCTAssertTrue(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)mac-mini.local:11434/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme).local:11434/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)..local:11434/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme):11434/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme).mac.local:11434/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)mac..local:11434/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)a..b.local:11434/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)[fe80::1]:11434/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)[ff02::1]:11434/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)[::]:11434/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)0.0.0.0:11434/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)[::ffff:127.0.0.1]:11434/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)localhost../v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)10.0.0.1.attacker.example/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)192.168.1.1.nip.io/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)172.16.0.1.evil.com/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)10..0.0.1/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)+10.0.0.1/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint("\(httpScheme)10.0.0.256/v1"))
    XCTAssertFalse(ApiProviderConfigHelpers.isLocalOrPrivateEndpoint(deepseek.endpoint))

    XCTAssertEqual(
      ApiProviderConfigHelpers.endpointOriginKey(deepseek.endpoint),
      ApiProviderConfigHelpers.endpointOriginKey("\(deepseek.endpoint)/chat/completions")
    )
    XCTAssertEqual(
      ApiProviderConfigHelpers.endpointOriginKey("\(httpScheme)192.168.1.10:11434/v1"),
      ApiProviderConfigHelpers.endpointOriginKey("\(httpScheme)192.168.1.10:11434/models")
    )
  }

  func testApiProviderProfileAuthOptionalDefaultsFalse() {
    let deepseek = ApiProviderConfigHelpers.quickPresets.first(where: { $0.id == "deepseek" })!
    let profile = ApiProviderProfileDetail(
      id: "demo",
      providerId: "api:demo",
      label: "Demo",
      endpoint: deepseek.endpoint,
      model: deepseek.model,
      apiProtocol: "openai",
      hasKey: false,
      endpointReady: false
    )
    XCTAssertFalse(profile.authOptional)
  }

  func testCredentialOriginCompatibilityRejectsCrossOriginCarryover() {
    XCTAssertTrue(
      ApiProviderConfigHelpers.isCredentialOriginCompatible(
        credentialEndpoint: "https://api.openai.com/v1",
        targetEndpoint: "https://api.openai.com/v1/responses"
      )
    )
    XCTAssertFalse(
      ApiProviderConfigHelpers.isCredentialOriginCompatible(
        credentialEndpoint: "https://api.openai.com/v1",
        targetEndpoint: "https://api.deepseek.com/v1"
      )
    )
    XCTAssertFalse(
      ApiProviderConfigHelpers.isCredentialOriginCompatible(
        credentialEndpoint: "http://localhost:11434/v1",
        targetEndpoint: "http://localhost:8000/v1"
      )
    )

    // Cross-origin managed credential must be dropped rather than silently bound.
    XCTAssertNil(
      ApiProviderConfigHelpers.resolveCompatibleCredentialRef(
        "cred_openai_1",
        credentialEndpoint: "https://api.openai.com/v1",
        previousProfileEndpoint: "https://api.openai.com/v1",
        previousProfileCredentialRef: "cred_openai_1",
        targetEndpoint: "https://api.deepseek.com/v1"
      )
    )
    // Even if managed credentials cache is empty, changing an edited profile's origin drops its old ref.
    XCTAssertNil(
      ApiProviderConfigHelpers.resolveCompatibleCredentialRef(
        "cred_openai_1",
        credentialEndpoint: nil,
        previousProfileEndpoint: "https://api.openai.com/v1",
        previousProfileCredentialRef: "cred_openai_1",
        targetEndpoint: "https://api.deepseek.com/v1"
      )
    )
    // Same origin preserves the credential reference.
    XCTAssertEqual(
      ApiProviderConfigHelpers.resolveCompatibleCredentialRef(
        "cred_openai_1",
        credentialEndpoint: "https://api.openai.com/v1",
        previousProfileEndpoint: "https://api.openai.com/v1",
        previousProfileCredentialRef: "cred_openai_1",
        targetEndpoint: "https://api.openai.com/v1/chat/completions"
      ),
      "cred_openai_1"
    )
  }

  func testRequiresRemoteApiKeyEnforcedForSaveOnlyAndAllowsLocalOrAuthOptional() {
    XCTAssertTrue(
      ApiProviderConfigHelpers.requiresRemoteApiKey(
        endpoint: "https://api.openai.com/v1",
        authOptional: false,
        apiKey: nil,
        resolvedCredentialRef: nil
      )
    )
    XCTAssertFalse(
      ApiProviderConfigHelpers.requiresRemoteApiKey(
        endpoint: "https://api.openai.com/v1",
        authOptional: true,
        apiKey: nil,
        resolvedCredentialRef: nil
      )
    )
    XCTAssertFalse(
      ApiProviderConfigHelpers.requiresRemoteApiKey(
        endpoint: "https://api.openai.com/v1",
        authOptional: false,
        apiKey: nil,
        resolvedCredentialRef: "cred_1"
      )
    )
    XCTAssertFalse(
      ApiProviderConfigHelpers.requiresRemoteApiKey(
        endpoint: "http://localhost:11434/v1",
        authOptional: false,
        apiKey: nil,
        resolvedCredentialRef: nil
      )
    )
    XCTAssertFalse(
      ApiProviderConfigHelpers.requiresRemoteApiKey(
        endpoint: "http://192.168.1.20:8000/v1",
        authOptional: false,
        apiKey: "sk-local-gateway",
        resolvedCredentialRef: nil
      )
    )
  }

  func testShouldPreserveAvailableModelsRequiresMatchingOriginAndProtocol() {
    XCTAssertTrue(
      ApiProviderConfigHelpers.shouldPreserveAvailableModels(
        previousEndpoint: "https://api.openai.com/v1",
        previousProtocol: "openai_responses",
        targetEndpoint: "https://api.openai.com/v1/responses",
        targetProtocol: "responses"
      )
    )
    XCTAssertFalse(
      ApiProviderConfigHelpers.shouldPreserveAvailableModels(
        previousEndpoint: "https://api.openai.com/v1",
        previousProtocol: "openai",
        targetEndpoint: "https://api.deepseek.com/v1",
        targetProtocol: "openai"
      )
    )
    XCTAssertFalse(
      ApiProviderConfigHelpers.shouldPreserveAvailableModels(
        previousEndpoint: "https://api.openai.com/v1",
        previousProtocol: "openai",
        targetEndpoint: "https://api.openai.com/v1",
        targetProtocol: "anthropic"
      )
    )
  }
}
