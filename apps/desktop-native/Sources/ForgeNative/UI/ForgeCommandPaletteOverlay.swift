import AppKit
import ForgeExtensionHost
import SwiftUI

enum CommandPaletteCategory: String, CaseIterable, Identifiable {
  case all
  case chats
  case actions
  case projects
  case navigation
  var id: String { rawValue }

  var title: String {
    switch self {
    case .all: return L10n.t("palette.category.all")
    case .chats: return L10n.t("palette.category.chats")
    case .actions: return L10n.t("palette.category.actions")
    case .projects: return L10n.t("palette.category.projects")
    case .navigation: return L10n.t("palette.category.navigation")
    }
  }
}

struct CommandPaletteEntry: Identifiable {
  let id: String
  let section: String
  let symbol: String
  let title: String
  let trailingTag: String?
  let shortcut: String?
  let statusDot: Bool
  let run: () -> Void
}

/// Desktop Command Palette (⌘K) overlay (Codex-style):
/// quick actions with shortcut caps, recent/matching chats, active Bots, workspaces,
/// keyboard ↑/↓ navigation, and bottom category filter tabs.
struct ForgeCommandPaletteOverlay: View {
  let model: NativeWorkspace
  @ObservedObject private var globalActivityStore: GlobalActivityStore
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
  let enabledSubsystems: [ForgeExtensionRegistryEntry]
  @Binding var isPresented: Bool
  @Binding var activeSubsystemId: String?
  @Binding var settingsTab: SettingsTab
  @Binding var extensionsTab: ExtensionsHubTab
  let onSelectDestination: (DetaillessDestination) -> Void

  init(
    model: NativeWorkspace, enabledSubsystems: [ForgeExtensionRegistryEntry],
    isPresented: Binding<Bool>, activeSubsystemId: Binding<String?>,
    settingsTab: Binding<SettingsTab>,
    extensionsTab: Binding<ExtensionsHubTab>, onSelectDestination: @escaping (DetaillessDestination) -> Void
  ) {
    self.model = model; self.enabledSubsystems = enabledSubsystems
    self._globalActivityStore = ObservedObject(wrappedValue: model.globalActivityStore)
    self._executionRegistry = ObservedObject(wrappedValue: model.executionRegistry)
    self._isPresented = isPresented; self._activeSubsystemId = activeSubsystemId
    self._settingsTab = settingsTab
    self._extensionsTab = extensionsTab; self.onSelectDestination = onSelectDestination
  }

  @EnvironmentObject var appearanceStore: ForgeAppearanceStore
  @Environment(\.forgeTheme) private var theme
  @FocusState private var commandInputFocused: Bool
  @State private var commandQuery = ""
  @State var debouncedQuery = ""
  @State var category: CommandPaletteCategory = .all
  @State private var selectedIndex = 0
  @State var cachedFtsHits: [ThreadSearchHit] = []

