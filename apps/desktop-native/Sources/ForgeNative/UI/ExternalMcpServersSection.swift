import SwiftUI

struct ExternalMcpServersSection: View {
  let model: NativeWorkspace
  let filteredServers: [ExternalMcpServerItem]?
  let isFiltered: Bool
  @ObservedObject private var extensionsStore: ExtensionsWorkspaceStore
  @Environment(\.forgeTheme) private var theme

  private enum EditorTarget: Identifiable {
    case create
    case edit(ExternalMcpServerItem)

    var id: String {
      switch self {
      case .create: return "__create__"
      case .edit(let server): return "edit:\(server.id)"
      }
    }

    var initialServer: ExternalMcpServerItem? {
      switch self {
      case .create: return nil
      case .edit(let server): return server
      }
    }
  }

  @State private var editorTarget: EditorTarget?
  @State private var inspectingServer: ExternalMcpServerItem?
  @State private var pendingRemove: ExternalMcpServerItem?

  init(
    model: NativeWorkspace,
    filteredServers: [ExternalMcpServerItem]? = nil,
    isFiltered: Bool = false
  ) {
    self.model = model
    self.filteredServers = filteredServers
    self.isFiltered = isFiltered
    self._extensionsStore = ObservedObject(wrappedValue: model.extensionsStore)
  }

