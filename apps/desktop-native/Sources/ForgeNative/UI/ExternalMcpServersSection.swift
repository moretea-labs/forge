import SwiftUI

struct ExternalMcpServersSection: View {
  let model: NativeWorkspace
  let filteredServers: [ExternalMcpServerItem]?
  let isFiltered: Bool
  @ObservedObject private var extensionsStore: ExtensionsWorkspaceStore
  @Environment(\.forgeTheme) private var theme

  @State private var editingServer: ExternalMcpServerItem?
  @State private var showingEditor = false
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
          editingServer = nil
          showingEditor = true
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
    .sheet(isPresented: $showingEditor) {
      ExternalMcpServerEditorSheet(
        initial: editingServer,
        onSave: { item in
          let err = await model.upsertExternalMcpServer(item)
          if err == nil {
            showingEditor = false
          }
          return err
        },
        onCancel: { showingEditor = false }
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
            editingServer = server
            showingEditor = true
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

  @State private var id = ""
  @State private var title = ""
  @State private var description = ""
  @State private var transport = "http"
  @State private var url = ""
  @State private var bearerTokenEnvVar = ""
  @State private var command = ""
  @State private var argsText = ""
  @State private var requireConfirmation = true
  @State private var saving = false
  @State private var errorMessage: String?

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
        } else {
          TextField(L10n.t("mcp.editor.url"), text: $url)
          TextField(L10n.t("mcp.editor.tokenEnvVar"), text: $bearerTokenEnvVar)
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
        Button(L10n.t("common.save")) {
          saving = true
          errorMessage = nil
          let parsedArgs = ExternalMcpServerItem.parseShellArgs(argsText)
          let isStdio = transport == "stdio"
          let item = ExternalMcpServerItem(
            id: id,
            title: title.isEmpty ? id : title,
            description: description.isEmpty ? nil : description,
            enabled: initial?.enabled ?? true,
            transport: transport,
            url: isStdio ? nil : url,
            bearerTokenEnvVar: isStdio ? nil : bearerTokenEnvVar,
            bearerTokenFile: isStdio ? nil : initial?.bearerTokenFile,
            headers: isStdio ? nil : initial?.headers,
            oauthSupported: isStdio ? nil : initial?.oauthSupported,
            command: isStdio ? command : nil,
            args: isStdio && !parsedArgs.isEmpty ? parsedArgs : nil,
            envKeys: isStdio ? initial?.envKeys : nil,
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
        .buttonStyle(.forgePrimary)
        .disabled(
          saving
            || id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || (transport == "http" && url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            || (transport == "stdio"
              && command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        )
      }
    }
    .padding(20)
    .frame(width: 460)
    .onAppear {
      guard let initial else { return }
      id = initial.id
      title = initial.title
      description = initial.description ?? ""
      transport = initial.transport.lowercased() == "stdio" ? "stdio" : "http"
      url = initial.url ?? ""
      bearerTokenEnvVar = initial.bearerTokenEnvVar ?? ""
      command = initial.command ?? ""
      argsText = ExternalMcpServerItem.formatShellArgs(initial.args ?? [])
      requireConfirmation = initial.requireHumanConfirmationForMutations
    }
  }
}
