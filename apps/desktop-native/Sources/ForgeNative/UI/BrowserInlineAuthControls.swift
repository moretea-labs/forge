import AppKit
import ForgeBrowserHost
import ForgeLocalization
import SwiftUI

enum BrowserAuthHintsDismissalState {
  static func dismissKey(tabId: String, origin: String) -> String {
    "\(tabId)|\(origin)"
  }
}

enum BrowserAuthHintsRouting {
  /// All strip credential actions keep the user inside the inline login-wall
  /// popover; Settings -> Credentials remains reachable via the popover footer.
  static func shouldOpenInlinePopover(for action: BrowserAuthHintsCredentialsAction) -> Bool {
    switch action {
    case .unlockVault, .authorizeCredential, .manageCredentials:
      return true
    }
  }
}

/// Strict scheme + host + non-default port origin matcher for inline vault entries.
/// Fails closed if the requested origin is not a valid HTTP(S) origin so mismatched
/// schemes (http vs https) or non-default ports never offer autofill.
enum BrowserInlineVaultMatching {
  static func normalizedOrigin(_ raw: String) -> String? {
    ForgeBrowserAuthHints.originString(for: raw.trimmingCharacters(in: .whitespacesAndNewlines))
  }

  static func displayOrigin(_ raw: String) -> String {
    normalizedOrigin(raw) ?? raw.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  static func matchingEntries(
    _ entries: [LocalVaultEntryItem],
    forOrigin origin: String
  ) -> [LocalVaultEntryItem] {
    guard let targetOrigin = normalizedOrigin(origin) else {
      return []
    }
    return entries.filter { entry in
      normalizedOrigin(entry.origin) == targetOrigin
    }
  }
}

struct BrowserAuthHintsSection: View {
  @ObservedObject var store: ForgeBrowserStore
  let tab: ForgeBrowserTabSnapshot
  let dividerOpacity: Double
  let onError: (String?) -> Void
  let onInfo: (String?) -> Void
  let onOpenSettings: () -> Void

  @Environment(\.forgeTheme) private var theme
  @State private var dismissedAuthHintKeys: Set<String> = []
  @State private var inlineVaultPopoverAction: BrowserAuthHintsCredentialsAction?
  @State private var inlineVaultPopoverOrigin: String?

  var body: some View {
    if let hints = tab.authHints,
      BrowserAuthHintsPresentation.shouldDisplayStrip(
        for: tab.controlState,
        authHints: hints,
        isDismissed: dismissedAuthHintKeys.contains(
          BrowserAuthHintsDismissalState.dismissKey(tabId: tab.id, origin: hints.origin)
        )
      )
    {
      BrowserAuthHintsStrip(
        hints: hints,
        onDismiss: {
          onError(nil)
          onInfo(nil)
          dismissedAuthHintKeys.insert(
            BrowserAuthHintsDismissalState.dismissKey(tabId: tab.id, origin: hints.origin)
          )
        },
        onCredentialsAction: { action in
          onError(nil)
          onInfo(nil)
          if BrowserAuthHintsRouting.shouldOpenInlinePopover(for: action) {
            inlineVaultPopoverOrigin = hints.origin
            inlineVaultPopoverAction = action
          } else {
            onOpenSettings()
          }
        },
        onRequestHandoff: { reason in
          onError(nil)
          onInfo(nil)
          do {
            _ = try store.requestHandoff(tabId: tab.id, reason: reason)
          } catch {
            onError(ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
          }
        }
      )
      .popover(
        isPresented: Binding(
          get: { inlineVaultPopoverAction != nil && inlineVaultPopoverOrigin == hints.origin },
          set: { shown in
            if !shown {
              inlineVaultPopoverAction = nil
              inlineVaultPopoverOrigin = nil
            }
          }
        ),
        arrowEdge: .bottom
      ) {
        BrowserInlineVaultPopoverView(
          origin: hints.origin,
          initialAction: inlineVaultPopoverAction ?? .unlockVault,
          onFillAccount: { account in
            try await store.fillAccountInput(
              tabId: tab.id,
              account: account,
              expectedOrigin: hints.origin
            )
          },
          onVaultStateChanged: { status, authorizedAccount in
            guard let currentHints = tab.authHints else { return }
            let updated = BrowserAuthHintsPresentation.updatingHints(
              currentHints,
              vaultAttached: status.nativeOwnerAttached,
              vaultUnlocked: status.unlocked,
              authorizedAccount: authorizedAccount
            )
            if updated != currentHints {
              _ = try? store.setAuthHints(tabId: tab.id, authHints: updated)
            }
          },
          onOpenSettings: onOpenSettings,
          onDismiss: {
            inlineVaultPopoverAction = nil
            inlineVaultPopoverOrigin = nil
          }
        )
      }
      .id(BrowserAuthHintsDismissalState.dismissKey(tabId: tab.id, origin: hints.origin))

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(dividerOpacity))
        .frame(height: 0.5)
    }
  }
}

struct BrowserHandoffQueueBar: View {
  @ObservedObject var store: ForgeBrowserStore
  var compact: Bool = false
  @Environment(\.forgeTheme) private var theme

