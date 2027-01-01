import ForgeExtensionHost
import SwiftUI

struct WorkflowConfigSheet: View {
  let model: NativeWorkspace
  let workflow: WorkflowCatalogItem
  let onContinueInBot: (String) -> Void
  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme

  @State private var loading = true
  @State private var saving = false
  @State private var detail: WorkflowConfigDetail?
  @State private var draftValues: [String: WorkflowConfigValue] = [:]
  @State private var draftBindings: [String: String] = [:]
  @State private var errorNotice: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack(alignment: .top) {
        VStack(alignment: .leading, spacing: 4) {
          Text(L10n.t("workflow.sheets.configureWorkflowTitle", "\(workflow.displayTitle)"))
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text("\(workflow.workflowId) · v\(workflow.version)")
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        Button(L10n.t("botComposerRouting.close")) { dismiss() }
          .buttonStyle(.forgeGhost)
          .keyboardShortcut(.cancelAction)
      }

      if let errorNotice, !errorNotice.isEmpty {
        Text(errorNotice)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
      }

      let sduiRaw = detail?.configUiJSON ?? workflow.configUiJSON
      let schema = detail?.configSchema ?? workflow.configSchema
      let bindingsContract = detail?.bindingsContract ?? workflow.bindingsContract
      let perms = detail?.permissions ?? workflow.permissions
      let hasEditableConfig = !schema.isEmpty || !bindingsContract.isEmpty
      let hasAnyDeclarations = hasEditableConfig || !perms.isEmpty || sduiRaw != nil

      if loading {
        ProgressView(L10n.t("workflow.sheets.loadingManifestAndConfig"))
          .frame(maxWidth: .infinity, minHeight: 120)
      } else if !hasAnyDeclarations {
        ForgeInlineEmptyNotice(L10n.t("workflow.sheets.noExtraDeclarations"))
          .padding(.vertical, 8)
      } else {
        ForgeScrollView {
          VStack(alignment: .leading, spacing: 18) {
            if let sduiRaw,
              let sduiDoc = ForgeSDUIDocument.parse(payloadJSON: sduiRaw)
            {
              ForgeOpenSection(L10n.t("workflow.sheets.manifestPanelSdui")) {
                ForgeSDUIRenderView(
                  document: sduiDoc,
                  onAction: { action, _ in
                    onContinueInBot(L10n.t("workflow.sheets.panelActionPrompt", "\(workflow.workflowId)", "\(action)"))
                  },
                  onInvoke: { _, _ in nil }
                )
              }
            }

            if !schema.isEmpty {
              ForgeOpenSection(L10n.t("workflow.sheets.dynamicParameters")) {
                ForgeListContainer {
                  ForEach(Array(schema.enumerated()), id: \.element.id) { idx, field in
                    ForgeListRow(showDivider: idx < schema.count - 1, verticalPadding: 10) {
                      configFieldRow(field)
                    }
                  }
                }
              }
            }

            if !bindingsContract.isEmpty {
              ForgeOpenSection(L10n.t("workflow.sheets.credentialsAndBindings")) {
                ForgeListContainer {
                  ForEach(Array(bindingsContract.enumerated()), id: \.element.id) { idx, spec in
                    ForgeListRow(showDivider: idx < bindingsContract.count - 1, verticalPadding: 10)
                    {
                      bindingFieldRow(spec)
                    }
                  }
                }
              }
            }

            if !perms.isEmpty {
              ForgeOpenSection(L10n.t("workflow.sheets.declaredPermissions"), showTopDivider: true) {
                ForgeFlowLayout(alignment: .leading, spacing: 6) {
                  ForEach(perms, id: \.self) { perm in
                    ForgeMetaBadge(text: perm, tone: .neutral)
                  }
                }
              }
            }
          }
          .padding(.vertical, 4)
        }
        .frame(maxHeight: 420)
      }

      HStack {
        Button(L10n.t("workflow.sheets.askBotToConfigure")) {
          onContinueInBot(L10n.t("workflow.sheets.assistConfigurePrompt", "\(workflow.workflowId)"))
        }
        .buttonStyle(.forgeGhost)

        Spacer()

        if hasEditableConfig {
          Button(saving ? L10n.t("botProviderSetup.saving") : L10n.t("workflow.sheets.saveConfig")) {
            Task { await save() }
          }
          .buttonStyle(.forgePrimary)
          .keyboardShortcut(.return, modifiers: .command)
          .help(L10n.t("workflow.sheets.saveConfigShortcut"))
          .disabled(loading || saving)
        }
      }
    }
    .padding(20)
    .frame(width: 580)
    .task {
      await load()
    }
  }

  @ViewBuilder
  private func configFieldRow(_ field: WorkflowConfigFieldSpec) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Text(field.title)
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
        Text(field.key)
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
        if field.required {
          ForgeMetaBadge(text: L10n.t("workflow.runSheet.required"), tone: .caution)
        }
        Spacer()
        Text(field.type)
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
      }

      if let desc = field.description, !desc.isEmpty {
        Text(desc)
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.secondary.color)
      }

      if field.type == "boolean" {
        Toggle(
          isOn: Binding(
            get: { (draftValues[field.key] ?? field.defaultValue)?.boolValue ?? false },
            set: { draftValues[field.key] = .bool($0) }
          )
        ) {
          Text(L10n.t("activitySchedules.enable"))
            .font(.system(size: 12))
        }
        .toggleStyle(.switch)
      } else if !field.enumOptions.isEmpty {
        Picker(
          "",
          selection: Binding(
            get: {
              (draftValues[field.key] ?? field.defaultValue)?.stringValue ?? field.enumOptions.first
                ?? ""
            },
            set: { draftValues[field.key] = .string($0) }
          )
        ) {
          ForEach(field.enumOptions, id: \.self) { opt in
            Text(opt).tag(opt)
          }
        }
        .labelsHidden()
      } else if field.secret {
        SecureField(
          L10n.t("workflow.sheets.enterSecretPlaceholder"),
          text: Binding(
            get: { (draftValues[field.key] ?? field.defaultValue)?.stringValue ?? "" },
            set: { draftValues[field.key] = .string($0) }
          )
        )
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .padding(.horizontal, 10)
        .frame(height: 30)
        .background(
          theme.surfaces.input.color,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      } else {
        TextField(
          field.type == "number" ? L10n.t("workflow.runSheet.numberInputPlaceholder") : L10n.t("workflow.sheets.enterValuePlaceholder"),
          text: Binding(
            get: { (draftValues[field.key] ?? field.defaultValue)?.stringValue ?? "" },
            set: { newValue in
              if field.type == "json" {
                draftValues[field.key] = .json(newValue)
              } else {
                draftValues[field.key] = .string(newValue)
              }
            }
          )
        )
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .padding(.horizontal, 10)
        .frame(height: 30)
        .background(
          theme.surfaces.input.color,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      }
    }
  }

  @ViewBuilder
  private func bindingFieldRow(_ spec: WorkflowBindingSpec) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Text(spec.title)
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
        ForgeMetaBadge(text: spec.kind, tone: .neutral)
        if spec.required {
          ForgeMetaBadge(text: L10n.t("workflow.sheets.required"), tone: .caution)
        }
        if let cap = spec.capability, !cap.isEmpty {
          Text(cap)
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }
      if let desc = spec.description, !desc.isEmpty {
        Text(desc)
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.secondary.color)
      }
      HStack(spacing: 8) {
        let credChoices = availableCredentialChoices
        if !credChoices.isEmpty {
          let currentRef = draftBindings[spec.key] ?? ""
          let currentLabel = credChoices.first(where: { $0.id == currentRef })?.label ?? L10n.t("workflow.sheets.selectExistingCredential")
          ForgeFlatMenuTrigger(
            systemName: "key",
            helpText: L10n.t("workflow.sheets.chooseRegisteredCredential"),
            title: currentLabel
          ) {
            Button(L10n.t("workflow.sheets.clearSelection")) { draftBindings[spec.key] = "" }
            Divider()
            ForEach(credChoices, id: \.id) { choice in
              Button("\(choice.label) (\(choice.tag))") {
                draftBindings[spec.key] = choice.id
              }
            }
          }
        }
        TextField(
          L10n.t("workflow.sheets.manualCredentialIdPlaceholder"),
          text: Binding(
            get: { draftBindings[spec.key] ?? "" },
            set: { draftBindings[spec.key] = $0 }
          )
        )
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .padding(.horizontal, 10)
        .frame(height: 30)
        .background(
          theme.surfaces.input.color,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      }
    }
  }

  private var availableCredentialChoices: [(id: String, label: String, tag: String)] {
    var items: [(id: String, label: String, tag: String)] = []
    for cred in model.brokeredCredentials {
      items.append(
        (cred.credentialRef, "\(cred.provider) · \(cred.account ?? cred.origin)", L10n.t("workflow.sheets.proxyCredential")))
    }
    for cred in model.managedApiCredentials {
      items.append((cred.credentialRef, cred.label, L10n.t("workflow.sheets.apiKey")))
    }
    return items
  }

  private func load() async {
    loading = true
    defer { loading = false }
    if model.brokeredCredentials.isEmpty {
      await model.loadBrokeredCredentials()
    }
    if let loaded = await model.readWorkflowConfig(workflowId: workflow.workflowId) {
      detail = loaded
      draftValues = loaded.config.values
      draftBindings = loaded.config.bindings
    } else if let existing = workflow.config {
      draftValues = existing.values
      draftBindings = existing.bindings
    }
  }

  private func save() async {
    saving = true
    errorNotice = nil
    defer { saving = false }
    let schema = detail?.configSchema ?? workflow.configSchema
    var payloadValues: [String: Any] = [:]
    for field in schema {
      guard let val = draftValues[field.key] ?? field.defaultValue else { continue }
      let rawStr = val.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
      if rawStr.isEmpty && field.type != "boolean" { continue }
      if let converted = val.toAny(forType: field.type) {
        payloadValues[field.key] = converted
      } else {
        errorNotice = L10n.t("workflow.runSheet.invalidFieldFormat", "\(field.title)", "\(field.type)")
        return
      }
    }
    let cleanedBindings = draftBindings.mapValues {
      $0.trimmingCharacters(in: .whitespacesAndNewlines)
    }.filter { !$0.value.isEmpty }

    let ok = await model.saveWorkflowConfig(
      workflowId: workflow.workflowId,
      values: payloadValues.isEmpty ? nil : payloadValues,
      bindings: cleanedBindings.isEmpty ? nil : cleanedBindings
    )
    if ok {
      dismiss()
    } else {
      errorNotice = model.workflowGovernanceError.map {
        ForgeBridgeErrorLocalizer.presentableNotice($0).message
      } ?? L10n.t("workflow.sheets.saveFailed")
    }
  }
}

