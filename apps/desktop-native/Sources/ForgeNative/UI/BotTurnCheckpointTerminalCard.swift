import AppKit
import ForgeBrowserHost
import SwiftUI

/// Inline per-turn Command/Terminal Output summary & safe Checkpoint Rewind card
/// shown beneath completed assistant replies in `BotAssistantMessageRow`.
struct BotTurnCheckpointTerminalCard: View {
  let model: NativeWorkspace
  let message: ChatMessage
  let isBusy: Bool

  @State private var expanded = false
  @State private var expandedOutputIds: Set<String> = []
  @State private var copiedOutputId: String?
  @State private var showRewindSheet = false
  @State private var rewindPlan: TurnRewindPlan?
  @State private var loadingPlan = false
  @State private var revertCode = true
  @State private var rewindConversation = false
  @State private var restoreBrowser = true
  @State private var rewinding = false
  @State private var rewindFeedback: String?
  @State private var rewindFeedbackIsError = false
  @State private var showAllRestorablePaths = false
  @State private var showAllUntrackedPaths = false
  @Environment(\.forgeTheme) private var theme

  private static let collapsedRestorablePathLimit = 4
  private static let collapsedUntrackedPathLimit = 3

  private var commandSummaries: [TurnCommandOutputSummary] {
    TurnCheckpointSnapshot.commandOutputSummaries(from: message.activityEvents ?? [])
  }

  private var touchedPaths: [String] {
    message.checkpoint?.touchedPaths ?? []
  }

  static func shouldDisplay(for message: ChatMessage) -> Bool {
    let summaries = TurnCheckpointSnapshot.commandOutputSummaries(from: message.activityEvents ?? [])
    if !summaries.isEmpty { return true }
    if let cp = message.checkpoint {
      return !cp.touchedPaths.isEmpty || cp.browserURL != nil || cp.rewoundAt != nil
    }
    return false
  }

