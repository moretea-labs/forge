import Combine
import ForgeExtensionHost
import SwiftUI

struct BotSpotlightView: View {
  let workspace: NativeWorkspace
  let focusTrigger: PassthroughSubject<Void, Never>
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
  @ObservedObject private var composerState: ForgeComposerState
  @State private var scopeRevision: UInt64 = 0
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @FocusState private var inputFocused: Bool
  @State private var botSwitcherPresented = false

  let onFocusChange: (Bool) -> Void
  let onClose: () -> Void
  let onExpandToMain: () -> Void
  let onLayoutHeightChange: (Bool) -> Void

  init(
    workspace: NativeWorkspace,
    focusTrigger: PassthroughSubject<Void, Never> = PassthroughSubject(),
    onFocusChange: @escaping (Bool) -> Void = { _ in },
    onClose: @escaping () -> Void,
    onExpandToMain: @escaping () -> Void,
    onLayoutHeightChange: @escaping (Bool) -> Void = { _ in }
  ) {
    self.workspace = workspace
    self.focusTrigger = focusTrigger
    self._executionRegistry = ObservedObject(wrappedValue: workspace.executionRegistry)
    self._composerState = ObservedObject(wrappedValue: workspace.composerState)
    self.onFocusChange = onFocusChange
    self.onClose = onClose
    self.onExpandToMain = onExpandToMain
    self.onLayoutHeightChange = onLayoutHeightChange
  }

  private var messages: [ChatMessage] {
    workspace.thread?.messages ?? []
  }

