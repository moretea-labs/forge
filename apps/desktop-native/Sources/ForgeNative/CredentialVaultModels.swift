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
    case "browser_session": return "浏览器会话"
    case "oauth2": return "OAuth 2.0"
    case "api_key": return "API Key"
    case "imap_smtp": return "IMAP / SMTP"
    case "local_vault": return "本地凭据库"
    case "totp": return "TOTP 双因素"
    default: return protocolKind
    }
  }

  private static let expiryFormatterLock = NSLock()
  private static let expiryDateFormatter: DateFormatter = {
    let f = DateFormatter()
    f.dateFormat = "yyyy-MM-dd"
    return f
  }()

  var expirySummary: String? {
    guard let expiresAtMs else { return nil }
    let date = Date(timeIntervalSince1970: Double(expiresAtMs) / 1000.0)
    let formatted = Self.expiryFormatterLock.withLock {
      Self.expiryDateFormatter.string(from: date)
    }
    return "有效期至 \(formatted)"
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
  let severity: String
  let sourceId: String
  let filePath: String
  let title: String
  let detail: String
  let snippet: String
  let reviewed: Bool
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
    case "ok": return "检查通过"
    case "warn": return "发现中低风险项"
    case "fail": return "发现高风险项"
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
        mfaOrHumanGateRequiredForHighRisk:
          (row["mfaOrHumanGateRequiredForHighRisk"] as? Bool) ?? true,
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
      brokeredCredentialsError = "凭据库读取失败：\(error.localizedDescription)"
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
      brokeredCredentialsError = "登记凭据连接失败：\(error.localizedDescription)"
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
      brokeredCredentialsError = "续期凭据连接失败：\(error.localizedDescription)"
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
      brokeredCredentialsError = "吊销凭据连接失败：\(error.localizedDescription)"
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
      securityScanError = "安全配置扫描失败：\(error.localizedDescription)"
    }
  }
}
