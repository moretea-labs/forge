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
  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme
  @State private var measuredComponentHeight: CGFloat = 0
  @State private var closeHovering = false
  @State private var rollingBack = false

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
          text: "v\(entry.activeVersion) · 合成预览",
          tone: .neutral
        )
        .help("预览仅使用合成数据，组件操作不会执行，也不会改变安装状态")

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
        .help("关闭预览 (Esc)")
        .accessibilityLabel("关闭预览")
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
        Spacer()
        if entry.activeVersion > 1, let onRollback {
          Button(rollingBack ? "回退中…" : "回退至 v\(entry.activeVersion - 1)") {
            rollingBack = true
            Task {
              await onRollback(entry.activeVersion - 1)
              rollingBack = false
              dismiss()
            }
          }
          .buttonStyle(.forgeGhost)
          .disabled(rollingBack)
        }
        if let onAskBotRepair {
          Button("AI 迭代优化") {
            dismiss()
            onAskBotRepair(
              "请优化已安装组件 `\(entry.id)`（\(entry.title) v\(entry.activeVersion)）的视觉层级与布局，并保持现有字段兼容。")
          }
          .buttonStyle(.forgeSecondary)
        }
        Button("关闭预览") { dismiss() }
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
        ForgeInlineEmptyNotice("当前目录与组件版本不一致，请刷新后重试。") {
          repairButton(reason: "目录版本 v\(entry.activeVersion) 与模板版本 v\(manifest.version) 不一致")
        }
      } else if manifest.renderer != .declarativeJSON {
        ForgeInlineEmptyNotice("此渲染类型暂不支持安全预览。")
      } else if let payload = Self.syntheticPayload(for: manifest) {
        ForgeComponentHostBlockView(
          payload: payload,
          manifest: previewManifest(manifest),
          showHeader: false
        )
        .fixedSize(horizontal: false, vertical: true)
        .allowsHitTesting(false)
      } else {
        ForgeInlineEmptyNotice("这个模板无法用合成数据预览。") {
          repairButton(reason: "声明式模板无法通过合成数据校验与渲染")
        }
      }
    } else {
      ForgeInlineEmptyNotice("未读到已安装组件的定义，请刷新扩展目录。")
    }
  }

  @ViewBuilder
  private func repairButton(reason: String) -> some View {
    if let onAskBotRepair {
      Button("让 Bot 修复") {
        dismiss()
        onAskBotRepair(
          "组件 `\(entry.id)`（\(entry.title) v\(entry.activeVersion)）预览异常（\(reason)），请检查并修复模板后保存新版本。")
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
      return "12/09 – 12/15 · 已核对 4 项"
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
      return "进行中"
    }
    if lower.contains("task") || lower.contains("code") || lower == "id" {
      return "REL-248"
    }
    if lower.contains("rows") {
      return [
        ["核对版本与构建产物", "已完成"],
        ["验证核心回归用例", "进行中"],
      ]
    }
    if lower.contains("items") || lower.contains("checklist") || lower.contains("list") {
      return [
        ["label": "核心流程冒烟测试", "status": "已通过"],
        ["label": "发布说明与版本号核对", "status": "待确认"],
      ]
    }
    if lower.contains("advice") || lower.contains("action") || lower.contains("decision")
      || lower.contains("recommend")
    {
      return "建议先核对到期日与自动续费状态"
    }
    return "示例数据"
  }
}
