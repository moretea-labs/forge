import SwiftUI

enum ForgeButtonVariant {
  case primary
  case secondary
  case ghost
  case destructive
}

enum ForgeControlSize {
  case sm
  case md

  var height: CGFloat {
    switch self {
    case .sm: return 28
    case .md: return 32
    }
  }

  var horizontalPadding: CGFloat {
    switch self {
    case .sm: return 10
    case .md: return 14
    }
  }

  var fontSize: CGFloat {
    switch self {
    case .sm: return 11.5
    case .md: return 12.5
    }
  }
}

/// Strictly flat borderless capsule button style matching Bot mode's calm, raised-free aesthetic.
struct ForgeFlatButtonStyle: ButtonStyle {
  let variant: ForgeButtonVariant
  var size: ForgeControlSize = .sm
  @Environment(\.forgeTheme) private var theme
  @Environment(\.isEnabled) private var isEnabled
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var hovering = false

  func makeBody(configuration: Configuration) -> some View {
    let shape = Capsule()
    configuration.label
      .font(.system(size: size.fontSize, weight: .medium))
      .lineLimit(1)
      .fixedSize(horizontal: true, vertical: false)
      .foregroundStyle(foregroundColor)
      .padding(.horizontal, size.horizontalPadding + 4)
      .frame(height: size.height)
      .background(backgroundColor(pressed: configuration.isPressed), in: shape)
      .opacity(isEnabled ? (configuration.isPressed ? 0.84 : 1.0) : 0.42)
      .contentShape(shape)
      .onHover { hovering = $0 }
      .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: hovering)
  }

  private var foregroundColor: Color {
    switch variant {
    case .primary:
      return theme.semantic.primaryButtonForeground.color
    case .secondary:
      return theme.ink.primary.color
    case .ghost:
      return hovering ? theme.ink.primary.color : theme.ink.secondary.color
    case .destructive:
      return theme.semantic.failed.color
    }
  }

  private func backgroundColor(pressed: Bool) -> Color {
    switch variant {
    case .primary:
      let base = theme.semantic.primaryButtonBackground.color
      if pressed { return base.opacity(0.80) }
      return hovering ? base.opacity(0.88) : base
    case .secondary:
      if pressed { return theme.surfaces.controlHover.color }
      return hovering ? theme.surfaces.controlHover.color : theme.surfaces.controlSecondary.color
    case .ghost:
      return hovering ? theme.surfaces.controlSecondary.color : .clear
    case .destructive:
      return hovering
        ? theme.semantic.failed.color.opacity(0.16) : theme.semantic.failed.color.opacity(0.10)
    }
  }

  private var borderColor: Color? {
    nil
  }
}

extension ButtonStyle where Self == ForgeFlatButtonStyle {
  static var forgePrimary: ForgeFlatButtonStyle { ForgeFlatButtonStyle(variant: .primary) }
  static var forgeSecondary: ForgeFlatButtonStyle { ForgeFlatButtonStyle(variant: .secondary) }
  static var forgeGhost: ForgeFlatButtonStyle { ForgeFlatButtonStyle(variant: .ghost) }
  static var forgeDestructive: ForgeFlatButtonStyle { ForgeFlatButtonStyle(variant: .destructive) }

  static func forgePrimary(size: ForgeControlSize) -> ForgeFlatButtonStyle {
    ForgeFlatButtonStyle(variant: .primary, size: size)
  }

  static func forgeSecondary(size: ForgeControlSize) -> ForgeFlatButtonStyle {
    ForgeFlatButtonStyle(variant: .secondary, size: size)
  }
}

/// Flat segmented control: soft light-grey outer wrapper with distinct flat selected fill,
/// zero borders, zero wireframes, zero drop shadows.
struct ForgeSegmentedControl<Option: Hashable>: View {
  let options: [Option]
  @Binding var selection: Option
  let titleForOption: (Option) -> String
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Namespace private var indicatorNamespace
  @State private var hoveredOption: Option?

