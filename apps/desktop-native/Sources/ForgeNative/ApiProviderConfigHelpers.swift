import Foundation

struct ApiProviderQuickPreset: Identifiable, Hashable {
  let id: String
  let label: String
  let endpoint: String
  let model: String
  let apiProtocol: String
}

enum ApiProviderConfigHelpers {
  static let protocolOptions: [(id: String, title: String)] = [
    ("openai", "OpenAI Chat"),
    ("responses", "Responses"),
    ("anthropic", "Anthropic"),
  ]

  static let quickPresets: [ApiProviderQuickPreset] = [
    ApiProviderQuickPreset(
      id: "deepseek",
      label: "DeepSeek",
      endpoint: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      apiProtocol: "openai"
    ),
    ApiProviderQuickPreset(
      id: "openai",
      label: "OpenAI",
      endpoint: "https://api.openai.com/v1",
      model: "gpt-4o",
      apiProtocol: "responses"
    ),
    ApiProviderQuickPreset(
      id: "anthropic",
      label: "Anthropic",
      endpoint: "https://api.anthropic.com/v1",
      model: "claude-sonnet-4-20250514",
      apiProtocol: "anthropic"
    ),
    ApiProviderQuickPreset(
      id: "ollama",
      label: "Ollama",
      endpoint: "http://localhost:11434/v1",
      model: "qwen2.5-coder:14b",
      apiProtocol: "openai"
    ),
  ]

  static func canonicalProtocol(_ raw: String) -> String {
    switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "openai", "openai_chat", "chat_completions", "chat":
      return "openai"
    case "responses", "openai_responses":
      return "responses"
    case "anthropic", "anthropic_messages":
      return "anthropic"
    default:
      return "openai"
    }
  }

  static func isLoopbackEndpoint(_ endpoint: String) -> Bool {
    guard let url = URL(string: endpoint.trimmingCharacters(in: .whitespacesAndNewlines)),
      let host = url.host?.lowercased()
    else { return false }
    return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
  }

  static func isLocalOrPrivateEndpoint(_ endpoint: String) -> Bool {
    if isLoopbackEndpoint(endpoint) { return true }
    guard let url = URL(string: endpoint.trimmingCharacters(in: .whitespacesAndNewlines)),
      let rawHost = url.host?.lowercased()
    else { return false }
    let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
    if host.isEmpty || host.hasPrefix(".") || host.contains("..") { return false }
    if host.count > 6, host.hasSuffix(".local") { return true }
    let rawParts = host.split(separator: ".", omittingEmptySubsequences: false)
    guard rawParts.count == 4 else { return false }
    let parts = rawParts.compactMap { segment -> Int? in
      guard !segment.isEmpty, segment.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
      return Int(segment)
    }
    guard parts.count == 4, parts.allSatisfy({ (0...255).contains($0) }) else { return false }
    let a = parts[0], b = parts[1]
    if a == 10 { return true }
    if a == 192 && b == 168 { return true }
    if a == 172 && (16...31).contains(b) { return true }
    if a == 100 && (64...127).contains(b) { return true }
    return false
  }

  static func endpointOriginKey(_ endpoint: String) -> String? {
    guard let url = URL(string: endpoint.trimmingCharacters(in: .whitespacesAndNewlines)),
      let scheme = url.scheme?.lowercased(),
      let host = url.host?.lowercased()
    else { return nil }
    let defaultPort = (scheme == "https") ? 443 : ((scheme == "http") ? 80 : nil)
    if let port = url.port, port != defaultPort {
      return "\(scheme)://\(host):\(port)"
    }
    return "\(scheme)://\(host)"
  }

  static func isCredentialOriginCompatible(
    credentialEndpoint: String,
    targetEndpoint: String
  ) -> Bool {
    let trimmedCred = credentialEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedTarget = targetEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedCred.isEmpty, !trimmedTarget.isEmpty else { return false }
    if let credOrigin = endpointOriginKey(trimmedCred),
      let targetOrigin = endpointOriginKey(trimmedTarget)
    {
      return credOrigin == targetOrigin
    }
    return trimmedCred.lowercased() == trimmedTarget.lowercased()
  }

  static func resolveCompatibleCredentialRef(
    _ existingCredentialRef: String?,
    credentialEndpoint: String?,
    previousProfileEndpoint: String?,
    previousProfileCredentialRef: String?,
    targetEndpoint: String
  ) -> String? {
    guard
      let trimmedRef = existingCredentialRef?.trimmingCharacters(in: .whitespacesAndNewlines),
      !trimmedRef.isEmpty
    else { return nil }
    if let credentialEndpoint,
      !isCredentialOriginCompatible(
        credentialEndpoint: credentialEndpoint,
        targetEndpoint: targetEndpoint
      )
    {
      return nil
    }
    if let previousProfileEndpoint,
      let prevRef = previousProfileCredentialRef?.trimmingCharacters(in: .whitespacesAndNewlines),
      prevRef == trimmedRef,
      !isCredentialOriginCompatible(
        credentialEndpoint: previousProfileEndpoint,
        targetEndpoint: targetEndpoint
      )
    {
      return nil
    }
    return trimmedRef
  }

  static func shouldPreserveAvailableModels(
    previousEndpoint: String,
    previousProtocol: String,
    targetEndpoint: String,
    targetProtocol: String
  ) -> Bool {
    isCredentialOriginCompatible(credentialEndpoint: previousEndpoint, targetEndpoint: targetEndpoint)
      && canonicalProtocol(previousProtocol) == canonicalProtocol(targetProtocol)
  }

  static func requiresRemoteApiKey(
    endpoint: String,
    authOptional: Bool,
    apiKey: String?,
    resolvedCredentialRef: String?
  ) -> Bool {
    let trimmedKey = apiKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if !trimmedKey.isEmpty || authOptional || isLocalOrPrivateEndpoint(endpoint) {
      return false
    }
    let trimmedRef = resolvedCredentialRef?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return trimmedRef.isEmpty
  }

  static func sanitizedProfileId(from label: String, existingIds: Set<String>) -> String {
    var chars: [Character] = []
    var lastWasDash = false
    for scalar in label.lowercased().unicodeScalars {
      if (scalar.value >= 97 && scalar.value <= 122) || (scalar.value >= 48 && scalar.value <= 57) {
        chars.append(Character(scalar))
        lastWasDash = false
      } else if scalar == "." || scalar == "_" {
        chars.append(Character(scalar))
        lastWasDash = false
      } else if scalar == "-" || scalar == " " || scalar == "/" {
        if !lastWasDash && !chars.isEmpty {
          chars.append("-")
          lastWasDash = true
        }
      }
    }
    while chars.last == "-" { chars.removeLast() }
    var base = String(chars.prefix(48))
    if base.isEmpty { base = "provider" }
    if !existingIds.contains(base) { return base }
    var suffix = 2
    while existingIds.contains("\(base)-\(suffix)") {
      suffix += 1
    }
    return "\(base)-\(suffix)"
  }
}
