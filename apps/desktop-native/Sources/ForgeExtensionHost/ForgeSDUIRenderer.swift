import Foundation
import ForgeLocalization
import SwiftUI

public struct ForgeSDUIRenderView: View {
  public let document: ForgeSDUIDocument
  public var onAction: ((String, Any?) -> Void)?
  public var onInvoke: ((String, Any?) async throws -> Any?)?
  @State private var copiedFeedback: String?
  @State private var actionError: (message: String, spec: ForgeSDUIActionSpec)?
  @State private var refreshToken = 0

  public init(
    document: ForgeSDUIDocument,
    onAction: ((String, Any?) -> Void)? = nil,
    onInvoke: ((String, Any?) async throws -> Any?)? = nil
  ) {
    self.document = document
    self.onAction = onAction
    self.onInvoke = onInvoke
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if document.title != nil || document.subtitle != nil || document.badge != nil {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          VStack(alignment: .leading, spacing: 2) {
            if let title = document.title {
              Text(title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.primary)
            }
            if let subtitle = document.subtitle {
              Text(subtitle)
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)
            }
          }
          Spacer(minLength: 4)
          if let badge = document.badge {
            Text(badge)
              .font(.system(size: 10, weight: .medium))
              .lineLimit(1)
              .fixedSize(horizontal: true, vertical: false)
              .foregroundStyle(document.tone.foregroundColor)
              .padding(.horizontal, 7)
              .padding(.vertical, 2.5)
              .background(document.tone.tintBackground, in: Capsule())
          }
        }
      }

      ForEach(Array(document.nodes.enumerated()), id: \.offset) { _, node in
        renderNode(node)
      }

      if let copiedFeedback {
        Text(copiedFeedback)
          .font(.system(size: 10.5))
          .foregroundStyle(.green)
      }

      if let err = actionError {
        HStack(spacing: 8) {
          Image(systemName: "exclamationmark.triangle.fill")
            .font(.system(size: 10.5))
            .foregroundStyle(.orange)
          Text(err.message)
            .font(.system(size: 10.5))
            .foregroundStyle(.secondary)
            .lineLimit(2)
          Spacer(minLength: 4)
          Button(L10n.t("task.action.retry")) {
            let spec = err.spec
            actionError = nil
            triggerAction(spec)
          }
          .font(.system(size: 10.5, weight: .medium))
          .buttonStyle(.plain)
          .foregroundStyle(Color.accentColor)
          if let onAction {
            Button(L10n.t("extension.component.askBotToFix")) {
              let msg = err.message
              let actionLabel = err.spec.actionName ?? err.spec.label
              actionError = nil
              onAction("ask_bot", ["prompt": "Diagnose and fix SDUI action failure for \(actionLabel): \(msg)"])
            }
            .font(.system(size: 10.5, weight: .medium))
            .buttonStyle(.plain)
            .foregroundStyle(Color.accentColor)
          }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func renderNode(_ node: ForgeSDUINode) -> AnyView {
    switch node {
    case .divider:
      return AnyView(
        Rectangle()
          .fill(Color.primary.opacity(0.08))
          .frame(height: 0.5)
          .padding(.vertical, 2)
      )

    case .text(let text, let style, let tone):
      let font: Font = {
        switch style.lowercased() {
        case "title": return .system(size: 13, weight: .semibold)
        case "subtitle": return .system(size: 11.5, weight: .semibold)
        case "caption": return .system(size: 10.5)
        case "mono": return .system(size: 11.5, design: .monospaced)
        default: return .system(size: 12)
        }
      }()
      let color: Color =
        tone == .neutral
        ? (style.lowercased() == "caption" ? .secondary : .primary)
        : tone.foregroundColor
      return AnyView(
        Text(text)
          .font(font)
          .foregroundStyle(color)
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
      )

    case .kpiRow(let items):
      let cols = Array(
        repeating: GridItem(.flexible(minimum: 56), spacing: 6, alignment: .top),
        count: min(max(items.count, 1), 4)
      )
      return AnyView(
        LazyVGrid(columns: cols, spacing: 6) {
          ForEach(Array(items.enumerated()), id: \.offset) { _, item in
            VStack(alignment: .leading, spacing: 3) {
              Text(item.label)
                .font(.system(size: 10.5))
                .foregroundStyle(.secondary)
                .lineLimit(1)
              Text(item.value)
                .font(.system(size: 15, weight: .semibold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(.primary)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
              if let delta = item.delta {
                Text(delta)
                  .font(.system(size: 10, weight: .medium))
                  .monospacedDigit()
                  .foregroundStyle(item.tone.foregroundColor)
              }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8)
            .padding(.vertical, 8)
            .background(
              Color.primary.opacity(0.035),
              in: RoundedRectangle(cornerRadius: 8, style: .continuous)
            )
          }
        }
      )

    case .keyValue(let items):
      return AnyView(
        VStack(alignment: .leading, spacing: 0) {
          ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
            HStack(alignment: .firstTextBaseline, spacing: 10) {
              Text(item.label)
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)
                .frame(minWidth: 88, alignment: .leading)
              Spacer(minLength: 8)
              Text(item.value)
                .font(
                  item.monospace
                    ? .system(size: 11.5, design: .monospaced)
                    : .system(size: 11.5, weight: .medium)
                )
                .foregroundStyle(item.tone == .neutral ? .primary : item.tone.foregroundColor)
                .multilineTextAlignment(.trailing)
                .textSelection(.enabled)
            }
            .padding(.vertical, 5)
            if idx + 1 < items.count {
              Rectangle()
                .fill(Color.primary.opacity(0.06))
                .frame(height: 0.5)
            }
          }
        }
      )

    case .list(let items):
      return AnyView(
        VStack(alignment: .leading, spacing: 0) {
          ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
            let rowContent = HStack(alignment: .center, spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                Text(item.title)
                  .font(.system(size: 12, weight: .medium))
                  .foregroundStyle(.primary)
                  .frame(maxWidth: .infinity, alignment: .leading)
                if let subtitle = item.subtitle {
                  Text(subtitle)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
              }
              if let badge = item.badge {
                Text(badge)
                  .font(.system(size: 10.5, weight: .medium))
                  .foregroundStyle(item.tone.foregroundColor)
                  .padding(.horizontal, 7)
                  .padding(.vertical, 2)
                  .background(item.tone.tintBackground, in: Capsule())
              }
              if item.action != nil {
                Image(systemName: "chevron.right")
                  .font(.system(size: 10, weight: .medium))
                  .foregroundStyle(.tertiary)
              }
            }
            .padding(.vertical, 6)
            .contentShape(Rectangle())

            if let action = item.action {
              Button {
                triggerAction(action)
              } label: {
                rowContent
              }
              .buttonStyle(.plain)
            } else {
              rowContent
            }

            if idx + 1 < items.count {
              Rectangle()
                .fill(Color.primary.opacity(0.06))
                .frame(height: 0.5)
            }
          }
        }
      )

    case .table(let headers, let rows):
      return AnyView(
        ScrollView(.horizontal, showsIndicators: true) {
          LazyVStack(alignment: .leading, spacing: 0) {
            if !headers.isEmpty {
              HStack(spacing: 12) {
                ForEach(Array(headers.enumerated()), id: \.offset) { _, header in
                  Text(header)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(minWidth: 72, alignment: .leading)
                }
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 6)
              .background(Color.primary.opacity(0.04))
            }
            ForEach(Array(rows.enumerated()), id: \.offset) { rIdx, row in
              HStack(spacing: 12) {
                ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                  Text(cell)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.primary)
                    .frame(minWidth: 72, alignment: .leading)
                    .textSelection(.enabled)
                }
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 5.5)
              if rIdx + 1 < rows.count {
                Rectangle()
                  .fill(Color.primary.opacity(0.06))
                  .frame(height: 0.5)
              }
            }
          }
          .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
      )

    case .progress(let label, let value, let maxVal, let detail, let tone):
      let rawRatio = (maxVal.isFinite && maxVal > 0 && value.isFinite) ? (value / maxVal) : 0
      let fraction = Swift.min(Swift.max(rawRatio, 0), 1)
      return AnyView(
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 6) {
            Text(label)
              .font(.system(size: 11.5, weight: .medium))
            Spacer()
            Text(detail ?? "\(Int((fraction * 100).rounded()))%")
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(.secondary)
          }
          GeometryReader { proxy in
            ZStack(alignment: .leading) {
              Capsule()
                .fill(Color.primary.opacity(0.08))
              Capsule()
                .fill(tone.foregroundColor)
                .frame(width: proxy.size.width * fraction)
            }
          }
          .frame(height: 6)
        }
      )

    case .callout(let title, let bodyText, let tone, let icon):
      return AnyView(
        HStack(alignment: .top, spacing: 8) {
          Image(systemName: icon ?? (tone == .caution ? "exclamationmark.triangle" : "info.circle"))
            .font(.system(size: 12))
            .foregroundStyle(tone.foregroundColor)
            .padding(.top, 1)
          VStack(alignment: .leading, spacing: 2) {
            if let title {
              Text(title)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(.primary)
            }
            Text(bodyText)
              .font(.system(size: 11.5))
              .foregroundStyle(.secondary)
              .textSelection(.enabled)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
          tone.tintBackground,
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
      )

    case .actions(let specs):
      return AnyView(
        HStack(spacing: 8) {
          ForEach(Array(specs.enumerated()), id: \.offset) { _, spec in
            Button {
              triggerAction(spec)
            } label: {
              Text(spec.label)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(spec.style == "primary" ? .white : .primary)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(
                  spec.style == "primary"
                    ? Color.accentColor
                    : (spec.style == "ghost" ? Color.clear : Color.primary.opacity(0.07)),
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
            }
            .buttonStyle(.plain)
          }
        }
      )

    case .stack(let axis, let spacing, let children):
      if axis == "hstack" {
        return AnyView(
          HStack(alignment: .top, spacing: spacing) {
            ForEach(Array(children.enumerated()), id: \.offset) { _, child in
              renderNode(child)
            }
          }
        )
      }
      return AnyView(
        VStack(alignment: .leading, spacing: spacing) {
          ForEach(Array(children.enumerated()), id: \.offset) { _, child in
            renderNode(child)
          }
        }
      )

    case .tabs(let tabItems):
      return AnyView(
        ForgeSDUITabsView(tabs: tabItems, renderNode: renderNode)
      )

    case .dataTable(let spec):
      return AnyView(
        ForgeSDUIDataTableView(spec: spec, refreshToken: refreshToken, onInvoke: onInvoke)
      )

    case .form(let spec):
      return AnyView(
        ForgeSDUIFormView(spec: spec, onInvoke: onInvoke) {
          refreshToken += 1
        }
      )

    case .chart(let spec):
      return AnyView(
        ForgeSDUIChartView(spec: spec, refreshToken: refreshToken, onInvoke: onInvoke)
      )
    }
  }

  private func triggerAction(_ spec: ForgeSDUIActionSpec) {
    let type = spec.actionType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if type == "copy", let text = spec.text ?? spec.prompt {
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(text, forType: .string)
      copiedFeedback = L10n.t("notice.copied")
      Task { @MainActor in
        try? await Task.sleep(for: .seconds(1.5))
        copiedFeedback = nil
      }
      return
    }

    if type == "invoke_subsystem", let actionName = spec.actionName, let onInvoke {
      Task { @MainActor in
        var payload = spec.dispatchPayload
        if let subsystemId = spec.subsystemId {
          payload["subsystemId"] = subsystemId
        }
        do {
          _ = try await onInvoke(actionName, payload)
          actionError = nil
          refreshToken &+= 1
        } catch {
          let message = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
          actionError = (message: message, spec: spec)
        }
      }
      return
    }

    onAction?(type, spec.dispatchPayload)
  }
}