  init(
    options: [Option],
    selection: Binding<Option>,
    title: @escaping (Option) -> String
  ) {
    self.options = options
    self._selection = selection
    self.titleForOption = title
  }

  var body: some View {
    HStack(spacing: 2) {
      ForEach(options, id: \.self) { option in
        let isSelected = option == selection
        let isHovered = hoveredOption == option
        Button {
          if reduceMotion {
            selection = option
          } else {
            withAnimation(ForgeTheme.interactiveSpring) {
              selection = option
            }
          }
        } label: {
          Text(titleForOption(option))
            .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium))
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .foregroundStyle(
              isSelected || isHovered ? theme.ink.primary.color : theme.ink.secondary.color
            )
            .padding(.horizontal, 12)
            .frame(height: 24)
            .background {
              if isSelected {
                Capsule()
                  .fill(theme.surfaces.cardElevated.color)
                  .matchedGeometryEffect(id: "forge.segmented.pill", in: indicatorNamespace)
              }
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .onHover { inside in
          hoveredOption = inside ? option : (hoveredOption == option ? nil : hoveredOption)
        }
      }
    }
    .padding(3)
    .background(
      theme.surfaces.controlSecondary.color.opacity(0.85),
      in: Capsule()
    )
  }
}

/// Flat tab switcher wrapped in a soft light-grey container with a distinct flat selected fill,
/// zero underline, zero borders, zero shadows.
struct ForgeInlineTabBar<Option: Hashable>: View {
  let options: [Option]
  @Binding var selection: Option
  let titleForOption: (Option) -> String
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Namespace private var tabNamespace
  @State private var hoveredOption: Option?

  init(
    options: [Option],
    selection: Binding<Option>,
    title: @escaping (Option) -> String
  ) {
    self.options = options
    self._selection = selection
    self.titleForOption = title
  }

  var body: some View {
    HStack(spacing: 2) {
      ForEach(options, id: \.self) { option in
        let isSelected = option == selection
        let isHovered = hoveredOption == option
        Button {
          if reduceMotion {
            selection = option
          } else {
            withAnimation(ForgeTheme.interactiveSpring) {
              selection = option
            }
          }
        } label: {
          Text(titleForOption(option))
            .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium))
            .foregroundStyle(
              isSelected || isHovered ? theme.ink.primary.color : theme.ink.secondary.color
            )
            .lineLimit(1)
            .padding(.horizontal, 12)
            .frame(height: 24)
            .background {
              if isSelected {
                Capsule()
                  .fill(theme.surfaces.cardElevated.color)
                  .matchedGeometryEffect(id: "forge.inlineTab.pill", in: tabNamespace)
              }
            }
            .fixedSize(horizontal: true, vertical: false)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("forge.tab.\(titleForOption(option))")
        .onHover { inside in
          hoveredOption = inside ? option : (hoveredOption == option ? nil : hoveredOption)
        }
      }
    }
    .padding(3)
    .background(
      theme.surfaces.controlSecondary.color.opacity(0.85),
      in: Capsule()
    )
  }
}

/// Flat 28x28 icon button with quiet hover fill and zero bezel.
struct ForgeFlatIconButton: View {
  private let systemName: String?
  private let lucideIcon: ForgeLucideIcon?
  let helpText: String
  var isLoading: Bool = false
  var disabled: Bool = false
  let action: () -> Void
  @Environment(\.forgeTheme) private var theme
  @State private var hovering = false

  init(
    systemName: String,
    helpText: String,
    isLoading: Bool = false,
    disabled: Bool = false,
    action: @escaping () -> Void
  ) {
    self.systemName = systemName
    self.lucideIcon = nil
    self.helpText = helpText
    self.isLoading = isLoading
    self.disabled = disabled
    self.action = action
  }

