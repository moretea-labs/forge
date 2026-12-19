import SwiftUI

/// Collapsible, evidence-traceable live memory overview rendered above the
/// spatial Memory Canvas. Minimal surface adhering to Forge's borderless aesthetic.
struct MemoryOverviewCard: View {
  let overview: MemoryOverviewSnapshotDetail?
  let loading: Bool
  @Binding var expanded: Bool
  let onRefresh: () -> Void
  let onSelectSourceMemory: (String) -> Void

  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Button {
          withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
            expanded.toggle()
          }
        } label: {
          HStack(spacing: 8) {
            ForgeIcon(
              systemName: expanded ? "chevron.down" : "chevron.right",
              size: 10
            )
            .foregroundStyle(theme.ink.tertiary.color)

            Text(L10n.t("knowledgeWorkspace.overviewTitle"))
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)

            if let overview {
              Text(overview.summary)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
                .lineLimit(1)
              if overview.consolidatedCount > 0 {
                ForgeMetaBadge(
                  text: L10n.t("knowledgeWorkspace.overviewConsolidated", "\(overview.consolidatedCount)"),
                  tone: .neutral
                )
              }
            } else if loading {
              ProgressView().controlSize(.mini)
            } else if !expanded {
              Text(L10n.t("knowledgeWorkspace.overviewEmpty"))
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            Spacer()
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        if expanded {
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: L10n.t("knowledgeWorkspace.overviewRefresh"),
            isLoading: loading
          ) {
            onRefresh()
          }
        }
      }
      .padding(.horizontal, 24)
      .padding(.vertical, 9)

      if expanded {
        if let overview, !overview.themes.isEmpty {
          VStack(alignment: .leading, spacing: 8) {
            LazyVGrid(
              columns: [GridItem(.adaptive(minimum: 220), spacing: 8, alignment: .top)],
              alignment: .leading,
              spacing: 8
            ) {
              ForEach(overview.themes) { themeItem in
                Button {
                  if let firstId = themeItem.sourceMemoryIds.first {
                    onSelectSourceMemory(firstId)
                  }
                } label: {
                  VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                      Text(themeItem.title)
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(theme.ink.primary.color)
                        .lineLimit(1)
                      Spacer()
                      Text("\(themeItem.sourceMemoryIds.count)")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                    Text(themeItem.summary)
                      .font(.system(size: 11))
                      .foregroundStyle(theme.ink.secondary.color)
                      .lineLimit(2)
                      .multilineTextAlignment(.leading)
                  }
                  .padding(.horizontal, 11)
                  .padding(.vertical, 8)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .background(
                    theme.surfaces.canvasRecessed.color,
                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                  )
                }
                .buttonStyle(.plain)
              }
            }

            if !overview.attentionNotes.isEmpty {
              VStack(alignment: .leading, spacing: 3) {
                ForEach(overview.attentionNotes, id: \.self) { note in
                  HStack(spacing: 6) {
                    ForgeIcon(systemName: "info.circle", size: 10)
                      .foregroundStyle(theme.ink.tertiary.color)
                    Text(note)
                      .font(.system(size: 11))
                      .foregroundStyle(theme.ink.secondary.color)
                  }
                }
              }
            }
          }
          .padding(.horizontal, 24)
          .padding(.bottom, 10)
        } else if !loading {
          Text(L10n.t("knowledgeWorkspace.overviewNoThemes"))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(.horizontal, 24)
            .padding(.bottom, 10)
        }
      }

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.6))
        .frame(height: 0.5)
    }
  }
}
