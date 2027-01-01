import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
  nonisolated static func runtimeStatusDetail(_ result: [String: Any]) -> RuntimeStatusDetail {
    let status = result["data"] as? [String: Any] ?? result
    let running = status["running"] as? Bool == true
    let ready = status["ready"] as? Bool == true
    let stale = status["stale"] as? Bool == true
    let snapshot = status["snapshot"] as? [String: Any] ?? [:]
    let reasonCount = (status["reasonCodes"] as? [Any])?.count ?? 0
    let label: String
    let detail: String
    if stale {
      label = L10n.t("workspace.runtime.statusStale")
      detail = L10n.t("workspace.runtime.projectionStale")
    } else if ready {
      label = L10n.t("workspace.runtime.healthy")
      detail = L10n.t("workspace.runtime.primaryHealthy")
    } else if running {
      label = L10n.t("workspace.runtime.notReady")
      detail = L10n.t("workspace.runtime.primaryNotFullyReady")
    } else {
      label = L10n.t("workspace.runtime.notRunning")
      detail = L10n.t("workspace.runtime.primaryNotRunningRecoveryOnly")
    }
    return RuntimeStatusDetail(
      running: running, ready: ready, stale: stale, label: label, detail: detail,
      pid: snapshot["pid"] as? Int,
      releaseId: snapshot["releaseId"] as? String,
      endpoint: snapshot["endpoint"] as? String,
      observedAt: (snapshot["observedAt"] as? String) ?? (status["observedAt"] as? String),
      reasonCount: reasonCount
    )
  }

  nonisolated static func checkoutPathIsGitWorktree(_ root: URL?) -> Bool {
    guard let root else { return false }
    let resolved = root.resolvingSymlinksInPath().standardizedFileURL
    var isDirectory: ObjCBool = false
    guard FileManager.default.fileExists(atPath: resolved.path, isDirectory: &isDirectory),
      isDirectory.boolValue
    else { return false }
    return FileManager.default.fileExists(atPath: resolved.appendingPathComponent(".git").path)
  }

  nonisolated static func runtimeDiagnosticsDetail(_ result: [String: Any])
    -> RuntimeDiagnosticsDetail
  {
    let raw = result["data"] as? [String: Any] ?? result
    let labels = [
      "runtime_status": L10n.t("workspace.runtime.status"), "active_gateway": L10n.t("workspace.runtime.activeGateway"),
      "runtime_execution_surface": L10n.t("workspace.runtime.executionSurface"), "primary_tunnel_runtime": L10n.t("workspace.runtime.primaryTunnel"),
      "primary_connector_local": L10n.t("workspace.runtime.primaryConnector"), "recovery_gateway": L10n.t("workspace.runtime.recoveryGateway"),
      "recovery_watchdog": L10n.t("workspace.runtime.recoveryWatchdog"), "mcp_initialize": L10n.t("workspace.runtime.mcpInit"),
      "mcp_tools_list": L10n.t("workspace.runtime.mcpToolList"), "mcp_read_only_call": L10n.t("workspace.runtime.mcpReadOnlyCall"),
      "mcp_session_close": L10n.t("workspace.runtime.mcpSessionClose"),
    ]
    let probeMap = raw["probes"] as? [String: [String: Any]] ?? [:]
    let probes = probeMap.keys.sorted().map { id in
      RuntimeProbeDetail(id: id, label: labels[id] ?? id, ok: probeMap[id]?["ok"] as? Bool == true)
    }
    let passed = probes.filter(\.ok).count
    return RuntimeDiagnosticsDetail(
      ok: raw["ok"] as? Bool == true,
      checkedAt: raw["at"] as? String,
      passed: passed, failed: probes.count - passed, probes: probes
    )
  }

  nonisolated static func controllerConnectionDetail(_ result: [String: Any])
    -> ControllerConnectionDetail?
  {
    let data = result["data"] as? [String: Any] ?? result
    let value = data["connection"] as? [String: Any] ?? data
    guard let controller = value["controller"] as? [String: Any],
      let tunnel = value["tunnel"] as? [String: Any]
    else { return nil }
    let repair = value["repair"] as? [String: Any] ?? [:]
    let setupRaw = value["setup"] as? [String: Any]
    let nextRaw = setupRaw?["nextAction"] as? [String: Any]
    return ControllerConnectionDetail(
      configured: value["configured"] as? Bool == true,
      ready: value["ready"] as? Bool == true,
      controller: ConnectionComponentDetail(
        ready: controller["ready"] as? Bool == true,
        title: controller["title"] as? String ?? L10n.t("workspace.runtime.controller"),
        detail: controller["detail"] as? String ?? ""
      ),
      tunnel: ConnectionComponentDetail(
        ready: tunnel["ready"] as? Bool == true,
        title: tunnel["title"] as? String ?? L10n.t("workspace.runtime.tunnel"),
        detail: tunnel["detail"] as? String ?? ""
      ),
      repairAvailable: repair["available"] as? Bool == true,
      repairLabel: repair["label"] as? String ?? L10n.t("workspace.runtime.reconnect"),
      setup: setupRaw.map { setup in
        ConnectionSetupNextDetail(
          status: setup["status"] as? String ?? "open",
          id: nextRaw?["id"] as? String,
          summary: nextRaw?["summary"] as? String,
          risk: nextRaw?["risk"] as? String,
          requiresUser: nextRaw?["requiresUser"] as? Bool == true
        )
      }
    )
  }

  nonisolated static func runtimeLabel(_ detail: RuntimeStatusDetail?, loading: Bool) -> String {
    guard let detail else { return loading ? L10n.t("workspace.runtime.readingRuntime") : L10n.t("workspace.runtime.unavailable") }
    return detail.label
  }

  nonisolated static func runtimeDescription(_ detail: RuntimeStatusDetail?, loading: Bool)
    -> String
  {
    guard let detail else {
      return loading ? L10n.t("workspace.runtime.readingPrimaryStatus") : L10n.t("workspace.runtime.readStatusFailedHint")
    }
    return detail.detail
  }

  nonisolated static func connectionLabel(
    _ detail: ControllerConnectionDetail?, loading: Bool = false
  ) -> String {
    guard let detail else { return loading ? L10n.t("workspace.runtime.readingConnection") : L10n.t("workspace.runtime.connectionUnknown") }
    if detail.ready { return L10n.t("workspace.runtime.configReady") }
    if !detail.configured { return L10n.t("workspace.runtime.connectionNotConfigured") }
    if !detail.controller.ready { return L10n.t("workspace.runtime.localConnectionNotReady") }
    if !detail.tunnel.ready { return L10n.t("workspace.runtime.remoteConnectionNotReady") }
    return L10n.t("workspace.runtime.connectionNotReady")
  }

  func beginRuntimePageRefresh() -> Bool {
    guard !runtimeLoading, !connectionLoading else { return false }
    runtimeLoading = true
    connectionLoading = true
    return true
  }

  func finishRuntimePageRefresh() {
    runtimeLoading = false
    connectionLoading = false
  }

  func loadRuntimePage() async {
    guard beginRuntimePageRefresh() else { return }
    defer { finishRuntimePageRefresh() }
    async let recoveryResult: Result<[String: Any], Error> = {
      do { return .success(try await ForgeBridge.request("read_recovery_status")) } catch {
        return .failure(error)
      }
    }()
    async let connectionResult: Result<[String: Any], Error> = {
      do { return .success(try await ForgeBridge.request("read_connection_status")) } catch {
        return .failure(error)
      }
    }()
    let (recoveryOutcome, connectionOutcome) = await (recoveryResult, connectionResult)
    var failures: [String] = []
    switch recoveryOutcome {
    case .success(let value):
      runtimeStatus = Self.runtimeStatusDetail(value)
    case .failure(let error):
      runtimeStatus = nil
      failures.append(
        "Runtime：\(ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)"
      )
    }
    switch connectionOutcome {
    case .success(let value):
      if let parsed = Self.controllerConnectionDetail(value) {
        connectionStatus = parsed
      } else {
        failures.append(
          L10n.t(
            "workspace.runtime.connectionLabel",
            ForgeBridgeErrorLocalizer.presentableNotice(ForgeBridgeError.invalidResponse.localizedDescription).message
          )
        )
      }
    case .failure(let error):
      failures.append(
        L10n.t(
          "workspace.runtime.connectionLabel",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        )
      )
    }
    self.error = failures.isEmpty ? nil : failures.joined(separator: "\n")
  }

  func diagnoseRuntime() async {
    guard !runtimeLoading else { return }
    runtimeLoading = true
    defer { runtimeLoading = false }
    do {
      let value = try await ForgeBridge.request("verify_recovery_runtime")
      runtimeDiagnostics = Self.runtimeDiagnosticsDetail(value)
      error = nil
    } catch { self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message }
  }

  func configureInitialControllerConnection(_ controller: String) async {
    guard !connectionLoading else { return }
    connectionLoading = true
    defer { connectionLoading = false }
    let tunnel = (controller == "chatgpt" || controller == "mcp") ? "auto" : "none"
    do {
      let value = try await ForgeBridge.request(
        "configure_initial_connection",
        [
          "controller": controller,
          "tunnel": tunnel,
        ])
      guard let parsed = Self.controllerConnectionDetail(value) else {
        throw ForgeBridgeError.invalidResponse
      }
      connectionStatus = parsed
      error = nil
    } catch { self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message }
  }

  func repairControllerConnection() async {
    guard !connectionLoading else { return }
    connectionLoading = true
    defer { connectionLoading = false }
    do {
      let value = try await ForgeBridge.request("repair_connection")
      guard let parsed = Self.controllerConnectionDetail(value) else {
        throw ForgeBridgeError.invalidResponse
      }
      connectionStatus = parsed
      error = nil
    } catch { self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message }
  }

  nonisolated static func localApiSettingsDetail(_ result: [String: Any]) -> LocalApiSettingsDetail?
  {
    guard let defaultProvider = result["defaultProvider"] as? String,
      let rows = result["profiles"] as? [[String: Any]]
    else { return nil }
    let profiles = rows.compactMap { row -> ApiProviderProfileDetail? in
      guard let id = row["id"] as? String,
        let providerId = row["providerId"] as? String,
        let label = row["label"] as? String,
        let endpoint = row["endpoint"] as? String,
        let model = row["model"] as? String,
        let apiProtocol = row["apiProtocol"] as? String
      else { return nil }
      let availableModels = (row["availableModels"] as? [String] ?? [])
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
      return ApiProviderProfileDetail(
        id: id, providerId: providerId, label: label, endpoint: endpoint, model: model,
        apiProtocol: apiProtocol, credentialRef: row["credentialRef"] as? String,
        authOptional: row["authOptional"] as? Bool == true,
        hasKey: row["hasKey"] as? Bool == true,
        endpointReady: row["endpointReady"] as? Bool == true,
        availableModels: availableModels
      )
    }
    guard profiles.count == rows.count else { return nil }
    return LocalApiSettingsDetail(
      schemaVersion: (result["schemaVersion"] as? Int) ?? 2,
      defaultProvider: defaultProvider, profiles: profiles
    )
  }

  nonisolated static func managedCredentialDetail(_ result: [String: Any])
    -> ManagedApiCredentialDetail?
  {
    guard let credentialRef = result["credentialRef"] as? String,
      let label = result["label"] as? String,
      let endpoint = result["endpoint"] as? String
    else { return nil }
    return ManagedApiCredentialDetail(
      credentialRef: credentialRef,
      label: label,
      endpoint: endpoint,
      hasSecret: result["hasSecret"] as? Bool == true,
      authorized: result["authorized"] as? Bool == true,
      expiresAt: result["expiresAt"] as? String
    )
  }

  func loadSettingsPage() async {
    guard !settingsLoading else { return }
    settingsLoading = true
    defer { settingsLoading = false }

    async let runtimeRefresh: Void = loadRuntimePage()
    async let codexRefresh: String? = refreshCodexChatgptStatus()
    async let settingsRequest = ForgeBridge.request("read_local_api_settings")
    async let credentialRequest = ForgeBridge.request(
      "managed_api_credential_control", ["operation": "list"])
    var failures: [String] = []

    do {
      let settingsValue = try await settingsRequest
      guard let parsed = Self.localApiSettingsDetail(settingsValue) else {
        throw ForgeBridgeError.invalidResponse
      }
      localApiSettings = parsed
    } catch {
      localApiSettings = nil
      failures.append(
        L10n.t(
          "workspace.runtime.apiConfig",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        )
      )
    }
    do {
      let value = try await credentialRequest
      let rows = value["credentials"] as? [[String: Any]] ?? []
      managedApiCredentials = rows.compactMap(Self.managedCredentialDetail)
    } catch {
      managedApiCredentials = []
      failures.append(
        L10n.t(
          "workspace.runtime.keyLabel",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        )
      )
    }

    _ = await runtimeRefresh
    _ = await codexRefresh
    if !failures.isEmpty { self.error = failures.joined(separator: "\n") }
  }

  func saveLocalApiSettings(
    defaultProvider: String,
    profiles: [ApiProviderProfileDetail]
  ) async -> Bool {
    guard !settingsLoading else { return false }
    invalidateWorkspaceRefreshRequests()
    settingsLoading = true
    defer { settingsLoading = false }
    do {
      let rows: [[String: Any]] = profiles.map { profile in
        var row: [String: Any] = [
          "id": profile.id,
          "label": profile.label.trimmingCharacters(in: .whitespacesAndNewlines),
          "endpoint": profile.endpoint.trimmingCharacters(in: .whitespacesAndNewlines),
          "model": profile.model.trimmingCharacters(in: .whitespacesAndNewlines),
          "apiProtocol": profile.apiProtocol,
          "authOptional": profile.authOptional,
          "availableModels": profile.availableModels,
        ]
        if let credentialRef = profile.credentialRef, !credentialRef.isEmpty {
          row["credentialRef"] = credentialRef
        }
        return row
      }
      let value = try await ForgeBridge.request(
        "save_local_api_settings",
        [
          "defaultProvider": defaultProvider,
          "profiles": rows,
        ])
      guard let parsed = Self.localApiSettingsDetail(value) else {
        throw ForgeBridgeError.invalidResponse
      }
      localApiSettings = parsed
      if let provider = parsed.defaultApiProfile?.providerId {
        for index in threads.indices where threads[index].provider == "api" {
          threads[index].provider = provider
          if threads[index].model?.isEmpty != false {
            threads[index].model = parsed.defaultApiProfile?.model
          }
        }
        persist()
      }
      error = nil
      return true
    } catch {
      let message = error.localizedDescription
      self.error =
        message == "FORGE_DESKTOP_API_KEY_MISSING"
        ? L10n.t("workspace.runtime.remoteProfileKeyRequired")
        : ForgeBridgeErrorLocalizer.presentableNotice(message).message
      return false
    }
  }


  func saveApiProviderProfile(
    editingProfileId: String? = nil,
    label: String,
    endpoint: String,
    model modelName: String,
    apiProtocol: String,
    apiKey: String? = nil,
    existingCredentialRef: String? = nil,
    authOptional: Bool = false,
    availableModels: [String]? = nil,
    setAsDefault: Bool = true
  ) async -> (profile: ApiProviderProfileDetail?, error: String?) {
    let trimmedLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedEndpoint = endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedModel = modelName.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedKey = apiKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let canonicalProto = ApiProviderConfigHelpers.canonicalProtocol(apiProtocol)

    guard !trimmedEndpoint.isEmpty, !trimmedModel.isEmpty else {
      return (nil, L10n.t("botProviderSetup.missingEndpointOrModel"))
    }
    let resolvedLabel = trimmedLabel.isEmpty ? trimmedModel : trimmedLabel
    let isLocalOrPrivate = ApiProviderConfigHelpers.isLocalOrPrivateEndpoint(trimmedEndpoint)

    let existingProfiles = localApiSettings?.profiles ?? []
    let existingIds = Set(existingProfiles.map(\.id))
    let profileId: String
    if let editingId = editingProfileId, existingIds.contains(editingId) {
      profileId = editingId
    } else {
      profileId = ApiProviderConfigHelpers.sanitizedProfileId(
        from: resolvedLabel,
        existingIds: existingIds
      )
    }
    let previousProfile = existingProfiles.first(where: { $0.id == profileId })
    let previousCredentialRef = previousProfile?.credentialRef?.trimmingCharacters(
      in: .whitespacesAndNewlines)

    let candidateRef = existingCredentialRef?.trimmingCharacters(in: .whitespacesAndNewlines)
    let matchedCredEndpoint = candidateRef.flatMap { ref in
      managedApiCredentials.first(where: { $0.credentialRef == ref })?.endpoint
    }
    var resolvedCredentialRef = ApiProviderConfigHelpers.resolveCompatibleCredentialRef(
      candidateRef,
      credentialEndpoint: matchedCredEndpoint,
      previousProfileEndpoint: previousProfile?.endpoint,
      previousProfileCredentialRef: previousCredentialRef,
      targetEndpoint: trimmedEndpoint
    )
    var newlyCreatedCredentialRef: String?

    if !trimmedKey.isEmpty {
      guard
        let createdRef = await createManagedApiCredential(
          endpoint: trimmedEndpoint,
          label: resolvedLabel,
          secret: trimmedKey
        )
      else {
        return (nil, self.error ?? L10n.t("settings.managedKeys.createFailed"))
      }
      resolvedCredentialRef = createdRef
      newlyCreatedCredentialRef = createdRef
    } else if ApiProviderConfigHelpers.requiresRemoteApiKey(
      endpoint: trimmedEndpoint,
      authOptional: authOptional,
      apiKey: trimmedKey,
      resolvedCredentialRef: resolvedCredentialRef
    ) {
      return (nil, L10n.t("workspace.runtime.remoteProfileKeyRequired"))
    }

    let preservedModels: [String] = {
      if let availableModels { return availableModels }
      guard let previousProfile,
        ApiProviderConfigHelpers.shouldPreserveAvailableModels(
          previousEndpoint: previousProfile.endpoint,
          previousProtocol: previousProfile.apiProtocol,
          targetEndpoint: trimmedEndpoint,
          targetProtocol: canonicalProto
        )
      else { return [] }
      return previousProfile.availableModels
    }()
    let updatedProfile = ApiProviderProfileDetail(
      id: profileId,
      providerId: "api:\(profileId)",
      label: resolvedLabel,
      endpoint: trimmedEndpoint,
      model: trimmedModel,
      apiProtocol: canonicalProto,
      credentialRef: resolvedCredentialRef,
      authOptional: authOptional,
      hasKey: resolvedCredentialRef != nil,
      endpointReady: isLocalOrPrivate || authOptional || resolvedCredentialRef != nil,
      availableModels: preservedModels
    )

    var nextProfiles = existingProfiles
    if let existingIndex = nextProfiles.firstIndex(where: { $0.id == profileId }) {
      nextProfiles[existingIndex] = updatedProfile
    } else {
      nextProfiles.append(updatedProfile)
    }

    let fallbackDefault =
      localApiSettings?.defaultProvider
      ?? (codexChatgptStatus?.signedIn == true ? "codex_chatgpt" : "api")
    let targetDefault = setAsDefault ? updatedProfile.providerId : fallbackDefault

    let ok = await saveLocalApiSettings(defaultProvider: targetDefault, profiles: nextProfiles)
    if ok {
      if let prevRef = previousCredentialRef,
        !prevRef.isEmpty,
        prevRef != resolvedCredentialRef,
        !nextProfiles.contains(where: {
          $0.credentialRef?.trimmingCharacters(in: .whitespacesAndNewlines) == prevRef
        })
      {
        _ = await deleteManagedApiCredential(prevRef)
      }
      let saved = localApiSettings?.profiles.first(where: { $0.id == profileId }) ?? updatedProfile
      return (saved, nil)
    }
    let saveError = self.error ?? L10n.t("botSystemCard.saveModelConfigFailed")
    if let orphanRef = newlyCreatedCredentialRef {
      _ = await deleteManagedApiCredential(orphanRef)
      self.error = saveError
    }
    return (nil, saveError)
  }

  func deleteApiProviderProfile(profileId: String) async -> Bool {
    let existingProfiles = localApiSettings?.profiles ?? []
    let deletedProfile = existingProfiles.first(where: { $0.id == profileId })
    let deletedCredentialRef = deletedProfile?
      .credentialRef?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let removedModelIds: Set<String> = {
      guard let deletedProfile else { return [] }
      return Set(
        ([deletedProfile.model] + deletedProfile.availableModels)
          .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
          .filter { !$0.isEmpty }
      )
    }()
    let remaining = existingProfiles.filter { $0.id != profileId }
    let currentDefault = localApiSettings?.defaultProvider ?? "api"
    let nextDefault: String
    if currentDefault == "api:\(profileId)" {
      if codexChatgptStatus?.signedIn == true {
        nextDefault = "codex_chatgpt"
      } else if let readyFallback = remaining.first(where: { $0.endpointReady }) {
        nextDefault = readyFallback.providerId
      } else {
        nextDefault = "api"
      }
    } else {
      nextDefault = currentDefault
    }
    let ok = await saveLocalApiSettings(defaultProvider: nextDefault, profiles: remaining)
    if ok {
      if !removedModelIds.isEmpty {
        let remainingProfileModels = remaining.flatMap { [$0.model] + $0.availableModels }
        let codexModels = codexChatgptStatus?.signedIn == true
          ? (codexChatgptStatus?.models.map(\.id) ?? [])
          : []
        let remainingModelIds = Set(
          (remainingProfileModels + codexModels)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        )
        DetaillessRoutingPolicyStore.shared.reconcileDeletedModels(
          removedModelIds,
          remainingAvailableModelIds: remainingModelIds
        )
      }
      if let ref = deletedCredentialRef,
        !ref.isEmpty,
        !remaining.contains(where: {
          $0.credentialRef?.trimmingCharacters(in: .whitespacesAndNewlines) == ref
        })
      {
        _ = await deleteManagedApiCredential(ref)
      }
    }
    return ok
  }

  func reloadManagedApiCredentials() async throws {
    let value = try await ForgeBridge.request(
      "managed_api_credential_control", ["operation": "list"])
    let rows = value["credentials"] as? [[String: Any]] ?? []
    managedApiCredentials = rows.compactMap(Self.managedCredentialDetail)
  }

  func createManagedApiCredential(
    endpoint: String,
    label: String? = nil,
    secret: String? = nil
  ) async -> String? {
    guard !settingsLoading else { return nil }
    invalidateWorkspaceRefreshRequests()
    settingsLoading = true
    defer { settingsLoading = false }
    do {
      var arguments: [String: Any] = [
        "operation": "create",
        "endpoint": endpoint.trimmingCharacters(in: .whitespacesAndNewlines),
      ]
      if let label, !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        arguments["label"] = label.trimmingCharacters(in: .whitespacesAndNewlines)
      }
      if let secret, !secret.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        arguments["secret"] = secret.trimmingCharacters(in: .whitespacesAndNewlines)
      }
      let created = try await ForgeBridge.request("managed_api_credential_control", arguments)
      guard let credentialRef = created["credentialRef"] as? String else {
        throw ForgeBridgeError.invalidResponse
      }
      do {
        _ = try await ForgeBridge.request(
          "managed_api_credential_control",
          [
            "operation": "authorize",
            "credentialRef": credentialRef,
            "confirmAuthorization": true,
          ])
      } catch {
        _ = try? await ForgeBridge.request(
          "managed_api_credential_control",
          ["operation": "delete", "credentialRef": credentialRef]
        )
        try? await reloadManagedApiCredentials()
        throw error
      }
      try await reloadManagedApiCredentials()
      error = nil
      return credentialRef
    } catch {
      self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      return nil
    }
  }

  func rotateManagedApiCredential(_ credentialRef: String) async -> Bool {
    guard !settingsLoading else { return false }
    invalidateWorkspaceRefreshRequests()
    settingsLoading = true
    defer { settingsLoading = false }
    do {
      _ = try await ForgeBridge.request(
        "managed_api_credential_control",
        [
          "operation": "rotate", "credentialRef": credentialRef,
        ])
      try await reloadManagedApiCredentials()
      if let settingsValue = try? await ForgeBridge.request("read_local_api_settings"),
        let parsed = Self.localApiSettingsDetail(settingsValue)
      {
        localApiSettings = parsed
      }
      error = nil
      return true
    } catch {
      self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      return false
    }
  }

  func setManagedApiCredentialAuthorization(_ credentialRef: String, authorized: Bool) async -> Bool
  {
    guard !settingsLoading else { return false }
    invalidateWorkspaceRefreshRequests()
    settingsLoading = true
    defer { settingsLoading = false }
    do {
      var arguments: [String: Any] = [
        "operation": authorized ? "authorize" : "revoke",
        "credentialRef": credentialRef,
      ]
      if authorized { arguments["confirmAuthorization"] = true }
      _ = try await ForgeBridge.request("managed_api_credential_control", arguments)
      try await reloadManagedApiCredentials()
      if let settingsValue = try? await ForgeBridge.request("read_local_api_settings"),
        let parsed = Self.localApiSettingsDetail(settingsValue)
      {
        localApiSettings = parsed
      }
      error = nil
      return true
    } catch {
      self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      return false
    }
  }

  func deleteManagedApiCredential(_ credentialRef: String) async -> Bool {
    guard !settingsLoading else { return false }
    invalidateWorkspaceRefreshRequests()
    settingsLoading = true
    defer { settingsLoading = false }
    do {
      _ = try await ForgeBridge.request(
        "managed_api_credential_control",
        [
          "operation": "delete", "credentialRef": credentialRef,
        ])
      try await reloadManagedApiCredentials()
      if let settingsValue = try? await ForgeBridge.request("read_local_api_settings"),
        let parsed = Self.localApiSettingsDetail(settingsValue)
      {
        localApiSettings = parsed
      }
      error = nil
      return true
    } catch {
      self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      return false
    }
  }

  static func prettyJSON(_ value: Any) -> String {
    guard JSONSerialization.isValidJSONObject(value),
      let bytes = try? JSONSerialization.data(
        withJSONObject: value, options: [.prettyPrinted, .sortedKeys])
    else { return "" }
    return String(data: bytes, encoding: .utf8) ?? ""
  }

}
