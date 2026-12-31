import SwiftUI

/// General appearance, display language, primary accent color, default mascot gallery, and sidebar preferences (#649 C06).
struct SettingsGeneralSection: View {
  @EnvironmentObject private var appearanceStore: ForgeAppearanceStore
  @EnvironmentObject private var languageStore: ForgeLanguageStore
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 24) {
      HStack(spacing: 16) {
        VStack(alignment: .leading, spacing: 3) {
          Text(L10n.t("appearance.title"))
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text(L10n.t("appearance.subtitle"))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        ForgeSegmentedControl(
          options: ForgeAppearanceMode.allCases,
          selection: $appearanceStore.mode,
          title: { $0.title }
        )
      }

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.6))
        .frame(height: 0.5)

      HStack(spacing: 16) {
        VStack(alignment: .leading, spacing: 3) {
          Text(L10n.t("language.title"))
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text(L10n.t("language.subtitle"))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        ForgeSegmentedControl(
          options: ForgeAppLanguage.allCases,
          selection: $languageStore.language,
          title: { $0.title }
        )
        .accessibilityIdentifier("settings.general.languagePicker")
      }

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.6))
        .frame(height: 0.5)

      HStack(spacing: 16) {
        VStack(alignment: .leading, spacing: 3) {
          Text(L10n.t("appearance.primaryButtonColor"))
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text(L10n.t("appearance.primaryButtonColorSubtitle"))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        HStack(spacing: 8) {
          ForEach(ForgeButtonColorPreset.allCases.filter { $0 != .custom }) { preset in
            let isSelected = appearanceStore.buttonColorPreset == preset
            let spec = preset.swatchSpec(
              isDark: theme.isDark, customHex: appearanceStore.customButtonColorHex)
            Button {
              appearanceStore.buttonColorPreset = preset
            } label: {
              Circle()
                .fill(spec.color)
                .frame(width: 20, height: 20)
                .overlay(
                  Circle()
                    .strokeBorder(
                      isSelected ? theme.strokes.focusRing.color : theme.strokes.hairline.color,
                      lineWidth: isSelected ? 2 : 0.75
                    )
                    .padding(-3)
                )
                .overlay {
                  if isSelected {
                    ForgeIcon(.check, size: 10)
                      .foregroundStyle(
                        spec.relativeLuminance > 0.56
                          ? ForgeColorSpec(hex: 0x151821).color
                          : .white
                      )
                  }
                }
            }
            .buttonStyle(.plain)
            .help(preset.title)
            .accessibilityLabel(preset.title)
          }

          ColorPicker("", selection: $appearanceStore.customSwiftUIColor, supportsOpacity: false)
            .labelsHidden()
            .frame(width: 24, height: 22)
            .help(L10n.t("appearance.customPrimaryButtonColorHelp"))

          Button(L10n.t("common.example")) {}
            .buttonStyle(.forgePrimary)
            .allowsHitTesting(false)
        }
      }

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.6))
        .frame(height: 0.5)

      ForgeMascotPickerGallery()
      SettingsSidebarPreferencesRow()
    }
  }
}
