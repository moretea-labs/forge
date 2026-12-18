import Foundation
import SwiftUI

final class ForgeSDUIDocumentBox: NSObject {
  let document: ForgeSDUIDocument?
  init(_ document: ForgeSDUIDocument?) { self.document = document }
}

public enum ForgeSDUIDocumentCache {
  private static let cache: NSCache<NSString, ForgeSDUIDocumentBox> = {
    let c = NSCache<NSString, ForgeSDUIDocumentBox>()
    c.countLimit = 96
    return c
  }()

  public static func parse(payloadJSON: String, manifestTemplate: String?) -> ForgeSDUIDocument? {
    let keyString = "\(manifestTemplate ?? "")\u{1F}\(payloadJSON)"
    let key = keyString as NSString
    if let cached = cache.object(forKey: key) {
      return cached.document
    }
    let parsed = ForgeSDUIDocument.parse(
      payloadJSON: payloadJSON, manifestTemplate: manifestTemplate)
    if keyString.utf8.count <= 262_144 {
      cache.setObject(ForgeSDUIDocumentBox(parsed), forKey: key)
    }
    return parsed
  }
}

public struct ForgeComponentPayload: Equatable, Sendable {
  public let componentId: String
  public let payloadJSON: String

  public init(componentId: String, payloadJSON: String) {
    self.componentId = componentId
    self.payloadJSON = payloadJSON
  }

  public static func parse(_ raw: String) -> ForgeComponentPayload? {
    guard let data = raw.data(using: .utf8),
      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return nil }
    let explicitId = (obj["componentId"] as? String) ?? (obj["id"] as? String)
    let id: String
    if let explicitId, !explicitId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      id = explicitId.trimmingCharacters(in: .whitespacesAndNewlines)
    } else if obj["blocks"] != nil || obj["sections"] != nil || obj["nodes"] != nil
      || obj["type"] != nil || obj["kind"] != nil
    {
      id = "declarative_json"
    } else {
      return nil
    }

    let payloadObj: Any
    if let explicitPayload = obj["payload"] ?? obj["data"] {
      payloadObj = explicitPayload
    } else {
      var remaining = obj
      remaining.removeValue(forKey: "componentId")
      remaining.removeValue(forKey: "id")
      payloadObj = remaining
    }
    guard
      JSONSerialization.isValidJSONObject(payloadObj),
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
          Text(L10n.t("extension.component.mermaidDiagram"))
            .font(.system(size: 11.5, weight: .semibold))
        }
        Text(L10n.t("extension.component.tier1HotRender"))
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
            showSource ? L10n.t("extension.component.preview") : L10n.t("extension.component.source"),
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
            Label(L10n.t("extension.component.addToLibrary"), systemImage: "pin")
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
              <pre style="margin:0;font-family:ui-monospace,SFMono-Regular,monospace;font-size:11.5px;line-height:1.5;white-space:pre-wrap;color:#cbd5e1;">\(ForgeSandboxedWebPolicy.escapeHTML(diagram))</pre>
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
}

public struct ForgeComponentHostBlockView: View {
  public let payload: ForgeComponentPayload
  public let manifest: ForgeComponentManifest?
  public var onAction: ((String, Any?) -> Void)?
  public var onInvoke: ((String, Any?) async throws -> Any?)?
  public var onAskAgentRestyle: ((String) -> Void)?
  public var onRepairComponent: ((String, String) -> Void)?
  public var showHeader: Bool
  @State private var showSource = false

  public init(
    payload: ForgeComponentPayload,
    manifest: ForgeComponentManifest?,
    showHeader: Bool = true,
    onAction: ((String, Any?) -> Void)? = nil,
    onInvoke: ((String, Any?) async throws -> Any?)? = nil,
    onAskAgentRestyle: ((String) -> Void)? = nil,
    onRepairComponent: ((String, String) -> Void)? = nil
  ) {
    self.payload = payload
    self.manifest = manifest
    self.showHeader = showHeader
    self.onAction = onAction
    self.onInvoke = onInvoke
    self.onAskAgentRestyle = onAskAgentRestyle
    self.onRepairComponent = onRepairComponent
  }

  private func resolveSDUIDocument() -> ForgeSDUIDocument? {
    if let manifest, manifest.enabled, manifest.renderer == .declarativeJSON {
      return ForgeSDUIDocumentCache.parse(
        payloadJSON: payload.payloadJSON,
        manifestTemplate: manifest.template
      )
    }
    if manifest == nil {
      return ForgeSDUIDocumentCache.parse(payloadJSON: payload.payloadJSON, manifestTemplate: nil)
    }
    return nil
  }

