import ForgeBrowserHost
import Foundation

struct BrokeredCredentialConnectionItem: Identifiable, Equatable {
  let credentialRef: String
  let origin: String
  let protocolKind: String
  let provider: String
  let account: String?
  let executionNodeId: String?
  let allowedBusinessScopes: [String]
  let mfaOrHumanGateRequiredForHighRisk: Bool
  let status: String
  let createdAtMs: Int64?
  let updatedAtMs: Int64?
  let lastRefreshedAtMs: Int64?
  let expiresAtMs: Int64?
  let revokedReason: String?

  var id: String { credentialRef }

  var isActive: Bool {
    status.lowercased() == "active"
  }

  var hasHighRiskScope: Bool {
    allowedBusinessScopes.contains { ["publish", "delete", "payment"].contains($0) }
  }

  var protocolLabel: String {
    switch protocolKind {
    case "browser_session": return L10n.t("credential.vault.browserSession")
    case "oauth2": return "OAuth 2.0"
    case "api_key": return "API Key"
    case "imap_smtp": return "IMAP / SMTP"
    case "local_vault": return L10n.t("credential.vault.localVault")
    case "totp": return L10n.t("credential.vault.totp2fa")
    default: return protocolKind
    }
  }

  var expirySummary: String? {
    guard let expiresAtMs else { return nil }
    let date = Date(timeIntervalSince1970: Double(expiresAtMs) / 1000.0)
    return L10n.t("credential.vault.validUntil", "\(LocalVaultDateFormat.string(date, pattern: "yyyy-MM-dd"))")
  }
}

struct LocalSecurityScannedFileItem: Identifiable, Equatable {
  let sourceId: String
  let filePath: String
  let exists: Bool
  let parseOk: Bool

  var id: String { "\(sourceId):\(filePath)" }
}

struct LocalSecurityFindingItem: Identifiable, Equatable {
  let id: String
  let ruleId: String
  let titleKey: String?
  let detailKey: String?
  let severity: String
  let sourceId: String
  let filePath: String
  let title: String
  let detail: String
  let snippet: String
  let reviewed: Bool

  init(
    id: String,
    ruleId: String,
    titleKey: String? = nil,
    detailKey: String? = nil,
    severity: String,
    sourceId: String,
    filePath: String,
    title: String,
    detail: String,
    snippet: String,
    reviewed: Bool
  ) {
    self.id = id
    self.ruleId = ruleId
    self.titleKey = titleKey
    self.detailKey = detailKey
    self.severity = severity
    self.sourceId = sourceId
    self.filePath = filePath
    self.title = title
    self.detail = detail
    self.snippet = snippet
    self.reviewed = reviewed
  }

  var localizedTitle: String {
    localizedTitle(language: L10n.currentLanguage)
  }

  var localizedDetail: String {
    localizedDetail(language: L10n.currentLanguage)
  }

  func localizedTitle(language: ForgeAppLanguage) -> String {
    let key = titleKey ?? "securityScan.rule.\(ruleId).title"
    return L10n.tIfExists(key, language: language) ?? title
  }

  func localizedDetail(language: ForgeAppLanguage) -> String {
    let key = detailKey ?? "securityScan.rule.\(ruleId).detail"
    return L10n.tIfExists(key, language: language) ?? detail
  }
}

struct LocalSecurityScanReport: Equatable {
  let status: String
  let scannedAtMs: Int64
  let repoRoot: String?
  let scannedFiles: [LocalSecurityScannedFileItem]
  let findings: [LocalSecurityFindingItem]
  let activeHigh: Int
  let activeMedium: Int
  let reviewedCount: Int

  var existingFileCount: Int {
    scannedFiles.filter(\.exists).count
  }

  var activeFindings: [LocalSecurityFindingItem] {
    findings.filter { !$0.reviewed }
  }

  var statusLabel: String {
    switch status {
    case "ok": return L10n.t("credential.vault.checkPassed")
    case "warn": return L10n.t("credential.vault.mediumLowRisksFound")
    case "fail": return L10n.t("credential.vault.highRisksFound")
    default: return status
    }
  }
}