  var body: some View {
    let q = commandQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    let quickActions = buildQuickActions()
    let matchedActions = quickActions.filter {
      q.isEmpty
        || $0.title.localizedCaseInsensitiveContains(q)
        || $0.keywords.localizedCaseInsensitiveContains(q)
    }
    let entries = buildEntries(query: q, matchedActions: matchedActions)
    let clampedIndex = entries.isEmpty ? 0 : min(max(selectedIndex, 0), entries.count - 1)
    let sections = groupedSections(entries)

    ZStack(alignment: .top) {
      Color.black.opacity(theme.isDark ? 0.45 : 0.18)
        .ignoresSafeArea()
        .onTapGesture { isPresented = false }

      VStack(spacing: 0) {
        HStack(spacing: 8) {
          ForgeIcon(systemName: "magnifyingglass", size: 13.5)
            .foregroundStyle(theme.ink.tertiary.color)
          TextField(L10n.t("palette.searchPlaceholder"), text: $commandQuery)
            .textFieldStyle(.plain)
            .font(.system(size: 13.5))
            .foregroundStyle(theme.ink.primary.color)
            .focused($commandInputFocused)
            .onExitCommand { isPresented = false }
            .onSubmit {
              if !entries.isEmpty {
                entries[clampedIndex].run()
                isPresented = false
              } else if let firstAction = matchedActions.first {
                firstAction.run()
                isPresented = false
              } else {
                let raw = commandQuery.trimmingCharacters(in: .whitespacesAndNewlines)
                if !raw.isEmpty {
                  isPresented = false
                  ForgeWindowRouter.shared.summonBot(
                    ForgeBotSummonRequest(prompt: raw, contextTitle: L10n.t("nav.commandPalette")))
                }
              }
            }
          Button {
            isPresented = false
          } label: {
            ForgeIcon(systemName: "xmark", size: 10.5)
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: 22, height: 22)
          }
          .buttonStyle(.plain)
        }
        .onAppear {
          selectedIndex = 0
          (NSApp.keyWindow ?? NSApp.mainWindow)?.makeFirstResponder(nil)
          commandInputFocused = true
          DispatchQueue.main.async {
            commandInputFocused = true
          }
        }
        .onChange(of: commandQuery) { _ in
          selectedIndex = 0
        }
        .task(id: commandQuery) {
          let trimmed = commandQuery.trimmingCharacters(in: .whitespacesAndNewlines)
          guard !trimmed.isEmpty else {
            debouncedQuery = ""
            cachedFtsHits = []
            return
          }
          try? await Task.sleep(for: .milliseconds(90))
          guard !Task.isCancelled else { return }
          let hits = await model.searchConversationHistoryAsync(trimmed, limit: 8)
          guard !Task.isCancelled else { return }
          debouncedQuery = trimmed
          cachedFtsHits = hits
        }
        .onChange(of: category) { _ in selectedIndex = 0 }
        .padding(.horizontal, 14)
        .frame(height: 46)

        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)

        ScrollViewReader { scrollProxy in
          ForgeScrollView {
            LazyVStack(alignment: .leading, spacing: 2) {
              if entries.isEmpty {
                let raw = commandQuery.trimmingCharacters(in: .whitespacesAndNewlines)
                HStack(spacing: 8) {
                  Text(L10n.t("palette.noMatches", raw))
                    .font(.system(size: 12))
                    .foregroundStyle(theme.ink.tertiary.color)
                  Spacer()
                  if !raw.isEmpty {
                    Button(L10n.t("palette.handOffToBot")) {
                      isPresented = false
                      ForgeWindowRouter.shared.summonBot(
                        ForgeBotSummonRequest(prompt: raw, contextTitle: L10n.t("nav.commandPalette")))
                    }
                    .buttonStyle(.forgePrimary)
                  }
                  Button(L10n.t("common.clearShort")) {
                    commandQuery = ""
                    category = .all
                  }
                  .buttonStyle(.forgeSecondary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 16)
              } else {
                ForEach(sections, id: \.title) { group in
                  paletteSectionLabel(group.title)
                  ForEach(group.items) { indexed in
                    let isActive = indexed.index == clampedIndex
                    CommandPaletteRow(entry: indexed.entry, isActive: isActive) {
                      indexed.entry.run()
                      isPresented = false
                    }
                    .id(indexed.id)
                  }
                }
              }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 8)
          }
          .frame(maxHeight: 356)
          .onChange(of: clampedIndex) { nextIdx in
            guard entries.indices.contains(nextIdx) else { return }
            withAnimation(.easeOut(duration: 0.12)) {
              scrollProxy.scrollTo(entries[nextIdx].id, anchor: .center)
            }
          }
        }

        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)

        // Codex-style bottom category filter bar
        HStack(spacing: 4) {
          ForEach(CommandPaletteCategory.allCases) { tab in
            let isSelected = category == tab
            Button {
              category = tab
            } label: {
              Text(tab.title)
                .font(.system(size: 11.5, weight: isSelected ? .semibold : .regular))
                .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
                .padding(.horizontal, 10)
                .frame(height: 24)
                .background(
                  isSelected ? theme.surfaces.controlSecondary.color : .clear,
                  in: Capsule()
                )
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
          }
          Spacer()
          Text(L10n.t("palette.keyboardHint"))
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        .padding(.horizontal, 12)
        .frame(height: 38)
      }
      .frame(width: 560)
      .forgeGlassOverlay(cornerRadius: 16, material: .hudWindow)
      .padding(.top, 72)
      .background {
        Group {
          Button("") {
            guard !entries.isEmpty else { return }
            selectedIndex = (clampedIndex - 1 + entries.count) % entries.count
          }
          .keyboardShortcut(.upArrow, modifiers: [])
          Button("") {
            guard !entries.isEmpty else { return }
            selectedIndex = (clampedIndex + 1) % entries.count
          }
          .keyboardShortcut(.downArrow, modifiers: [])
        }
        .frame(width: 0, height: 0)
        .opacity(0.001)
      }
    }
  }

  private func paletteSectionLabel(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 10.5, weight: .semibold))
      .foregroundStyle(theme.ink.tertiary.color)
      .padding(.horizontal, 10)
      .padding(.top, 8)
      .padding(.bottom, 2)
  }
}