  private var visibleServers: [ExternalMcpServerItem] {
    filteredServers ?? extensionsStore.externalMcpServers
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .center, spacing: 8) {
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            ForgeIcon(systemName: "network", size: 12)
              .foregroundStyle(theme.ink.secondary.color)
            Text(L10n.t("mcp.section.title"))
              .font(.system(size: 13.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            Text("\(visibleServers.count)")
              .font(.system(size: 11.5, weight: .medium, design: .rounded))
              .foregroundStyle(theme.ink.tertiary.color)
          }
          Text(L10n.t("mcp.section.subtitle"))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        Button {
          editorTarget = .create
        } label: {
          HStack(spacing: 4) {
            ForgeIcon(systemName: "plus", size: 11)
            Text(L10n.t("mcp.action.add"))
              .font(.system(size: 11.5, weight: .medium))
          }
        }
        .buttonStyle(.forgeSecondary)
      }
      .padding(.horizontal, 12)

      if let err = extensionsStore.externalMcpError, !err.isEmpty {
        HStack(spacing: 8) {
          ForgeIcon(systemName: "exclamationmark.triangle.fill", size: 11)
            .foregroundStyle(theme.semantic.decision.color)
          Text(err)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(2)
          Spacer()
        }
        .padding(.horizontal, 12)
      }

      if visibleServers.isEmpty {
        if !isFiltered {
          Text(L10n.t("mcp.empty"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
      } else {
        LazyVGrid(
          columns: [GridItem(.adaptive(minimum: 340, maximum: 520), spacing: 18)],
          spacing: 6
        ) {
          ForEach(visibleServers) { server in
            serverRow(server)
          }
        }
      }
    }
    .sheet(item: $editorTarget) { target in
      ExternalMcpServerEditorSheet(
        initial: target.initialServer,
        onSave: { item in
          let err = await model.upsertExternalMcpServer(item)
          if err == nil {
            editorTarget = nil
          }
          return err
        },
        onCancel: { editorTarget = nil }
      )
    }
    .sheet(item: $inspectingServer) { server in
      ExternalMcpToolInspectorSheet(model: model, server: server) {
        inspectingServer = nil
      }
    }
    .alert(
      L10n.t("mcp.remove.title"),
      isPresented: Binding(
        get: { pendingRemove != nil },
        set: { if !$0 { pendingRemove = nil } }
      ),
      presenting: pendingRemove
    ) { target in
      Button(L10n.t("common.cancel"), role: .cancel) { pendingRemove = nil }
      Button(L10n.t("mcp.action.remove"), role: .destructive) {
        let id = target.id
        pendingRemove = nil
        Task { _ = await model.removeExternalMcpServer(id: id) }
      }
    } message: { target in
      Text(L10n.t("mcp.remove.message", target.title))
    }
  }

  private func serverRow(_ server: ExternalMcpServerItem) -> some View {
    let probe = extensionsStore.externalMcpProbeResults[server.id]
    let isProbing = extensionsStore.externalMcpProbingIds.contains(server.id)
    let subtitle = [
      server.endpointSummary,
      probe?.message,
    ]
    .compactMap { $0 }
    .filter { !$0.isEmpty }
    .joined(separator: " · ")

    return ForgeOpenGridItem(
      title: server.title,
      subtitle: subtitle.isEmpty ? (server.description ?? server.id) : subtitle,
      symbol: server.transport.lowercased() == "stdio" ? "terminal" : "globe",
      tone: probe?.ok == false ? .caution : (server.enabled ? .accent : .neutral),
      badge: (server.transportLabel, server.transportLabel == "stdio" ? .neutral : .accent)
    ) {
      HStack(spacing: 6) {
        Button {
          inspectingServer = server
        } label: {
          ForgeIcon(systemName: "list.bullet", size: 12)
            .foregroundStyle(theme.ink.secondary.color)
        }
        .buttonStyle(.plain)
        .help(L10n.t("mcp.action.inspectTools"))
        .accessibilityLabel(L10n.t("mcp.action.inspectTools"))

        Button {
          guard !isProbing else { return }
          Task {
            _ = await model.probeExternalMcpServer(id: server.id)
          }
        } label: {
          if isProbing {
            ProgressView()
              .controlSize(.small)
              .frame(width: 16, height: 16)
          } else {
            ForgeIcon(systemName: "waveform.path.ecg", size: 12)
              .foregroundStyle(
                probe.map { $0.ok ? theme.semantic.delivered.color : theme.semantic.decision.color }
                  ?? theme.ink.secondary.color
              )
          }
        }
        .buttonStyle(.plain)
        .help(L10n.t("mcp.action.probe"))
        .accessibilityLabel(L10n.t("mcp.action.probe"))

        Toggle(
          "",
          isOn: Binding(
            get: { server.enabled },
            set: { next in
              Task { _ = await model.setExternalMcpServerEnabled(id: server.id, enabled: next) }
            }
          )
        )
        .labelsHidden()
        .toggleStyle(.switch)
        .controlSize(.mini)

        ForgeFlatMenuTrigger(systemName: "ellipsis", helpText: L10n.t("common.moreActions")) {
          Button(L10n.t("mcp.action.inspectTools")) {
            inspectingServer = server
          }
          Button(L10n.t("mcp.action.edit")) {
            editorTarget = .edit(server)
          }
          Button(L10n.t("mcp.action.remove"), role: .destructive) {
            pendingRemove = server
          }
        }
      }
    }
    .opacity(server.enabled ? 1.0 : 0.62)
  }
}

private struct ExternalMcpServerEditorSheet: View {
  let initial: ExternalMcpServerItem?
  let onSave: (ExternalMcpServerItem) async -> String?
  let onCancel: () -> Void

  @State private var id: String
  @State private var title: String
  @State private var description: String
  @State private var transport: String
  @State private var url: String
  @State private var bearerTokenEnvVar: String
  @State private var bearerTokenFilePath: String
  @State private var bearerTokenFileJsonKey: String
  @State private var command: String
  @State private var argsText: String
  @State private var envKeysText: String
  @State private var requireConfirmation: Bool
  @State private var saving = false
  @State private var errorMessage: String?

  init(
    initial: ExternalMcpServerItem?,
    onSave: @escaping (ExternalMcpServerItem) async -> String?,
    onCancel: @escaping () -> Void
  ) {
    self.initial = initial
    self.onSave = onSave
    self.onCancel = onCancel
    self._id = State(initialValue: initial?.id ?? "")
    self._title = State(initialValue: initial?.title ?? "")
    self._description = State(initialValue: initial?.description ?? "")
    self._transport = State(
      initialValue: initial?.transport.lowercased() == "stdio" ? "stdio" : "http")
    self._url = State(initialValue: initial?.url ?? "")
    self._bearerTokenEnvVar = State(initialValue: initial?.bearerTokenEnvVar ?? "")
    self._bearerTokenFilePath = State(initialValue: initial?.bearerTokenFile?.path ?? "")
    self._bearerTokenFileJsonKey = State(initialValue: initial?.bearerTokenFile?.jsonKey ?? "")
    self._command = State(initialValue: initial?.command ?? "")
    self._argsText = State(
      initialValue: ExternalMcpServerItem.formatShellArgs(initial?.args ?? []))
    self._envKeysText = State(
      initialValue: ExternalMcpServerItem.formatEnvKeys(initial?.envKeys ?? []))
    self._requireConfirmation = State(
      initialValue: initial?.requireHumanConfirmationForMutations ?? true)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text(initial == nil ? L10n.t("mcp.editor.addTitle") : L10n.t("mcp.editor.editTitle"))
        .font(.system(size: 16, weight: .semibold))

      Form {
        TextField(L10n.t("mcp.editor.id"), text: $id)
          .disabled(initial != nil)
        TextField(L10n.t("mcp.editor.title"), text: $title)
        TextField(L10n.t("mcp.editor.description"), text: $description)
        LabeledContent(L10n.t("mcp.editor.transport")) {
          ForgeSegmentedControl(
            options: ["http", "stdio"],
            selection: $transport
          ) { option in
            option == "http" ? "HTTP" : "stdio"
          }
        }

        if transport == "stdio" {
          TextField(L10n.t("mcp.editor.command"), text: $command)
          TextField(L10n.t("mcp.editor.args"), text: $argsText)
          TextField(L10n.t("mcp.editor.envKeys"), text: $envKeysText)
        } else {
          TextField(L10n.t("mcp.editor.url"), text: $url)
          TextField(L10n.t("mcp.editor.tokenEnvVar"), text: $bearerTokenEnvVar)
          TextField(L10n.t("mcp.editor.tokenFilePath"), text: $bearerTokenFilePath)
          if !bearerTokenFilePath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            TextField(L10n.t("mcp.editor.tokenFileJsonKey"), text: $bearerTokenFileJsonKey)
          }
        }

        Toggle(L10n.t("mcp.editor.requireConfirm"), isOn: $requireConfirmation)
      }
      .formStyle(.grouped)

      if let errorMessage, !errorMessage.isEmpty {
        Text(errorMessage)
          .font(.system(size: 12))
          .foregroundStyle(.red)
      }

      HStack {
        Spacer()
        Button(L10n.t("common.cancel"), action: onCancel)
          .buttonStyle(.forgeSecondary)
          .disabled(saving)
        Button(L10n.t("common.save"), action: saveServer)
          .buttonStyle(.forgePrimary)
          .disabled(
            saving
              || id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
              || (transport == "http"
                && url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
              || (transport == "stdio"
                && command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          )
      }
    }
    .padding(20)
    .frame(width: 480)
  }

  private func saveServer() {
    saving = true
    errorMessage = nil
    let trimmedId = id.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedDesc = description.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedUrl = url.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedTokenEnv = bearerTokenEnvVar.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedTokenFilePath = bearerTokenFilePath.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedTokenJsonKey = bearerTokenFileJsonKey.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedCommand = command.trimmingCharacters(in: .whitespacesAndNewlines)
    let parsedArgs = ExternalMcpServerItem.parseShellArgs(argsText)
    let parsedEnvKeys = ExternalMcpServerItem.parseEnvKeys(envKeysText)
    let isStdio = transport == "stdio"
    let tokenFileRef: ExternalMcpBearerTokenFileRef? =
      !isStdio && !trimmedTokenFilePath.isEmpty
      ? ExternalMcpBearerTokenFileRef(
        path: trimmedTokenFilePath,
        jsonKey: trimmedTokenJsonKey.isEmpty ? nil : trimmedTokenJsonKey
      )
      : nil
    let item = ExternalMcpServerItem(
      id: trimmedId,
      title: trimmedTitle.isEmpty ? trimmedId : trimmedTitle,
      description: trimmedDesc.isEmpty ? nil : trimmedDesc,
      enabled: initial?.enabled ?? true,
      transport: transport,
      url: isStdio ? nil : (trimmedUrl.isEmpty ? nil : trimmedUrl),
      bearerTokenEnvVar: isStdio ? nil : (trimmedTokenEnv.isEmpty ? nil : trimmedTokenEnv),
      bearerTokenFile: tokenFileRef,
      headers: isStdio ? nil : initial?.headers,
      oauthSupported: isStdio ? nil : initial?.oauthSupported,
      command: isStdio ? (trimmedCommand.isEmpty ? nil : trimmedCommand) : nil,
      args: isStdio && !parsedArgs.isEmpty ? parsedArgs : nil,
      envKeys: isStdio && !parsedEnvKeys.isEmpty ? parsedEnvKeys : nil,
      requireHumanConfirmationForMutations: requireConfirmation
    )
    Task {
      let err = await onSave(item)
      saving = false
      if let err {
        errorMessage = err
      }
    }
  }
}