extension NativeWorkspace {
  nonisolated static func brokeredCredentialConnections(_ raw: [String: Any])
    -> [BrokeredCredentialConnectionItem]
  {
    let rows = (raw["connections"] as? [[String: Any]]) ?? []
    return rows.compactMap { row in
      guard let credentialRef = row["credentialRef"] as? String, !credentialRef.isEmpty,
        let origin = row["origin"] as? String, !origin.isEmpty,
        let protocolKind = row["protocol"] as? String, !protocolKind.isEmpty,
        let provider = row["provider"] as? String, !provider.isEmpty
      else {
        return nil
      }
      return BrokeredCredentialConnectionItem(
        credentialRef: credentialRef,
        origin: origin,
        protocolKind: protocolKind,
        provider: provider,
        account: row["account"] as? String,
        executionNodeId: row["executionNodeId"] as? String,
        allowedBusinessScopes: (row["allowedBusinessScopes"] as? [String]) ?? [],
        mfaOrHumanGateRequiredForHighRisk: (row["mfaOrHumanGateRequiredForHighRisk"] as? Bool)
          ?? true,
        status: (row["status"] as? String) ?? "active",
        createdAtMs: (row["createdAtMs"] as? NSNumber)?.int64Value,
        updatedAtMs: (row["updatedAtMs"] as? NSNumber)?.int64Value,
        lastRefreshedAtMs: (row["lastRefreshedAtMs"] as? NSNumber)?.int64Value,
        expiresAtMs: (row["expiresAtMs"] as? NSNumber)?.int64Value,
        revokedReason: row["revokedReason"] as? String
      )
    }
  }

  nonisolated static func localSecurityScanReport(_ raw: [String: Any]) -> LocalSecurityScanReport?
  {
    guard let status = raw["status"] as? String else { return nil }
    let scannedAtMs = (raw["scannedAtMs"] as? NSNumber)?.int64Value ?? 0
    let repoRoot = raw["repoRoot"] as? String
    let fileRows = (raw["scannedFiles"] as? [[String: Any]]) ?? []
    let scannedFiles = fileRows.compactMap { row -> LocalSecurityScannedFileItem? in
      guard let sourceId = row["sourceId"] as? String,
        let filePath = row["filePath"] as? String
      else { return nil }
      return LocalSecurityScannedFileItem(
        sourceId: sourceId,
        filePath: filePath,
        exists: (row["exists"] as? Bool) ?? false,
        parseOk: (row["parseOk"] as? Bool) ?? true
      )
    }
    let findingRows = (raw["findings"] as? [[String: Any]]) ?? []
    let findings = findingRows.enumerated().compactMap { idx, row -> LocalSecurityFindingItem? in
      guard let ruleId = row["ruleId"] as? String,
        let severity = row["severity"] as? String,
        let sourceId = row["sourceId"] as? String,
        let filePath = row["filePath"] as? String
      else { return nil }
      return LocalSecurityFindingItem(
        id: "\(ruleId):\(filePath):\(idx)",
        ruleId: ruleId,
        titleKey: row["titleKey"] as? String,
        detailKey: row["detailKey"] as? String,
        severity: severity,
        sourceId: sourceId,
        filePath: filePath,
        title: (row["title"] as? String) ?? ruleId,
        detail: (row["detail"] as? String) ?? "",
        snippet: (row["snippet"] as? String) ?? "",
        reviewed: (row["reviewed"] as? Bool) ?? false
      )
    }
    let summary = (raw["summary"] as? [String: Any]) ?? [:]
    let activeHigh = (summary["activeHigh"] as? NSNumber)?.intValue ?? 0
    let activeMedium = (summary["activeMedium"] as? NSNumber)?.intValue ?? 0
    let reviewedCount = (summary["reviewed"] as? NSNumber)?.intValue ?? 0
    return LocalSecurityScanReport(
      status: status,
      scannedAtMs: scannedAtMs,
      repoRoot: repoRoot,
      scannedFiles: scannedFiles,
      findings: findings,
      activeHigh: activeHigh,
      activeMedium: activeMedium,
      reviewedCount: reviewedCount
    )
  }

