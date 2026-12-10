import Foundation
import SwiftUI

public struct ForgeComponentPayload: Equatable, Sendable {
  public let componentId: String
  public let payloadJSON: String

  public init(componentId: String, payloadJSON: String) {
    self.componentId = componentId
    self.payloadJSON = payloadJSON
  }

  public static func parse(_ raw: String) -> ForgeComponentPayload? {
    guard let data = raw.data(using: .utf8),
      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let id = (obj["componentId"] as? String) ?? (obj["id"] as? String),
      !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return nil }
    let payloadObj = obj["payload"] ?? obj["data"] ?? [:]
    guard
      let payloadData = try? JSONSerialization.data(
        withJSONObject: payloadObj, options: [.sortedKeys]),
      let payloadStr = String(data: payloadData, encoding: .utf8)
    else { return nil }
    return ForgeComponentPayload(componentId: id, payloadJSON: payloadStr)
  }
}

public struct ForgeMermaidBlockView: View {
  public let diagram: String
  public var onPinToLibrary: ((String) -> Void)?
  @State private var showSource = false

  public init(diagram: String, onPinToLibrary: ((String) -> Void)? = nil) {
    self.diagram = diagram
    self.onPinToLibrary = onPinToLibrary
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        HStack(spacing: 5) {
          Image(systemName: "point.3.connected.trianglepath.dotted")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(Color.accentColor)
          Text("Mermaid 图表")
            .font(.system(size: 11.5, weight: .semibold))
        }
        Text("Tier 1 · 热渲染")
          .font(.system(size: 9.5, weight: .medium))
          .foregroundStyle(.secondary)
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(Color.secondary.opacity(0.12), in: Capsule())

        Spacer()

        Button {
          showSource.toggle()
        } label: {
          Label(
            showSource ? "预览" : "源码",
            systemImage: showSource ? "eye" : "chevron.left.forwardslash.chevron.right"
          )
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(.secondary)
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .background(Color.secondary.opacity(0.10), in: Capsule())
        }
        .buttonStyle(.plain)

        if let onPinToLibrary {
          Button {
            onPinToLibrary(diagram)
          } label: {
            Label("加入组件库", systemImage: "pin")
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(Color.accentColor)
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .background(Color.accentColor.opacity(0.14), in: Capsule())
          }
          .buttonStyle(.plain)
        }
      }

      Divider().opacity(0.25)

      if showSource {
        Text(diagram)
          .font(.system(size: 11.5, design: .monospaced))
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(8)
          .background(
            Color.black.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      } else {
        ForgeSandboxedWebHostView(
          htmlBody: """
            <div style="border:1px solid rgba(255,255,255,0.10);border-radius:8px;padding:12px;background:rgba(255,255,255,0.025);">
              <pre style="margin:0;font-family:ui-monospace,SFMono-Regular,monospace;font-size:11.5px;line-height:1.5;white-space:pre-wrap;color:#cbd5e1;">\(escapeHTML(diagram))</pre>
            </div>
            """
        )
        .frame(minHeight: 104, maxHeight: 280)
      }
    }
    .padding(12)
    .background(
      Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay {
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(Color.primary.opacity(0.10), lineWidth: 0.75)
    }
  }

  private func escapeHTML(_ text: String) -> String {
    text
      .replacingOccurrences(of: "&", with: "&amp;")
      .replacingOccurrences(of: "<", with: "&lt;")
      .replacingOccurrences(of: ">", with: "&gt;")
  }
}

public struct ForgeComponentHostBlockView: View {
  public let payload: ForgeComponentPayload
  public let manifest: ForgeComponentManifest?
  public var onAskAgentRestyle: ((String) -> Void)?

  public init(
    payload: ForgeComponentPayload,
    manifest: ForgeComponentManifest?,
    onAskAgentRestyle: ((String) -> Void)? = nil
  ) {
    self.payload = payload
    self.manifest = manifest
    self.onAskAgentRestyle = onAskAgentRestyle
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        Image(systemName: "square.grid.2x2.fill")
          .font(.system(size: 11))
          .foregroundStyle(Color.accentColor)
        Text(manifest?.title ?? payload.componentId)
          .font(.system(size: 12, weight: .semibold))
        if let manifest {
          Text("v\(manifest.version)")
            .font(.system(size: 10, weight: .medium, design: .monospaced))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Color.secondary.opacity(0.12), in: Capsule())
        } else {
          Text("降级预览")
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(.orange)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Color.orange.opacity(0.14), in: Capsule())
        }
        Spacer()
        if let onAskAgentRestyle {
          Button {
            onAskAgentRestyle(payload.componentId)
          } label: {
            Label("Ask Agent 调样式", systemImage: "sparkles")
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(Color.accentColor)
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .background(Color.accentColor.opacity(0.14), in: Capsule())
          }
          .buttonStyle(.plain)
        }
      }

      Divider().opacity(0.25)

      if let manifest, manifest.enabled, manifest.renderer == .sandboxedWeb {
        let escapedPayload = ForgeSandboxedWebPolicy.escapeHTML(payload.payloadJSON)
        ForgeSandboxedWebHostView(
          htmlBody: manifest.template.replacingOccurrences(of: "{{PAYLOAD}}", with: escapedPayload),
          styleTokens: manifest.styleTokens,
          payloadJSON: payload.payloadJSON
        )
        .frame(minHeight: 120, maxHeight: 320)
      } else {
        Text(payload.payloadJSON)
          .font(.system(size: 11.5, design: .monospaced))
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(8)
          .background(
            Color.black.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      }
    }
    .padding(12)
    .background(
      Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay {
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(Color.primary.opacity(0.10), lineWidth: 0.75)
    }
  }
}