  init(
    icon: ForgeLucideIcon,
    helpText: String,
    isLoading: Bool = false,
    disabled: Bool = false,
    action: @escaping () -> Void
  ) {
    self.systemName = nil
    self.lucideIcon = icon
    self.helpText = helpText
    self.isLoading = isLoading
    self.disabled = disabled
    self.action = action
  }

  var body: some View {
    Button(action: action) {
      Group {
        if isLoading {
          ProgressView().controlSize(.small)
        } else if let lucideIcon {
          ForgeIcon(lucideIcon, size: ForgeRhythm.toolbarIconSize)
            .foregroundStyle(hovering ? theme.ink.primary.color : theme.ink.secondary.color)
        } else {
          ForgeIcon(systemName: systemName ?? "circle", size: ForgeRhythm.toolbarIconSize)
            .foregroundStyle(hovering ? theme.ink.primary.color : theme.ink.secondary.color)
        }
      }
      .frame(width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget)
      .background(
        hovering ? theme.surfaces.controlSecondary.color : .clear,
        in: Circle()
      )
      .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .disabled(disabled || isLoading)
    .help(helpText)
    .accessibilityLabel(helpText)
    .onHover { hovering = $0 }
  }
}

/// Canonical flat 28pt search field (zero AppKit bezel, quiet 0.75pt hairline).
struct ForgeSearchField: View {
  let placeholder: String
  @Binding var text: String
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    HStack(alignment: .center, spacing: 7) {
      ForgeIcon(.search, size: ForgeRhythm.compactIconSize)
        .foregroundStyle(theme.ink.tertiary.color)
      TextField(placeholder, text: $text)
        .textFieldStyle(.plain)
        .font(.system(size: ForgeRhythm.compactTextSize))
        .foregroundStyle(theme.ink.primary.color)
      if !text.isEmpty {
        Button {
          text = ""
        } label: {
          ForgeIcon(.x, size: 12)
            .foregroundStyle(theme.ink.tertiary.color)
            .frame(width: 18, height: 18)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(L10n.t("common.clearSearch"))
      }
    }
    .padding(.horizontal, 11)
    .frame(height: 30)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: Capsule()
    )
  }
}

/// Strictly flat hover-only menu trigger (no bezel, no persistent fill, no blue popup link).
/// Enforces DESIGN_SYSTEM.md: "Dropdown triggers are flat: no bezel, persistent fill, raised popup button."
struct ForgeFlatMenuTrigger<MenuContent: View>: View {
  let systemName: String?
  let helpText: String
  var title: String? = nil
  @ViewBuilder let menuContent: MenuContent
  @Environment(\.forgeTheme) private var theme
  @State private var hovering = false

  init(
    systemName: String? = "ellipsis",
    helpText: String,
    title: String? = nil,
    @ViewBuilder menuContent: () -> MenuContent
  ) {
    self.systemName = systemName
    self.helpText = helpText
    self.title = title
    self.menuContent = menuContent()
  }

  var body: some View {
    Menu {
      menuContent
    } label: {
      HStack(alignment: .center, spacing: 4) {
        if let systemName {
          ForgeIcon(systemName: systemName, size: ForgeRhythm.toolbarIconSize)
        }
        if let title {
          Text(title)
            .font(.system(size: 12, weight: .medium))
          ForgeIcon(.chevronDown, size: ForgeRhythm.chevronSize)
        }
      }
      .foregroundStyle(hovering ? theme.ink.primary.color : theme.ink.secondary.color)
      .padding(.horizontal, title == nil ? 0 : 8)
      .frame(minWidth: 28, minHeight: 28)
      .frame(height: 28)
      .background(
        hovering ? theme.surfaces.controlSecondary.color : .clear,
        in: Capsule()
      )
      .contentShape(Capsule())
    }
    .menuStyle(.borderlessButton)
    .menuIndicator(.hidden)
    .tint(theme.ink.secondary.color)
    .fixedSize()
    .help(helpText)
    .accessibilityLabel(helpText)
    .onHover { hovering = $0 }
  }
}