  private var queue: [ForgeBrowserTabSnapshot] {
    store.pendingHandoffTabs
  }

  private var summaryText: String {
    if let activeId = store.activeTab?.id,
      let pos = store.pendingHandoffPosition(for: activeId)
    {
      return L10n.t(
        "browser.handoff.queuePosition",
        String(pos.index),
        String(pos.total)
      )
    }
    return L10n.t("browser.handoff.queueCount", String(queue.count))
  }

  var body: some View {
    if !queue.isEmpty {
      HStack(spacing: compact ? 6 : 8) {
        HStack(spacing: 5) {
          Circle()
            .fill(theme.semantic.decision.color)
            .frame(width: 6, height: 6)
          Text(summaryText)
            .font(.system(size: compact ? 10.5 : 11, weight: .semibold))
            .foregroundStyle(theme.semantic.decision.color)
            .lineLimit(1)
            .fixedSize()
        }

        ForgeScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 4) {
            ForEach(queue) { tab in
              let isActive = store.activeTab?.id == tab.id
              let label = Self.tabLabel(for: tab)
              Button {
                store.selectTab(tab.id)
              } label: {
                Text(label)
                  .font(.system(size: compact ? 10 : 10.5, weight: isActive ? .semibold : .regular))
                  .foregroundStyle(isActive ? theme.ink.primary.color : theme.ink.secondary.color)
                  .lineLimit(1)
                  .truncationMode(.middle)
                  .frame(maxWidth: compact ? 110 : 150)
                  .padding(.horizontal, 7)
                  .padding(.vertical, 2)
                  .background(
                    isActive
                      ? theme.semantic.decision.color.opacity(0.18)
                      : theme.surfaces.controlSecondary.color.opacity(0.8),
                    in: Capsule()
                  )
              }
              .buttonStyle(.plain)
            }
          }
        }

        if queue.count > 1 || (store.activeTab.map { $0.controlState != .awaitingHandoff } ?? true) {
          Button {
            _ = store.selectNextPendingHandoffTab(after: store.activeTab?.id)
          } label: {
            HStack(spacing: 3) {
              Text(L10n.t("browser.handoff.nextPending"))
                .font(.system(size: compact ? 10 : 10.5, weight: .semibold))
                .lineLimit(1)
              ForgeIcon(systemName: "arrow.right", size: 9)
            }
            .foregroundStyle(theme.semantic.accent.color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(theme.semantic.accent.color.opacity(0.12), in: Capsule())
          }
          .buttonStyle(.plain)
          .fixedSize()
        }
      }
      .padding(.horizontal, compact ? 10 : 12)
      .padding(.vertical, compact ? 4 : 5)
      .background(theme.semantic.decision.color.opacity(0.08))
    }
  }

  private static func tabLabel(for tab: ForgeBrowserTabSnapshot) -> String {
    if let host = tab.authHints?.originHost, !host.isEmpty {
      return host
    }
    if let host = URL(string: tab.url)?.host, !host.isEmpty {
      return host
    }
    return tab.title.isEmpty ? tab.url : tab.title
  }
}

struct BrowserInlineVaultPopoverView: View {
  let origin: String
  let initialAction: BrowserAuthHintsCredentialsAction
  var onFillAccount: ((String) async throws -> Bool)? = nil
  var onVaultStateChanged: ((LocalVaultStatusSnapshot, String?) -> Void)? = nil
  let onOpenSettings: () -> Void
  let onDismiss: () -> Void
  @Environment(\.forgeTheme) private var theme

  @State private var loading = false
  @State private var vaultStatus: LocalVaultStatusSnapshot?
  @State private var entries: [LocalVaultEntryItem] = []
  @State private var notice: String?
  @State private var errorMessage: String?

  @State private var showAddForm = false
  @State private var accountInput = ""
  @State private var secretInput = ""
  @State private var authorizeOnSave = true

