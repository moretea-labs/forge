import Foundation

struct AgentOnboardingState: Equatable {
  let isLoading: Bool
  let loadingLabel: String?
  let providerReady: Bool
  let projectReady: Bool
  let requiresProject: Bool
  let hasRegisteredProjects: Bool
  let hasBoundRepo: Bool
  let isRegisteringProject: Bool
  let registrationError: String?

  var isReady: Bool {
    !isLoading && providerReady && (!requiresProject || projectReady)
  }

  var completedStepCount: Int {
    var count = 0
    if providerReady { count += 1 }
    if requiresProject && projectReady { count += 1 }
    return count
  }

  var totalStepCount: Int {
    requiresProject ? 2 : 1
  }

  nonisolated static func resolve(
    initialRefreshCompleted: Bool,
    settingsLoading: Bool,
    checkoutContextLoading: Bool,
    registeringProject: Bool,
    registrationError: String?,
    providerReady: Bool,
    checkoutIsAvailable: Bool,
    isProjectOnlyConversation: Bool,
    hasBoundRepo: Bool,
    hasRegisteredProjects: Bool
  ) -> AgentOnboardingState {
    let awaitingInitialLoad = !initialRefreshCompleted && (!providerReady || (hasBoundRepo && !checkoutIsAvailable))
    let awaitingSettings = settingsLoading && !providerReady
    let awaitingCheckout = hasBoundRepo && checkoutContextLoading && !checkoutIsAvailable
    let isLoading = registeringProject || awaitingCheckout || awaitingInitialLoad || awaitingSettings

    let loadingLabel: String?
    if registeringProject {
      loadingLabel = L10n.t("onboarding.addingLocalProject")
    } else if awaitingCheckout {
      loadingLabel = L10n.t("onboarding.verifyingWorkspace")
    } else if awaitingInitialLoad || awaitingSettings {
      loadingLabel = L10n.t("onboarding.checkingModelAndWorkspace")
    } else {
      loadingLabel = nil
    }

    return AgentOnboardingState(
      isLoading: isLoading,
      loadingLabel: loadingLabel,
      providerReady: providerReady,
      projectReady: checkoutIsAvailable,
      requiresProject: !isProjectOnlyConversation,
      hasRegisteredProjects: hasRegisteredProjects,
      hasBoundRepo: hasBoundRepo,
      isRegisteringProject: registeringProject,
      registrationError: registrationError
    )
  }
}

enum SettingsDraftSyncPolicy {
  nonisolated static func shouldApplyServerSync(
    hasUnsavedDraft: Bool,
    force: Bool,
    lastSyncedSignature: String?,
    incomingSignature: String
  ) -> Bool {
    if force { return true }
    if lastSyncedSignature == nil { return true }
    if hasUnsavedDraft { return false }
    return lastSyncedSignature != incomingSignature
  }
}

struct ConnectionSetupGuidance: Equatable {
  let title: String
  let summary: String
  let risk: String?
  let requiresUser: Bool
  let isFallback: Bool

  nonisolated static func resolve(status: ControllerConnectionDetail) -> ConnectionSetupGuidance? {
    guard status.configured, !status.ready else { return nil }
    if let setup = status.setup,
      let summary = setup.summary?.trimmingCharacters(in: .whitespacesAndNewlines),
      !summary.isEmpty
    {
      return ConnectionSetupGuidance(
        title: setup.requiresUser ? L10n.t("onboarding.actionRequired") : L10n.t("onboarding.next"),
        summary: summary,
        risk: setup.risk,
        requiresUser: setup.requiresUser,
        isFallback: false
      )
    }
    let fallbackSummary: String
    if !status.controller.ready {
      fallbackSummary = L10n.t("onboarding.localServiceNotReady")
    } else if !status.tunnel.ready {
      fallbackSummary = L10n.t("onboarding.remoteConnectionNotReady")
    } else {
      fallbackSummary = L10n.t("onboarding.connectionSavedNotReady")
    }
    return ConnectionSetupGuidance(
      title: L10n.t("onboarding.next"),
      summary: fallbackSummary,
      risk: nil,
      requiresUser: true,
      isFallback: true
    )
  }
}

enum ColdStartProviderState: Equatable, Sendable {
  case ready
  case codexChecking
  case codexSignedOut
  case apiNotConfigured
}

struct UnifiedColdStartReadinessSnapshot: Equatable, Sendable {
  let providerState: ColdStartProviderState
  let providerReady: Bool
  let workspaceReady: Bool
  let workspaceName: String?
  let hasRegisteredProjects: Bool
  let accessibilityGranted: Bool
  let screenRecordingGranted: Bool

  var permissionsReady: Bool {
    accessibilityGranted && screenRecordingGranted
  }

  var missingPermissionCount: Int {
    (accessibilityGranted ? 0 : 1) + (screenRecordingGranted ? 0 : 1)
  }

  /// Counts the 3 unified cold-start pillars (Model/Credentials, Optional Workspace, System Permissions).
  var completedPillarCount: Int {
    (providerReady ? 1 : 0) + (workspaceReady ? 1 : 0) + (permissionsReady ? 1 : 0)
  }

  static let totalPillarCount: Int = 3

  /// Auto-collapses to silent state once required model/credential readiness is met.
  var shouldShowCard: Bool {
    !providerReady
  }

  nonisolated static func resolve(
    selectedProvider: String,
    codexSignedIn: Bool?,
    codexChecking: Bool,
    providerReady: Bool,
    workspaceName: String?,
    hasBoundWorkspace: Bool,
    hasRegisteredProjects: Bool,
    accessibilityGranted: Bool,
    screenRecordingGranted: Bool
  ) -> UnifiedColdStartReadinessSnapshot {
    let providerState: ColdStartProviderState
    if providerReady {
      providerState = .ready
    } else if selectedProvider == "codex_chatgpt" {
      if codexChecking {
        providerState = .codexChecking
      } else if codexSignedIn == false || codexSignedIn == nil {
        providerState = .codexSignedOut
      } else {
        providerState = .ready
      }
    } else {
      providerState = .apiNotConfigured
    }

    return UnifiedColdStartReadinessSnapshot(
      providerState: providerState,
      providerReady: providerReady,
      workspaceReady: hasBoundWorkspace || hasRegisteredProjects,
      workspaceName: workspaceName,
      hasRegisteredProjects: hasRegisteredProjects,
      accessibilityGranted: accessibilityGranted,
      screenRecordingGranted: screenRecordingGranted
    )
  }
}
