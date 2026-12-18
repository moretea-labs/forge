import SwiftUI

struct BotExpertisePreferencesSection: View {
  @Binding var preferences: [String: ForgeExpertise.Preference]
  let isDefaultBot: Bool
  let hasCustomInstructions: Bool
  let boundWorkspaceCount: Int

  @Environment(\.forgeTheme) private var theme

  private func binding(for method: ForgeExpertise) -> Binding<ForgeExpertise.Preference> {
    let baseline: ForgeExpertise.Preference = isDefaultBot ? .automatic : .manual
    return Binding(
      get: { preferences[method.rawValue] ?? baseline },
      set: { preferences[method.rawValue] = $0 }
    )
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text(L10n.t("botExpertise.sharedMethods"))
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        Spacer()
        ForgeMetaBadge(text: isDefaultBot ? L10n.t("botExpertise.defaultOnDemand") : L10n.t("botExpertise.onDemand"), tone: .neutral)
      }

      VStack(spacing: 8) {
        ForEach(ForgeExpertise.allCases) { method in
          HStack(spacing: 12) {
            Text(method.title)
              .font(.system(size: 12.5, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
            Spacer()
            ForgeSegmentedControl(
              options: ForgeExpertise.Preference.allCases,
              selection: binding(for: method),
              title: { $0.title }
            )
            .accessibilityIdentifier("bot.editor.expertise.\(method.rawValue)")
          }
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 10)
      .background(
        theme.surfaces.controlSecondary.color.opacity(0.35),
        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .strokeBorder(theme.strokes.hairline.color.opacity(0.6), lineWidth: 0.5)
      )

      Text(
        ForgeBotProfile.effectiveExpertiseSummary(
          preferences: preferences,
          isDefault: isDefaultBot,
          hasCustomInstructions: hasCustomInstructions,
          boundWorkspaceCount: boundWorkspaceCount
        )
      )
      .font(.system(size: 11))
      .foregroundStyle(theme.ink.tertiary.color)
      .fixedSize(horizontal: false, vertical: true)
      .accessibilityIdentifier("bot.editor.expertise.summary")
    }
  }
}