  private var matchingEntries: [LocalVaultEntryItem] {
    BrowserInlineVaultMatching.matchingEntries(entries, forOrigin: origin)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      headerRow
      if let notice, !notice.isEmpty {
        Text(notice)
          .font(.system(size: 11))
          .foregroundStyle(theme.semantic.delivered.color)
          .fixedSize(horizontal: false, vertical: true)
      }
      if let errorMessage, !errorMessage.isEmpty {
        Text(errorMessage)
          .font(.system(size: 11))
          .foregroundStyle(theme.semantic.decision.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      statusActionRow

      if showAddForm {
        inlineCredentialForm
      } else if !matchingEntries.isEmpty {
        matchingEntriesList
      } else if !loading {
        Text(L10n.t("browser.inlineVault.noMatchingEntries"))
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.secondary.color)
      }

      Divider()
        .opacity(0.45)

      HStack {
        Button {
          if showAddForm {
            resetAddForm()
          } else {
            errorMessage = nil
            showAddForm = true
          }
        } label: {
          HStack(spacing: 4) {
            ForgeIcon(systemName: showAddForm ? "chevron.up" : "plus", size: 10)
            Text(
              showAddForm
                ? L10n.t("browser.inlineVault.hideForm")
                : L10n.t("browser.inlineVault.addForOrigin")
            )
            .font(.system(size: 11, weight: .medium))
          }
        }
        .buttonStyle(.forgeGhost)

        Spacer()

        Button {
          onDismiss()
          onOpenSettings()
        } label: {
          HStack(spacing: 4) {
            Text(L10n.t("browser.inlineVault.manageAll"))
              .font(.system(size: 11, weight: .medium))
            ForgeIcon(systemName: "arrow.up.right", size: 9.5)
          }
        }
        .buttonStyle(.forgeGhost)
      }
    }
    .padding(12)
    .frame(width: 316)
    .background(theme.surfaces.canvasOpaque.color)
    .task {
      showAddForm = initialAction == .authorizeCredential
      await refreshVaultState()
    }
  }

  private var headerRow: some View {
    HStack(spacing: 8) {
      ForgeIcon(
        systemName: vaultStatus?.unlocked == true ? "lock.open.fill" : "lock.shield",
        size: 13
      )
      .foregroundStyle(
        vaultStatus?.unlocked == true
          ? theme.semantic.delivered.color
          : theme.semantic.decision.color
      )
      VStack(alignment: .leading, spacing: 1) {
        Text(L10n.t("browser.inlineVault.title"))
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Text(BrowserInlineVaultMatching.displayOrigin(origin))
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(theme.ink.secondary.color)
          .lineLimit(1)
          .truncationMode(.middle)
      }
      Spacer()
      if loading {
        ProgressView().controlSize(.mini)
      } else {
        Button {
          Task { await refreshVaultState() }
        } label: {
          ForgeIcon(systemName: "arrow.clockwise", size: 11)
            .foregroundStyle(theme.ink.secondary.color)
        }
        .buttonStyle(.plain)
        .help(L10n.t("common.refresh"))
        .accessibilityLabel(L10n.t("common.refresh"))
      }
    }
  }

  @ViewBuilder
  private var statusActionRow: some View {
    if let status = vaultStatus {
      HStack(spacing: 8) {
        ForgeMetaBadge(
          text: status.unlocked
            ? L10n.t("settings.localVault.unlocked")
            : (status.nativeOwnerAttached
              ? L10n.t("settings.localVault.locked")
              : L10n.t("settings.localVault.disconnected")),
          tone: status.unlocked ? .positive : (status.nativeOwnerAttached ? .caution : .neutral),
          showDot: true
        )
        Spacer()
        if status.nativeOwnerAttached {
          if status.unlocked {
            Button(L10n.t("browser.inlineVault.lockNow")) {
              Task { await lockVault() }
            }
            .buttonStyle(.forgeSecondary)
            .disabled(loading)
          } else {
            Button(L10n.t("browser.inlineVault.unlockNow")) {
              Task { await unlockVault() }
            }
            .buttonStyle(.forgePrimary)
            .disabled(loading)
          }
        }
      }
    }
  }

  private var matchingEntriesList: some View {
    VStack(alignment: .leading, spacing: 6) {
      ForEach(matchingEntries) { entry in
        HStack(spacing: 8) {
          VStack(alignment: .leading, spacing: 2) {
            Text(entry.account)
              .font(.system(size: 11.5, weight: .medium, design: .monospaced))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)
              .truncationMode(.middle)
            Text(entry.kindLabel)
              .font(.system(size: 10))
              .foregroundStyle(theme.ink.tertiary.color)
          }
          Spacer()
          if let onFillAccount {
            Button(L10n.t("browser.inlineVault.fillAccount")) {
              Task {
                do {
                  let filled = try await onFillAccount(entry.account)
                  errorMessage = nil
                  if filled {
                    notice = L10n.t("browser.inlineVault.accountFilled", entry.account)
                  } else {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(entry.account, forType: .string)
                    notice = L10n.t("browser.inlineVault.accountCopiedFallback", entry.account)
                  }
                } catch {
                  notice = nil
                  let msg = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
                  errorMessage = L10n.t("browser.inlineVault.fillFailed", msg)
                }
              }
            }
            .buttonStyle(.forgePrimary)
          }
          Button(L10n.t("browser.inlineVault.copyAccount")) {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(entry.account, forType: .string)
            notice = L10n.t("browser.inlineVault.accountCopied", entry.account)
          }
          .buttonStyle(.forgeSecondary)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(
          theme.surfaces.controlSecondary.color.opacity(0.65),
          in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        )
      }
    }
  }