  private var summaryLine: String {
    var parts: [String] = []
    if !commandSummaries.isEmpty {
      parts.append(L10n.t("turnCheckpoint.commandCount", "\(commandSummaries.count)"))
    }
    if !touchedPaths.isEmpty {
      parts.append(L10n.t("turnCheckpoint.fileCount", "\(touchedPaths.count)"))
    }
    if message.checkpoint?.browserURL != nil {
      parts.append(L10n.t("turnCheckpoint.browserLinked"))
    }
    if parts.isEmpty {
      return L10n.t("turnCheckpoint.checkpointReady")
    }
    return parts.joined(separator: " · ")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Button {
          withAnimation(.easeInOut(duration: 0.16)) {
            expanded.toggle()
          }
        } label: {
          HStack(spacing: 6) {
            ForgeIcon(systemName: "terminal", size: 11)
              .foregroundStyle(
                commandSummaries.contains(where: \.isFailure)
                  ? theme.semantic.decision.color
                  : theme.ink.tertiary.color
              )
            Text(summaryLine)
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
              .lineLimit(1)
            ForgeIcon(systemName: expanded ? "chevron.down" : "chevron.right", size: 9)
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        Spacer(minLength: 4)

        if message.checkpoint?.rewoundAt != nil {
          ForgeMetaBadge(text: L10n.t("turnCheckpoint.rewoundBadge"), tone: .neutral)
        }

        if message.checkpoint != nil {
          Button {
            prepareRewindSheet()
          } label: {
            HStack(spacing: 4) {
              if loadingPlan || rewinding {
                ProgressView().controlSize(.mini)
              } else {
                ForgeIcon(systemName: "arrow.uturn.backward.circle", size: 11.5)
              }
              Text(L10n.t("turnCheckpoint.rewindButton"))
                .font(.system(size: 11, weight: .medium))
            }
            .foregroundStyle(theme.ink.secondary.color)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .forgeHoverFill(cornerRadius: 6)
          }
          .buttonStyle(.plain)
          .disabled(isBusy || loadingPlan || rewinding)
          .help(L10n.t("turnCheckpoint.rewindHelp"))
          .accessibilityIdentifier("bot.turnCheckpoint.rewind")
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 6)

      if let feedback = rewindFeedback, !feedback.isEmpty {
        Text(feedback)
          .font(.system(size: 10.5))
          .foregroundStyle(
            rewindFeedbackIsError ? theme.semantic.decision.color : theme.semantic.delivered.color
          )
          .padding(.horizontal, 10)
          .padding(.bottom, 6)
      }

      if expanded {
        Rectangle()
          .fill(theme.strokes.hairline.color.opacity(0.65))
          .frame(height: 0.5)

        VStack(alignment: .leading, spacing: 10) {
          if !commandSummaries.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
              Text(L10n.t("turnCheckpoint.commandOutputHeader"))
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(theme.ink.tertiary.color)
              ForEach(commandSummaries) { item in
                commandOutputRow(item)
              }
            }
          }

          if !touchedPaths.isEmpty || message.checkpoint?.browserURL != nil {
            VStack(alignment: .leading, spacing: 6) {
              HStack {
                Text(L10n.t("turnCheckpoint.impactScopeHeader"))
                  .font(.system(size: 10.5, weight: .semibold))
                  .foregroundStyle(theme.ink.tertiary.color)
                Spacer()
                if !touchedPaths.isEmpty {
                  Button(L10n.t("turnCheckpoint.openDiffInInspector")) {
                    ForgeWindowRouter.shared.send(.toggleInspector)
                  }
                  .buttonStyle(.forgeGhost)
                }
              }

              ForEach(touchedPaths, id: \.self) { path in
                HStack(spacing: 6) {
                  ForgeIcon(systemName: "doc.text", size: 10)
                    .foregroundStyle(theme.ink.tertiary.color)
                  Text(path)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .help(path)
                  Spacer(minLength: 0)
                }
              }

              if let url = message.checkpoint?.browserURL, !url.isEmpty {
                HStack(spacing: 6) {
                  ForgeIcon(systemName: "globe", size: 10)
                    .foregroundStyle(theme.ink.tertiary.color)
                  Text(url)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.secondary.color)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .help(url)
                  Spacer(minLength: 0)
                }
              }
            }
          }
        }
        .padding(10)
      }
    }
    .background(
      theme.surfaces.canvasRecessed.color.opacity(0.65),
      in: RoundedRectangle(cornerRadius: 10, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color.opacity(0.75), lineWidth: 0.5)
    )
    .sheet(isPresented: $showRewindSheet) {
      rewindConfirmationSheet
    }
  }

  @ViewBuilder
  private func commandOutputRow(_ item: TurnCommandOutputSummary) -> some View {
    let lines = item.outputPreviewLines
    let isLong = lines.count > 4
    let isExpanded = expandedOutputIds.contains(item.id)
    let visibleText: String = {
      if !isLong || isExpanded {
        return lines.joined(separator: "\n")
      }
      return lines.prefix(4).joined(separator: "\n") + "\n…"
    }()

    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 6) {
        Circle()
          .fill(
            item.status == "completed"
              ? theme.semantic.delivered.color
              : (item.isFailure ? theme.semantic.decision.color : theme.semantic.accent.color)
          )
          .frame(width: 6, height: 6)
        Text(item.title)
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
        if let detail = item.detail, !detail.isEmpty, item.processId == nil {
          Text(detail)
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
            .truncationMode(.middle)
        }
        Spacer(minLength: 4)
        if let duration = item.durationLabel {
          Text(duration)
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        if item.hasInlineOutput {
          Button {
            if let text = item.output {
              NSPasteboard.general.clearContents()
              NSPasteboard.general.setString(text, forType: .string)
              copiedOutputId = item.id
              Task {
                try? await Task.sleep(for: .seconds(1.5))
                if copiedOutputId == item.id { copiedOutputId = nil }
              }
            }
          } label: {
            ForgeIcon(copiedOutputId == item.id ? .check : .copy, size: 10.5)
              .foregroundStyle(
                copiedOutputId == item.id ? theme.semantic.delivered.color : theme.ink.tertiary.color
              )
          }
          .buttonStyle(.plain)
          .help(L10n.t("agentMessageRow.copy"))
        }
      }

      if item.hasInlineOutput {
        VStack(alignment: .leading, spacing: 4) {
          ForgeScrollView {
            Text(visibleText)
              .font(.system(size: 10, design: .monospaced))
              .foregroundStyle(theme.ink.secondary.color)
              .textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
          .frame(maxHeight: isExpanded ? 180 : 72)
          .padding(7)
          .background(
            theme.surfaces.canvasOpaque.color.opacity(0.8),
            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
          )

          if isLong {
            Button(
              isExpanded
                ? L10n.t("turnCheckpoint.collapseOutput")
                : L10n.t("turnCheckpoint.expandOutput", "\(lines.count)")
            ) {
              if isExpanded {
                expandedOutputIds.remove(item.id)
              } else {
                expandedOutputIds.insert(item.id)
              }
            }
            .buttonStyle(.forgeGhost)
          }
        }
        .padding(.leading, 12)
      }

      if let processId = item.processId {
        BotInspectorProcessControlRow(
          processId: processId,
          repoId: model.selectedProjectId,
          status: item.status
        )
        .padding(.leading, 12)
      }
    }
  }

  private func prepareRewindSheet() {
    guard let checkpoint = message.checkpoint, !loadingPlan else { return }
    loadingPlan = true
    rewindFeedback = nil
    Task { @MainActor in
      defer { loadingPlan = false }
      if checkpoint.repoId == model.repoId, checkpoint.checkoutId == model.checkoutId {
        await model.refreshAgentChanges(staged: false)
      }
      let store = ForgeBrowserStore.shared
      let currentTabURL: String? = {
        if let savedTabId = checkpoint.browserTabId,
           let matched = store.tabs.first(where: { $0.id == savedTabId })
        {
          return matched.url
        }
        return store.activeTab?.url
      }()
      let plan = TurnCheckpointSnapshot.rewindPlan(
        for: checkpoint,
        currentDiff: model.gitContextStore.agentChanges,
        currentBrowserURL: currentTabURL
      )
      rewindPlan = plan
      revertCode = plan.hasCodeToRevert
      restoreBrowser = plan.browserRestoreURL != nil
      rewindConversation = !plan.hasCodeToRevert && plan.browserRestoreURL == nil
      showAllRestorablePaths = false
      showAllUntrackedPaths = false
      showRewindSheet = true
    }
  }

  @ViewBuilder
  private var rewindConfirmationSheet: some View {
    let plan = rewindPlan
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 8) {
        ForgeIcon(systemName: "arrow.uturn.backward.circle.fill", size: 18)
          .foregroundStyle(theme.semantic.decision.color)
        Text(L10n.t("turnCheckpoint.sheetTitle"))
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
      }

      if let plan {
        VStack(alignment: .leading, spacing: 10) {
          if plan.hasCodeToRevert {
            let visibleRestorablePaths =
              showAllRestorablePaths
              ? plan.restorableCodePaths
              : Array(plan.restorableCodePaths.prefix(Self.collapsedRestorablePathLimit))
            VStack(alignment: .leading, spacing: 3) {
              Toggle(isOn: $revertCode) {
                Text(L10n.t("turnCheckpoint.optionRevertCode", "\(plan.restorableCodePaths.count)"))
                  .font(.system(size: 12.5, weight: .medium))
              }
              Text(visibleRestorablePaths.joined(separator: ", "))
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
                .lineLimit(showAllRestorablePaths ? nil : 2)
                .padding(.leading, 22)
              if plan.restorableCodePaths.count > Self.collapsedRestorablePathLimit {
                pathExpandToggle(
                  isExpanded: showAllRestorablePaths,
                  totalCount: plan.restorableCodePaths.count
                ) {
                  showAllRestorablePaths.toggle()
                }
                .padding(.leading, 22)
              }
            }
          } else if plan.headMismatch {
            Text(L10n.t("turnCheckpoint.headMismatchNotice"))
              .font(.system(size: 11.5))
              .foregroundStyle(theme.semantic.decision.color)
          } else if plan.stagedChangesPresent {
            Text(L10n.t("turnCheckpoint.stagedChangesNotice"))
              .font(.system(size: 11.5))
              .foregroundStyle(theme.semantic.decision.color)
          }

          if !plan.untrackedTouchedPaths.isEmpty {
            let visibleUntrackedPaths =
              showAllUntrackedPaths
              ? plan.untrackedTouchedPaths
              : Array(plan.untrackedTouchedPaths.prefix(Self.collapsedUntrackedPathLimit))
            VStack(alignment: .leading, spacing: 3) {
              Text(
                L10n.t(
                  "turnCheckpoint.untrackedKeptNotice",
                  "\(plan.untrackedTouchedPaths.count)",
                  visibleUntrackedPaths.joined(separator: ", ")
                )
              )
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.secondary.color)
              if plan.untrackedTouchedPaths.count > Self.collapsedUntrackedPathLimit {
                pathExpandToggle(
                  isExpanded: showAllUntrackedPaths,
                  totalCount: plan.untrackedTouchedPaths.count
                ) {
                  showAllUntrackedPaths.toggle()
                }
              }
            }
          }

          if let url = plan.browserRestoreURL {
            Toggle(isOn: $restoreBrowser) {
              VStack(alignment: .leading, spacing: 2) {
                Text(L10n.t("turnCheckpoint.optionRestoreBrowser"))
                  .font(.system(size: 12.5, weight: .medium))
                Text(url)
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
                  .truncationMode(.middle)
              }
            }
          }

          Toggle(isOn: $rewindConversation) {
            Text(L10n.t("turnCheckpoint.optionRewindConversation"))
              .font(.system(size: 12.5, weight: .medium))
          }
        }
      }

      HStack {
        Spacer()
        Button(L10n.t("botInspector.revertCancel")) {
          showRewindSheet = false
        }
        .buttonStyle(.forgeSecondary)

        Button(L10n.t("turnCheckpoint.confirmRewind")) {
          showRewindSheet = false
          executeRewind()
        }
        .buttonStyle(.forgePrimary)
        .disabled(!revertCode && !restoreBrowser && !rewindConversation)
      }
    }
    .padding(18)
    .frame(width: 420)
    .background(theme.surfaces.canvasOpaque.color)
  }

  private func pathExpandToggle(
    isExpanded: Bool,
    totalCount: Int,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 4) {
        Text(
          isExpanded
            ? L10n.t("botInspectorCapabilities.showLess")
            : L10n.t("botInspectorCapabilities.showAll", "\(totalCount)")
        )
        .font(.system(size: 11, weight: .medium))
        ForgeIcon(systemName: isExpanded ? "chevron.up" : "chevron.down", size: 9.5)
      }
      .foregroundStyle(theme.semantic.accent.color)
    }
    .buttonStyle(.plain)
  }

  private func executeRewind() {
    guard !rewinding else { return }
    rewinding = true
    rewindFeedback = nil
    Task { @MainActor in
      defer { rewinding = false }
      let result = await model.rewindToCheckpoint(
        messageId: message.id,
        revertCode: revertCode,
        rewindConversation: rewindConversation,
        restoreBrowser: restoreBrowser
      )
      if let err = result.errorMessage {
        rewindFeedbackIsError = true
        rewindFeedback = err
      } else if !result.failedCodePaths.isEmpty {
        rewindFeedbackIsError = true
        rewindFeedback = L10n.t(
          "turnCheckpoint.partialRewindNotice",
          "\(result.revertedCodePaths.count)",
          "\(result.failedCodePaths.count)"
        )
      } else {
        rewindFeedbackIsError = false
        rewindFeedback = L10n.t("turnCheckpoint.rewindCompleted")
      }
    }
  }
}