  @MainActor
  func loadBrokeredCredentials() async {
    brokeredCredentialsLoading = true
    defer { brokeredCredentialsLoading = false }
    do {
      let dict = try await ForgeBridge.request("read_brokered_credentials", [:])
      brokeredCredentials = Self.brokeredCredentialConnections(dict)
      brokeredCredentialsError = nil
    } catch {
      brokeredCredentialsError = L10n.t("credential.vault.readFailed", ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }
  }

  @MainActor
  func enrollBrokeredCredential(
    origin: String,
    protocolKind: String,
    provider: String,
    account: String?,
    allowedBusinessScopes: [String],
    mfaOrHumanGateRequiredForHighRisk: Bool,
    ttlDays: Int = 90
  ) async -> Bool {
    brokeredCredentialsLoading = true
    defer { brokeredCredentialsLoading = false }
    var args: [String: Any] = [
      "origin": origin.trimmingCharacters(in: .whitespacesAndNewlines),
      "protocol": protocolKind,
      "provider": provider.trimmingCharacters(in: .whitespacesAndNewlines),
      "allowedBusinessScopes": allowedBusinessScopes,
      "mfaOrHumanGateRequiredForHighRisk": mfaOrHumanGateRequiredForHighRisk,
      "ttlDays": ttlDays,
    ]
    if let account, !account.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      args["account"] = account.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    do {
      let dict = try await ForgeBridge.request("enroll_brokered_credential", args)
      brokeredCredentials = Self.brokeredCredentialConnections(dict)
      brokeredCredentialsError = nil
      return true
    } catch {
      brokeredCredentialsError = L10n.t("credential.vault.registerConnectionFailed", ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
      return false
    }
  }

  @MainActor
  func refreshBrokeredCredential(_ credentialRef: String, ttlDays: Int = 90) async {
    brokeredCredentialsLoading = true
    defer { brokeredCredentialsLoading = false }
    do {
      let dict = try await ForgeBridge.request(
        "refresh_brokered_credential",
        ["credentialRef": credentialRef, "ttlDays": ttlDays]
      )
      brokeredCredentials = Self.brokeredCredentialConnections(dict)
      brokeredCredentialsError = nil
    } catch {
      brokeredCredentialsError = L10n.t("credential.vault.renewConnectionFailed", ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }
  }

  @MainActor
  func revokeBrokeredCredential(_ credentialRef: String, reason: String? = nil) async {
    brokeredCredentialsLoading = true
    defer { brokeredCredentialsLoading = false }
    var args: [String: Any] = ["credentialRef": credentialRef]
    if let reason, !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      args["reason"] = reason
    }
    do {
      let dict = try await ForgeBridge.request("revoke_brokered_credential", args)
      brokeredCredentials = Self.brokeredCredentialConnections(dict)
      brokeredCredentialsError = nil
    } catch {
      brokeredCredentialsError = L10n.t("credential.vault.revokeConnectionFailed", ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }
  }
}

struct LocalVaultStatusSnapshot: Equatable {
  let nativeOwnerAttached: Bool
  let unlocked: Bool
  let expiresAt: String?
  let keychainStatus: String
  let entryCount: Int

  var expiresSummary: String? {
    guard unlocked, let expiresAt, !expiresAt.isEmpty, let date = ForgeISO8601.parse(expiresAt)
    else { return nil }
    return L10n.t("credential.vault.expiresAt", "\(LocalVaultDateFormat.string(date, pattern: "HH:mm"))")
  }

  var keychainLabel: String {
    switch keychainStatus.lowercased() {
    case "ready": return L10n.t("credential.vault.keychainReady")
    case "locked": return L10n.t("credential.vault.keychainLocked")
    case "not_initialized": return L10n.t("credential.vault.keychainUninitialized")
    case "access_denied": return L10n.t("credential.vault.keychainRestricted")
    default: return keychainStatus
    }
  }
}

struct LocalVaultEntryItem: Identifiable, Equatable {
  let id: String
  let origin: String
  let account: String
  let kind: String
  let createdAt: String?
  let updatedAt: String?

  var kindLabel: String {
    switch kind {
    case "password": return L10n.t("credential.vault.password")
    case "totp_seed": return L10n.t("credential.vault.totpSecret")
    case "api_token": return "API Token"
    default: return kind
    }
  }

  var updatedSummary: String? {
    guard let updatedAt, !updatedAt.isEmpty, let date = ForgeISO8601.parse(updatedAt)
    else { return nil }
    return L10n.t("credential.vault.updatedAt", "\(LocalVaultDateFormat.string(date, pattern: "yyyy-MM-dd HH:mm"))")
  }
}

private enum LocalVaultDateFormat {
  private static let lock = NSLock()
  private static var cache: [String: DateFormatter] = [:]
  static func string(_ date: Date, pattern: String) -> String {
    lock.withLock {
      let formatter = cache[pattern] ?? {
        let f = DateFormatter()
        f.dateFormat = pattern
        cache[pattern] = f
        return f
      }()
      return formatter.string(from: date)
    }
  }
}

extension NativeWorkspace {
  nonisolated static func localVaultState(_ raw: [String: Any]) -> (
    status: LocalVaultStatusSnapshot,
    entries: [LocalVaultEntryItem]
  ) {
    let vault = (raw["localVault"] as? [String: Any]) ?? [:]
    let entryCount = (raw["entryCount"] as? NSNumber)?.intValue ?? 0
    let status = LocalVaultStatusSnapshot(
      nativeOwnerAttached: (vault["nativeOwnerAttached"] as? Bool) ?? false,
      unlocked: (vault["unlocked"] as? Bool) ?? false,
      expiresAt: vault["expiresAt"] as? String,
      keychainStatus: (raw["keychainStatus"] as? String) ?? "unknown",
      entryCount: entryCount
    )
    let rows = (raw["entries"] as? [[String: Any]]) ?? []
    let entries = rows.compactMap { row -> LocalVaultEntryItem? in
      guard let id = row["id"] as? String, !id.isEmpty,
        let origin = row["origin"] as? String, !origin.isEmpty,
        let account = row["account"] as? String, !account.isEmpty
      else { return nil }
      return LocalVaultEntryItem(
        id: id,
        origin: origin,
        account: account,
        kind: (row["kind"] as? String) ?? "password",
        createdAt: row["createdAt"] as? String,
        updatedAt: row["updatedAt"] as? String
      )
    }
    return (status, entries)
  }

  @MainActor
  func loadLocalVaultState() async {
    settingsStore.beginLocalVaultRequest()
    defer { settingsStore.endLocalVaultRequest() }
    do {
      let dict = try await ForgeBridge.request("read_local_vault_state", [:])
      let parsed = Self.localVaultState(dict)
      localVaultStatus = parsed.status
      localVaultEntries = parsed.entries
      localVaultError = nil
    } catch {
      localVaultNotice = nil
      localVaultError = L10n.t("credential.vault.readStatusFailed", ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }
  }

  @MainActor
  func unlockLocalVault(ttlMinutes: Int = 60) async {
    settingsStore.beginLocalVaultRequest()
    defer { settingsStore.endLocalVaultRequest() }
    do {
      let dict = try await ForgeBridge.request(
        "local_vault_control",
        ["operation": "unlock", "ttlMinutes": ttlMinutes]
      )
      let parsed = Self.localVaultState(dict)
      localVaultStatus = parsed.status
      localVaultEntries = parsed.entries
      localVaultError = nil
      localVaultNotice = L10n.t("credential.vault.unlocked")
    } catch {
      localVaultNotice = nil
      localVaultError = L10n.t("credential.vault.unlockFailed", ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }
  }

  @MainActor
  func lockLocalVault() async {
    settingsStore.beginLocalVaultRequest()
    defer { settingsStore.endLocalVaultRequest() }
    do {
      let dict = try await ForgeBridge.request(
        "local_vault_control",
        ["operation": "lock"]
      )
      let parsed = Self.localVaultState(dict)
      localVaultStatus = parsed.status
      localVaultEntries = parsed.entries
      localVaultError = nil
      localVaultNotice = L10n.t("credential.vault.manuallyLocked")
    } catch {
      localVaultNotice = nil
      localVaultError = L10n.t("credential.vault.lockFailed", ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }
  }

  @MainActor
  func upsertLocalVaultEntry(
    origin: String,
    account: String,
    kind: String = "password",
    secret: String,
    authorize: Bool = true
  ) async -> Bool {
    settingsStore.beginLocalVaultRequest()
    defer { settingsStore.endLocalVaultRequest() }
    do {
      let dict = try await ForgeBridge.request(
        "local_vault_control",
        [
          "operation": "upsert",
          "origin": ForgeBrowserAuthHints.originString(for: origin.trimmingCharacters(in: .whitespacesAndNewlines))
            ?? origin.trimmingCharacters(in: .whitespacesAndNewlines),
          "account": account.trimmingCharacters(in: .whitespacesAndNewlines),
          "kind": kind,
          "secret": secret,
          "authorize": authorize,
        ]
      )
      let parsed = Self.localVaultState(dict)
      localVaultStatus = parsed.status
      localVaultEntries = parsed.entries
      localVaultError = nil
      let wasUpdated = (dict["updated"] as? Bool) ?? false
      localVaultNotice = wasUpdated ? L10n.t("credential.vault.overwroteLocal") : L10n.t("credential.vault.savedToLocal")
      if authorize {
        await loadBrokeredCredentials()
      }
      return true
    } catch {
      localVaultNotice = nil
      localVaultError = L10n.t("credential.vault.saveLocalFailed", ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
      return false
    }
  }

  @MainActor
  func deleteLocalVaultEntry(id: String) async {
    settingsStore.beginLocalVaultRequest()
    defer { settingsStore.endLocalVaultRequest() }
    do {
      let dict = try await ForgeBridge.request(
        "local_vault_control",
        ["operation": "delete", "id": id]
      )
      let parsed = Self.localVaultState(dict)
      localVaultStatus = parsed.status
      localVaultEntries = parsed.entries
      localVaultError = nil
      localVaultNotice = L10n.t("credential.vault.deletedLocalEntry")
    } catch {
      localVaultNotice = nil
      localVaultError = L10n.t("credential.vault.deleteLocalFailed", ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }
  }

  @MainActor
  func runLocalSecurityScan() async {
    securityScanLoading = true
    defer { securityScanLoading = false }
    var args: [String: Any] = [:]
    let repoPath = checkoutRoot?.path ?? project?.localRoot
    if let repoPath, !repoPath.isEmpty {
      args["repoRoot"] = repoPath
    }
    do {
      let dict = try await ForgeBridge.request("run_local_security_scan", args)
      guard let report = Self.localSecurityScanReport(dict) else {
        throw ForgeBridgeError.invalidResponse
      }
      securityScanReport = report
      securityScanError = nil
    } catch {
      securityScanError = L10n.t("credential.vault.securityScanFailed", ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }
  }
}
