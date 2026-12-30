import SwiftUI

/// Interactive 10-style live animated Mascot gallery with 1:1 synchronized Dock App Icon
/// & Menu Bar Status Icon.
struct ForgeMascotPickerGallery: View {
  @ObservedObject private var mascotStore = ForgeMascotStore.shared
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      VStack(alignment: .leading, spacing: 3) {
        HStack {
          Text(L10n.t("settings.bot.defaultAnimationAndIcon"))
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Spacer()
          Text(mascotStore.style.title)
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Text(L10n.t("settings.bot.defaultAvatarDescription"))
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }

      LazyVGrid(
        columns: [GridItem(.adaptive(minimum: 120, maximum: 156), spacing: 12)],
        spacing: 12
      ) {
        ForEach(ForgeBotMascotStyle.allCases) { style in
          let isSelected = mascotStore.style == style
          Button {
            withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
              mascotStore.style = style
              mascotStore.applyDockIcon(for: theme)
            }
          } label: {
            VStack(spacing: 8) {
              ForgeBotMascotView(
                isTyping: isSelected,
                overrideStyle: style,
                scale: 0.58,
                animated: isSelected
              )
              .frame(height: 58)

              HStack(spacing: 4) {
                Text(style.title)
                  .font(.system(size: 12, weight: isSelected ? .semibold : .medium))
                  .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
                  .lineLimit(1)
                if isSelected {
                  ForgeIcon(.checkCircle, size: 10.5)
                    .foregroundStyle(theme.ink.primary.color)
                }
              }
            }
            .padding(.vertical, 12)
            .padding(.horizontal, 10)
            .frame(maxWidth: .infinity)
            .background(
              isSelected
                ? theme.surfaces.controlSecondary.color.opacity(0.9)
                : theme.surfaces.controlSecondary.color.opacity(0.28),
              in: RoundedRectangle(cornerRadius: 16, style: .continuous)
            )
            .overlay(
              RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(
                  isSelected ? theme.ink.primary.color.opacity(0.24) : .clear,
                  lineWidth: 1
                )
            )
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("settings.mascot.\(style.rawValue)")
        }
      }
    }
  }
}

/// Clean zero-prose Bot management & defaults (#649 C06).
struct SettingsBotSection: View {
  let model: NativeWorkspace
  let bots: [ForgeBotProfile]
  let selectedBotId: String
  let projects: [ForgeProject]
  let runningBotIds: Set<String>
  @ObservedObject private var settingsStore: SettingsWorkspaceStore
  @ObservedObject private var projectCatalogStore: ProjectCatalogStore
  @ObservedObject private var userRequestsStatusStore: UserRequestsStatusStore
  @AppStorage("forge.v3.clientMode") private var clientModeRaw = ForgeClientMode.bot.rawValue
  @State private var editingBot: ForgeBotProfile?
  @State private var creatingBot = false
  @State private var pendingDeleteBotId: String?
  @State private var promotingWorkflowDraft: WorkflowPromotionDraft?
  @Environment(\.forgeTheme) private var theme

  init(
    model: NativeWorkspace,
    bots: [ForgeBotProfile],
    selectedBotId: String,
    projects: [ForgeProject],
    runningBotIds: Set<String>
  ) {
    self.model = model
    self.bots = bots
    self.selectedBotId = selectedBotId
    self.projects = projects
    self.runningBotIds = runningBotIds
    self._settingsStore = ObservedObject(wrappedValue: model.settingsStore)
    self._projectCatalogStore = ObservedObject(wrappedValue: model.projectCatalogStore)
    self._userRequestsStatusStore = ObservedObject(wrappedValue: model.userRequestsStatusStore)
  }

