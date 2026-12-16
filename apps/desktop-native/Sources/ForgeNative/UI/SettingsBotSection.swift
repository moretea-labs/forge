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
          Text("默认机器人动效与图标")
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Spacer()
          Text(mascotStore.style.title)
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Text("作用于应用图标、菜单栏及未单独配置的 Bot；可在「Bot 协作」中为单个 Bot 覆盖形象。")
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
  @ObservedObject var model: NativeWorkspace
  @AppStorage("forge.v3.clientMode") private var clientModeRaw = ForgeClientMode.bot.rawValue
  @State private var editingBot: ForgeBotProfile?
  @State private var creatingBot = false
  @State private var pendingDeleteBotId: String?
  @Environment(\.forgeTheme) private var theme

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
          Text("Bot 实例管理")
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          ForgeMetaBadge(text: "\(model.bots.count)", tone: .neutral)
          Spacer()
          Button {
            creatingBot = true
          } label: {
            HStack(spacing: 5) {
              ForgeIcon(.plus, size: ForgeRhythm.compactIconSize)
              Text("新建 Bot")
            }
          }
          .buttonStyle(.forgeSecondary)
          .accessibilityIdentifier("settings.bot.create")
        }

        let threadCounts = model.threadCountsByBot()
        let projectNameByRepoId: [String: String] = {
          var map: [String: String] = [:]
          for project in model.projects where map[project.repoId] == nil {
            map[project.repoId] = project.displayName
          }
          return map
        }()
        ForgeListContainer {
          ForEach(Array(model.bots.enumerated()), id: \.element.id) { index, bot in
            let isSelected = bot.id == model.selectedBotId
            let threadCount = threadCounts[bot.id] ?? 0
            let pendingCount = model.pendingDecisionCount(forBot: bot.id)

            ForgeListRow(showDivider: index < model.bots.count - 1) {
              HStack(spacing: 12) {
                ForgeBotMascotView(
                  isTyping: isSelected && model.busy,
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
                      ForgeMetaBadge(text: "当前", tone: .positive, showDot: true)
                    }
                    if bot.isDefault {
                      ForgeMetaBadge(text: "默认", tone: .neutral)
                    }
                    if let role = bot.roleSummary, !role.isEmpty {
                      ForgeMetaBadge(text: role, tone: .neutral)
                    }
                  }

                  HStack(spacing: 8) {
                    Text("\(threadCount) 个对话")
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
                      ForgeMetaBadge(text: "\(pendingCount) 待确认", tone: .caution)
                    }
                  }
                }

                Spacer(minLength: 8)

                if !isSelected {
                  Button("切换") {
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
                .help("配置 Bot 形象、提示词与默认模型")
                .accessibilityIdentifier("settings.bot.edit.\(bot.id)")

                if !bot.isDefault && model.bots.count > 1 {
                  if pendingDeleteBotId == bot.id {
                    Button("确认删除") {
                      _ = model.deleteBot(bot.id)
                      pendingDeleteBotId = nil
                    }
                    .buttonStyle(.forgeSecondary)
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
                    .help("删除 Bot（非空对话将归入默认助手）")
                  }
                }
              }
            }
          }
        }
      }

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.6))
        .frame(height: 0.5)

      HStack(spacing: 16) {
        Text("默认模式")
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
        Button("打开") {
          ForgeWindowRouter.shared.send(.openBotSpotlight)
        }
        .buttonStyle(.forgeSecondary)
      }

      HStack(spacing: 16) {
        Text("菜单栏")
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        ForgeMetaBadge(text: "已启用", tone: .positive, showDot: true)
      }

      HStack(spacing: 16) {
        Text("外部授权")
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        ForgeMetaBadge(
          text: model.repositoryAccessMode == "full_access" ? "完全访问" : "请求确认",
          tone: model.repositoryAccessMode == "full_access" ? .caution : .positive
        )
      }
    }
    .sheet(isPresented: $creatingBot) {
      BotEditorSheet(
        input: BotEditorInput(
          bots: model.bots,
          apiProfiles: model.localApiSettings?.profiles ?? [],
          codexSignedIn: model.codexChatgptStatus?.signedIn == true,
          projects: model.projects
        ),
        editingBot: nil,
        onSave: { name, style, role, instructions, provider, defaultModel, repoId, workspaceIds in
          _ = model.createBot(
            name: name, mascotStyle: style, roleSummary: role,
            systemInstructions: instructions, defaultProvider: provider,
            defaultModel: defaultModel, defaultRepoId: repoId,
            boundWorkspaceIds: workspaceIds.isEmpty ? nil : workspaceIds
          )
        },
        onDismiss: { creatingBot = false }
      )
    }
    .sheet(item: $editingBot) { bot in
      BotEditorSheet(
        input: BotEditorInput(
          bots: model.bots,
          apiProfiles: model.localApiSettings?.profiles ?? [],
          codexSignedIn: model.codexChatgptStatus?.signedIn == true,
          projects: model.projects
        ),
        editingBot: bot,
        onSave: { name, style, role, instructions, provider, defaultModel, repoId, workspaceIds in
          model.updateBot(
            bot.id, name: name, mascotStyle: style, roleSummary: .some(role),
            systemInstructions: .some(instructions), defaultProvider: .some(provider),
            defaultModel: .some(defaultModel), defaultRepoId: .some(repoId),
            boundWorkspaceIds: .some(workspaceIds.isEmpty ? nil : workspaceIds)
          )
        },
        onDelete: { model.deleteBot(bot.id) },
        onDismiss: { editingBot = nil }
      )
    }
  }
}