  private var inlineCredentialForm: some View {
    VStack(alignment: .leading, spacing: 8) {
      TextField(L10n.t("settings.localVault.loginAccountPlaceholder"), text: $accountInput)
        .textFieldStyle(.plain)
        .font(.system(size: 11.5))
        .padding(.horizontal, 8)
        .frame(height: 28)
        .background(
          theme.surfaces.input.color,
          in: RoundedRectangle(cornerRadius: 6, style: .continuous)
        )

      SecureField(L10n.t("settings.localVault.enterPasswordOrKey"), text: $secretInput)
        .textFieldStyle(.plain)
        .font(.system(size: 11.5))
        .padding(.horizontal, 8)
        .frame(height: 28)
        .background(
          theme.surfaces.input.color,
          in: RoundedRectangle(cornerRadius: 6, style: .continuous)
        )

      Toggle(L10n.t("browser.inlineVault.authorizeOrigin"), isOn: $authorizeOnSave)
        .font(.system(size: 11))
        .toggleStyle(.switch)
        .controlSize(.mini)

      HStack {
        Spacer()
        Button(L10n.t("browser.inlineVault.saveAndAuthorize")) {
          Task { await saveCredential() }
        }
        .buttonStyle(.forgePrimary)
        .disabled(
          loading
            || accountInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || secretInput.isEmpty
        )
      }
    }
  }

  @MainActor
  private func refreshVaultState() async {
    loading = true
    defer { loading = false }
    do {
      let dict = try await ForgeBridge.request("read_local_vault_state", [:])
      let parsed = NativeWorkspace.localVaultState(dict)
      vaultStatus = parsed.status
      entries = parsed.entries
      errorMessage = nil
      onVaultStateChanged?(parsed.status, nil)
    } catch {
      errorMessage = L10n.t(
        "credential.vault.readStatusFailed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
    }
  }

  @MainActor
  private func unlockVault() async {
    loading = true
    defer { loading = false }
    do {
      let dict = try await ForgeBridge.request(
        "local_vault_control",
        ["operation": "unlock", "ttlMinutes": 60]
      )
      let parsed = NativeWorkspace.localVaultState(dict)
      vaultStatus = parsed.status
      entries = parsed.entries
      errorMessage = nil
      onVaultStateChanged?(parsed.status, nil)
      notice = L10n.t("credential.vault.unlocked")
    } catch {
      errorMessage = L10n.t(
        "credential.vault.unlockFailed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
    }
  }

  private func resetAddForm() {
    accountInput = ""
    secretInput = ""
    authorizeOnSave = true
    showAddForm = false
    errorMessage = nil
  }

  @MainActor
  private func lockVault() async {
    loading = true
    defer { loading = false }
    do {
      let dict = try await ForgeBridge.request(
        "local_vault_control",
        ["operation": "lock"]
      )
      let parsed = NativeWorkspace.localVaultState(dict)
      vaultStatus = parsed.status
      entries = parsed.entries
      errorMessage = nil
      onVaultStateChanged?(parsed.status, nil)
      notice = L10n.t("credential.vault.manuallyLocked")
    } catch {
      errorMessage = L10n.t(
        "credential.vault.lockFailed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
    }
  }

  @MainActor
  private func saveCredential() async {
    guard let normalizedOrigin = BrowserInlineVaultMatching.normalizedOrigin(origin) else {
      notice = nil
      errorMessage = L10n.t("browser.inlineVault.invalidOrigin")
      return
    }
    loading = true
    defer { loading = false }
    do {
      let savedAccount = accountInput.trimmingCharacters(in: .whitespacesAndNewlines)
      let dict = try await ForgeBridge.request(
        "local_vault_control",
        [
          "operation": "upsert",
          "origin": normalizedOrigin,
          "account": savedAccount,
          "kind": "password",
          "secret": secretInput,
          "authorize": authorizeOnSave,
        ]
      )
      let parsed = NativeWorkspace.localVaultState(dict)
      vaultStatus = parsed.status
      entries = parsed.entries
      resetAddForm()
      onVaultStateChanged?(
        parsed.status,
        authorizeOnSave && !savedAccount.isEmpty ? savedAccount : nil
      )
      notice = L10n.t("credential.vault.savedToLocal")
    } catch {
      errorMessage = L10n.t(
        "credential.vault.saveLocalFailed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
    }
  }
}
