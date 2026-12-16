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
  @State private var statusText: String?
  @State private var showBotDock = false
  @State private var showInfoPopover = false
  @Environment(\.forgeTheme) private var theme

  init(
    model: NativeWorkspace,
    subsystemId: String,
    sidebarCollapsed: Binding<Bool>,
    returnLabel: String = "关闭子系统",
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
      metaBadge: manifest.map { (.positive, "子系统 v\($0.version)") } ?? (.neutral, "未加载"),
      headerHeight: 40,
      reserveActivityCornerSpace: true,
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
            helpText: showBotDock ? "收起子系统助手" : "召唤子系统助手"
          ) {
            withAnimation(.easeInOut(duration: 0.16)) {
              showBotDock.toggle()
            }
          }
          ForgeFlatIconButton(
            systemName: "arrow.clockwise", helpText: "重新加载子系统界面", isLoading: loadingUI
          ) {
            Task { await reloadUI(force: true) }
          }
          if let manifest {
            Menu {
              Button {
                showInfoPopover.toggle()
              } label: {
                Label("子系统信息 (v\(manifest.version))", systemImage: "info.circle")
              }
              Button {
                askAgentModify(target: manifest.id)
              } label: {
                Label("AI 调整功能与视图", systemImage: "wand.and.stars")
              }
              Button {
                exportSubsystemBackup()
              } label: {
                Label("导出设计蓝图备份", systemImage: "square.and.arrow.up")
              }
            } label: {
              ForgeIcon(systemName: "ellipsis.circle", size: 13)
                .foregroundStyle(theme.ink.secondary.color)
                .frame(width: 26, height: 26)
                .forgeHoverFill(cornerRadius: 6)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .help("更多子系统操作")
            .popover(isPresented: $showInfoPopover, arrowEdge: .bottom) {
              VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                  Text(manifest.title)
                    .font(.system(size: 13.5, weight: .semibold))
                  ForgeMetaBadge(text: "v\(manifest.version)", tone: .neutral)
                  ForgeMetaBadge(
                    text: manifest.tier == .tier2Restart ? "Tier 2 · 重启加载" : "Tier 1 · 热生效",
                    tone: manifest.tier == .tier2Restart ? .neutral : .positive
                  )
                }
                if !manifest.description.isEmpty {
                  Text(manifest.description)
                    .font(.system(size: 12))
                    .foregroundStyle(theme.ink.secondary.color)
                    .fixedSize(horizontal: false, vertical: true)
                }
              }
              .padding(14)
              .frame(width: 320, alignment: .leading)
            }
          }
          Button {
            onClose()
          } label: {
            Label(returnLabel, systemImage: "xmark")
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
              botName: model.activeBot.name,
              mascotStyle: model.activeBotMascotStyle,
              isBusy: model.busy,
              latestAssistantReply: model.thread?.messages.last(where: { $0.role == "assistant" })?
                .text
                .trimmingCharacters(in: .whitespacesAndNewlines),
              subsystemTitle: manifest?.title ?? subsystemId,
              onSubmitQuestion: { question in
                let title = manifest?.title ?? subsystemId
                model.draft = "【子系统 \(title) (`\(subsystemId)`) 反馈/提问】\(question)"
                Task { await model.sendOrAppendInBot() }
              },
              onReturnToChat: onClose,
              onDismiss: {
                withAnimation(.easeInOut(duration: 0.16)) {
                  showBotDock = false
                }
              }
            )
          }
        }
      }
    )
  }

  private func askAgentModify(target: String) {
    ForgeWindowRouter.shared.summonBot(
      ForgeBotSummonRequest(
        prompt:
          "请调整子系统 `\(target)` 的功能或视图设计（保留现有 SQLite 历史数据，采用增量迁移；界面遵循 Forge 去 SaaS 化开放画布规范，禁止重复顶部信息横幅或卡片墙，优先使用 var(--forge-bg)/var(--forge-surface)/var(--forge-ink)/var(--forge-accent)/var(--forge-hairline) 主题变量或原生 SDUI 组件）：",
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
        statusText = (raw["bundleDir"] as? String).map { "已导出蓝图：\($0)" } ?? "已导出蓝图"
      } catch {
        statusText = "导出蓝图失败：\(error.localizedDescription)"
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
        statusText = "界面加载失败"
      }
    } else {
      htmlContent = nil
      loadedSubsystemId = targetId
      statusText = nil
    }
  }
}
