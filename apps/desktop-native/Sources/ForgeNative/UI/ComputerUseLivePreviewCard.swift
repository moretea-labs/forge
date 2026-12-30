import AppKit
import SwiftUI

/// Live preview & action-step feedback card for Computer Use sessions.
/// Designed around ForgeDesignPrinciples: hairline surfaces, rounded Lucide icons,
/// floating active-state pill, optional coordinate reticle, one-click Stop & Take Over,
/// and zero raw tool IDs.
struct ComputerUseLivePreviewCard: View {
  let events: [AgentLiveActivityEvent]?
  var compact: Bool = false
  var isTakeoverRequested: Bool = false
  var onStopAndTakeOver: (() -> Void)? = nil

  @State private var isExpanded: Bool = true
  @State private var showAllCompactSteps: Bool = false
  @State private var showFullPreview: Bool = false
  @State private var selectedStepId: String? = nil
  @State private var pulsePhase: Bool = false
  @State private var localTakeoverRequested: Bool = false
  @State private var takeoverResetTask: Task<Void, Never>? = nil
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private func cancelTakeoverReset() {
    takeoverResetTask?.cancel()
    takeoverResetTask = nil
  }

  private func scheduleTakeoverReset() {
    cancelTakeoverReset()
    takeoverResetTask = Task { @MainActor in
      try? await Task.sleep(nanoseconds: 2_600_000_000)
      guard !Task.isCancelled else { return }
      localTakeoverRequested = false
      takeoverResetTask = nil
    }
  }

  private var effectiveTakeoverRequested: Bool {
    isTakeoverRequested || localTakeoverRequested
  }

  var body: some View {
    let snapshot = ComputerUseFeedbackProjection.snapshot(
      from: events,
      takeoverRequested: effectiveTakeoverRequested
    )
    if snapshot.hasSteps || snapshot.lockState == .handedOff {
      VStack(alignment: .leading, spacing: 8) {
        headerRow(snapshot: snapshot)
        if snapshot.lockState == .handedOff {
          takeoverReceiptRow
        }
        ComputerUsePermissionBanner()
        if isExpanded && snapshot.hasSteps {
          previewStage(snapshot: snapshot)
          stepTimeline(snapshot: snapshot)
        }
      }
      .padding(compact ? 10 : 12)
      .background(
        theme.surfaces.canvasRecessed.color,
        in: RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
          .strokeBorder(
            borderColor(snapshot: snapshot),
            lineWidth: snapshot.lockState.isLockedOrStopping ? 1.0 : 0.5
          )
      )
      .onAppear {
        syncPulse(active: snapshot.isActive)
      }
      .onChange(of: snapshot.isActive) { active in
        syncPulse(active: active)
        if active {
          cancelTakeoverReset()
          selectedStepId = nil
        } else if localTakeoverRequested && !isTakeoverRequested {
          scheduleTakeoverReset()
        }
      }
      .onDisappear {
        cancelTakeoverReset()
      }
      .sheet(isPresented: $showFullPreview) {
        fullPreviewSheet(snapshot: snapshot)
      }
    }
  }

  private func syncPulse(active: Bool) {
    if active && !reduceMotion {
      withAnimation(.easeInOut(duration: 1.05).repeatForever(autoreverses: true)) {
        pulsePhase = true
      }
    } else {
      pulsePhase = false
    }
  }

  private func borderColor(snapshot: ComputerUseFeedbackProjection.Snapshot) -> Color {
    switch snapshot.lockState {
    case .takingOver:
      return theme.semantic.decision.color.opacity(0.55)
    case .controlling:
      return theme.semantic.accent.color.opacity(0.45)
    case .handedOff:
      return theme.semantic.delivered.color.opacity(0.45)
    default:
      return theme.strokes.hairline.color
    }
  }

  private func triggerTakeOver() {
    guard !effectiveTakeoverRequested, let onStopAndTakeOver else { return }
    localTakeoverRequested = true
    onStopAndTakeOver()
  }