struct InstallWorkflowPackageSheet: View {
  let model: NativeWorkspace
  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme
  @State private var bundleJSON = ""
  @State private var installing = false
  @State private var errorMessage: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text(L10n.t("workflow.sheets.installPackageJson"))
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        Button(L10n.t("botComposerRouting.close")) { dismiss() }
          .buttonStyle(.forgeGhost)
          .keyboardShortcut(.cancelAction)
      }

      Text(L10n.t("workflow.sheets.pastePackageJsonHint"))
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)

      TextEditor(text: $bundleJSON)
        .font(.system(size: 11.5, design: .monospaced))
        .frame(height: 240)
        .overlay(
          RoundedRectangle(cornerRadius: 6, style: .continuous)
            .stroke(theme.strokes.hairline.color, lineWidth: 1)
        )

      if let errorMessage, !errorMessage.isEmpty {
        Text(errorMessage)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
      }

      HStack {
        Spacer()
        Button(installing ? L10n.t("workflow.sheets.installing") : L10n.t("workflow.sheets.installPackage")) {
          Task { await install() }
        }
        .buttonStyle(.forgePrimary)
        .keyboardShortcut(.return, modifiers: .command)
        .help(L10n.t("workflow.sheets.installPackageShortcut"))
        .disabled(installing || bundleJSON.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }
    .padding(20)
    .frame(width: 540)
  }

  private func install() async {
    installing = true
    errorMessage = nil
    defer { installing = false }
    guard let data = bundleJSON.data(using: .utf8),
      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else {
      errorMessage = L10n.t("workflow.sheets.invalidTopLevelJson")
      return
    }
    let ok = await model.installWorkflowPackage(bundle: obj)
    if ok {
      dismiss()
    } else {
      errorMessage = model.workflowGovernanceError.map {
        ForgeBridgeErrorLocalizer.presentableNotice($0).message
      } ?? L10n.t("workflow.sheets.installFailed")
    }
  }
}

