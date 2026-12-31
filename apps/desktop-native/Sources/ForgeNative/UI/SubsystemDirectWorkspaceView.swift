import ForgeExtensionHost
import SwiftUI

/// Standalone full-workspace Subsystem host launched directly from the Sidebar or Command Palette.
struct SubsystemDirectWorkspaceView: View {
  let model: NativeWorkspace
  let subsystemId: String
  @Binding var sidebarCollapsed: Bool
  let returnLabel: String
  let onClose: () -> Void
  @ObservedObject private var coordinator: ForgeExtensionHostCoordinator
  @State private var htmlContent: String?
  @State private var loadedSubsystemId: String?
  @State private var loadingUI = false
  @State private var isUnpinning = false
  @State private var statusText: String?
  @State private var showBotDock = false
  @State private var showInfoPopover = false
  @Environment(\.forgeTheme) private var theme

  init(
    model: NativeWorkspace,
    subsystemId: String,
    sidebarCollapsed: Binding<Bool>,
    returnLabel: String = L10n.t("nav.closeSubsystem"),
    onClose: @escaping () -> Void
  ) {
    self.model = model
    self.subsystemId = subsystemId
    self._sidebarCollapsed = sidebarCollapsed
    self.returnLabel = returnLabel
    self.onClose = onClose
    self._coordinator = ObservedObject(wrappedValue: model.extensionHost)
  }

  private var manifest: ForgeSubsystemManifest? {
    coordinator.subsystemsByID[subsystemId]
  }

  private var subsystemStyleTokens: [String: String] {
    func rgba(_ spec: ForgeColorSpec) -> String {
      let r = Int((spec.red * 255).rounded())
      let g = Int((spec.green * 255).rounded())
      let b = Int((spec.blue * 255).rounded())
      if spec.alpha >= 0.999 {
        return String(format: "#%02X%02X%02X", r, g, b)
      }
      return String(format: "rgba(%d, %d, %d, %.3f)", r, g, b, spec.alpha)
    }
    return [
      "bg": rgba(theme.surfaces.warmCanvas),
      "surface": rgba(theme.surfaces.card),
      "surface-elevated": rgba(theme.surfaces.cardElevated),
      "surface-recessed": rgba(theme.surfaces.canvasRecessed),
      "ink": rgba(theme.ink.primary),
      "ink-secondary": rgba(theme.ink.secondary),
      "ink-tertiary": rgba(theme.ink.tertiary),
      "accent": rgba(theme.semantic.accent),
      "positive": rgba(theme.semantic.delivered),
      "warning": rgba(theme.semantic.decision),
      "hairline": rgba(theme.strokes.hairline),
      "radius": "\(Int(theme.radii.card))px",
      "font-sans": "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', sans-serif",
    ]
  }