  @ViewBuilder
  private var takeoverReceiptRow: some View {
    HStack(spacing: 6) {
      ForgeIcon(systemName: "checkmark.circle", size: 11.5)
        .foregroundStyle(theme.semantic.delivered.color)
      Text(L10n.t("computerUse.control.handedOff"))
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
      Spacer(minLength: 4)
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 5)
    .background(
      theme.semantic.delivered.color.opacity(0.10),
      in: RoundedRectangle(cornerRadius: 7, style: .continuous)
    )
    .accessibilityIdentifier("computerUse.live.takeoverReceipt")
  }

  @ViewBuilder
  private func stopTakeOverButton(snapshot: ComputerUseFeedbackProjection.Snapshot, compactLabel: Bool = false) -> some View {
    if onStopAndTakeOver != nil && (snapshot.isActive || snapshot.lockState == .takingOver) {
      let stopping = snapshot.lockState == .takingOver
      Button {
        triggerTakeOver()
      } label: {
        HStack(spacing: 4) {
          if stopping {
            ProgressView()
              .controlSize(.mini)
          } else {
            ForgeIcon(systemName: "stop.fill", size: 10)
          }
          Text(
            stopping
              ? L10n.t("computerUse.control.stopping")
              : L10n.t("computerUse.control.stopTakeOver")
          )
          .font(.system(size: compactLabel ? 10 : 10.5, weight: .semibold))
          .lineLimit(1)
        }
        .foregroundStyle(stopping ? theme.semantic.decision.color : theme.ink.primary.color)
        .padding(.horizontal, compactLabel ? 7 : 8)
        .padding(.vertical, compactLabel ? 2.5 : 3)
        .background(
          stopping
            ? theme.semantic.decision.color.opacity(0.14)
            : theme.surfaces.controlSecondary.color,
          in: Capsule()
        )
        .overlay(
          Capsule().strokeBorder(
            stopping ? theme.semantic.decision.color.opacity(0.4) : theme.strokes.hairline.color.opacity(0.8),
            lineWidth: 0.6
          )
        )
      }
      .buttonStyle(.plain)
      .disabled(stopping)
      .accessibilityIdentifier("computerUse.live.stopTakeOverButton")
    }
  }

