import SwiftUI

struct ExternalMcpToolInspectorSheet: View {
  let model: NativeWorkspace
  let server: ExternalMcpServerItem
  let onClose: () -> Void

  @ObservedObject private var extensionsStore: ExtensionsWorkspaceStore
  @Environment(\.forgeTheme) private var theme

  @State private var searchQuery = ""
  @State private var loadingTools = false
  @State private var loadGeneration = 0
  @State private var enablingServer = false
  @State private var toolsOutcome: ExternalMcpToolsListOutcome?

  init(model: NativeWorkspace, server: ExternalMcpServerItem, onClose: @escaping () -> Void) {
    self.model = model
    self.server = server
    self.onClose = onClose
    self._extensionsStore = ObservedObject(wrappedValue: model.extensionsStore)
  }

  private var currentServer: ExternalMcpServerItem {
    extensionsStore.externalMcpServers.first(where: { $0.id == server.id }) ?? server
  }

  private var probe: ExternalMcpProbeResult? {
    extensionsStore.externalMcpProbeResults[currentServer.id]
  }

  private var isProbing: Bool {
    extensionsStore.externalMcpProbingIds.contains(currentServer.id)
  }

  private var filteredTools: [ExternalMcpToolSummary] {
    let tools = toolsOutcome?.tools ?? []
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return tools }
    return tools.filter { tool in
      tool.name.localizedCaseInsensitiveContains(q)
        || (tool.description?.localizedCaseInsensitiveContains(q) ?? false)
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      headerRow

      if let probe {
        diagnosticBanner(probe)
      }

      HStack(spacing: 8) {
        ForgeSearchField(placeholder: L10n.t("mcp.inspector.searchTools"), text: $searchQuery)
        if let outcome = toolsOutcome, outcome.ok {
          Text(
            L10n.t("mcp.inspector.toolsCount", "\(filteredTools.count)", "\(outcome.totalCount)")
          )
          .font(.system(size: 11.5, weight: .medium, design: .rounded))
          .foregroundStyle(theme.ink.tertiary.color)
          .fixedSize()
        }
      }

      toolsContent
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .padding(20)
    .frame(width: 580, height: 500)
    .task(id: server.id) {
      if currentServer.enabled {
        await loadTools(force: true)
      }
    }
  }