  var body: some View {
    ForgePageShell(
      title: manifest?.title ?? subsystemId,
      metaBadge: manifest.map {
        (.positive, L10n.t("subsystem.workspace.versionBadge", "\($0.version)"))
      } ?? (.neutral, L10n.t("subsystem.workspace.notLoaded")),
      headerHeight: 44,
      leadingExtra: {
      },
      trailing: {
        HStack(spacing: 6) {
          if let statusText {
            Text(statusText)
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.secondary.color)
              .lineLimit(1)
          }
          ForgeFlatIconButton(
            systemName: "sparkles",
            helpText: showBotDock
              ? L10n.t("subsystem.workspace.collapseAssistant")
              : L10n.t("subsystem.workspace.summonAssistant")
          ) {
            withAnimation(.easeInOut(duration: 0.16)) {
              showBotDock.toggle()
            }
          }
          ForgeFlatIconButton(
            systemName: "arrow.clockwise", helpText: L10n.t("subsystem.workspace.reloadUI"),
            isLoading: loadingUI
          ) {
            triggerReloadUI()
          }
          if let manifest {
            ForgeFlatMenuTrigger(
              systemName: "ellipsis.circle",
              helpText: L10n.t("subsystem.workspace.moreActions")
            ) {
              Button {
                showInfoPopover.toggle()
              } label: {
                ForgeLabel(
                  L10n.t("subsystem.workspace.infoTitle", "\(manifest.version)"), icon: .info)
              }
              Button {
                askAgentModify(target: manifest.id)
              } label: {
                ForgeLabel(L10n.t("subsystem.workspace.aiAdjustFeatureAndView"), icon: .sparkles)
              }
              Button {
                exportSubsystemBackup()
              } label: {
                ForgeLabel(L10n.t("subsystem.workspace.exportBlueprintBackup"), icon: .share)
              }
              Divider()
              Button(role: .destructive) {
                unpinSubsystem(manifest: manifest)
              } label: {
                ForgeLabel(
                  isUnpinning
                    ? L10n.t("subsystem.workspace.unpinning")
                    : L10n.t("subsystem.workspace.unpinAndDisable"),
                  icon: .x
                )
              }
              .disabled(isUnpinning)
            }
            .popover(isPresented: $showInfoPopover, arrowEdge: .bottom) {
              VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                  Text(manifest.title)
                    .font(.system(size: 13.5, weight: .semibold))
                  ForgeMetaBadge(text: "v\(manifest.version)", tone: .neutral)
                  ForgeMetaBadge(
                    text: manifest.tier == .tier2Restart
                      ? L10n.t("subsystem.workspace.tier2RestartRequired")
                      : L10n.t("subsystem.workspace.tier1HotReload"),
                    tone: manifest.tier == .tier2Restart ? .neutral : .positive
                  )
                }
                if !manifest.description.isEmpty {
                  Text(manifest.description)
                    .font(.system(size: 12))
                    .foregroundStyle(theme.ink.secondary.color)
                    .fixedSize(horizontal: false, vertical: true)
                }
                if !manifest.actions.isEmpty {
                  HStack(spacing: 4) {
                    ForEach(manifest.actions.prefix(6)) { act in
                      ForgeMetaBadge(
                        text: "\(act.name) · \(act.backendKind.uppercased())",
                        tone: act.backendKind == "sql" ? .neutral : .accent
                      )
                    }
                  }
                }
                if let caps = manifest.permissions?.allowedCapabilities, !caps.isEmpty {
                  Text(
                    L10n.t(
                      "subsystem.workspace.grantedCapabilitiesLine",
                      caps.joined(separator: ", ")
                    )
                  )
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(2)
                }
              }
              .padding(14)
              .frame(width: 320, alignment: .leading)
            }
          }
          Button {
            onClose()
          } label: {
            HStack(spacing: 5) {
              ForgeIcon(.x, size: ForgeRhythm.compactIconSize)
              Text(returnLabel)
            }
          }
          .buttonStyle(.forgeGhost)
        }
      },
      content: {
        ZStack(alignment: .bottomTrailing) {
          ForgeSubsystemWorkspaceView(
            subsystem: manifest,
            pendingRestart: coordinator.pendingRestartIDs.contains(subsystemId),
            htmlEntryContent: htmlContent,
            isLoadingUI: loadingUI,
            styleTokens: subsystemStyleTokens,
            onAction: { action, payload in
              model.handleExtensionAction(
                sourceSubsystemID: subsystemId, action: action, payload: payload)
            },
            onInvokeAction: { action, payload in
              try await model.invokeSubsystemAction(
                id: subsystemId, actionName: action, params: payload)
            }
          )
          .task(id: subsystemId) {
            await reloadUI(force: false)
          }

          if showBotDock {
            SubsystemFloatingBotDock(
              subsystemId: subsystemId,
              botName: model.activeBot.name,
              mascotStyle: model.activeBotMascotStyle,
              isBusy: model.isActiveThreadBusy,
              streamState: model.streamState(for: model.selectedThreadId),
              extensionHost: coordinator,
              latestAssistantMessage: model.thread?.messages.last(where: { $0.role == "assistant" }),
              subsystemTitle: manifest?.title ?? subsystemId,
              onSubmitQuestion: { question in
                submitDockQuestion(question, manifest: manifest)
              },
              onCancel: {
                Task { await model.cancel() }
              },
              onReturnToChat: onClose,
              onComponentAction: { action, payload in
                model.handleExtensionAction(
                  sourceSubsystemID: subsystemId, action: action, payload: payload)
              },
              onComponentInvoke: { action, payload in
                try await model.invokeExtensionHostBridge(actionName: action, params: payload)
              },
              onDismiss: {
                withAnimation(.easeInOut(duration: 0.16)) {
                  showBotDock = false
                }
              },
              workspace: model,
              botId: model.selectedBotId,
              pendingDecisionCards: model.cachedPendingDecisionCards(forBot: model.selectedBotId),
              waitingDecisionTasks: model.waitingDecisionTasks(forBot: model.selectedBotId, limit: 5),
              pendingFollowUps: model.pendingBotFollowUps(
                forBot: model.selectedBotId, threadId: model.selectedThreadId
              ),
              onEditQueuedFollowUp: { id in
                model.cancelPendingBotFollowUp(id: id)?.text
              },
              onCancelQueuedFollowUp: { id in
                _ = model.cancelPendingBotFollowUp(id: id)
              },
              onHandleWaitingTask: { reqId in
                Task {
                  await model.prepareGlobalTaskConversation(reqId)
                  onClose()
                }
              },
              onOpenSettings: { tab in
                onClose()
                ForgeWindowRouter.shared.openSettings(tab)
              }
            )
          }
        }
      }
    )
  }

  private func submitDockQuestion(_ question: String, manifest: ForgeSubsystemManifest?) {
    let title = manifest?.title ?? subsystemId
    let actionSummary =
      manifest?.actions.map { "\($0.name)(\($0.backendKind))" }.joined(separator: ", ")
      ?? "none"
    let capSummary =
      manifest?.permissions?.allowedCapabilities.joined(separator: ", ") ?? "none"
    let structuredPrefix =
      "[Micro-App Context | id=\(subsystemId) | mode=\(manifest?.ui.mode.rawValue ?? "unknown") | actions=\(actionSummary) | caps=\(capSummary)]"
    let fullPrompt =
      "\(structuredPrefix) "
      + L10n.t(
        "subsystem.workspace.feedbackPromptPrefix",
        "\(title)",
        "\(subsystemId)",
        "\(question)"
      )
    Task {
      await model.sendPromptInBot(
        fullPrompt,
        botId: model.selectedBotId,
        threadId: model.selectedThreadId,
        switchSelection: true
      )
    }
  }

  private func askAgentModify(target: String) {
    ForgeWindowRouter.shared.summonBot(
      ForgeBotSummonRequest(
        prompt:
          L10n.t("subsystem.workspace.aiAdjustPrompt", "\(target)"),
        contextTitle: manifest?.title ?? target
      ))
  }

  private func exportSubsystemBackup() {
    Task {
      do {
        let raw = try await ForgeBridge.request(
          "ext_backup",
          [
            "action": "export_backup",
            "mode": "design_only",
            "kind": "subsystem",
            "id": subsystemId,
          ]
        )
        statusText =
          (raw["bundleDir"] as? String).map {
            L10n.t("subsystem.workspace.blueprintExportedPath", "\($0)")
          } ?? L10n.t("subsystem.workspace.blueprintExported")
      } catch {
        statusText = L10n.t(
          "extensionsHub.action.exportBlueprintFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        )
      }
    }
  }

  private func reloadUI(force: Bool) async {
    let targetId = subsystemId
    if !force, let cached = model.cachedSubsystemUI(id: targetId) {
      htmlContent = cached
      loadedSubsystemId = targetId
      loadingUI = false
      statusText = nil
      return
    }
    if loadedSubsystemId != targetId || force {
      htmlContent = nil
      loadedSubsystemId = nil
    }
    loadingUI = true
    if force {
      model.invalidateSubsystemActionCache(id: targetId)
    }
    defer {
      if subsystemId == targetId { loadingUI = false }
    }
    if manifest == nil {
      await model.refreshExtensionCatalog()
      guard !Task.isCancelled, subsystemId == targetId else { return }
    }
    let currentManifest = coordinator.subsystemsByID[targetId]
    if currentManifest?.ui.mode == .sandboxedWeb || currentManifest?.ui.mode == .sdui
      || currentManifest == nil
    {
      do {
        let fetched = try await model.fetchSubsystemUI(id: targetId, forceRefresh: force)
        guard !Task.isCancelled, subsystemId == targetId else { return }
        htmlContent = fetched
        loadedSubsystemId = targetId
        statusText = nil
      } catch {
        guard !Task.isCancelled, subsystemId == targetId else { return }
        htmlContent = nil
        loadedSubsystemId = nil
        statusText = L10n.t("subsystem.workspace.uiLoadFailed")
      }
    } else {
      htmlContent = nil
      loadedSubsystemId = targetId
      statusText = nil
    }
  }

  private func unpinSubsystem(manifest: ForgeSubsystemManifest) {
    guard !isUnpinning else { return }
    isUnpinning = true
    statusText = L10n.t("subsystem.workspace.unpinning")
    let targetId = manifest.id
    Task { @MainActor in
      defer { isUnpinning = false }
      do {
        _ = try await ForgeBridge.request(
          "ext_mutate_def",
          [
            "action": "set_enabled",
            "kind": "subsystem",
            "id": targetId,
            "enabled": false,
          ]
        )
        _ = await model.refreshExtensionCatalog()
        if subsystemId == targetId {
          onClose()
        }
      } catch {
        statusText = L10n.t(
          "subsystem.workspace.unpinFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        )
      }
    }
  }

  private func triggerReloadUI() {
    Task { await reloadUI(force: true) }
  }
}