  private var clientModeBinding: Binding<ForgeClientMode> {
    Binding(
      get: { ForgeClientMode(rawValue: clientModeRaw) ?? .bot },
      set: { clientModeRaw = $0.rawValue }
    )
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 26) {
      VStack(alignment: .leading, spacing: 12) {
        HStack(spacing: 10) {
          Text(L10n.t("settings.bot.instanceManagement"))
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          ForgeMetaBadge(text: "\(bots.count)", tone: .neutral)
          Spacer()
          Button {
            creatingBot = true
          } label: {
            HStack(spacing: 5) {
              ForgeIcon(.plus, size: ForgeRhythm.compactIconSize)
              Text(L10n.t("sidebar.createBot"))
            }
          }
          .buttonStyle(.forgeSecondary)
          .accessibilityIdentifier("settings.bot.create")
        }

        let threadCounts = model.threadCountsByBot()
        let projectNameByRepoId: [String: String] = {
          var map: [String: String] = [:]
          for project in projects where map[project.repoId] == nil {
            map[project.repoId] = project.displayName
          }
          return map
        }()
        ForgeListContainer {
          ForEach(Array(bots.enumerated()), id: \.element.id) { index, bot in
            let isSelected = bot.id == selectedBotId
            let isRunning = runningBotIds.contains(bot.id)
            let threadCount = threadCounts[bot.id] ?? 0
            let pendingCount = model.totalPendingDecisionCount(forBot: bot.id)
            let expertiseBadge = botExpertiseBadgeText(for: bot)

            ForgeListRow(showDivider: index < bots.count - 1) {
              HStack(spacing: 12) {
                ForgeBotMascotView(
                  isTyping: isRunning,
                  overrideStyle: bot.mascotStyle,
                  scale: 0.32
                )
                .frame(width: 28, height: 28)

                VStack(alignment: .leading, spacing: 3) {
                  HStack(spacing: 6) {
                    Text(bot.name)
                      .font(.system(size: 13, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)

                    if isSelected {
                      ForgeMetaBadge(text: L10n.t("common.current"), tone: .positive, showDot: true)
                    }
                    if bot.isDefault {
                      ForgeMetaBadge(text: L10n.t("browser.profile.default"), tone: .neutral)
                    }
                    if let role = bot.roleSummary, !role.isEmpty {
                      ForgeMetaBadge(text: role, tone: .neutral)
                    }
                    if let expertiseBadge {
                      ForgeMetaBadge(text: expertiseBadge, tone: .neutral)
                        .help(botExpertiseTooltip(for: bot))
                    }
                  }

                  HStack(spacing: 8) {
                    Text(L10n.t("settings.bot.conversationsCount", "\(threadCount)"))
                      .font(.system(size: 11.5))
                      .foregroundStyle(theme.ink.tertiary.color)
                    if let modelName = bot.defaultModel, !modelName.isEmpty {
                      Text("· \(modelName)")
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                    }
                    if let repoId = bot.defaultRepoId,
                      let projectName = projectNameByRepoId[repoId]
                    {
                      Text("· \(projectName)")
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                    }
                    if pendingCount > 0 {
                      ForgeMetaBadge(text: L10n.t("settings.bot.pendingApprovalCount", "\(pendingCount)"), tone: .caution)
                    }
                  }
                }

                Spacer(minLength: 8)

                if !isSelected {
                  Button(L10n.t("settings.bot.switchBot")) {
                    model.selectBot(bot.id)
                  }
                  .buttonStyle(.forgeGhost)
                }

                Button {
                  editingBot = bot
                } label: {
                  ForgeIcon(.slidersHorizontal, size: ForgeRhythm.compactIconSize)
                    .foregroundStyle(theme.ink.secondary.color)
                    .frame(width: 28, height: 28)
                    .forgeHoverFill(cornerRadius: 7)
                }
                .buttonStyle(.plain)
                .help(L10n.t("settings.bot.configurePromptAndModel"))
                .accessibilityIdentifier("settings.bot.edit.\(bot.id)")

                if !bot.isDefault && bots.count > 1 {
                  if pendingDeleteBotId == bot.id {
                    Button(L10n.t("botManagement.confirmDelete")) {
                      _ = model.deleteBot(bot.id)
                      pendingDeleteBotId = nil
                    }
                    .buttonStyle(.forgeDestructive)
                    Button(L10n.t("browser.tab.cancel")) {
                      pendingDeleteBotId = nil
                    }
                    .buttonStyle(.forgeGhost)
                  } else {
                    Button {
                      pendingDeleteBotId = bot.id
                    } label: {
                      ForgeIcon(.trash2, size: ForgeRhythm.compactIconSize)
                        .foregroundStyle(theme.ink.tertiary.color)
                        .frame(width: 28, height: 28)
                        .forgeHoverFill(cornerRadius: 7)
                    }
                    .buttonStyle(.plain)
                    .help(L10n.t("settings.bot.deleteBotHelp"))
                  }
                }
              }
            }
          }
        }
      }

      RuntimeSpecialistHierarchySection()

      SettingsProjectGovernanceSection(projects: projects)

      RuntimeWorkflowMemoriesSection(
        store: model.runtimeBotControlStore,
        catalog: model.workflowCatalog,
        onOpenBotRun: { botId, runId in
          model.openLaunchedBotRun(botId: botId, runId: runId)
        },
        onPromoteToCatalog: { item in
          promotingWorkflowDraft = .fromWorkflowMemory(item)
        },
        onOpenPromotedWorkflow: { wf in
          ForgeWindowRouter.shared.openWorkflowCanvas(workflowId: wf.workflowId)
        }
      )

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.6))
        .frame(height: 0.5)