  private var headerRow: some View {
    HStack(alignment: .top, spacing: 10) {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 6) {
          ForgeIcon(
            systemName: currentServer.transport.lowercased() == "stdio" ? "terminal" : "globe",
            size: 13
          )
          .foregroundStyle(theme.ink.secondary.color)
          Text(currentServer.title)
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          badgePill(
            currentServer.transportLabel,
            foreground: currentServer.transportLabel == "stdio"
              ? theme.ink.secondary.color : theme.semantic.accent.color
          )
        }
        if !currentServer.endpointSummary.isEmpty {
          Text(currentServer.endpointSummary)
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(2)
            .textSelection(.enabled)
        }
      }
      Spacer()
      HStack(spacing: 6) {
        Button {
          guard !isProbing else { return }
          Task {
            _ = await model.probeExternalMcpServer(id: currentServer.id)
            if currentServer.enabled {
              await loadTools(force: true)
            }
          }
        } label: {
          HStack(spacing: 4) {
            if isProbing {
              ProgressView().controlSize(.small).frame(width: 12, height: 12)
            } else {
              ForgeIcon(systemName: "waveform.path.ecg", size: 11.5)
            }
            Text(L10n.t("mcp.action.probe"))
              .font(.system(size: 11.5, weight: .medium))
          }
        }
        .buttonStyle(.forgeSecondary)
        .disabled(isProbing)

        ForgeFlatIconButton(
          systemName: "arrow.clockwise",
          helpText: L10n.t("common.refresh"),
          isLoading: loadingTools
        ) {
          Task { await loadTools(force: true) }
        }
        .disabled(!currentServer.enabled)

        ForgeFlatIconButton(
          systemName: "xmark",
          helpText: L10n.t("common.close")
        ) {
          onClose()
        }
      }
    }
  }

  private func diagnosticBanner(_ probe: ExternalMcpProbeResult) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Circle()
          .fill(probe.ok ? theme.semantic.delivered.color : theme.semantic.decision.color)
          .frame(width: 7, height: 7)
        Text(probe.localizedStatusLabel)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        if let latencyMs = probe.latencyMs, latencyMs > 0 {
          badgePill("\(latencyMs)ms", foreground: theme.ink.secondary.color)
        }
        if let httpStatus = probe.httpStatus, httpStatus > 0 {
          badgePill("HTTP \(httpStatus)", foreground: theme.semantic.decision.color)
        }
        if probe.oauthChallenge {
          badgePill("OAuth", foreground: theme.semantic.decision.color)
        }
        if let toolCount = probe.toolCount {
          badgePill(
            L10n.t("mcp.probe.okWithCount", "\(toolCount)"), foreground: theme.ink.secondary.color)
        }
        Spacer()
      }

      if !probe.missingEnvKeys.isEmpty {
        HStack(spacing: 6) {
          Text(L10n.t("mcp.inspector.missingEnv"))
            .font(.system(size: 11))
            .foregroundStyle(theme.semantic.decision.color)
          ForEach(probe.missingEnvKeys, id: \.self) { key in
            badgePill(key, foreground: theme.semantic.decision.color)
          }
        }
      }

      if let detail = probe.detail, !detail.isEmpty {
        Text(detail)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
          .textSelection(.enabled)
      }
    }
    .padding(10)
    .background(theme.surfaces.canvasRecessed.color, in: RoundedRectangle(cornerRadius: 8))
  }

  @ViewBuilder
  private var toolsContent: some View {
    if !currentServer.enabled {
      VStack(alignment: .leading, spacing: 10) {
        HStack(spacing: 6) {
          ForgeIcon(systemName: "pause.circle.fill", size: 12)
            .foregroundStyle(theme.ink.tertiary.color)
          Text(L10n.t("mcp.inspector.disabledNotice"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
        Button(L10n.t("mcp.inspector.enableAndInspect")) {
          guard !enablingServer else { return }
          enablingServer = true
          Task {
            defer { enablingServer = false }
            let err = await model.setExternalMcpServerEnabled(id: currentServer.id, enabled: true)
            if err == nil {
              await loadTools(force: true)
            }
          }
        }
        .buttonStyle(.forgePrimary)
        .disabled(enablingServer)
        Spacer()
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.top, 6)
    } else if loadingTools && toolsOutcome == nil {
      VStack {
        Spacer()
        ProgressView()
          .controlSize(.small)
        Spacer()
      }
      .frame(maxWidth: .infinity)
    } else if let outcome = toolsOutcome, !outcome.ok {
      VStack(alignment: .leading, spacing: 10) {
        HStack(spacing: 6) {
          ForgeIcon(systemName: "exclamationmark.triangle.fill", size: 12)
            .foregroundStyle(theme.semantic.decision.color)
          Text(outcome.errorMessage ?? L10n.t("mcp.probe.failed"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
            .textSelection(.enabled)
        }
        Button(L10n.t("task.action.retry")) {
          Task { await loadTools(force: true) }
        }
        .buttonStyle(.forgeSecondary)
        Spacer()
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.top, 6)
    } else if filteredTools.isEmpty {
      VStack {
        Spacer()
        Text(
          searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? L10n.t("mcp.inspector.empty")
            : L10n.t("mcp.inspector.noMatches")
        )
        .font(.system(size: 12.5))
        .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
      }
      .frame(maxWidth: .infinity)
    } else {
      ForgeScrollView {
        LazyVStack(alignment: .leading, spacing: 8) {
          ForEach(filteredTools) { tool in
            VStack(alignment: .leading, spacing: 4) {
              HStack(spacing: 6) {
                Text(tool.name)
                  .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                  .foregroundStyle(theme.ink.primary.color)
                  .textSelection(.enabled)
                if tool.readOnlyHint == true {
                  badgePill(
                    L10n.t("mcp.inspector.readOnly"), foreground: theme.semantic.delivered.color)
                }
                if tool.destructiveHint == true {
                  badgePill(
                    L10n.t("mcp.inspector.destructive"), foreground: theme.semantic.decision.color)
                }
                Spacer()
              }
              if let desc = tool.description?.trimmingCharacters(in: .whitespacesAndNewlines),
                !desc.isEmpty
              {
                Text(desc)
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.secondary.color)
                  .fixedSize(horizontal: false, vertical: true)
              }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(theme.surfaces.canvasRecessed.color, in: RoundedRectangle(cornerRadius: 8))
          }
          if let outcome = toolsOutcome, outcome.tools.count < outcome.totalCount {
            Text(
              L10n.t(
                "mcp.inspector.truncatedNotice",
                "\(outcome.tools.count)",
                "\(outcome.totalCount)"
              )
            )
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(.top, 4)
          }
        }
        .padding(.vertical, 2)
      }
    }
  }

  private func badgePill(_ text: String, foreground: Color) -> some View {
    Text(text)
      .font(.system(size: 10.5, weight: .medium))
      .foregroundStyle(foreground)
      .padding(.horizontal, 6)
      .padding(.vertical, 2)
      .background(foreground.opacity(0.12), in: Capsule())
  }

  private func loadTools(force: Bool = false) async {
    guard currentServer.enabled else { return }
    if !force && loadingTools { return }
    loadGeneration &+= 1
    let myGen = loadGeneration
    loadingTools = true
    defer {
      if loadGeneration == myGen {
        loadingTools = false
      }
    }
    let outcome = await model.listExternalMcpTools(id: currentServer.id, limit: 200)
    guard loadGeneration == myGen else { return }
    toolsOutcome = outcome
  }
}
