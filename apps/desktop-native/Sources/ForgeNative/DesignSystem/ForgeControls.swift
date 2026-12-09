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

/// Strictly flat button style (no macOS 3D bezel, no gradient highlight, no drop shadow).
struct ForgeFlatButtonStyle: ButtonStyle {
  let variant: ForgeButtonVariant
  var size: ForgeControlSize = .sm
  @Environment(\.forgeTheme) private var theme
  @Environment(\.isEnabled) private var isEnabled
  @State private var hovering = false

  func makeBody(configuration: Configuration) -> some View {
    let radius = theme.radii.control
    let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
    configuration.label
      .font(.system(size: size.fontSize, weight: .medium))
      .foregroundStyle(foregroundColor)
      .padding(.horizontal, size.horizontalPadding)
      .frame(height: size.height)
      .background(backgroundColor(pressed: configuration.isPressed), in: shape)
      .overlay {
        if let stroke = borderColor {
          shape.strokeBorder(stroke, lineWidth: 0.75)
        }
      }
      .opacity(isEnabled ? (configuration.isPressed ? 0.86 : 1.0) : 0.45)
      .contentShape(shape)
      .onHover { hovering = $0 }
  }

  private var foregroundColor: Color {
    switch variant {
    case .primary:
      return theme.ink.onAccent.color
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
      let base = theme.semantic.accent.color
      if pressed { return base.opacity(0.84) }
      return hovering ? base.opacity(0.92) : base
    case .secondary:
      if pressed { return theme.surfaces.controlHover.color }
      return hovering ? theme.surfaces.controlHover.color : theme.surfaces.controlSecondary.color
    case .ghost:
      return hovering ? theme.surfaces.controlSecondary.color : .clear
    case .destructive:
      return hovering ? theme.semantic.failed.color.opacity(0.16) : theme.semantic.failed.color.opacity(0.10)
    }
  }

  private var borderColor: Color? {
    switch variant {
    case .primary, .ghost:
      return nil
    case .secondary:
      return theme.strokes.hairline.color
    case .destructive:
      return theme.semantic.failed.color.opacity(0.28)
    }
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

/// Strictly flat segmented control replacing macOS native beveled segmented pickers.
struct ForgeSegmentedControl<Option: Hashable>: View {
  let options: [Option]
  @Binding var selection: Option
  let titleForOption: (Option) -> String
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Namespace private var indicatorNamespace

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
        Button {
          if reduceMotion {
            selection = option
          } else {
            withAnimation(.easeOut(duration: 0.16)) {
              selection = option
            }
          }
        } label: {
          Text(titleForOption(option))
            .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium))
            .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
            .padding(.horizontal, 10)
            .frame(height: 24)
            .background {
              if isSelected {
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                  .fill(theme.surfaces.card.color)
                  .overlay {
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                      .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.75)
                  }
                  .matchedGeometryEffect(id: "forge.segmented.pill", in: indicatorNamespace)
              }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
    }
    .padding(2)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
    .overlay {
      RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.75)
    }
  }
}

/// Flat 28x28 icon button with quiet hover fill and zero bezel.
struct ForgeFlatIconButton: View {
  let systemName: String
  let helpText: String
  var isLoading: Bool = false
  var disabled: Bool = false
  let action: () -> Void
  @Environment(\.forgeTheme) private var theme
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      Group {
        if isLoading {
          ProgressView().controlSize(.small)
        } else {
          Image(systemName: systemName)
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(hovering ? theme.ink.primary.color : theme.ink.secondary.color)
        }
      }
      .frame(width: 28, height: 28)
      .background(
        hovering ? theme.surfaces.controlSecondary.color : .clear,
        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(disabled || isLoading)
    .help(helpText)
    .accessibilityLabel(helpText)
    .onHover { hovering = $0 }
  }
}

/// Reusable empty state card for flat, zero-chrome pages.
struct ForgeEmptyStateCard: View {
  let icon: String
  let title: String
  let message: String
  var tint: Color? = nil
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    ForgeSurfaceCard {
      HStack(spacing: 12) {
        Image(systemName: icon)
          .font(.system(size: 16, weight: .medium))
          .foregroundStyle(tint ?? theme.semantic.accent.color)
          .frame(width: 32, height: 32)
          .background((tint ?? theme.semantic.accent.color).opacity(0.12), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        VStack(alignment: .leading, spacing: 3) {
          Text(title)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text(message)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
  }
}