struct UpdateWorkflowPackageSheet: View {
  let model: NativeWorkspace
  let workflow: WorkflowCatalogItem
  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme
  @State private var bundleJSON = ""
  @State private var updating = false
  @State private var errorMessage: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text(L10n.t("workflow.sheets.updatePackageJson"))
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        Button(L10n.t("botComposerRouting.close")) { dismiss() }
          .buttonStyle(.forgeGhost)
          .keyboardShortcut(.cancelAction)
      }

      Text(L10n.t("workflow.sheets.updatePackageHint", workflow.displayTitle))
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)

      TextEditor(text: $bundleJSON)
        .font(.system(size: 11.5, design: .monospaced))
        .frame(height: 240)
        .overlay(
          RoundedRectangle(cornerRadius: 6, style: .continuous)
            .stroke(theme.strokes.hairline.color, lineWidth: 1)
        )

      if let errorMessage, !errorMessage.isEmpty {
        Text(errorMessage)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
      }

      HStack {
        Spacer()
        Button(updating ? L10n.t("workflow.sheets.updating") : L10n.t("workflow.sheets.updatePackage")) {
          Task { await updatePackage() }
        }
        .buttonStyle(.forgePrimary)
        .keyboardShortcut(.return, modifiers: .command)
        .disabled(updating || bundleJSON.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }
    .padding(20)
    .frame(width: 540)
  }

  private func updatePackage() async {
    updating = true
    errorMessage = nil
    defer { updating = false }
    guard let data = bundleJSON.data(using: .utf8),
      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else {
      errorMessage = L10n.t("workflow.sheets.invalidTopLevelJson")
      return
    }
    let ok = await model.updateWorkflowPackage(
      workflowId: workflow.workflowId,
      bundle: obj,
      expectedRevision: workflow.revision
    )
    if ok {
      dismiss()
    } else {
      errorMessage = model.workflowGovernanceError.map {
        ForgeBridgeErrorLocalizer.presentableNotice($0).message
      } ?? L10n.t("workflow.sheets.updateFailed")
    }
  }
}