  private func headerTitle(for sduiDocument: ForgeSDUIDocument?) -> String {
    if let title = manifest?.title, !title.isEmpty { return title }
    if let docTitle = sduiDocument?.title, !docTitle.isEmpty { return docTitle }
    if payload.componentId == "declarative_json" { return L10n.t("extension.component.structuredCard") }
    return payload.componentId
  }

  public var body: some View {
    let resolvedSDUIDocument = resolveSDUIDocument()
    VStack(alignment: .leading, spacing: showHeader ? 10 : 0) {
      if showHeader {
        HStack(spacing: 8) {
          Image(systemName: "square.grid.2x2.fill")
            .font(.system(size: 11))
            .foregroundStyle(Color.accentColor)
          Text(headerTitle(for: resolvedSDUIDocument))
            .font(.system(size: 12, weight: .semibold))
          if let manifest {
            Text("v\(manifest.version)")
              .font(.system(size: 10, weight: .medium, design: .monospaced))
              .foregroundStyle(.secondary)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(Color.secondary.opacity(0.12), in: Capsule())
          } else if resolvedSDUIDocument != nil {
            Text(L10n.t("extension.component.sduiNative"))
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(.secondary)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(Color.secondary.opacity(0.12), in: Capsule())
          } else {
            Text(L10n.t("extension.component.fallbackPreview"))
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(.orange)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(Color.orange.opacity(0.14), in: Capsule())
          }
          Spacer()
          Button {
            showSource.toggle()
          } label: {
            Text(showSource ? L10n.t("extension.component.view") : L10n.t("extension.component.data"))
              .font(.system(size: 10.5, weight: .medium))
              .foregroundStyle(.secondary)
              .padding(.horizontal, 7)
              .padding(.vertical, 3)
              .background(Color.secondary.opacity(0.10), in: Capsule())
          }
          .buttonStyle(.plain)

          if let onAskAgentRestyle {
            Button {
              onAskAgentRestyle(payload.componentId)
            } label: {
              Label(L10n.t("extension.component.adjustStyle"), systemImage: "sparkles")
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
      }

      if showSource {
        Text(payload.payloadJSON)
          .font(.system(size: 11.5, design: .monospaced))
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(8)
          .background(
            Color.black.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      } else if let manifest, manifest.enabled, manifest.renderer == .sandboxedWeb {
        let escapedPayload = ForgeSandboxedWebPolicy.escapeHTML(payload.payloadJSON)
        ForgeSandboxedWebHostView(
          htmlBody: manifest.template.replacingOccurrences(of: "{{PAYLOAD}}", with: escapedPayload),
          styleTokens: manifest.styleTokens,
          payloadJSON: payload.payloadJSON,
          onAction: onAction,
          onInvoke: onInvoke
        )
        .frame(minHeight: 120, maxHeight: 320)
      } else if let sduiDocument = resolvedSDUIDocument {
        ForgeSDUIRenderView(
          document: sduiDocument,
          onAction: onAction,
          onInvoke: onInvoke
        )
      } else {
        VStack(alignment: .leading, spacing: 8) {
          HStack(spacing: 8) {
            Text(
              manifest != nil
                ? L10n.t("extension.component.templateRenderFallback", "\(manifest!.version)")
                : L10n.t("extension.component.fallbackStructuredDataNotice")
            )
            .font(.system(size: 11.5))
            .foregroundStyle(.secondary)
            Spacer(minLength: 4)
            if onRepairComponent != nil || onAskAgentRestyle != nil {
              Button {
                if let onRepairComponent {
                  onRepairComponent(payload.componentId, payload.payloadJSON)
                } else {
                  onAskAgentRestyle?(payload.componentId)
                }
              } label: {
                HStack(spacing: 4) {
                  Image(systemName: "sparkles")
                    .font(.system(size: 10, weight: .semibold))
                  Text(L10n.t("extension.component.askBotToFix"))
                    .font(.system(size: 11, weight: .semibold))
                }
                .foregroundStyle(Color.white)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Color.accentColor, in: Capsule())
              }
              .buttonStyle(.plain)
            }
          }
          Text(payload.payloadJSON)
            .font(.system(size: 11.5, design: .monospaced))
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(8)
            .background(
              Color.black.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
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
