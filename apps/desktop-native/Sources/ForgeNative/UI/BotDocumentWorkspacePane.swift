import AppKit
import ForgeExtensionHost
import SwiftUI
import UniformTypeIdentifiers

/// Right-side split Document & HTML Design Workspace with Expand/Split width toggle,
/// Rendered/Raw view, per-section marking/annotation, and direct instruction dispatch to Bot.
struct BotDocumentWorkspacePane: View {
  let request: ForgeDocumentWorkspaceRequest
  @ObservedObject var extensionHost: ForgeExtensionHostCoordinator
  @Binding var isExpanded: Bool
  let onLocateMessage: (String) -> Void
  let onInsertDraft: (String) -> Void
  let onSendInstruction: (String) -> Void
  let onComponentAction: (String, Any?) -> Void
  let onComponentInvoke: (String, Any?) async throws -> Any?
  let onClose: () -> Void

  @State private var mode: BotMarkdownReaderMode = .rendered
  @State private var copied = false
  @State private var saveStatus: String?
  @State private var annotations: [BotDocumentAnnotation] = []
  @State private var editingSectionIndex: Int?
  @State private var draftNote: String = ""
  @State private var htmlInstruction: String = ""
  @State private var hoveredSectionIndex: Int?
  @Environment(\.forgeTheme) private var theme

  private var sections: [BotDocumentSection] {
    BotDocumentSection.parse(request.markdown)
  }

