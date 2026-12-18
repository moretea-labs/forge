import SwiftUI

/// De-SaaS-ified sheet for creating or configuring an isolated Bot instance.
struct BotEditorInput {
  let bots: [ForgeBotProfile]
  let apiProfiles: [ApiProviderProfileDetail]
  let codexSignedIn: Bool
  let projects: [ForgeProject]
}

struct BotEditorDraft: Sendable {
  let name: String
  let mascotStyle: ForgeBotMascotStyle
  let roleSummary: String
  let systemInstructions: String
  let expertise: [String: ForgeExpertise.Preference]?
  let defaultProvider: String
  let defaultModel: String
  let defaultRepoId: String
  let boundWorkspaceIds: [String]
}

struct BotEditorSheet: View {
  let input: BotEditorInput
  let editingBot: ForgeBotProfile?
  let onSave: (BotEditorDraft) -> Void
  let onDelete: (() -> Bool)?
  let onDismiss: () -> Void

  @State private var name: String
  @State private var roleSummary: String
  @State private var systemInstructions: String
  @State private var expertisePreferences: [String: ForgeExpertise.Preference]
  @State private var mascotStyle: ForgeBotMascotStyle
  @State private var defaultProvider: String
  @State private var defaultModel: String
  @State private var defaultRepoId: String
  @State private var boundWorkspaceIds: Set<String>
  @State private var confirmDelete = false
  @FocusState private var nameFocused: Bool

  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  init(
    input: BotEditorInput,
    editingBot: ForgeBotProfile?,
    onSave: @escaping (BotEditorDraft) -> Void,
    onDelete: (() -> Bool)? = nil,
    onDismiss: @escaping () -> Void
  ) {
    self.input = input
    self.editingBot = editingBot
    self.onSave = onSave
    self.onDelete = onDelete
    self.onDismiss = onDismiss
    if let editingBot {
      _name = State(initialValue: editingBot.name)
      _roleSummary = State(initialValue: editingBot.roleSummary ?? "")
      _systemInstructions = State(initialValue: editingBot.systemInstructions ?? "")
      var initialExpertise: [String: ForgeExpertise.Preference] = [:]
      for method in ForgeExpertise.allCases {
        initialExpertise[method.rawValue] = editingBot.effectiveExpertisePreference(for: method)
      }
      _expertisePreferences = State(initialValue: initialExpertise)
      _mascotStyle = State(initialValue: editingBot.mascotStyle)
      _defaultProvider = State(initialValue: editingBot.defaultProvider ?? "")
      _defaultModel = State(initialValue: editingBot.defaultModel ?? "")
      _defaultRepoId = State(initialValue: editingBot.defaultRepoId ?? "")
      _boundWorkspaceIds = State(initialValue: Set(editingBot.boundWorkspaceIds ?? []))
    } else {
      let used = Set(input.bots.map(\.mascotStyle))
      let nextStyle = ForgeBotMascotStyle.allCases.first(where: { !used.contains($0) }) ?? .auraOrb
      _name = State(initialValue: "")
      _roleSummary = State(initialValue: "")
      _systemInstructions = State(initialValue: "")
      var initialExpertise: [String: ForgeExpertise.Preference] = [:]
      for method in ForgeExpertise.allCases {
        initialExpertise[method.rawValue] = .manual
      }
      _expertisePreferences = State(initialValue: initialExpertise)
      _mascotStyle = State(initialValue: nextStyle)
      _defaultProvider = State(initialValue: "")
      _defaultModel = State(initialValue: "")
      _defaultRepoId = State(initialValue: "")
      _boundWorkspaceIds = State(initialValue: [])
    }
  }

  private var isEditing: Bool { editingBot != nil }

  private var availableProviders: [(id: String, label: String, model: String)] {
    var rows: [(id: String, label: String, model: String)] = []
    for profile in input.apiProfiles where profile.endpointReady {
      let label = profile.label.trimmingCharacters(in: .whitespacesAndNewlines)
      let title = label.isEmpty ? profile.providerId : label
      rows.append((profile.providerId, "\(title) · \(profile.model)", profile.model))
    }
    if input.codexSignedIn {
      rows.append(("codex_chatgpt", "Codex (ChatGPT)", "codex-chatgpt"))
    }
    return rows
  }

  private var selectedProviderTitle: String {
    if defaultProvider.isEmpty { return L10n.t("botManagement.followGlobalDefault") }
    return availableProviders.first(where: { $0.id == defaultProvider })?.label ?? defaultProvider
  }

