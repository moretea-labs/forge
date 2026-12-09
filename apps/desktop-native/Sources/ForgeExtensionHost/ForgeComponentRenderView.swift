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
    guard let payloadData = try? JSONSerialization.data(withJSONObject: payloadObj, options: [.sortedKeys]),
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
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Label("Mermaid 图表", systemImage: "point.3.connected.trianglepath.dotted")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(.secondary)
        Spacer()
        Button(showSource ? "预览" : "源码") {
          showSource.toggle()
        }
        .buttonStyle(.plain)
        .font(.system(size: 10.5))
        .foregroundStyle(.secondary)

        if let onPinToLibrary {
          Button("加入组件库") {
            onPinToLibrary(diagram)
          }
          .buttonStyle(.plain)
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(Color.accentColor)
        }
      }

      if showSource {
        Text(diagram)
          .font(.system(size: 11.5, design: .monospaced))
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
      } else {
        ForgeSandboxedWebHostView(
          htmlBody: """
            <div style="border:1px solid rgba(255,255,255,0.12);border-radius:8px;padding:10px;background:rgba(255,255,255,0.03);">
              <pre style="margin:0;font-family:ui-monospace,SFMono-Regular,monospace;font-size:11.5px;white-space:pre-wrap;color:#cbd5e1;">\(escapeHTML(diagram))</pre>
            </div>
            """
        )
        .frame(minHeight: 96, maxHeight: 260)
      }
    }
    .padding(10)
    .background(Color.white.opacity(0.04), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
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
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Label(manifest?.title ?? payload.componentId, systemImage: "square.grid.2x2")
          .font(.system(size: 11.5, weight: .semibold))
        if let manifest {
          Text("v\(manifest.version)")
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(.secondary)
        } else {
          Text("未启用/降级展示")
            .font(.system(size: 10))
            .foregroundStyle(.secondary)
        }
        Spacer()
        if let onAskAgentRestyle {
          Button("Ask Agent 调样式") {
            onAskAgentRestyle(payload.componentId)
          }
          .buttonStyle(.plain)
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(Color.accentColor)
        }
      }

      if let manifest, manifest.enabled, manifest.renderer == .sandboxedWeb {
        ForgeSandboxedWebHostView(
          htmlBody: manifest.template.replacingOccurrences(of: "{{PAYLOAD}}", with: payload.payloadJSON),
          styleTokens: manifest.styleTokens
        )
        .frame(minHeight: 120, maxHeight: 320)
      } else {
        Text(payload.payloadJSON)
          .font(.system(size: 11.5, design: .monospaced))
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .padding(10)
    .background(Color.white.opacity(0.04), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
  }
}