      HStack(spacing: 16) {
        Text(L10n.t("settings.bot.defaultMode"))
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        ForgeSegmentedControl(
          options: ForgeClientMode.allCases,
          selection: clientModeBinding,
          title: { $0 == .bot ? "Bot" : "Agent" }
        )
      }

      HStack(spacing: 16) {
        Text("Spotlight")
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        Text("⌥Space")
          .font(.system(size: 11.5, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
        Button(L10n.t("extension.renderer.open")) {
          ForgeWindowRouter.shared.send(.openBotSpotlight)
        }
        .buttonStyle(.forgeSecondary)
      }

      HStack(spacing: 16) {
        Text(L10n.t("settings.bot.externalAuthorization"))
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        ForgeMetaBadge(
          text: projectCatalogStore.repositoryAccessMode == "full_access" ? L10n.t("settings.bot.fullAccess") : L10n.t("settings.bot.askConfirmation"),
          tone: projectCatalogStore.repositoryAccessMode == "full_access" ? .caution : .positive
        )
      }
    }
    .sheet(isPresented: $creatingBot) {
      BotEditorSheet(
        input: BotEditorInput(
          bots: bots,
          apiProfiles: settingsStore.localApiSettings?.profiles ?? [],
          codexSignedIn: settingsStore.codexChatgptStatus?.signedIn == true,
          projects: projects
        ),
        editingBot: nil,
        onSave: { _ = model.createBot(from: $0) },
        onDismiss: { creatingBot = false }
      )
    }
    .sheet(item: $editingBot) { bot in
      BotEditorSheet(
        input: BotEditorInput(
          bots: bots,
          apiProfiles: settingsStore.localApiSettings?.profiles ?? [],
          codexSignedIn: settingsStore.codexChatgptStatus?.signedIn == true,
          projects: projects
        ),
        editingBot: bot,
        onSave: { model.updateBot(bot.id, from: $0) },
        onDelete: { model.deleteBot(bot.id) },
        onDismiss: { editingBot = nil }
      )
    }
    .sheet(item: $promotingWorkflowDraft) { draft in
      WorkflowPromotionSheet(
        model: model,
        draft: draft,
        onPromoteInBot: { prompt in
          promotingWorkflowDraft = nil
          ForgeWindowRouter.shared.summonBot(
            ForgeBotSummonRequest(prompt: prompt, contextTitle: L10n.t("nav.workflows"))
          )
        }
      )
    }
  }

  private func botExpertiseBadgeText(for bot: ForgeBotProfile) -> String? {
    guard let overrides = bot.expertise, !overrides.isEmpty else { return nil }
    let preferred = ForgeExpertise.allCases.filter { overrides[$0.rawValue] == .preferred }
    if !preferred.isEmpty {
      return L10n.t("settings.bot.preferredModel", "\(preferred.map(\.title).joined(separator: "·"))")
    }
    let activeCount = ForgeExpertise.allCases.filter {
      bot.effectiveExpertisePreference(for: $0) != .manual
    }.count
    return activeCount == 0 ? L10n.t("settings.bot.methodsManualOnly") : L10n.t("settings.bot.methodsCount", "\(activeCount)")
  }

  private func botExpertiseTooltip(for bot: ForgeBotProfile) -> String {
    let prefs = Dictionary(
      uniqueKeysWithValues: ForgeExpertise.allCases.map {
        ($0.rawValue, bot.effectiveExpertisePreference(for: $0))
      }
    )
    return ForgeBotProfile.effectiveExpertiseSummary(
      preferences: prefs,
      isDefault: bot.isDefault,
      hasCustomInstructions: !(bot.systemInstructions ?? "").trimmingCharacters(
        in: .whitespacesAndNewlines
      ).isEmpty,
      boundWorkspaceCount: bot.boundWorkspaceIds?.count ?? 0
    )
  }
}
