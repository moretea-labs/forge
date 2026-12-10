import Foundation

public enum ForgeExtensionKind: String, Codable, Sendable, Equatable {
  case component
  case subsystem
}

public enum ForgeExtensionTier: String, Codable, Sendable, Equatable {
  case tier1Hot = "tier1_hot"
  case tier2Restart = "tier2_restart"
}

public enum ForgeComponentRendererKind: String, Codable, Sendable, Equatable {
  case declarativeJSON = "declarative_json"
  case mermaid
  case sandboxedWeb = "sandboxed_web"
}

public enum ForgeSubsystemUIMode: String, Codable, Sendable, Equatable {
  case sdui
  case sandboxedWeb = "sandboxed_web"
  case nativeBundle = "native_bundle"
}

public struct ForgeExtensionRegistryEntry: Codable, Sendable, Equatable, Identifiable {
  public let kind: ForgeExtensionKind
  public let id: String
  public var title: String
  public var activeVersion: Int
  public var enabled: Bool
  public var tier: ForgeExtensionTier
  public var pendingRestart: Bool
  public var updatedAt: String

  public init(
    kind: ForgeExtensionKind,
    id: String,
    title: String,
    activeVersion: Int,
    enabled: Bool,
    tier: ForgeExtensionTier,
    pendingRestart: Bool,
    updatedAt: String
  ) {
    self.kind = kind
    self.id = id
    self.title = title
    self.activeVersion = activeVersion
    self.enabled = enabled
    self.tier = tier
    self.pendingRestart = pendingRestart
    self.updatedAt = updatedAt
  }
}

public struct ForgeComponentManifest: Codable, Sendable, Equatable, Identifiable {
  public let schemaVersion: Int
  public let kind: ForgeExtensionKind
  public let id: String
  public var version: Int
  public var enabled: Bool
  public var tier: ForgeExtensionTier
  public var title: String
  public var description: String
  public var renderer: ForgeComponentRendererKind
  public var triggerHints: [String]
  public var styleTokens: [String: String]
  public var template: String
  public var updatedAt: String

  public init(
    schemaVersion: Int = 1,
    kind: ForgeExtensionKind = .component,
    id: String,
    version: Int,
    enabled: Bool,
    tier: ForgeExtensionTier = .tier1Hot,
    title: String,
    description: String,
    renderer: ForgeComponentRendererKind,
    triggerHints: [String] = [],
    styleTokens: [String: String] = [:],
    template: String,
    updatedAt: String
  ) {
    self.schemaVersion = schemaVersion
    self.kind = kind
    self.id = id
    self.version = version
    self.enabled = enabled
    self.tier = tier
    self.title = title
    self.description = description
    self.renderer = renderer
    self.triggerHints = triggerHints
    self.styleTokens = styleTokens
    self.template = template
    self.updatedAt = updatedAt
  }
}

public struct ForgeSubsystemUISpec: Codable, Sendable, Equatable {
  public let mode: ForgeSubsystemUIMode
  public let entry: String
  public let nativeBundleId: String?

  public init(mode: ForgeSubsystemUIMode, entry: String, nativeBundleId: String? = nil) {
    self.mode = mode
    self.entry = entry
    self.nativeBundleId = nativeBundleId
  }
}

public struct ForgeSubsystemPermissions: Codable, Sendable, Equatable {
  public var allowedCapabilities: [String]

  public init(allowedCapabilities: [String] = []) {
    self.allowedCapabilities = allowedCapabilities
  }
}

public struct ForgeSubsystemManifest: Codable, Sendable, Equatable, Identifiable {
  public let schemaVersion: Int
  public let kind: ForgeExtensionKind
  public let id: String
  public var version: Int
  public var enabled: Bool
  public var tier: ForgeExtensionTier
  public var title: String
  public var description: String
  public var ui: ForgeSubsystemUISpec
  public var linkedComponentIds: [String]
  public var permissions: ForgeSubsystemPermissions?
  public var updatedAt: String

  public init(
    schemaVersion: Int = 1,
    kind: ForgeExtensionKind = .subsystem,
    id: String,
    version: Int,
    enabled: Bool,
    tier: ForgeExtensionTier = .tier1Hot,
    title: String,
    description: String,
    ui: ForgeSubsystemUISpec,
    linkedComponentIds: [String] = [],
    permissions: ForgeSubsystemPermissions? = nil,
    updatedAt: String
  ) {
    self.schemaVersion = schemaVersion
    self.kind = kind
    self.id = id
    self.version = version
    self.enabled = enabled
    self.tier = tier
    self.title = title
    self.description = description
    self.ui = ui
    self.linkedComponentIds = linkedComponentIds
    self.permissions = permissions
    self.updatedAt = updatedAt
  }
}
