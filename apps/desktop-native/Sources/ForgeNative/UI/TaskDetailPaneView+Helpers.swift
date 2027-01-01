import SwiftUI

extension TaskDetailPaneView {
  func metricPill(label: String, value: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(label)
        .font(.system(size: 11))
        .foregroundStyle(theme.ink.tertiary.color)
      Text(value)
        .font(.system(size: 12.5, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
    }
  }

  func sectionCard<Content: View>(
    title: String,
    @ViewBuilder content: () -> Content
  ) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(title)
        .font(.system(size: 12.5, weight: .semibold))
        .foregroundStyle(theme.ink.secondary.color)
      content()
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      theme.surfaces.controlSecondary.color.opacity(0.32),
      in: RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 1)
    )
  }

  func disclosureSection<Content: View>(
    title: String,
    isExpanded: Binding<Bool>,
    @ViewBuilder content: () -> Content
  ) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Button {
        withAnimation(.easeOut(duration: 0.14)) { isExpanded.wrappedValue.toggle() }
      } label: {
        HStack(spacing: 6) {
          ForgeIcon(isExpanded.wrappedValue ? .chevronDown : .chevronRight, size: 12)
            .foregroundStyle(theme.ink.tertiary.color)
          Text(title)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer(minLength: 0)
        }
      }
      .buttonStyle(.plain)

      if isExpanded.wrappedValue {
        content()
          .padding(.leading, 18)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
    .background(
      theme.surfaces.controlSecondary.color.opacity(0.22),
      in: RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
    )
  }

  func executeAction(_ kind: TaskActionKind) {
    switch kind {
    case .startExecution, .retryExecution, .resumeExecution, .requestChanges:
      onContinueInChat()
    case .editGoal:
      onEditGoal()
    case .viewProgress, .viewFailureReason, .viewDiagnostics, .reviewDeliverables, .viewContext:
      onOpenActivity()
    case .pauseExecution:
      onPauseOrResume()
    case .handleDecision:
      (onHandleDecision ?? onContinueInChat)()
    case .reopenTask:
      onReopen()
    case .verifyStatus:
      onRefresh()
    }
  }
}
