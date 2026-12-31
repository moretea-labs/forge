import ForgeExtensionHost
import Foundation
import SwiftUI

private struct ForgePreviewContentHeightKey: PreferenceKey {
  static var defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
    value = max(value, nextValue())
  }
}

/// Pure component-adapted preview stage:
/// - Renders the declarative component card directly without outer card-wrapping-card nesting.
/// - Places Other Info above and floating action controls below-right.
struct ForgeInstalledComponentPreview: View {
  let entry: ForgeExtensionRegistryEntry
  let manifest: ForgeComponentManifest?
  var onAskBotRepair: ((String) -> Void)? = nil
  var onRollback: ((Int) async -> Void)? = nil
  var onPinAsMicroApp: (() async -> String?)? = nil
  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme
  @State private var measuredComponentHeight: CGFloat = 0
  @State private var closeHovering = false
  @State private var rollingBack = false
  @State private var pinning = false
  @State private var pinError: String?

  private var stageHeight: CGFloat {
    let fallback: CGFloat = 280
    let target = measuredComponentHeight > 0 ? measuredComponentHeight : fallback
    return min(max(target, 120), 660)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      // Top: Other Info (outside the content card)
      HStack(spacing: 8) {
        Text(entry.title)
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)

        ForgeMetaBadge(
          text: L10n.t("componentPreview.versionSyntheticPreview", "\(entry.activeVersion)"),
          tone: .neutral
        )
        .help(L10n.t("componentPreview.syntheticSafetyNotice"))

        Spacer()

        Button {
          dismiss()
        } label: {
          ForgeIcon(systemName: "xmark", size: 11.5)
            .foregroundStyle(closeHovering ? theme.ink.primary.color : theme.ink.secondary.color)
            .frame(width: 28, height: 28)
            .background(
              closeHovering ? theme.surfaces.controlHover.color : theme.surfaces.card.color,
              in: Circle()
            )
            .overlay(
              Circle()
                .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.75)
            )
        }
        .buttonStyle(.plain)
        .onHover { closeHovering = $0 }
        .keyboardShortcut(.cancelAction)
        .help(L10n.t("botComponentSuggestion.closePreview"))
        .accessibilityLabel(L10n.t("componentPreview.closePreview"))
      }

      // Middle: Direct component card (no outer elevated card wrapping it)
      ForgeScrollView {
        previewContent
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(
            GeometryReader { geo in
              Color.clear.preference(key: ForgePreviewContentHeightKey.self, value: geo.size.height)
            }
          )
      }
      .frame(height: stageHeight)
      .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
      .onPreferenceChange(ForgePreviewContentHeightKey.self) { height in
        if height > 0 && abs(height - measuredComponentHeight) > 1 {
          measuredComponentHeight = height
        }
      }

      // Bottom-right: External floating buttons
      HStack(spacing: 8) {
        if let pinError, !pinError.isEmpty {
          Text(pinError)
            .font(.system(size: 11))
            .foregroundStyle(theme.semantic.decision.color)
            .lineLimit(1)
        }
        Spacer()
        if let onPinAsMicroApp {
          Button(
            pinning
              ? L10n.t("componentPreview.pinningAsApp")
              : L10n.t("componentPreview.pinAsApp")
          ) {
            triggerPinAsMicroApp(onPinAsMicroApp)
          }
          .buttonStyle(.forgePrimary)
          .disabled(pinning || rollingBack)
        }
        if entry.activeVersion > 1, let onRollback {
          Button(
            rollingBack
              ? L10n.t("extensionDetail.rollingBack")
              : L10n.t("componentPreview.rollbackToVersion", "\(entry.activeVersion - 1)")
          ) {
            triggerRollback(onRollback, targetVersion: entry.activeVersion - 1)
          }
          .buttonStyle(.forgeGhost)
          .disabled(rollingBack)
        }
        if let onAskBotRepair {
          Button(L10n.t("componentPreview.aiIterate")) {
            dismiss()
            onAskBotRepair(
              L10n.t(
                "componentPreview.promptImproveLayout", "\(entry.id)", "\(entry.title)",
                "\(entry.activeVersion)"))
          }
          .buttonStyle(.forgeSecondary)
        }
        Button(L10n.t("componentPreview.closePreview")) { dismiss() }
          .buttonStyle(.forgeSecondary)
      }
    }
    .padding(18)
    .frame(width: 560)
    .background(theme.surfaces.warmCanvas.color)
  }

  @ViewBuilder
  private var previewContent: some View {
    if let manifest {
      if manifest.version != entry.activeVersion {
        ForgeInlineEmptyNotice(L10n.t("componentPreview.versionMismatchRetry")) {
          repairButton(
            reason: L10n.t(
              "componentPreview.catalogTemplateMismatch", "\(entry.activeVersion)",
              "\(manifest.version)"))
        }
      } else if manifest.renderer != .declarativeJSON {
        ForgeInlineEmptyNotice(L10n.t("componentPreview.unsupportedRenderer"))
      } else if let payload = Self.syntheticPayload(for: manifest) {
        ForgeComponentHostBlockView(
          payload: payload,
          manifest: previewManifest(manifest),
          showHeader: false
        )
        .fixedSize(horizontal: false, vertical: true)
        .allowsHitTesting(false)
      } else {
        ForgeInlineEmptyNotice(L10n.t("componentPreview.cannotPreviewTemplate")) {
          repairButton(reason: L10n.t("componentPreview.declarativeValidationFailed"))
        }
      }
    } else {
      ForgeInlineEmptyNotice(L10n.t("componentPreview.definitionNotFound"))
    }
  }

  private func triggerPinAsMicroApp(_ action: @escaping () async -> String?) {
    pinning = true
    pinError = nil
    Task {
      let err = await action()
      pinning = false
      if let err, !err.isEmpty {
        pinError = err
      } else {
        dismiss()
      }
    }
  }

  private func triggerRollback(_ action: @escaping (Int) async -> Void, targetVersion: Int) {
    rollingBack = true
    Task {
      await action(targetVersion)
      rollingBack = false
      dismiss()
    }
  }

  @ViewBuilder
  private func repairButton(reason: String) -> some View {
    if let onAskBotRepair {
      Button(L10n.t("extension.component.askBotToFix")) {
        dismiss()
        onAskBotRepair(
          L10n.t(
            "componentPreview.promptFixPreview", "\(entry.id)", "\(entry.title)",
            "\(entry.activeVersion)", "\(reason)"))
      }
      .buttonStyle(.forgePrimary)
    }
  }

  private func previewManifest(_ manifest: ForgeComponentManifest) -> ForgeComponentManifest {
    var copy = manifest
    copy.enabled = true
    return copy
  }

  private static let placeholderRegex = try? NSRegularExpression(
    pattern: #"\{\{([A-Za-z_][A-Za-z0-9_.-]{0,63})\}\}"#
  )

  static func syntheticPayload(for manifest: ForgeComponentManifest) -> ForgeComponentPayload? {
    guard manifest.renderer == .declarativeJSON,
      manifest.template.utf8.count <= 65_536,
      let regex = placeholderRegex
    else { return nil }
    let text = manifest.template as NSString
    let keys = regex.matches(
      in: manifest.template, range: NSRange(location: 0, length: text.length))
    guard keys.count <= 128 else { return nil }
    let examples = keys.reduce(into: [String: Any]()) { values, match in
      let rawKey = text.substring(with: match.range(at: 1))
      values[rawKey] = mockValue(forKey: rawKey, title: manifest.title)
    }
    guard let data = try? JSONSerialization.data(withJSONObject: examples, options: [.sortedKeys]),
      let sample = String(data: data, encoding: .utf8),
      ForgeSDUIDocument.parse(payloadJSON: sample, manifestTemplate: manifest.template) != nil
    else { return nil }
    return ForgeComponentPayload(componentId: manifest.id, payloadJSON: sample)
  }

  private static func mockValue(forKey key: String, title: String) -> Any {
    let lower = key.lowercased()
    if lower.contains("title") || lower == "name" || lower == "heading" {
      return title
    }
    if lower.contains("subtitle") || lower.contains("summary") || lower.contains("desc") {
      return L10n.t("componentPreview.sampleDateChecked")
    }
    if lower.contains("date") || lower.contains("time") || lower.contains("week")
      || lower.contains("period")
    {
      if lower.contains("start") || lower.contains("from") { return "2026-12-09" }
      if lower.contains("end") || lower.contains("to") { return "2026-12-15" }
      return "2026-12-15"
    }
    if lower.contains("currency") || lower.contains("unit") {
      return "CNY"
    }
    if lower.contains("amount") || lower.contains("price") || lower.contains("cost")
      || lower.contains("fee") || lower.contains("monthly") || lower.contains("saving")
      || lower.contains("total")
    {
      if lower.contains("sav") { return "68" }
      if lower.contains("after") { return "128" }
      return "196"
    }
    if lower.contains("status") || lower.contains("state") || lower.contains("badge") {
      return L10n.t("componentPreview.statusInProgress")
    }
    if lower.contains("task") || lower.contains("code") || lower == "id" {
      return "REL-248"
    }
    if lower.contains("rows") {
      return [
        [L10n.t("componentPreview.sampleBuildCheck"), L10n.t("task.status.completed")],
        [
          L10n.t("componentPreview.sampleRegressionCheck"),
          L10n.t("componentPreview.statusInProgress"),
        ],
      ]
    }
    if lower.contains("items") || lower.contains("checklist") || lower.contains("list") {
      return [
        [
          "label": L10n.t("componentPreview.sampleSmokeTest"),
          "status": L10n.t("componentPreview.statusPassed"),
        ],
        [
          "label": L10n.t("componentPreview.sampleReleaseNotesCheck"),
          "status": L10n.t("enum.requirementBoardColumn.attention"),
        ],
      ]
    }
    if lower.contains("advice") || lower.contains("action") || lower.contains("decision")
      || lower.contains("recommend")
    {
      return L10n.t("componentPreview.sampleRenewalTip")
    }
    return L10n.t("componentPreview.sampleData")
  }
}