  var body: some View {
    VStack(spacing: 0) {
      headerBar
      Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)
      contentBody
      if request.kind == .htmlDesign {
        Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)
        htmlInstructionBar
      } else if !annotations.isEmpty {
        Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)
        annotationsBar
      }
      if let saveStatus {
        Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)
        HStack {
          Text(saveStatus)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
      }
    }
    .background(theme.surfaces.canvasOpaque.color)
    .onChange(of: request.messageId) { _ in
      annotations = []
      editingSectionIndex = nil
      draftNote = ""
      htmlInstruction = ""
      saveStatus = nil
    }
  }

  private var headerBar: some View {
    HStack(spacing: 8) {
      ForgeIcon(
        systemName: request.kind == .htmlDesign
          ? "chevron.left.forwardslash.chevron.right" : "doc.richtext",
        size: 12.5
      )
      .foregroundStyle(theme.semantic.accent.color)
      VStack(alignment: .leading, spacing: 1) {
        Text(request.title)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        Text(request.botName)
          .font(.system(size: 10.5))
          .foregroundStyle(theme.ink.tertiary.color)
          .lineLimit(1)
      }
      Spacer(minLength: 6)

      HStack(spacing: 2) {
        ForEach(BotMarkdownReaderMode.allCases) { tab in
          let active = mode == tab
          let label: String = {
            guard request.kind == .htmlDesign else { return tab.title }
            return tab == .rendered
              ? L10n.t("docWorkspace.htmlPreviewTab")
              : L10n.t("docWorkspace.htmlRawTab")
          }()
          Button { mode = tab } label: {
            Text(label)
              .font(.system(size: 11, weight: active ? .semibold : .regular))
              .foregroundStyle(active ? theme.ink.primary.color : theme.ink.tertiary.color)
              .lineLimit(1)
              .fixedSize(horizontal: true, vertical: false)
              .padding(.horizontal, 7)
              .padding(.vertical, 3)
              .background(
                active ? theme.surfaces.card.color : Color.clear,
                in: RoundedRectangle(cornerRadius: 5, style: .continuous)
              )
          }
          .buttonStyle(.plain)
        }
      }
      .padding(2)
      .background(
        theme.surfaces.canvasRecessed.color,
        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
      )

      ForgeFlatIconButton(
        systemName: isExpanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right",
        helpText: isExpanded ? L10n.t("docWorkspace.restoreSplit") : L10n.t("docWorkspace.expandFocus")
      ) {
        isExpanded.toggle()
      }

      ForgeFlatIconButton(
        systemName: copied ? "checkmark" : "doc.on.doc",
        helpText: L10n.t("markdownReader.copyMarkdown")
      ) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(request.markdown, forType: .string)
        copied = true
        Task {
          try? await Task.sleep(for: .seconds(1.5))
          copied = false
        }
      }

      ForgeFlatIconButton(
        systemName: "square.and.arrow.down",
        helpText: L10n.t("markdownReader.saveFile")
      ) {
        exportArtifact()
      }

      ForgeFlatIconButton(
        systemName: "xmark",
        helpText: L10n.t("markdownReader.close")
      ) {
        onClose()
      }
    }
    .padding(.horizontal, 14)
    .frame(height: 44)
  }

  @ViewBuilder
  private var contentBody: some View {
    if request.kind == .htmlDesign && mode == .rendered {
      ForgeSandboxedWebHostView(
        htmlBody: request.markdown,
        onAction: onComponentAction,
        onInvoke: onComponentInvoke
      )
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .padding(12)
    } else {
      ForgeScrollView {
        LazyVStack(alignment: .leading, spacing: 10) {
          HStack(spacing: 6) {
            ForgeIcon(systemName: "highlighter", size: 11)
              .foregroundStyle(theme.semantic.accent.color)
            Text(
              request.kind == .htmlDesign
                ? L10n.t("docWorkspace.htmlSourceHint")
                : L10n.t("docWorkspace.annotateHint")
            )
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(2)
            Spacer(minLength: 4)
            if !request.messageId.isEmpty {
              Button(L10n.t("activityCorner.locateMessage")) {
                onLocateMessage(request.messageId)
              }
              .buttonStyle(.forgeGhost)
              .fixedSize(horizontal: true, vertical: false)
            }
          }
          .padding(.bottom, 4)

          switch mode {
          case .rendered:
            ForEach(sections) { section in
              sectionBlockView(section)
            }
          case .raw:
            Text(request.markdown)
              .font(.system(size: 12, design: .monospaced))
              .foregroundStyle(theme.ink.primary.color)
              .textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(12)
              .background(
                theme.surfaces.canvasRecessed.color,
                in: RoundedRectangle(cornerRadius: 10, style: .continuous)
              )
          }
        }
        .padding(16)
      }
    }
  }

  @ViewBuilder
  private func sectionBlockView(_ section: BotDocumentSection) -> some View {
    let existingAnnotation = annotations.first(where: { $0.sectionIndex == section.index })
    let isEditing = editingSectionIndex == section.index
    let isHovered = hoveredSectionIndex == section.index

    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .top, spacing: 8) {
        if existingAnnotation != nil {
          RoundedRectangle(cornerRadius: 2, style: .continuous)
            .fill(theme.semantic.accent.color)
            .frame(width: 3)
        }
        ForgeContentRenderView(
          text: section.markdown,
          style: .from(theme),
          componentResolver: { extensionHost.resolveActiveComponent(id: $0) },
          onReplySelection: onInsertDraft,
          onComponentAction: onComponentAction,
          onComponentInvoke: onComponentInvoke
        )
        .frame(maxWidth: .infinity, alignment: .leading)

        Button {
          if isEditing {
            editingSectionIndex = nil
          } else {
            draftNote = existingAnnotation?.instruction ?? ""
            editingSectionIndex = section.index
          }
        } label: {
          HStack(spacing: 3) {
            ForgeIcon(systemName: existingAnnotation != nil ? "bookmark.fill" : "highlighter", size: 10.5)
            Text(existingAnnotation != nil ? L10n.t("docWorkspace.markedBadge") : L10n.t("docWorkspace.markSection"))
              .font(.system(size: 10.5, weight: .medium))
              .lineLimit(1)
          }
          .fixedSize(horizontal: true, vertical: false)
          .foregroundStyle(
            existingAnnotation != nil ? theme.semantic.accent.color : theme.ink.secondary.color
          )
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .background(
            existingAnnotation != nil
              ? theme.semantic.accent.color.opacity(0.12)
              : theme.surfaces.canvasRecessed.color,
            in: Capsule()
          )
        }
        .buttonStyle(.plain)
        .opacity(isHovered || isEditing || existingAnnotation != nil ? 1 : 0.15)
      }

      if let existingAnnotation, !isEditing {
        HStack(spacing: 6) {
          Text(existingAnnotation.instruction.isEmpty ? L10n.t("docWorkspace.markedNoNote") : existingAnnotation.instruction)
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.semantic.accent.color)
            .lineLimit(2)
          Spacer(minLength: 4)
          Button {
            annotations.removeAll { $0.id == existingAnnotation.id }
          } label: {
            ForgeIcon(.x, size: 10)
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .buttonStyle(.plain)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
          theme.semantic.accent.color.opacity(0.08),
          in: RoundedRectangle(cornerRadius: 7, style: .continuous)
        )
      }

      if isEditing {
        VStack(alignment: .leading, spacing: 6) {
          TextField(L10n.t("docWorkspace.notePlaceholder"), text: $draftNote)
            .textFieldStyle(.plain)
            .font(.system(size: 12))
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
            .background(
              theme.surfaces.card.color,
              in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .overlay(
              RoundedRectangle(cornerRadius: 7, style: .continuous)
                .strokeBorder(theme.semantic.accent.color.opacity(0.45), lineWidth: 0.75)
            )
            .onSubmit { saveAnnotation(for: section) }

          HStack(spacing: 6) {
            Spacer()
            Button(L10n.t("docWorkspace.cancelMark")) {
              editingSectionIndex = nil
              draftNote = ""
            }
            .buttonStyle(.forgeGhost)
            .fixedSize(horizontal: true, vertical: false)
            Button(L10n.t("docWorkspace.saveMark")) {
              saveAnnotation(for: section)
            }
            .buttonStyle(.forgePrimary)
            .fixedSize(horizontal: true, vertical: false)
          }
        }
        .padding(8)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
      }
    }
    .padding(10)
    .background(
      (existingAnnotation != nil || isEditing)
        ? theme.surfaces.card.color
        : (isHovered ? theme.surfaces.card.color.opacity(0.65) : Color.clear),
      in: RoundedRectangle(cornerRadius: 10, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(
          existingAnnotation != nil
            ? theme.semantic.accent.color.opacity(0.28)
            : (isHovered ? theme.strokes.hairline.color : Color.clear),
          lineWidth: 0.5
        )
    )
    .onHover { hovering in
      hoveredSectionIndex = hovering ? section.index : (hoveredSectionIndex == section.index ? nil : hoveredSectionIndex)
    }
  }

  private var htmlInstructionBar: some View {
    HStack(spacing: 8) {
      TextField(L10n.t("docWorkspace.htmlInstructionPlaceholder"), text: $htmlInstruction)
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
        .onSubmit { dispatchHTMLInstruction() }
      Button(L10n.t("docWorkspace.sendInstructions")) {
        dispatchHTMLInstruction()
      }
      .buttonStyle(.forgePrimary)
      .fixedSize(horizontal: true, vertical: false)
      .disabled(htmlInstruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
    .background(theme.surfaces.card.color)
  }

  private func dispatchHTMLInstruction() {
    let trimmed = htmlInstruction.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    let prompt = L10n.t("docWorkspace.htmlCompiledPrompt", request.title, trimmed)
    htmlInstruction = ""
    onSendInstruction(prompt)
  }

  private var annotationsBar: some View {
    HStack(spacing: 8) {
      Text(L10n.t("docWorkspace.markedCount", "\(annotations.count)"))
        .font(.system(size: 11.5, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(1)
      Spacer(minLength: 4)
      Button(L10n.t("docWorkspace.clearMarks")) {
        annotations.removeAll()
      }
      .buttonStyle(.forgeGhost)
      .fixedSize(horizontal: true, vertical: false)
      Button(L10n.t("docWorkspace.insertToChat")) {
        let prompt = BotDocumentAnnotation.compileInstructionPrompt(
          title: request.title, annotations: annotations
        )
        onInsertDraft(prompt)
      }
      .buttonStyle(.forgeSecondary)
      .fixedSize(horizontal: true, vertical: false)
      Button(L10n.t("docWorkspace.sendInstructions")) {
        let prompt = BotDocumentAnnotation.compileInstructionPrompt(
          title: request.title, annotations: annotations
        )
        annotations.removeAll()
        onSendInstruction(prompt)
      }
      .buttonStyle(.forgePrimary)
      .fixedSize(horizontal: true, vertical: false)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
    .background(theme.surfaces.card.color)
  }

  private func saveAnnotation(for section: BotDocumentSection) {
    let trimmed = draftNote.trimmingCharacters(in: .whitespacesAndNewlines)
    annotations.removeAll { $0.sectionIndex == section.index }
    annotations.append(
      BotDocumentAnnotation(
        id: "ann-\(section.index)",
        sectionIndex: section.index,
        excerpt: section.excerpt,
        instruction: trimmed
      )
    )
    annotations.sort { $0.sectionIndex < $1.sectionIndex }
    editingSectionIndex = nil
    draftNote = ""
  }

  private func exportArtifact() {
    let isHTML = request.kind == .htmlDesign
    let panel = NSSavePanel()
    let ext = isHTML ? "html" : "md"
    panel.allowedContentTypes = [UTType(filenameExtension: ext) ?? .plainText]
    let safeName = request.title
      .replacingOccurrences(of: "/", with: "-")
      .replacingOccurrences(of: ":", with: "-")
    panel.nameFieldStringValue = "\(safeName).\(ext)"
    guard panel.runModal() == .OK, let url = panel.url else { return }
    do {
      try request.markdown.write(to: url, atomically: true, encoding: .utf8)
      saveStatus = L10n.t("markdownReader.savedTo", url.lastPathComponent)
    } catch {
      saveStatus = L10n.t("markdownReader.saveFailed")
    }
  }
}

struct DocumentWorkspaceDrawerSlot: View {
  let request: ForgeDocumentWorkspaceRequest?
  let isOpen: Bool
  let isSettingsSurface: Bool
  let availableWidth: CGFloat
  @Binding var isExpanded: Bool
  let model: NativeWorkspace
  let extensionHost: ForgeExtensionHostCoordinator
  let reduceMotion: Bool
  let onLocateMessage: (String) -> Void
  let onClose: () -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    if isOpen, !isSettingsSurface, let request {
      let expandedTarget = max(520, min(availableWidth - 420, availableWidth * 0.72))
      let width = isExpanded
        ? expandedTarget
        : min(520, max(400, availableWidth * 0.44))
      Rectangle().fill(theme.strokes.hairline.color).frame(width: 0.5)
      BotDocumentWorkspacePane(
        request: request,
        extensionHost: extensionHost,
        isExpanded: $isExpanded,
        onLocateMessage: onLocateMessage,
        onInsertDraft: { prompt in
          model.draft = prompt
          if !request.messageId.isEmpty { onLocateMessage(request.messageId) }
        },
        onSendInstruction: { prompt in
          model.draft = prompt
          if !request.messageId.isEmpty { onLocateMessage(request.messageId) }
          Task { await model.sendOrAppendInBot() }
        },
        onComponentAction: { model.handleExtensionAction(action: $0, payload: $1) },
        onComponentInvoke: {
          try await model.invokeExtensionHostBridge(actionName: $0, params: $1)
        },
        onClose: onClose
      )
      .frame(width: width)
      .frame(maxHeight: .infinity)
      .transition(reduceMotion ? .identity : .move(edge: .trailing).combined(with: .opacity))
    }
  }
}
