import Foundation

extension PluginServiceDirectory {
  /// Returns a clean, natural-language display name for a plugin instead of raw engineering titles.
  static func localizedDisplayName(for plugin: ProjectPluginDetail) -> String {
    localizedDisplayName(pluginId: plugin.pluginId, fallback: plugin.displayName)
  }

  static func localizedDisplayName(pluginId: String, fallback: String) -> String {
    if let key = canonicalPluginKey(pluginId: pluginId, fallbackName: fallback) {
      let localized = L10n.t("plugin.catalog.\(key).name")
      if localized != "plugin.catalog.\(key).name" {
        return localized
      }
    }
    return fallback
  }

  /// Returns a human-friendly, outcome-oriented one-line summary for a plugin.
  static func localizedDescription(
    for plugin: ProjectPluginDetail,
    official: PluginManagementItem?
  ) -> String? {
    localizedDescription(
      pluginId: plugin.pluginId,
      fallbackName: plugin.displayName,
      officialDescription: official?.description
    )
  }

  static func localizedDescription(
    pluginId: String,
    fallbackName: String,
    officialDescription: String?
  ) -> String? {
    if let key = canonicalPluginKey(pluginId: pluginId, fallbackName: fallbackName) {
      let localized = L10n.t("plugin.catalog.\(key).summary")
      if localized != "plugin.catalog.\(key).summary" {
        return localized
      }
    }
    if let desc = officialDescription?.trimmingCharacters(in: .whitespacesAndNewlines),
      !desc.isEmpty
    {
      return desc
    }
    return nil
  }

  /// Maps raw technical capability slugs (e.g. `unified-plugin-inventory-and-lifecycle`)
  /// into natural-language labels suitable for everyday users.
  static func localizedCapabilityLabel(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }

    let normalized = normalizeCapabilitySlug(trimmed)
    if let key = capabilityLocalizationKey(for: normalized) {
      let localized = L10n.t("plugin.capability.\(key)")
      if localized != "plugin.capability.\(key)" {
        return localized
      }
    }

