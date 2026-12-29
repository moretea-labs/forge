import AppKit
import SwiftUI

extension BotChatView {
  var coldStartSnapshot: UnifiedColdStartReadinessSnapshot {
    let perms = MacOSPermissionMonitor.shared.snapshot
    let activeWorkspaceName =
      model.semanticProject?.displayName
      ?? model.project?.displayName
      ?? model.projects.first?.displayName
    return UnifiedColdStartReadinessSnapshot.resolve(
      selectedProvider: model.selectedProvider,
      codexSignedIn: model.codexChatgptStatus?.signedIn,
      codexChecking: model.codexChatgptChecking,
      providerReady: model.selectedProviderReady,
      workspaceName: activeWorkspaceName,
      hasBoundWorkspace: model.thread?.repoId != nil,
      hasRegisteredProjects: !model.projects.isEmpty,
      accessibilityGranted: perms.accessibilityGranted,
      screenRecordingGranted: perms.screenRecordingGranted
    )
  }

  var coldStartReadinessCard: some View {
    BotColdStartReadinessCard(
      snapshot: coldStartSnapshot,
      codexLoggingIn: model.codexChatgptLoggingIn,
      onSignInCodex: {
        Task {
          try? await model.loginCodexChatgpt()
        }
      },
      onConfigureModel: {
        if let threadId = model.ensureActiveThreadForBotInlineCard() {
          withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
            _ = BotStreamStore.shared.appendLocalCard(
              threadId: threadId, afterMessageId: nil, userPrompt: "/provider",
              match: BotLocalIntentMatch(
                kind: .providerSetup, confidence: 1.0,
                matchedRule: "coldStart:providerSetup", isExplicitSlashCommand: true
              )
            )
          }
        }
      },
      onBindWorkspace: {
        showProjectPopover = true
      },
      onOpenPermission: { kind in
        if let url = kind.settingsURL {
          NSWorkspace.shared.open(url)
        } else {
          ForgeWindowRouter.shared.openSettings(.security)
        }
      },
      onOpenPermissionsSettings: {
        ForgeWindowRouter.shared.openSettings(.security)
      }
    )
  }

}
