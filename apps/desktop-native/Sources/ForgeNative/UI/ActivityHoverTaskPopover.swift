import SwiftUI

/// Compact floating task list shown on hovering the global top-right Activity icon.
struct ActivityHoverTaskPopover: View {
  let items: [DetaillessActivityItem]
  var isBusy: Bool = false
  var liveActivityTitle: String? = nil
  let onSelectItem: (DetaillessActivityItem) -> Void
  let onOpenPanel: () -> Void
  @State private var showAllItems = false
  @Environment(\.forgeTheme) private var theme

  private var shouldShowLiveActivityRow: Bool {
    guard isBusy else { return false }
    let trimmedTitle = liveActivityTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if !trimmedTitle.isEmpty {
      let hasMatchingRunning = items.contains { item in
        ActivityPanelJumpResolver.matchesFilter(item, filter: .running)
          && item.title.localizedCaseInsensitiveCompare(trimmedTitle) == .orderedSame
      }
      return !hasMatchingRunning
    }
    return !items.contains(where: \.actuallyRunning)
  }

  private var activeCount: Int {
    items.count + (shouldShowLiveActivityRow ? 1 : 0)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 6) {
        Text(L10n.t("activity.executingTitle"))
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        if activeCount > 0 {
          Text("\(activeCount)")
            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        Button(L10n.t("activityCorner.allPanels")) {
          onOpenPanel()
        }
        .buttonStyle(.forgeGhost)
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 9)

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      if !shouldShowLiveActivityRow && items.isEmpty {
        ForgeCard(style: .inset, horizontalPadding: 10, verticalPadding: 9) {
          HStack(spacing: 7) {
            ForgeIcon(.checkCircle, size: 11.5)
              .foregroundStyle(theme.ink.tertiary.color)
            Text(L10n.t("activity.emptyRunning"))
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
          }
        }
        .padding(10)
      } else {
        ForgeScrollView {
          LazyVStack(alignment: .leading, spacing: 2) {
            if shouldShowLiveActivityRow {
              Button {
                onOpenPanel()
              } label: {
                HStack(alignment: .center, spacing: 8) {
                  ProgressView().controlSize(.mini)
                  Text(liveActivityTitle ?? L10n.t("activity.currentChatRunning"))
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  Spacer(minLength: 4)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .forgeHoverFill(cornerRadius: 7)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
            let visibleItems = showAllItems ? items : Array(items.prefix(12))
            ForEach(visibleItems) { item in
              Button {
                onSelectItem(item)
              } label: {
                HStack(alignment: .top, spacing: 8) {
                  ForgeStatusDot(status: item.status, size: 6)
                    .padding(.top, 5)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    Text(item.blocker ?? item.stageSummary)
                      .font(.system(size: 11))
                      .foregroundStyle(
                        item.blocker != nil
                          ? theme.semantic.decision.color : theme.ink.secondary.color
                      )
                      .lineLimit(1)
                  }
                  Spacer(minLength: 4)
                  Text(item.dimensions.primaryStatusLabel)
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .forgeHoverFill(cornerRadius: 7)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
            if items.count > 12 {
              Button {
                showAllItems.toggle()
              } label: {
                HStack(spacing: 4) {
                  Text(
                    showAllItems
                      ? L10n.t("activityCorner.showLess")
                      : L10n.t("activityCorner.showAll", "\(items.count)")
                  )
                  .font(.system(size: 11, weight: .medium))
                  ForgeIcon(showAllItems ? .chevronUp : .chevronDown, size: 9.5)
                  Spacer(minLength: 4)
                }
                .foregroundStyle(theme.semantic.accent.color)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .forgeHoverFill(cornerRadius: 7)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
          }
          .padding(6)
        }
        .frame(maxHeight: 300)
      }
    }
    .frame(width: 292)
    .background(
      theme.surfaces.card.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
    .shadow(
      color: Color.black.opacity(theme.isDark ? 0.28 : 0.08),
      radius: 16,
      x: 0,
      y: 6
    )
  }
}
