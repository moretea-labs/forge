import ForgeExtensionHost
import Foundation
import SwiftUI

/// Converged aliases to the shared Content Rendering Subsystem (`ForgeExtensionHost`).
/// Zero duplicate Markdown/block parsers in `ForgeNative` (#649 / #751).
typealias AgentListItem = ForgeContentListItem
typealias AgentResponseChoice = ForgeContentChoice
typealias AgentMessageBlock = ForgeContentBlock
typealias AgentMessageBlockCache = ForgeContentBlockCache
typealias AgentInlineMarkdownCache = ForgeInlineMarkdownCache

extension ForgeContentStyle {
  static func from(_ theme: ForgeTheme, compact: Bool = false) -> ForgeContentStyle {
    ForgeContentStyle(
      primaryInk: theme.ink.primary.color,
      secondaryInk: theme.ink.secondary.color,
      tertiaryInk: theme.ink.tertiary.color,
      accent: theme.semantic.accent.color,
      positiveInk: theme.semantic.delivered.color,
      negativeInk: theme.semantic.failed.color,
      isDark: theme.isDark,
      recessedSurface: theme.surfaces.canvasRecessed.color,
      hairline: theme.strokes.hairline.color,
      bodyFontSize: compact ? 12 : 13,
      blockSpacing: compact ? 6 : 10,
      compact: compact
    )
  }
}