  private var canSend: Bool {
    !composerState.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    let _ = scopeRevision
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        ForgeBotMascotView(
          isTyping: workspace.isActiveThreadBusy, overrideStyle: workspace.activeBotMascotStyle,
          scale: 0.30
        )
        .frame(width: 28, height: 28)

        TextField("向 Forge Bot 提问或下达指令… (Enter 发送 · Esc 收起)", text: $composerState.text)
          .textFieldStyle(.plain)
          .font(.system(size: 14.5, weight: .regular))
          .foregroundStyle(theme.ink.primary.color)
          .focused($inputFocused)
          .onSubmit {
            submitDraft()
          }

        Button {
          submitDraft()
        } label: {
          ForgeIcon(.arrowUp, size: ForgeRhythm.toolbarIconSize)
            .foregroundStyle(canSend ? theme.surfaces.canvasOpaque.color : theme.ink.tertiary.color)
            .frame(width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget)
            .background(
              canSend ? theme.ink.primary.color : theme.surfaces.controlSecondary.color,
              in: Circle()
            )
            .scaleEffect(canSend ? 1.0 : 0.94)
            .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: canSend)
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .help(workspace.busy ? "追加消息 (Enter)" : "发送 (Enter)")

        Button {
          onExpandToMain()
        } label: {
          ForgeIcon(.externalLink, size: ForgeRhythm.toolbarIconSize)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget)
            .forgeHoverFill(cornerRadius: 14)
        }
        .buttonStyle(.plain)
        .help("在主窗口继续处理")
      }
      .padding(.horizontal, 18)
      .frame(height: 58)

      if !messages.isEmpty || workspace.isActiveThreadBusy {
        Rectangle()
          .fill(theme.strokes.hairline.color.opacity(0.75))
          .frame(height: 0.5)

        ScrollViewReader { proxy in
          ForgeScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
              ForEach(Array(messages.suffix(8)), id: \.id) { msg in
                if msg.role == "user" {
                  HStack {
                    Spacer(minLength: 48)
                    Text(msg.text)
                      .font(.system(size: 13.5))
                      .foregroundStyle(theme.ink.primary.color)
                      .padding(.horizontal, 14)
                      .padding(.vertical, 9)
                      .background(
                        theme.surfaces.userBubble.color,
                        in: RoundedRectangle(cornerRadius: 18, style: .continuous)
                      )
                      .overlay(
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                          .strokeBorder(
                            theme.semantic.accent.color.opacity(theme.isDark ? 0.20 : 0.10),
                            lineWidth: 0.5
                          )
                      )
                  }
                  .id(msg.id)
                } else {
                  ForgeContentRenderView(
                    text: msg.text,
                    style: .from(theme),
                    componentResolver: { id in
                      workspace.extensionHost.resolveActiveComponent(id: id)
                    },
                    onComponentAction: { action, payload in
                      workspace.handleExtensionAction(action: action, payload: payload)
                    },
                    onComponentInvoke: { actionName, params in
                      try await workspace.invokeExtensionHostBridge(
                        actionName: actionName, params: params)
                    }
                  )
                  .id(msg.id)
                }
              }

              if workspace.isActiveThreadBusy {
                BotSpotlightStreamingRow(
                  workspace: workspace,
                  streamState: workspace.streamState(for: workspace.selectedThreadId)
                )
                .id("spotlight-streaming")
              }
            }
            .padding(18)
          }
          .onChange(of: messages.count) { _ in
            if workspace.isActiveThreadBusy {
              proxy.scrollTo("spotlight-streaming", anchor: .bottom)
            } else if let lastId = messages.last?.id {
              proxy.scrollTo(lastId, anchor: .bottom)
            }
          }
          .onReceive(
            workspace.streamState(for: workspace.selectedThreadId).$streamedAnswer.dropFirst()
          ) {
            _ in
            if executionRegistry.isRunning(threadId: workspace.selectedThreadId) {
              proxy.scrollTo("spotlight-streaming", anchor: .bottom)
            }
          }
        }
        .frame(maxHeight: 312)
      }

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.55))
        .frame(height: 0.5)

      HStack(spacing: 10) {
        Button {
          botSwitcherPresented.toggle()
        } label: {
          HStack(spacing: 5) {
            ForgeBotMascotView(
              isTyping: workspace.isActiveThreadBusy,
              overrideStyle: workspace.activeBotMascotStyle,
              scale: 0.16
            )
            .frame(width: 15, height: 15)
            Text(workspace.activeBot.name)
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            ForgeIcon(.chevronDown, size: 9)
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .padding(.horizontal, 6)
          .frame(height: 22)
          .forgeHoverFill(cornerRadius: 6)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .fixedSize()
        .help("切换 Spotlight 当前使用的 Bot")
        .popover(isPresented: $botSwitcherPresented, arrowEdge: .top) {
          ForgeCompactBotMenuPopover(
            bots: workspace.bots,
            selectedBotId: workspace.selectedBotId,
            onSelectBot: { workspace.selectBot($0) },
            manageTitle: "管理 Bot…",
            onManageBots: {
              onExpandToMain()
              ForgeWindowRouter.shared.openSettings(SettingsTab.bot)
            },
            onDismiss: { botSwitcherPresented = false }
          )
        }

        Text("⌥Space 唤醒 · Esc 收起")
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
        if !messages.isEmpty {
          Button("新对话") {
            workspace.newThread(switchToAgentPage: false)
          }
          .buttonStyle(.forgeGhost)
        }
        Button("在主窗口继续") {
          onExpandToMain()
        }
        .buttonStyle(.forgeSecondary)
      }
      .padding(.horizontal, 16)
      .frame(height: 38)
    }
    .onChange(of: inputFocused) { onFocusChange($0) }
    .onAppear {
      inputFocused = true
      onLayoutHeightChange(!messages.isEmpty || workspace.isActiveThreadBusy)
    }
    .onReceive(focusTrigger.receive(on: RunLoop.main)) { _ in
      inputFocused = true
    }
    .onChange(of: !messages.isEmpty || workspace.isActiveThreadBusy) { expanded in
      onLayoutHeightChange(expanded)
    }
    .onReceive(
      Publishers.Merge4(
        workspace.$threads.dropFirst().map { _ in () },
        workspace.$selectedThreadId.dropFirst().map { _ in () },
        workspace.$bots.dropFirst().map { _ in () },
        workspace.$selectedBotId.dropFirst().map { _ in () }
      ).receive(on: RunLoop.main)
    ) { _ in
      scopeRevision &+= 1
      onLayoutHeightChange(!messages.isEmpty || workspace.isActiveThreadBusy)
    }
  }

  private func submitDraft() {
    guard canSend else { return }
    Task {
      await workspace.sendOrAppendInBot()
    }
  }
}

private struct BotSpotlightStreamingRow: View {
  let workspace: NativeWorkspace
  @ObservedObject var streamState: AgentStreamState
  @Environment(\.forgeTheme) private var theme

  private var humanizedStatus: String {
    if !streamState.streamedAnswer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return "正在回复…"
    }
    switch streamState.liveActivity?.phase {
    case "tool": return "正在核对…"
    case "thinking", "model": return "正在整理…"
    default: return "正在思考…"
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 7) {
        Circle().fill(theme.semantic.accent.color.opacity(0.85)).frame(width: 6, height: 6)
        Text(humanizedStatus)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
          .lineLimit(1)
      }
      if !streamState.streamedAnswer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        ForgeContentRenderView(
          text: streamState.streamedAnswer,
          style: .from(theme),
          componentResolver: { workspace.extensionHost.resolveActiveComponent(id: $0) },
          onComponentAction: { action, payload in
            workspace.handleExtensionAction(action: action, payload: payload)
          },
          onComponentInvoke: { actionName, params in
            try await workspace.invokeExtensionHostBridge(actionName: actionName, params: params)
          }
        )
      }
    }
  }
}
