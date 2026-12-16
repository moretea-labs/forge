import Combine
import Foundation

public enum ForgeExtensionDispatchError: Error, Equatable {
  case extensionDisabled(String)
  case extensionNotFound(String)
  case pendingRestartRequired(String)
  case invalidPayload(String)
}

/// Generic host boundary so ForgeNative never couples to individual components or subsystems.
@MainActor
public protocol ForgeExtensionHostProtocol: AnyObject {
  var entries: [ForgeExtensionRegistryEntry] { get }
  var pendingRestartIDs: [String] { get }
  func refreshCatalog() async throws
  func invokeSubsystemAction(
    subsystemID: String,
    action: String,
    argumentsJSON: Data
  ) async throws -> Data
  func setEnabled(kind: ForgeExtensionKind, id: String, enabled: Bool) async throws
}

/// Observable state & fallback coordinator shared across chat blocks, Hub, and subsystem workspaces.
public final class ForgeExtensionHostCoordinator: ObservableObject {
  @Published public private(set) var entries: [ForgeExtensionRegistryEntry] = []
  @Published public private(set) var componentsByID: [String: ForgeComponentManifest] = [:]
  @Published public private(set) var subsystemsByID: [String: ForgeSubsystemManifest] = [:]
  @Published public private(set) var failedVersionFallbacks: [String: Int] = [:]

  public init() {}

  public func applyCatalog(
    entries: [ForgeExtensionRegistryEntry],
    components: [ForgeComponentManifest],
    subsystems: [ForgeSubsystemManifest]
  ) {
    self.entries = entries
    self.componentsByID = Dictionary(
      components.map { ($0.id, $0) },
      uniquingKeysWith: { _, latest in latest }
    )
    self.subsystemsByID = Dictionary(
      subsystems.map { ($0.id, $0) },
      uniquingKeysWith: { _, latest in latest }
    )
  }

  public var pendingRestartIDs: [String] {
    entries.filter(\.pendingRestart).map(\.id)
  }

  public func resolveActiveComponent(id: String) -> ForgeComponentManifest? {
    guard let component = componentsByID[id], component.enabled else { return nil }
    return component
  }

  public func resolveSubsystemForDisplay(id: String) throws -> ForgeSubsystemManifest {
    guard let subsystem = subsystemsByID[id] else {
      throw ForgeExtensionDispatchError.extensionNotFound(id)
    }
    guard subsystem.enabled else {
      throw ForgeExtensionDispatchError.extensionDisabled(id)
    }
    if let entry = entries.first(where: { $0.kind == .subsystem && $0.id == id }),
      entry.pendingRestart,
      subsystem.tier == .tier2Restart
    {
      throw ForgeExtensionDispatchError.pendingRestartRequired(id)
    }
    return subsystem
  }

  /// Records a render failure on `version` and returns a safe fallback version (`version - 1` if > 1).
  @discardableResult
  public func recordRenderFailure(id: String, failedVersion: Int) -> Int? {
    guard failedVersion > 1 else { return nil }
    let fallback = failedVersion - 1
    failedVersionFallbacks[id] = fallback
    return fallback
  }
}