struct ExportWorkflowPackageSheet: View {
  let model: NativeWorkspace
  let workflow: WorkflowCatalogItem
  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme
  @State private var exportedJSON = ""
  @State private var loading = true
  @State private var copied = false
  @State private var errorMessage: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text(L10n.t("workflow.sheets.exportPackageJson"))
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        Button(L10n.t("botComposerRouting.close")) { dismiss() }
          .buttonStyle(.forgeGhost)
          .keyboardShortcut(.cancelAction)
      }

      if loading {
        ProgressView(L10n.t("workflow.sheets.exporting"))
          .frame(maxWidth: .infinity, minHeight: 220)
      } else if let errorMessage, !errorMessage.isEmpty {
        Text(errorMessage)
          .font(.system(size: 12))
          .foregroundStyle(theme.semantic.decision.color)
          .frame(maxWidth: .infinity, minHeight: 120, alignment: .topLeading)
      } else {
        ForgeScrollView {
          Text(exportedJSON)
            .font(.system(size: 11, design: .monospaced))
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
        }
        .frame(height: 280)
        .overlay(
          RoundedRectangle(cornerRadius: 6, style: .continuous)
            .stroke(theme.strokes.hairline.color, lineWidth: 1)
        )
      }

      HStack {
        Spacer()
        Button(copied ? L10n.t("workflow.sheets.copied") : L10n.t("workflow.sheets.copyJson")) {
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString(exportedJSON, forType: .string)
          copied = true
        }
        .buttonStyle(.forgePrimary)
        .disabled(loading || exportedJSON.isEmpty)
      }
    }
    .padding(20)
    .frame(width: 560)
    .task(id: workflow.workflowId) {
      loading = true
      errorMessage = nil
      copied = false
      let result = await model.exportWorkflowPackage(workflowId: workflow.workflowId)
      loading = false
      switch result {
      case .success(let json):
        exportedJSON = json
      case .failure(let error):
        errorMessage = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      }
    }
  }
}