  private var selectedWorkspaceTitle: String {
    if defaultRepoId.isEmpty { return L10n.t("botManagement.noWorkspaceBound") }
    if let proj = input.projects.first(where: { $0.repoId == defaultRepoId }) {
      return ForgeProjectMetadataStore.shared.effectiveName(for: proj)
    }
    return defaultRepoId
  }

  private var boundWorkspacesTitle: String {
    if boundWorkspaceIds.isEmpty { return L10n.t("botManagement.allAvailable") }
    return L10n.t("botManagement.selectedCount", "\(boundWorkspaceIds.count)")
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 12) {
        ForgeBotMascotView(isTyping: false, overrideStyle: mascotStyle, scale: 0.28)
          .frame(width: 24, height: 24)
        Text(isEditing ? L10n.t("botManagement.editBotTitle", "\(editingBot?.name ?? "")") : L10n.t("sidebar.createBot"))
          .font(.system(size: 14.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        Spacer()
        Button(L10n.t("browser.tab.cancel")) {
          onDismiss()
        }
        .buttonStyle(.forgeGhost)
        .keyboardShortcut(.cancelAction)

        Button(isEditing ? L10n.t("botManagement.save") : L10n.t("botManagement.create")) {
          saveAndClose()
        }
        .buttonStyle(.forgePrimary)
        .keyboardShortcut(.return, modifiers: .command)
        .help(isEditing ? L10n.t("botManagement.saveShortcut") : L10n.t("botManagement.createShortcut"))
        .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && isEditing)
      }
      .padding(.horizontal, 18)
      .frame(height: 48)

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.65))
        .frame(height: 0.5)

      ForgeScrollView {
        VStack(alignment: .leading, spacing: 18) {
          HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
              Text(L10n.t("botManagement.name"))
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
              TextField(L10n.t("botManagement.tagPlaceholder"), text: $name)
                .textFieldStyle(.plain)
                .focused($nameFocused)
                .font(.system(size: 13))
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                  theme.surfaces.input.color,
                  in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
                .overlay(
                  RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
                )
            }

            VStack(alignment: .leading, spacing: 6) {
              Text(L10n.t("botManagement.roleTag"))
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
              TextField(L10n.t("botManagement.optionalReadOnlyReview"), text: $roleSummary)
                .textFieldStyle(.plain)
                .font(.system(size: 13))
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                  theme.surfaces.input.color,
                  in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
                .overlay(
                  RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
                )
            }
            .frame(width: 170)
          }

          VStack(alignment: .leading, spacing: 8) {
            Text(L10n.t("botManagement.avatarAnimation"))
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)

            LazyVGrid(
              columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 5),
              spacing: 8
            ) {
              ForEach(ForgeBotMascotStyle.allCases) { style in
                let isSelected = mascotStyle == style
                Button {
                  withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                    mascotStyle = style
                  }
                } label: {
                  VStack(spacing: 5) {
                    ForgeBotMascotView(
                      isTyping: isSelected,
                      overrideStyle: style,
                      scale: 0.34,
                      animated: isSelected
                    )
                    .frame(width: 34, height: 34)
                    Text(style.title)
                      .font(.system(size: 10.5, weight: isSelected ? .semibold : .regular))
                      .foregroundStyle(
                        isSelected ? theme.ink.primary.color : theme.ink.tertiary.color
                      )
                      .lineLimit(1)
                  }
                  .frame(maxWidth: .infinity)
                  .padding(.vertical, 8)
                  .background(
                    isSelected
                      ? theme.semantic.accent.color.opacity(0.12)
                      : theme.surfaces.controlSecondary.color.opacity(0.45),
                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                  )
                  .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                      .strokeBorder(
                        isSelected
                          ? theme.semantic.accent.color : theme.strokes.hairline.color.opacity(0.4),
                        lineWidth: isSelected ? 1.2 : 0.5
                      )
                  )
                }
                .buttonStyle(.plain)
              }
            }
          }

          VStack(alignment: .leading, spacing: 6) {
            HStack {
              Text(L10n.t("expertise.customPrompt"))
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              ForgeMetaBadge(text: L10n.t("botManagement.isolatedPerBot"), tone: .neutral)
            }
            ZStack(alignment: .topLeading) {
              TextEditor(text: $systemInstructions)
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.primary.color)
                .scrollContentBackground(.hidden)
                .padding(8)
                .frame(minHeight: 88, maxHeight: 132)
              if systemInstructions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(L10n.t("botManagement.personaPlaceholder"))
                  .font(.system(size: 12.5))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .padding(.horizontal, 13)
                  .padding(.vertical, 10)
                  .allowsHitTesting(false)
              }
            }
            .background(
              theme.surfaces.input.color,
              in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )
            .overlay(
              RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
            )
          }

          BotExpertisePreferencesSection(
            preferences: $expertisePreferences,
            isDefaultBot: editingBot?.isDefault == true,
            hasCustomInstructions: !systemInstructions.trimmingCharacters(
              in: .whitespacesAndNewlines
            )
            .isEmpty,
            boundWorkspaceCount: boundWorkspaceIds.count
          )

          HStack(spacing: 16) {
            HStack(spacing: 8) {
              Text(L10n.t("botManagement.defaultModel"))
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
              ForgeFlatMenuTrigger(
                systemName: nil,
                helpText: L10n.t("botManagement.defaultModelHint"),
                title: selectedProviderTitle
              ) {
                Button(L10n.t("botManagement.followGlobalDefault")) {
                  defaultProvider = ""
                  defaultModel = ""
                }
                if !availableProviders.isEmpty { Divider() }
                ForEach(availableProviders, id: \.id) { item in
                  Button(item.label) {
                    defaultProvider = item.id
                    defaultModel = item.model
                  }
                }
              }
            }

            Spacer()

            HStack(spacing: 8) {
              Text(L10n.t("botManagement.defaultWorkspace"))
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
              ForgeFlatMenuTrigger(
                systemName: nil,
                helpText: L10n.t("botManagement.defaultWorkspaceHint"),
                title: selectedWorkspaceTitle
              ) {
                Button(L10n.t("botManagement.noWorkspaceBound")) {
                  defaultRepoId = ""
                }
                if !input.projects.isEmpty { Divider() }
                ForEach(input.projects) { project in
                  Button(ForgeProjectMetadataStore.shared.effectiveName(for: project)) {
                    defaultRepoId = project.repoId
                  }
                }
              }
            }
          }

          HStack(spacing: 8) {
            Text(L10n.t("botManagement.linkedSpaces"))
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            ForgeFlatMenuTrigger(
              systemName: nil,
              helpText: L10n.t("botManagement.linkedSpacesHint"),
              title: boundWorkspacesTitle
            ) {
              Button(L10n.t("botManagement.allAvailableUnrestricted")) {
                boundWorkspaceIds.removeAll()
              }
              if !input.projects.isEmpty { Divider() }
              ForEach(input.projects) { project in
                let isBound = boundWorkspaceIds.contains(project.repoId)
                let label = ForgeProjectMetadataStore.shared.effectiveName(for: project)
                Button(isBound ? "✓ \(label)" : label) {
                  if isBound {
                    boundWorkspaceIds.remove(project.repoId)
                  } else {
                    boundWorkspaceIds.insert(project.repoId)
                  }
                }
              }
            }
            Spacer()
          }
        }
        .padding(18)
      }

      if let editingBot, !editingBot.isDefault, input.bots.count > 1 {
        Rectangle()
          .fill(theme.strokes.hairline.color.opacity(0.65))
          .frame(height: 0.5)

        HStack {
          if confirmDelete {
            Text(L10n.t("botManagement.deleteHistoryRetentionNote"))
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.tertiary.color)
            Spacer()
            Button(L10n.t("browser.tab.cancel")) {
              confirmDelete = false
            }
            .buttonStyle(.forgeGhost)
            Button(L10n.t("botManagement.confirmDelete")) {
              if onDelete?() == true {
                onDismiss()
              }
            }
            .buttonStyle(.forgeSecondary)
          } else {
            Button {
              confirmDelete = true
            } label: {
              HStack(spacing: 5) {
                ForgeIcon(.trash2, size: ForgeRhythm.compactIconSize)
                Text(L10n.t("botManagement.deleteBot"))
                  .font(.system(size: 12, weight: .medium))
              }
              .foregroundStyle(theme.semantic.failed.color)
            }
            .buttonStyle(.plain)
            .help(L10n.t("botManagement.deleteBotHint"))
            Spacer()
          }
        }
        .padding(.horizontal, 18)
        .frame(height: 44)
      }
    }
    .frame(width: 492, height: 584)
    .background(theme.surfaces.canvasOpaque.color)
    .onAppear {
      if !isEditing { nameFocused = true }
    }
  }

  private func saveAndClose() {
    let normalized = ForgeBotProfile.normalizedExpertise(
      expertisePreferences,
      isDefault: editingBot?.isDefault == true
    )
    onSave(
      BotEditorDraft(
        name: name,
        mascotStyle: mascotStyle,
        roleSummary: roleSummary,
        systemInstructions: systemInstructions,
        expertise: normalized,
        defaultProvider: defaultProvider,
        defaultModel: defaultModel,
        defaultRepoId: defaultRepoId,
        boundWorkspaceIds: Array(boundWorkspaceIds).sorted()
      )
    )
    onDismiss()
  }
}
