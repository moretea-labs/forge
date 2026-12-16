import ForgeExtensionHost
import SwiftUI

struct WorkflowConfigSheet: View {
  @ObservedObject var model: NativeWorkspace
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
          Text("配置工作流：\(workflow.displayTitle)")
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text("\(workflow.workflowId) · v\(workflow.version)")
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        Button("关闭") { dismiss() }
          .buttonStyle(.forgeGhost)
          .keyboardShortcut(.cancelAction)
      }

      if let errorNotice, !errorNotice.isEmpty {
        Text(errorNotice)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
      }

      if loading {
        ProgressView("正在加载工作流声明与配置…")
          .frame(maxWidth: .infinity, minHeight: 160)
      } else {
        ForgeScrollView {
          VStack(alignment: .leading, spacing: 18) {
            if let sduiRaw = detail?.configUiJSON ?? workflow.configUiJSON,
              let sduiDoc = ForgeSDUIDocument.parse(payloadJSON: sduiRaw)
            {
              ForgeOpenSection("工作流声明面板 (SDUI)") {
                ForgeSDUIRenderView(
                  document: sduiDoc,
                  onAction: { action, _ in
                    onContinueInBot("针对工作流 `\(workflow.workflowId)` 执行面板动作：\(action)")
                  },
                  onInvoke: { _, _ in nil }
                )
              }
            }

            let schema = detail?.configSchema ?? workflow.configSchema
            if !schema.isEmpty {
              ForgeOpenSection("动态参数配置") {
                ForgeListContainer {
                  ForEach(Array(schema.enumerated()), id: \.element.id) { idx, field in
                    ForgeListRow(showDivider: idx < schema.count - 1, verticalPadding: 10) {
                      configFieldRow(field)
                    }
                  }
                }
              }
            }

            let bindingsContract = detail?.bindingsContract ?? workflow.bindingsContract
            if !bindingsContract.isEmpty {
              ForgeOpenSection("凭据与资源绑定") {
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

            let perms = detail?.permissions ?? workflow.permissions
            if !perms.isEmpty {
              ForgeOpenSection("声明权限", showTopDivider: true) {
                LazyVGrid(
                  columns: [GridItem(.adaptive(minimum: 110), spacing: 6, alignment: .leading)],
                  alignment: .leading,
                  spacing: 6
                ) {
                  ForEach(perms, id: \.self) { perm in
                    ForgeMetaBadge(text: perm, tone: .neutral)
                  }
                }
              }
            }

            if schema.isEmpty && bindingsContract.isEmpty && perms.isEmpty
              && (detail?.configUiJSON ?? workflow.configUiJSON) == nil
            {
              ForgeInlineEmptyNotice("该工作流包未声明额外的动态参数、绑定或权限项。")
            }
          }
          .padding(.vertical, 4)
        }
        .frame(maxHeight: 420)
      }

      HStack {
        Button("让 Bot 协助配置") {
          onContinueInBot("请检查并协助配置工作流 `\(workflow.workflowId)` 的参数、凭据绑定与权限。")
        }
        .buttonStyle(.forgeGhost)

        Spacer()

        Button(saving ? "保存中…" : "保存配置") {
          Task { await save() }
        }
        .buttonStyle(.forgePrimary)
        .keyboardShortcut(.return, modifiers: .command)
        .help("保存配置 (⌘↩)")
        .disabled(loading || saving)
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
          ForgeMetaBadge(text: "必填", tone: .caution)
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
          Text("启用")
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
          "输入敏感值…",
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
          field.type == "number" ? "输入数字…" : "输入值…",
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
          ForgeMetaBadge(text: "必需", tone: .caution)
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
          let currentLabel = credChoices.first(where: { $0.id == currentRef })?.label ?? "选择已有凭据"
          ForgeFlatMenuTrigger(
            systemName: "key",
            helpText: "从已登记凭据中选择",
            title: currentLabel
          ) {
            Button("清空选择") { draftBindings[spec.key] = "" }
            Divider()
            ForEach(credChoices, id: \.id) { choice in
              Button("\(choice.label) (\(choice.tag))") {
                draftBindings[spec.key] = choice.id
              }
            }
          }
        }
        TextField(
          "或手动输入凭据 / 资源 ID…",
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
        (cred.credentialRef, "\(cred.provider) · \(cred.account ?? cred.origin)", "代理凭据"))
    }
    for cred in model.managedApiCredentials {
      items.append((cred.credentialRef, cred.label, "API 密钥"))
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
        errorNotice = "字段「\(field.title)」格式无效（期望 \(field.type)）。"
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
      errorNotice = model.workflowGovernanceError ?? "保存失败"
    }
  }
}

struct InstallWorkflowPackageSheet: View {
  @ObservedObject var model: NativeWorkspace
  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme
  @State private var bundleJSON = ""
  @State private var installing = false
  @State private var errorMessage: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text("安装工作流包 (JSON)")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        Button("关闭") { dismiss() }
          .buttonStyle(.forgeGhost)
          .keyboardShortcut(.cancelAction)
      }

      Text("粘贴工作流包 JSON，安装后可按需启用。")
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
        Button(installing ? "安装中…" : "安装工作流包") {
          Task { await install() }
        }
        .buttonStyle(.forgePrimary)
        .keyboardShortcut(.return, modifiers: .command)
        .help("安装工作流包 (⌘↩)")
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
      errorMessage = "JSON 格式无效：需要顶层 JSON 对象。"
      return
    }
    let ok = await model.installWorkflowPackage(bundle: obj)
    if ok {
      dismiss()
    } else {
      errorMessage = model.workflowGovernanceError ?? "安装失败"
    }
  }
}