  @ViewBuilder
  private func headerRow(snapshot: ComputerUseFeedbackProjection.Snapshot) -> some View {
    HStack(spacing: 7) {
      ZStack {
        if snapshot.isActive && !reduceMotion {
          Circle()
            .fill(statusDotColor(snapshot: snapshot).opacity(pulsePhase ? 0.35 : 0.12))
            .frame(width: 12, height: 12)
        }
        Circle()
          .fill(statusDotColor(snapshot: snapshot))
          .frame(width: 6, height: 6)
      }
      .frame(width: 12, height: 12)

      ForgeIcon(systemName: snapshot.isActive ? "lock" : "cpu", size: 12)
        .foregroundStyle(
          snapshot.lockState == .takingOver
            ? theme.semantic.decision.color
            : (snapshot.isActive ? theme.semantic.accent.color : theme.ink.secondary.color)
        )

      Text(L10n.t("computerUse.live.title"))
        .font(.system(size: compact ? 11.5 : 12, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(1)

      if snapshot.totalCount > 0 {
        ForgeMetaBadge(
          text: L10n.t("computerUse.live.stepCount", "\(snapshot.totalCount)"),
          tone: snapshot.failedCount > 0 ? .caution : (snapshot.isActive ? .accent : .positive)
        )
      }

      if let target = snapshot.activeAppName ?? snapshot.activeTarget, !target.isEmpty {
        Text(target)
          .font(.system(size: 10.5))
          .foregroundStyle(theme.ink.tertiary.color)
          .lineLimit(1)
          .truncationMode(.middle)
      }

      Spacer(minLength: 4)

      stopTakeOverButton(snapshot: snapshot, compactLabel: true)

      if snapshot.latestPreviewSource != nil {
        Button {
          showFullPreview = true
        } label: {
          ForgeIcon(systemName: "arrow.up.right.square", size: 11.5)
            .foregroundStyle(theme.ink.secondary.color)
        }
        .buttonStyle(.plain)
        .help(L10n.t("computerUse.live.openFullPreview"))
        .accessibilityLabel(L10n.t("computerUse.live.openFullPreview"))
      }

      Button {
        withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
          isExpanded.toggle()
        }
      } label: {
        ForgeIcon(systemName: isExpanded ? "chevron.up" : "chevron.down", size: 10)
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .buttonStyle(.plain)
      .help(isExpanded ? L10n.t("designSystem.action.collapse") : L10n.t("agentActivityStrip.expand"))
      .accessibilityLabel(isExpanded ? L10n.t("designSystem.action.collapse") : L10n.t("agentActivityStrip.expand"))
    }
  }

  @ViewBuilder
  private func previewStage(snapshot: ComputerUseFeedbackProjection.Snapshot) -> some View {
    let selection = ComputerUseFeedbackProjection.resolveDisplaySelection(
      snapshot: snapshot,
      selectedStepId: selectedStepId
    )
    let image = ComputerUseFeedbackProjection.loadPreviewImage(from: selection.previewSource)
    let displayStep = selection.step
    let reticleActive = snapshot.isActive && !selection.isPinnedHistorical
    ZStack(alignment: .topLeading) {
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .fill(theme.surfaces.card.color)
        .overlay(
          RoundedRectangle(cornerRadius: 10, style: .continuous)
            .strokeBorder(
              reticleActive
                ? theme.semantic.accent.color.opacity(0.35)
                : theme.strokes.hairline.color.opacity(0.8),
              lineWidth: 0.75
            )
        )

      if let image {
        GeometryReader { geo in
          ZStack {
            Image(nsImage: image)
              .resizable()
              .aspectRatio(contentMode: .fit)
              .frame(width: geo.size.width, height: geo.size.height)
              .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))

            if let coord = displayStep?.coordinate {
              actionReticle(
                in: geo.size,
                imageSize: image.size,
                point: coord,
                isActive: reticleActive
              )
            }
          }
        }
        .frame(height: compact ? 132 : 168)
        .contentShape(Rectangle())
        .onTapGesture { showFullPreview = true }
      } else {
        HStack(spacing: 10) {
          ZStack {
            Circle()
              .fill(
                snapshot.isActive
                  ? theme.semantic.accent.color.opacity(0.14)
                  : theme.surfaces.controlSecondary.color.opacity(0.7)
              )
              .frame(width: 28, height: 28)
            ForgeIcon(
              systemName: displayStep?.kind.iconSystemName ?? "cpu",
              size: 13
            )
            .foregroundStyle(
              snapshot.isActive ? theme.semantic.accent.color : theme.ink.secondary.color
            )
          }

          VStack(alignment: .leading, spacing: 2) {
            Text(displayStep?.title ?? snapshot.actionSummary ?? L10n.t("computerUse.action.generic"))
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)
            Text(waitingSubtitle(snapshot: snapshot))
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
          }
          Spacer(minLength: 6)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
      }

      if image != nil, let displayStep {
        HStack(spacing: 6) {
          Circle()
            .fill(
              displayStep.isRunning
                ? (snapshot.lockState == .takingOver ? theme.semantic.decision.color : theme.semantic.accent.color)
                : (displayStep.isFailed ? theme.semantic.decision.color : theme.semantic.delivered.color)
            )
            .frame(width: 5.5, height: 5.5)
          Text(
            selection.isPinnedHistorical
              ? L10n.t("computerUse.live.inspectingStep", displayStep.title)
              : (snapshot.actionSummary ?? displayStep.title)
          )
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          if selection.isPinnedHistorical {
            Button {
              withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                selectedStepId = nil
              }
            } label: {
              Text(L10n.t("computerUse.live.backToLive"))
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(theme.semantic.accent.color)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("computerUse.live.backToLiveButton")
          }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(theme.surfaces.card.color.opacity(0.94), in: Capsule())
        .overlay(
          Capsule().strokeBorder(theme.strokes.hairline.color.opacity(0.65), lineWidth: 0.5)
        )
        .padding(8)
      }

      if image != nil, let coordLabel = displayStep?.coordinateLabel {
        VStack {
          Spacer()
          HStack {
            Spacer()
            Text(coordLabel)
              .font(.system(size: 9.5, weight: .medium, design: .monospaced))
              .foregroundStyle(theme.ink.secondary.color)
              .padding(.horizontal, 6)
              .padding(.vertical, 2.5)
              .background(theme.surfaces.card.color.opacity(0.90), in: Capsule())
              .overlay(
                Capsule().strokeBorder(theme.strokes.hairline.color.opacity(0.55), lineWidth: 0.5)
              )
          }
        }
        .padding(8)
        .allowsHitTesting(false)
      }
    }
  }

  private func waitingSubtitle(snapshot: ComputerUseFeedbackProjection.Snapshot) -> String {
    if snapshot.lockState == .takingOver {
      return L10n.t("computerUse.control.stopping")
    }
    if snapshot.isActive {
      if let target = snapshot.activeAppName ?? snapshot.activeTarget, !target.isEmpty {
        return L10n.t("computerUse.live.waitingFrameWithTarget", target)
      }
      return L10n.t("computerUse.live.waitingFrame")
    }
    return L10n.t("computerUse.live.noFrameCaptured")
  }

  @ViewBuilder
  private func actionReticle(
    in size: CGSize,
    imageSize: CGSize,
    point: ComputerUseFeedbackProjection.NormalizedPoint,
    isActive: Bool
  ) -> some View {
    let target = ComputerUseFeedbackProjection.reticlePoint(
      for: point,
      imageSize: imageSize,
      in: size
    )
    ZStack {
      Circle()
        .stroke(theme.semantic.accent.color.opacity(pulsePhase && isActive ? 0.25 : 0.7), lineWidth: 1.5)
        .frame(width: pulsePhase && isActive ? 28 : 18, height: pulsePhase && isActive ? 28 : 18)
      Circle()
        .fill(theme.semantic.accent.color)
        .frame(width: 6, height: 6)
    }
    .position(x: target.x, y: target.y)
    .allowsHitTesting(false)
  }

  @ViewBuilder
  private func stepTimeline(snapshot: ComputerUseFeedbackProjection.Snapshot) -> some View {
    let compactCap = 3
    let hiddenCount = compact ? max(0, snapshot.steps.count - compactCap) : 0
    let displaySteps = (compact && !showAllCompactSteps) ? Array(snapshot.steps.suffix(compactCap)) : snapshot.steps
    VStack(alignment: .leading, spacing: 4) {
      if hiddenCount > 0 {
        Button {
          withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
            showAllCompactSteps.toggle()
          }
        } label: {
          HStack(spacing: 5) {
            ForgeIcon(systemName: showAllCompactSteps ? "chevron.up" : "chevron.down", size: 9.5)
            Text(
              showAllCompactSteps
                ? L10n.t("computerUse.live.showRecentSteps")
                : L10n.t("computerUse.live.earlierStepsHidden", "\(hiddenCount)")
            )
            .font(.system(size: 10.5, weight: .medium))
          }
          .foregroundStyle(theme.ink.tertiary.color)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("computerUse.live.toggleEarlierSteps")
      }
      ForEach(displaySteps) { step in
        let isSelected = selectedStepId == step.id
        Button {
          withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
            selectedStepId = (isSelected || step.id == snapshot.activeStep?.id) ? nil : step.id
          }
        } label: {
          HStack(spacing: 7) {
            Circle()
              .fill(
                step.isCompleted
                  ? theme.semantic.delivered.color
                  : (step.isFailed ? theme.semantic.decision.color : theme.semantic.accent.color)
              )
              .frame(width: 5, height: 5)
            ForgeIcon(systemName: step.kind.iconSystemName, size: 11)
              .foregroundStyle(isSelected ? theme.semantic.accent.color : theme.ink.secondary.color)
            Text(step.title)
              .font(.system(size: 11, weight: (step.isRunning || isSelected) ? .semibold : .medium))
              .foregroundStyle((step.isRunning || isSelected) ? theme.ink.primary.color : theme.ink.secondary.color)
              .lineLimit(1)
            if let target = step.targetSummary, !target.isEmpty {
              Text(target)
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
                .lineLimit(1)
                .truncationMode(.middle)
            }
            if step.previewSource != nil {
              ForgeIcon(systemName: "photo", size: 9.5)
                .foregroundStyle(isSelected ? theme.semantic.accent.color : theme.ink.tertiary.color.opacity(0.75))
            }
            Spacer(minLength: 4)
            if step.isRunning {
              ProgressView().controlSize(.mini)
            } else if let duration = step.durationLabel {
              Text(duration)
                .font(.system(size: 10, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
            }
          }
          .padding(.horizontal, 6)
          .padding(.vertical, 3)
          .background(
            isSelected
              ? theme.semantic.accent.color.opacity(0.10)
              : Color.clear,
            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
          )
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
    }
    .padding(.horizontal, 2)
  }

  @ViewBuilder
  private func fullPreviewSheet(snapshot: ComputerUseFeedbackProjection.Snapshot) -> some View {
    let selection = ComputerUseFeedbackProjection.resolveDisplaySelection(
      snapshot: snapshot,
      selectedStepId: selectedStepId
    )
    let image = ComputerUseFeedbackProjection.loadPreviewImage(from: selection.previewSource)
    let displayStep = selection.step
    VStack(spacing: 12) {
      HStack {
        ForgeIcon(systemName: "photo", size: 13)
          .foregroundStyle(theme.ink.secondary.color)
        Text(L10n.t("computerUse.live.title"))
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        if let target = displayStep?.targetSummary ?? snapshot.activeAppName ?? snapshot.activeTarget {
          Text("· \(target)")
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
        }
        if let coordLabel = displayStep?.coordinateLabel {
          ForgeMetaBadge(text: coordLabel, tone: .neutral)
        }
        Spacer()
        if selection.isPinnedHistorical {
          Button(L10n.t("computerUse.live.backToLive")) {
            selectedStepId = nil
          }
          .buttonStyle(.forgeGhost)
        }
        stopTakeOverButton(snapshot: snapshot)
        Button {
          showFullPreview = false
        } label: {
          ForgeIcon(systemName: "xmark", size: 12)
            .foregroundStyle(theme.ink.secondary.color)
        }
        .buttonStyle(.plain)
        .keyboardShortcut(.cancelAction)
        .accessibilityLabel(L10n.t("computerUse.live.closePreview"))
      }
      if let image {
        GeometryReader { geo in
          ZStack {
            Image(nsImage: image)
              .resizable()
              .aspectRatio(contentMode: .fit)
              .frame(width: geo.size.width, height: geo.size.height)
              .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

            if let coord = displayStep?.coordinate {
              actionReticle(
                in: geo.size,
                imageSize: image.size,
                point: coord,
                isActive: snapshot.isActive && !selection.isPinnedHistorical
              )
            }
          }
        }
        .frame(maxWidth: 820, maxHeight: 500)
      } else {
        ForgeInlineEmptyNotice(waitingSubtitle(snapshot: snapshot))
          .frame(maxWidth: 820, minHeight: 160)
      }
      if snapshot.hasSteps {
        stepTimeline(snapshot: snapshot)
          .padding(.top, 4)
      }
    }
    .padding(16)
    .frame(minWidth: 520, minHeight: 360)
    .background(theme.surfaces.card.color)
  }

  private func statusDotColor(snapshot: ComputerUseFeedbackProjection.Snapshot) -> Color {
    switch snapshot.lockState {
    case .takingOver, .failed:
      return theme.semantic.decision.color
    case .controlling:
      return theme.semantic.accent.color
    case .handedOff, .completed:
      return theme.semantic.delivered.color
    case .idle:
      return theme.ink.tertiary.color
    }
  }
}