    return fallbackReadableCapabilityLabel(trimmed)
  }

  private static func canonicalPluginKey(pluginId: String, fallbackName: String) -> String? {
    let id = pluginId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let name = fallbackName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let combined = "\(id) \(name)"

    if id == "plugin_management" || id == "plugin-management" || combined.contains("plugin management") {
      return "pluginManagement"
    }
    if id == "app_store_connect" || id == "app-store-connect" || combined.contains("app store connect") {
      return "appStoreConnect"
    }
    if id == "apple_ads" || id == "apple-ads" || combined.contains("apple ads") {
      return "appleAds"
    }
    if id.contains("figma") || combined.contains("figma") {
      return "figma"
    }
    if id == "forge-design" || id == "forge_design" || name == "forge design" {
      return "forgeDesign"
    }
    if combined.contains("identity") && combined.contains("credential") {
      return "identityCredentials"
    }
    if combined.contains("local_recovery_transport") || combined.contains("local-recovery-transport")
      || combined.contains("local recovery transport")
    {
      return "localRecoveryTransport"
    }
    if combined.contains("uu-remote") || combined.contains("uu_remote") || combined.contains("uu remote") {
      return "uuRemoteRescue"
    }
    if combined.contains("windows-host-recovery") || combined.contains("windows_host_recovery")
      || combined.contains("windows host recovery")
    {
      return "windowsHostRecovery"
    }
    if id == "github" || combined.contains("github issue") {
      return "github"
    }
    if id == "google_calendar" || id == "google-calendar" || combined.contains("google calendar") {
      return "googleCalendar"
    }
    if id == "google_tasks" || id == "google-tasks" || combined.contains("google tasks") {
      return "googleTasks"
    }
    if combined.contains("investment") {
      return "investmentDecision"
    }
    if id == "resend" || combined.contains("resend email") {
      return "resend"
    }
    if id == "local_system" || id == "local-system" || combined.contains("local system assistant") {
      return "localSystem"
    }
    if id == "ios" || combined.contains("ios development") || combined.contains("explicit xctest") {
      return "iosDev"
    }
    if id.contains("pks") || combined.contains("personal knowledge") {
      return "personalKnowledge"
    }
    if id == "agentmail" || combined.contains("agentmail") {
      return "agentMail"
    }
    if id == "browser" || combined.contains("controller browser") {
      return "browserControl"
    }
    if id == "computer" || name == "forge computer" {
      return "forgeComputer"
    }
    if id == "desktop_operator" || id == "desktop-operator" || combined.contains("desktop operator") {
      return "desktopOperator"
    }
    if id == "mail" || combined.contains("imap/smtp") || combined.contains("forge mail") {
      return "forgeMail"
    }
    if id == "gmail" || combined.contains("gmail assistant") {
      return "gmail"
    }
    return nil
  }

  private static func normalizeCapabilitySlug(_ raw: String) -> String {
    raw
      .lowercased()
      .replacingOccurrences(of: "_", with: "-")
      .replacingOccurrences(of: ".", with: "-")
      .replacingOccurrences(of: " ", with: "-")
      .split(separator: "-")
      .joined(separator: "-")
  }

  private static func capabilityLocalizationKey(for normalized: String) -> String? {
    let map: [String: String] = [
      "unified-plugin-inventory-and-lifecycle": "pluginLifecycle",
      "external-plugin-registration-management": "externalPluginSetup",
      "plugin-capability-authorization-management": "pluginPermissions",
      "app-store-read": "appStoreRead",
      "developer-resources-read": "developerResources",
      "app-store-screenshots": "appStoreScreenshots",
      "app-store-metadata": "appStoreMetadata",
      "app-store-testflight": "appStoreTestFlight",
      "app-store-release": "appStoreRelease",
      "app-asset-library": "appAssetLibrary",
      "team-access-read": "teamAccess",
      "webhooks-read": "webhooksRead",
      "performance-read": "performanceRead",
      "sales-finance": "salesFinance",
      "analytics-and-aso": "analyticsAso",
      "commerce": "commerce",
      "customer-reviews": "customerReviews",
      "xcode-cloud-workflows": "xcodeCloud",
      "credentials-metadata": "credentialsMetadata",
      "local-recovery-transport-v1": "localRecoveryTransport",
      "uu-rescue-device": "remoteDeviceIdentity",
      "uu-rescue-observe": "remoteDeviceObserve",
      "uu-rescue-recover": "remoteDeviceRecover",
      "windows-recovery-observe": "windowsObserve",
      "windows-recovery-recover": "windowsRecover",
      "issue-sync": "issueSync",
      "project-sync": "projectSync",
      "actions-ci": "actionsCi",
      "calendar-read": "calendarRead",
      "calendar-plan": "calendarPlan",
      "calendar-cancel": "calendarCancel",
      "tasks-read": "tasksRead",
      "tasks-plan": "tasksPlan",
      "tasks-delete": "tasksDelete",
      "investment-read": "investmentRead",
      "investment-manage": "investmentManage",
      "investment-ledger": "investmentLedger",
      "resend-readiness": "resendReadiness",
      "resend-domain": "resendDomain",
      "resend-delivery": "resendDelivery",
      "local-system-diagnostics": "systemDiagnostics",
      "local-system-process-control": "processControl",
      "local-system-recovery-upgrade": "systemUpgrade",
      "local-system-recovery-tunnel-repair": "connectionRepair",
      "local-system-open": "systemOpen",
      "local-system-files": "systemFiles",
      "ios-discovery": "iosDiscovery",
      "ios-smoke-review": "iosSmokeReview",
      "ios-testing": "iosTesting",
      "ios-physical-device": "iosPhysicalDevice",
      "browser-session": "browserSession",
      "browser-human-handoff": "browserHandoff",
      "browser-read": "browserRead",
      "browser-interact": "browserInteract",
      "computer-desktop-target-v1": "desktopTarget",
      "computer-observe-v1": "desktopObserve",
      "computer-input-v1": "desktopInput",
      "computer-capture-v1": "desktopCapture",
      "mail-read": "mailRead",
      "mail-watch": "mailWatch",
      "mail-send": "mailSend",
      "mail-configure": "mailConfigure",
      "inbox-read": "inboxRead",
      "mail-compose": "mailCompose",
      "message-triage": "messageTriage",
    ]
    return map[normalized]
  }

  private static func fallbackReadableCapabilityLabel(_ raw: String) -> String {
    let segments = raw.split(separator: ".").map(String.init)
    let relevant: [String]
    if segments.count >= 2 && segments[0].lowercased() == "forge" {
      relevant = Array(segments.dropFirst())
    } else if segments.count > 2 {
      relevant = Array(segments.suffix(2))
    } else {
      relevant = segments
    }
    let noiseTokens: Set<String> = ["unified", "v1", "v2", "rpc", "api", "plugin"]
    let words = relevant
      .joined(separator: " ")
      .replacingOccurrences(of: "_", with: " ")
      .replacingOccurrences(of: "-", with: " ")
      .split(whereSeparator: \.isWhitespace)
      .map(String.init)
      .filter { !noiseTokens.contains($0.lowercased()) }
    return words.joined(separator: " ")
  }
}
